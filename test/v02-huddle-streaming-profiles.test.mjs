import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { createMentionEngine } from '../src/mentions.mjs';
import { createRoster } from '../src/roster.mjs';
import { buildTask, createCodexParser, executeCli } from '../src/adapters.mjs';
import { runProcess } from '../src/process.mjs';
import { config, HOST, ROOT } from '../src/config.mjs';
import { createService } from '../src/server.mjs';
import { runCli } from '../bin/bridge.mjs';
import { startTestServer, eventually, openSse } from './support.mjs';

test('v0.2 adapters: real-time onLine streaming arrival, zero --append-system-prompt, and strict completion checks (P1-2)', async () => {
  const roster = createRoster({
    owner: { name: 'Boss' },
    agents: [
      { id: 'c', name: 'Claude', driver: 'claude-cli', model: 'sonnet' },
      { id: 'o', name: 'LocalLLM', driver: 'openai-compat', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen3' }
    ]
  });
  const room = {
    id: 'r-stream', title: 'Stream Test', effort: 'high', maxRelays: 0, writeMode: 'readonly',
    agentSessions: {}, lastSpokenSeq: {},
    messages: [{ seq: 1, sender: 'owner', kind: 'message', content: 'Compare A and B' }],
    activeRound: { id: 'rd1', number: 1, mode: 'parallel', triggerSeq: 1, turns: [{ id: 't1', agent: 'c' }] }
  };
  const cfg = { roster, workspaceRoot: ROOT, dataDir: ROOT, defaultTimeout: 5000, codexTimeout: 5000 };
  const ac = new AbortController();

  // 1. claude-cli: real onLine callback fires BEFORE execute() resolves (live arrival, not post-exit replay!)
  const claudeDeltas = [];
  let releaseExec;
  const execGate = new Promise(r => { releaseExec = r; });
  let sawDeltaBeforeFinish = false;
  const claudePromise = executeCli(cfg, room, { id: 't1', agent: 'c', cutoffSeq: 1 }, ac.signal, async ({ args, onLine }) => {
    assert.ok(!args.includes('--append-system-prompt'), 'must never inject --append-system-prompt');
    assert.ok(args.includes('stream-json'));
    assert.ok(args.includes('--verbose'));
    assert.ok(args.includes('--include-partial-messages'));
    assert.equal(typeof onLine, 'function', 'executeCli must pass onLine to runner');
    onLine(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hello ' } } }));
    await execGate;
    onLine(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'world!' } } }));
    onLine(JSON.stringify({ type: 'result', session_id: 'cl-sess-1', result: 'Hello world!' }));
    return '';
  }, {
    onDelta: (delta, full) => {
      claudeDeltas.push({ delta, full });
      if (full === 'Hello ') {
        sawDeltaBeforeFinish = true;
        releaseExec();
      }
    }
  });
  const claudeOut = await claudePromise;
  assert.equal(sawDeltaBeforeFinish, true, 'delta must arrive while process is still running');
  assert.deepEqual(claudeOut, { sessionId: 'cl-sess-1', content: 'Hello world!' });
  assert.equal(claudeDeltas.length, 2);

  // 2. Real subprocess pipe streaming via runProcess emits line 1 before process exits
  const realLines = [];
  let line1At = 0;
  const childScript = 'console.log(JSON.stringify({n:1})); setTimeout(() => { console.log(JSON.stringify({n:2})); }, 60);';
  await runProcess({
    bin: process.execPath,
    args: ['-e', childScript],
    input: '',
    cwd: ROOT,
    timeout: 5000,
    signal: ac.signal,
    onLine: line => {
      realLines.push(JSON.parse(line));
      if (realLines.length === 1) line1At = Date.now();
    }
  });
  const exitAt = Date.now();
  assert.equal(realLines.length, 2);
  assert.ok(exitAt - line1At >= 30, 'line 1 must arrive incrementally before subprocess closes');

  // 3. P1-2: Truncated claude-cli stream (missing final result event) must fail
  await assert.rejects(
    executeCli(cfg, room, { id: 't1b', agent: 'c', cutoffSeq: 1 }, ac.signal, async ({ onLine }) => {
      onLine(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Partial [decide:Bad | A / B]' } } }));
      return '';
    }, { onDelta: () => {} }),
    /缺少最终 result 事件/
  );

  // 4. P1-2: Codex parser rejects commentary-then-drop AND delta-only truncation
  const codexDeltas = [];
  const truncatedCodex = createCodexParser(undefined, undefined, [], [], (d, full) => codexDeltas.push({ d, full }));
  truncatedCodex.feed(JSON.stringify({ type: 'thread.started', thread_id: 'cx-1' }));
  truncatedCodex.feed(JSON.stringify({ item: { type: 'agent_message', phase: 'commentary', text: 'Inspecting files...' } }));
  truncatedCodex.feed(JSON.stringify({ type: 'item.agent_message.delta', delta: 'Halfway...' }));
  assert.throws(() => truncatedCodex.finish(''), /缺少最终完成事件/);
  truncatedCodex.feed(JSON.stringify({ type: 'turn.completed' }));
  assert.deepEqual(truncatedCodex.finish(''), { sessionId: 'cx-1', content: 'Halfway...' });

  // 5. P1-2: openai-compat rejects missing [DONE], finish_reason='length', and finish_reason='content_filter'
  for (const [label, chunks, pattern] of [
    ['missing [DONE]', ['data: ' + JSON.stringify({ choices: [{ delta: { content: 'Partial\n[decide:Bad | A / B]' } }] }) + '\n\n'], /未收到结束标记/],
    ['finish_reason=length', [
      'data: ' + JSON.stringify({ choices: [{ delta: { content: 'Cut off\n[decide:Bad | A / B]' }, finish_reason: 'length' }] }) + '\n\n',
      'data: [DONE]\n\n'
    ], /截断或过滤.*length/],
    ['finish_reason=content_filter', [
      'data: ' + JSON.stringify({ choices: [{ delta: { content: 'Filtered\n[decide:Bad | A / B]' }, finish_reason: 'content_filter' }] }) + '\n\n',
      'data: [DONE]\n\n'
    ], /截断或过滤.*content_filter/]
  ]) {
    await assert.rejects(
      executeCli(cfg, room, { id: 't2-' + label, agent: 'o', cutoffSeq: 1 }, ac.signal, null, {
        onDelta: () => {},
        request: async () => new Response(new ReadableStream({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
            controller.close();
          }
        }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
      }),
      pattern,
      'Must reject ' + label
    );
  }

  // 6. Valid openai-compat SSE stream with [DONE] succeeds and emits deltas
  const apiDeltas = [];
  const goodSse = [
    'data: ' + JSON.stringify({ choices: [{ delta: { content: 'Alpha ' } }] }) + '\n\n',
    'data: ' + JSON.stringify({ choices: [{ delta: { content: 'Beta' }, finish_reason: 'stop' }] }) + '\n\n',
    'data: [DONE]\n\n'
  ];
  const apiOut = await executeCli(cfg, room, { id: 't3', agent: 'o', cutoffSeq: 1 }, ac.signal, null, {
    onDelta: (d, full) => apiDeltas.push({ d, full }),
    request: async (_url, init) => {
      assert.equal(JSON.parse(init.body).stream, true);
      return new Response(new ReadableStream({
        start(controller) {
          for (const chunk of goodSse) controller.enqueue(new TextEncoder().encode(chunk));
          controller.close();
        }
      }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
  });
  assert.equal(apiOut.content, 'Alpha Beta');
  assert.equal(apiDeltas.length, 2);
});

test('v0.2 P1-4 blind isolation: blocks cross-room status leaks, omits live JSONL path in blind turns, and preserves quoted text outside history window', async () => {
  const roster = createRoster({
    owner: { name: 'Boss' },
    agents: [
      { id: 'a', name: 'Alpha', driver: 'claude-cli' },
      { id: 'b', name: 'Beta', driver: 'codex-cli' }
    ]
  });
  const messages = [
    { seq: 1, sender: 'owner', kind: 'message', content: 'Original architectural constraint #1: zero third-party deps' },
    { seq: 2, sender: 'a', kind: 'message', content: 'Filler message 2' },
    { seq: 3, sender: 'b', kind: 'message', content: 'Filler message 3' },
    { seq: 4, sender: 'owner', kind: 'message', content: 'Please revisit that rule', quote: { seq: 1, sender: 'owner', preview: 'Original architectural constraint #1: zero third-party deps' } }
  ];
  const statuses = {
    owner: { state: 'idle', emoji: '🟢', text: '空闲中', dnd: false, source: 'auto', roomId: null },
    a: { state: 'busy', emoji: '🛠️', text: 'Working in Room A', dnd: false, source: 'auto', roomId: 'room-1' },
    b: { state: 'busy', emoji: '🛠️', text: 'SECRET_OTHER_ROOM_ACTIVITY', dnd: false, source: 'auto', roomId: 'room-other' }
  };

  // Blind parallel proposal turn: NO cross-room status, NO same-room peer status, NO live JSONL historyPath
  const blindRoom = {
    id: 'room-1', title: 'Blind Room', effort: 'high', maxRelays: 0, writeMode: 'readonly',
    agentSessions: {}, lastSpokenSeq: {}, messages,
    activeRound: {
      id: 'rd1', number: 1, mode: 'huddle', triggerSeq: 4, phaseIndex: 0,
      phases: [{ id: 'propose', kind: 'propose', mode: 'parallel', maxRelays: 0, order: ['a', 'b'] }],
      turns: [{ id: 't1', agent: 'a', phaseIndex: 0, phaseKind: 'propose', cutoffSeq: 4 }]
    }
  };
  const blindTask = buildTask(blindRoom, blindRoom.activeRound.turns[0], ROOT, false, statuses, {
    roster, maxHistory: 2, historyPath: '/tmp/live-room-1.jsonl'
  });
  assert.equal(blindTask.historyPath, undefined, 'blind turn must NOT expose live-appending JSONL path');
  assert.doesNotMatch(blindTask.prompt, /live-room-1\.jsonl/);
  assert.doesNotMatch(blindTask.prompt, /SECRET_OTHER_ROOM_ACTIVITY/);
  // Quoted message #1 is preserved even with maxHistory=2!
  assert.match(blindTask.prompt, /Original architectural constraint #1/);

  // Bridge-dispatched Huddle Phase-0 turn (carries relayedBy + fromSeq) MUST STILL stay strictly blind!
  const bridgeDispatchedBlindRoom = {
    ...blindRoom,
    activeRound: {
      ...blindRoom.activeRound,
      dispatchedBy: 'b',
      turns: [{ id: 't1b', agent: 'a', phaseIndex: 0, phaseKind: 'propose', relayedBy: 'b', fromSeq: 4, cutoffSeq: 4 }]
    }
  };
  const bridgeBlindTask = buildTask(bridgeDispatchedBlindRoom, bridgeDispatchedBlindRoom.activeRound.turns[0], ROOT, false, statuses, {
    roster, maxHistory: 2, historyPath: '/tmp/live-room-1.jsonl'
  });
  assert.equal(bridgeBlindTask.historyPath, undefined, 'bridge-dispatched propose turn must NOT expose JSONL path');
  assert.doesNotMatch(bridgeBlindTask.prompt, /SECRET_OTHER_ROOM_ACTIVITY/);
  assert.doesNotMatch(bridgeBlindTask.prompt, /Working in Room A/);

  // Cross-thread quote boundary: synced summary quoting an unsynced thread reply must NOT pull full thread body into main feed
  const threadScopedRoom = {
    id: 'room-scope', title: 'Scope Test', effort: 'high', maxRelays: 0, writeMode: 'readonly',
    agentSessions: {}, lastSpokenSeq: {},
    messages: [
      { seq: 1, sender: 'owner', kind: 'message', content: 'Main root message' },
      { seq: 2, sender: 'a', kind: 'message', threadSeq: 1, content: 'UNSYNCED_PRIVATE_THREAD_FULL_BODY_DO_NOT_LEAK' },
      { seq: 3, sender: 'b', kind: 'message', threadSeq: 1, meta: { alsoToMain: true }, content: 'Synced summary', quote: { seq: 2, sender: 'a', preview: 'short preview' } },
      { seq: 4, sender: 'owner', kind: 'message', content: 'Main follow-up' }
    ],
    activeRound: { id: 'rd-scope', number: 1, mode: 'sequential', triggerSeq: 4, turns: [{ id: 'ts1', agent: 'a', cutoffSeq: 4 }] }
  };
  const mainScopeTask = buildTask(threadScopedRoom, threadScopedRoom.activeRound.turns[0], ROOT, false, null, { roster, maxHistory: 10 });
  assert.equal(mainScopeTask.messages.some(m => m.seq === 2), false, 'unsynced thread message #2 must NOT enter main room visible messages');
  assert.doesNotMatch(mainScopeTask.prompt, /UNSYNCED_PRIVATE_THREAD_FULL_BODY_DO_NOT_LEAK/);
  assert.match(mainScopeTask.prompt, /short preview/);

  // Non-blind critique turn: filters out cross-room status, keeps same-room status & historyPath
  const critiqueRoom = {
    ...blindRoom,
    activeRound: {
      id: 'rd2', number: 2, mode: 'sequential', triggerSeq: 4,
      turns: [{ id: 't2', agent: 'b', phaseKind: 'critique', cutoffSeq: 4 }]
    }
  };
  const critiqueTask = buildTask(critiqueRoom, critiqueRoom.activeRound.turns[0], ROOT, false, statuses, {
    roster, maxHistory: 2, historyPath: '/tmp/live-room-1.jsonl'
  });
  assert.match(critiqueTask.prompt, /Working in Room A/, 'same-room peer status allowed in non-blind mode');
  assert.doesNotMatch(critiqueTask.prompt, /SECRET_OTHER_ROOM_ACTIVITY/, 'cross-room peer status must NEVER leak');
  assert.equal(critiqueTask.historyPath, '/tmp/live-room-1.jsonl');
});

test('v0.2 streaming invariants: live SSE deltas, blind parallel isolation, zero side effects on cancelled stream, and bridge stream CLI', async t => {
  const seenByAgent = new Map();
  let releaseSlow;
  const slowGate = new Promise(r => { releaseSlow = r; });

  const app = await startTestServer(t, {
    roster: {
      owner: { name: 'Boss' },
      agents: [
        { id: 'alpha', name: 'Alpha', driver: 'mock' },
        { id: 'beta', name: 'Beta', driver: 'mock' },
        { id: 'desk', name: 'Desk', driver: 'bridge' }
      ]
    },
    runner: async (_cfg, room, turn, signal, options) => {
      seenByAgent.set(turn.agent, room.messages.slice(0, turn.cutoffSeq).map(m => m.content));
      if (turn.agent === 'alpha') {
        options.onDelta?.('Draft mentioning @beta ', 'Draft mentioning @beta ');
        await delay(35);
        options.onDelta?.('\n[decide:Fake | A / B]', 'Draft mentioning @beta \n[decide:Fake | A / B]');
        await new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          slowGate.then(resolve);
        });
        return { content: 'Should never commit if cancelled' };
      }
      options.onDelta?.('Beta ', 'Beta ');
      await delay(35);
      options.onDelta?.('blind reply', 'Beta blind reply');
      return { content: 'Beta blind reply' };
    }
  });

  const room = await app.create('Stream Isolation');
  const sse = openSse(app.baseUrl + `/api/rooms/${room.id}/events`);
  await sse.ready;
  t.after(() => sse.close());

  await app.post(`rooms/${room.id}/messages`, { content: '@alpha @beta give blind takes', mode: 'parallel' });
  await eventually(() => sse.events.some(e => e.type === 'stream' && e.data.agent === 'alpha' && e.data.text.includes('[decide:Fake')));
  await eventually(async () => (await app.get(`rooms/${room.id}`)).messages.some(m => m.sender === 'beta'));

  assert.equal(seenByAgent.get('beta').some(txt => txt.includes('Draft mentioning')), false);
  const snapMid = await app.get(`rooms/${room.id}`);
  assert.ok(snapMid.streams.some(s => s.agent === 'alpha' && s.text.includes('Draft mentioning')));

  await app.post(`rooms/${room.id}/stop`, {});
  releaseSlow();
  await eventually(() => sse.events.some(e => e.type === 'stream-clear'));
  const afterStop = await app.get(`rooms/${room.id}`);
  assert.equal(afterStop.activeRound, null);
  assert.equal(afterStop.streams.length, 0);
  assert.equal(afterStop.decisions.length, 0);
  assert.equal(afterStop.messages.filter(m => m.sender === 'beta').length, 1);

  await app.post(`rooms/${room.id}/messages`, { content: '@desk stream check' });
  const wait = await fetch(app.baseUrl + '/api/bridge/desk/wait?timeout=1').then(r => r.json());
  assert.equal(wait.status, 'task');
  const streamOut = await runCli(['desk', 'stream', room.id, wait.task.turnId], {
    env: { PORT: String(app.port) },
    stdin: Readable.from(['Desk live preview...'])
  });
  assert.match(streamOut, /流式预览已推送/);
  await eventually(() => sse.events.some(e => e.type === 'stream' && e.data.agent === 'desk' && e.data.text === 'Desk live preview...'));
  await runCli(['desk', 'reply', room.id, wait.task.turnId], {
    env: { PORT: String(app.port) },
    stdin: Readable.from(['Desk final answer'])
  });
  assert.equal((await app.get(`rooms/${room.id}`)).streams.length, 0);
});

test('v0.2 P1-3 3-phase Huddle: no Phase-0 decisions/relays, Phase-1 relays finish BEFORE terminal Synthesis, zero post-synthesis relays, and synthesis reaction fails loudly', async t => {
  const trace = [];
  let releasePhase0;
  const phase0Gate = new Promise(r => { releasePhase0 = r; });
  let forceSilentSynthesis = false;

  const app = await startTestServer(t, {
    roster: {
      owner: { name: 'Boss' },
      agents: [
        { id: 'a', name: 'Alpha', driver: 'mock' },
        { id: 'b', name: 'Beta', driver: 'mock' },
        { id: 'c', name: 'Gamma', driver: 'mock' }
      ]
    },
    runner: async (_cfg, room, turn, signal) => {
      trace.push({
        agent: turn.agent,
        phaseKind: turn.phaseKind ?? null,
        synthesize: Boolean(turn.synthesize),
        relayedBy: turn.relayedBy ?? null,
        visibleSeqs: room.messages.slice(0, turn.cutoffSeq).map(m => m.seq)
      });
      if (turn.phaseKind === 'propose' && turn.agent === 'a') {
        await new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          phase0Gate.then(resolve);
        });
        // Phase 0 must ignore BOTH @relay and [decide:...] directives!
        return { content: 'Alpha blind proposal @b\n[decide:Premature | X / Y]' };
      }
      if (turn.phaseKind === 'propose') {
        return { content: turn.agent + ' blind proposal' };
      }
      if (turn.phaseKind === 'critique' && turn.agent === 'c' && !turn.relayedBy) {
        // Trigger a relay during Phase 1 critique — it MUST finish BEFORE Phase 2 synthesis!
        return { content: 'Gamma critique: @a please clarify your latency assumption before synthesis' };
      }
      if (turn.phaseKind === 'synthesize' || turn.synthesize) {
        if (forceSilentSynthesis) return { content: '[react:👍]' };
        // Mentioning @c during terminal synthesis must NOT trigger any post-synthesis relay!
        return {
          content: 'Neutral synthesis (referencing @c for context).\n[decide:Choose architecture | Option A / Option B / Option C | Trade-offs summarized]'
        };
      }
      return { content: turn.agent + ' critique reply' };
    }
  });

  const room = await app.create('3-Phase Huddle');
  const startRes = await app.post(`rooms/${room.id}/messages`, {
    content: '@a @b @c design the caching layer',
    mode: 'huddle'
  });
  const roundId = startRes.activeRound.id;

  // P1-5: missing roundId/phaseIndex (400) and stale roundId/phaseIndex (409) are rejected
  await app.post(`rooms/${room.id}/constraints`, { content: 'Missing ids' }, 400);
  await app.post(`rooms/${room.id}/constraints`, { content: 'Wrong round', roundId: 'stale-round-id', phaseIndex: 0 }, 409);
  await app.post(`rooms/${room.id}/constraints`, { content: 'Wrong phase', roundId, phaseIndex: 1 }, 409);

  // Valid Phase-0 constraint add + remove (missing roundId on DELETE returns 400)
  const c1 = await app.post(`rooms/${room.id}/constraints`, { content: 'Must stay under 50ms p99', roundId, phaseIndex: 0 }, 201);
  const c2 = await app.post(`rooms/${room.id}/constraints`, { content: 'Temp remove', roundId, phaseIndex: 0 }, 201);
  await app.del(`rooms/${room.id}/constraints/${c2.constraint.id}`, 400);
  await app.del(`rooms/${room.id}/constraints/${c2.constraint.id}?roundId=${encodeURIComponent(roundId)}`);

  releasePhase0();
  await eventually(async () => !(await app.get(`rooms/${room.id}`)).activeRound);

  const doneRoom = await app.get(`rooms/${room.id}`);
  // Phase 0 was blind for all 3
  const p0 = trace.filter(x => x.phaseKind === 'propose');
  assert.equal(p0.length, 3);
  for (const item of p0) assert.deepEqual(item.visibleSeqs, [1]);

  // Phase 1 critique ran c -> b -> relay(a), ALL strictly BEFORE Phase 2 terminal synthesis(a)!
  const synthIdx = trace.findIndex(x => x.phaseKind === 'synthesize');
  assert.ok(synthIdx > 0, 'terminal synthesis phase must run');
  assert.equal(synthIdx, trace.length - 1, 'NO turn or relay may ever execute AFTER terminal synthesis');
  assert.equal(trace[synthIdx].agent, 'a');
  assert.equal(trace[synthIdx].synthesize, true);
  assert.ok(trace.slice(0, synthIdx).some(x => x.phaseKind === 'critique' && x.relayedBy === 'c' && x.agent === 'a'),
    'Phase-1 relay must execute before terminal synthesis');

  // Premature Phase-0 decision was ignored; ONLY the terminal synthesis decision exists (equal weight)
  assert.equal(doneRoom.decisions.length, 1);
  assert.equal(doneRoom.decisions[0].title, 'Choose architecture');
  for (const opt of doneRoom.decisions[0].options) assert.equal(opt.style, 'default');

  // Synthesis returning [react:👍] must NOT silently swallow the conclusion -> surfaces explicit error message!
  forceSilentSynthesis = true;
  await app.post(`rooms/${room.id}/messages`, { content: '@a @b silent synth check', mode: 'huddle' });
  await eventually(async () => !(await app.get(`rooms/${room.id}`)).activeRound);
  const afterSilent = await app.get(`rooms/${room.id}`);
  const synthErr = afterSilent.messages.find(m => m.kind === 'error' && /收口阶段/.test(m.content));
  assert.ok(synthErr, 'silent synthesis reaction must emit explicit error feedback instead of silently ending');
});

test('v0.2 P1-5 roundId-bound synthesizeNow + editable queuedMessages + quoteSeq', async t => {
  let releaseFirst;
  const firstGate = new Promise(r => { releaseFirst = r; });

  const app = await startTestServer(t, {
    roster: {
      owner: { name: 'Boss' },
      agents: [
        { id: 'a', name: 'Alpha', driver: 'mock' },
        { id: 'b', name: 'Beta', driver: 'mock' }
      ]
    },
    runner: async (_cfg, _room, turn, signal) => {
      if (turn.phaseKind === 'propose' && turn.agent === 'a') {
        await new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          firstGate.then(resolve);
        });
      }
      if (turn.synthesize || turn.phaseKind === 'synthesize') return { content: 'Early synthesis complete!' };
      return { content: 'Reply from ' + turn.agent };
    }
  });

  const room = await app.create('Queue & Synth');
  const firstPost = await app.post(`rooms/${room.id}/messages`, { content: '@a @b long huddle', mode: 'huddle' });
  const rootSeq = firstPost.message.seq;
  const activeRoundId = firstPost.activeRound.id;

  // P1-5: missing or stale roundId / phaseIndex on synthesizeNow and constraints must fail cleanly
  await app.post(`rooms/${room.id}/synthesize`, {}, 400);
  await app.post(`rooms/${room.id}/synthesize`, { roundId: activeRoundId }, 400);
  await app.post(`rooms/${room.id}/synthesize`, { roundId: activeRoundId, phaseIndex: 1 }, 409);
  await app.post(`rooms/${room.id}/synthesize`, { roundId: 'wrong-round-id', phaseIndex: 0 }, 409);
  assert.equal((await app.get(`rooms/${room.id}`)).activeRound.id, activeRoundId);

  // Queue message @a, edit to @b (old @a MUST NOT linger!), edit to plain note (empty order), then back to @b
  const q1 = await app.post(`rooms/${room.id}/messages`, {
    content: '@a initial queued text',
    mode: 'parallel',
    queue: true,
    quoteSeq: rootSeq
  });
  assert.deepEqual(q1.queueItem.order, ['a']);
  const editedB = await app.patch(`rooms/${room.id}/queue/${q1.queueItem.id}`, {
    content: '@b switched recipient'
  });
  assert.deepEqual(editedB.queueItem.order, ['b'], 'editing @a -> @b must NOT retain stale recipient a');
  const editedNone = await app.patch(`rooms/${room.id}/queue/${q1.queueItem.id}`, {
    content: 'plain note without mentions'
  });
  assert.deepEqual(editedNone.queueItem.order, [], 'removing all mentions must clear recipients');
  const edited = await app.patch(`rooms/${room.id}/queue/${q1.queueItem.id}`, {
    content: '@b edited queued text'
  });
  assert.equal(edited.queueItem.content, '@b edited queued text');
  assert.deepEqual(edited.queueItem.order, ['b']);

  // Synthesize early with matching roundId + phaseIndex -> cancels Phase 0, runs synthesis, then drains edited q1!
  await app.post(`rooms/${room.id}/synthesize`, { roundId: activeRoundId, phaseIndex: 0 });
  releaseFirst();
  await eventually(async () => {
    const r = await app.get(`rooms/${room.id}`);
    return !r.activeRound && r.queuedMessages.length === 0 && r.messages.some(m => m.meta?.fromQueue);
  });

  const finalRoom = await app.get(`rooms/${room.id}`);
  assert.ok(finalRoom.messages.some(m => m.meta?.synthesize && m.content.includes('Early synthesis complete')));
  const drainedMsg = finalRoom.messages.find(m => m.meta?.fromQueue);
  assert.equal(drainedMsg.content, '@b edited queued text');
  assert.deepEqual(drainedMsg.mentions, ['b']);
  assert.equal(drainedMsg.quote?.seq, rootSeq);
});

test('v0.2 terminal synthesis blocks mid-synthesis relay_extend approval (409) until synthesis finishes', async t => {
  let releaseSynth;
  const synthGate = new Promise(r => { releaseSynth = r; });
  let synthEntered;
  const synthReady = new Promise(r => { synthEntered = r; });

  const app = await startTestServer(t, {
    roster: {
      owner: { name: 'Boss' },
      agents: [
        { id: 'a', name: 'Alpha', driver: 'mock' },
        { id: 'b', name: 'Beta', driver: 'mock' },
        { id: 'c', name: 'Gamma', driver: 'mock' }
      ]
    },
    runner: async (_cfg, _room, turn, signal) => {
      if (turn.phaseKind === 'propose') return { content: turn.agent + ' proposal' };
      if (turn.phaseKind === 'critique' && turn.agent === 'c') {
        // Uses 1/1 relay slot to wake @a
        return { content: 'Critique from C: @a clarify this point' };
      }
      if (turn.phaseKind === 'critique' && turn.agent === 'b') {
        // Now c is already done and 1/1 relays are used -> mentioning @c triggers a relay_extend card!
        return { content: 'Critique from B: @c double-check this' };
      }
      if (turn.phaseKind === 'synthesize') {
        synthEntered();
        await new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          synthGate.then(resolve);
        });
        return { content: 'Terminal synthesis finished cleanly.' };
      }
      return { content: turn.agent + ' ok' };
    }
  });

  const room = await app.create('Relay Extend During Synth', { maxRelays: 1 });
  await app.post(`rooms/${room.id}/messages`, { content: '@a @b @c run huddle', mode: 'huddle' });
  await synthReady;

  const duringSynth = await app.get(`rooms/${room.id}`);
  const extCard = duringSynth.decisions.find(d => d.kind === 'relay_extend' && d.status === 'open');
  assert.ok(extCard, 'relay_extend card should exist from exhausted Phase-1 relay');

  // Approving relay_extend DURING terminal synthesis must return 409 instead of appending after synthesis!
  await app.post(`rooms/${room.id}/decisions/${extCard.id}/resolve`, { optionId: 'approve' }, 409);

  // Release synthesis -> huddle finishes cleanly, THEN approving relay_extend starts a clean new round!
  releaseSynth();
  await eventually(async () => !(await app.get(`rooms/${room.id}`)).activeRound);
  const approved = await app.post(`rooms/${room.id}/decisions/${extCard.id}/resolve`, { optionId: 'approve' });
  assert.equal(approved.decision.status, 'approved');
  await eventually(async () => !(await app.get(`rooms/${room.id}`)).activeRound);
});

test('v0.2 P1-1 custom profile editor: immutable ID mention precedence, 409 alias conflicts, concurrent PATCH safety, and restart persistence', async t => {
  // Unit test: immutable IDs ALWAYS win over another agent's colliding alias
  const collidingEngine = createMentionEngine({
    owner: { name: 'Boss', shortName: 'Boss', aliases: ['boss', 'owner'] },
    agents: [
      { id: 'alpha', name: 'Alpha', shortName: 'Alpha', aliases: ['beta', 'all', 'boss'] },
      { id: 'beta', name: 'Beta', shortName: 'Beta', aliases: ['alpha'] }
    ]
  });
  assert.deepEqual(collidingEngine.mentions('@beta check this'), ['beta'], 'alpha alias "beta" must NEVER override immutable id "beta"');
  assert.deepEqual(collidingEngine.mentions('@alpha check this'), ['alpha']);
  assert.deepEqual(collidingEngine.mentions('@all check this'), ['alpha', 'beta']);
  assert.equal(collidingEngine.mentions('@boss check this').length, 0, 'owner alias must never route to an agent');

  const roster = {
    owner: { name: 'Boss', shortName: 'Boss' },
    agents: [
      { id: 'claude', name: 'Claude', shortName: 'Claude', driver: 'mock', role: 'Architect', color: 'terracotta' },
      { id: 'codex', name: 'Codex', shortName: 'Codex', driver: 'mock', role: 'Auditor', color: 'emerald' }
    ]
  };
  const app = await startTestServer(t, { roster });
  const room = await app.create('Rename Persistence');

  const sse = openSse(app.baseUrl + `/api/rooms/${room.id}/events`);
  await sse.ready;
  t.after(() => sse.close());

  // Reject immutable field mutations (400)
  await app.patch('roster/agents/claude', { name: 'Evil', driver: 'codex-cli' }, 400);
  await app.patch('roster/agents/claude', { canWrite: true }, 400);
  await app.patch('roster/agents/claude', { id: 'renamed' }, 400);

  // P1-1: Reject colliding aliases/names with 409
  await app.patch('roster/agents/claude', { aliases: ['codex'] }, 409);
  await app.patch('roster/agents/claude', { name: 'Boss' }, 409);
  await app.patch('roster/agents/claude', { shortName: 'all' }, 409);
  await app.patch('roster/owner', { name: 'Codex' }, 409);

  // Concurrent PATCH requests serialize cleanly without losing either update!
  await Promise.all([
    app.patch('roster/agents/claude', {
      name: 'Chief Architect', shortName: 'Arch', avatar: '🦊', role: 'System Designer',
      aliases: ['arch', 'fox', '架构师'], color: 'violet'
    }),
    app.patch('roster/agents/codex', {
      name: 'Code Judge', shortName: 'Judge', avatar: '⚖️', aliases: ['judge'], color: 'cobalt'
    })
  ]);

  const mergedCfg = await app.get('config');
  assert.equal(mergedCfg.agents.find(a => a.id === 'claude').name, 'Chief Architect');
  assert.equal(mergedCfg.agents.find(a => a.id === 'codex').name, 'Code Judge');

  await eventually(() => sse.events.some(e => e.type === 'config' && e.data.agents.some(a => a.id === 'claude' && a.name === 'Chief Architect')));

  // Hot-reloaded @alias routes to immutable id='claude'
  await app.post(`rooms/${room.id}/messages`, { content: '@fox review this plan' });
  await eventually(async () => !(await app.get(`rooms/${room.id}`)).activeRound);
  assert.ok((await app.get(`rooms/${room.id}`)).messages.some(m => m.sender === 'claude'));

  // Restart server on same dataDir -> both profile overrides persist
  sse.close();
  await app.close();

  const cfg2 = await config({
    PORT: '0',
    MOCK_AGENTS: '1',
    DATA_DIR: app.dataDir,
    IGNORE_LOCAL_ROSTER: '1',
    ROSTER_JSON: JSON.stringify(roster)
  });
  const svc2 = createService(cfg2, { pingMs: 60_000 });
  await new Promise((resolve, reject) => {
    svc2.server.once('error', reject);
    svc2.server.listen(0, HOST, () => { svc2.server.off('error', reject); resolve(); });
  });
  await svc2.init();
  try {
    const port2 = svc2.server.address().port;
    const reloadedCfg = await fetch(`http://${HOST}:${port2}/api/config`).then(r => r.json());
    assert.equal(reloadedCfg.agents.find(a => a.id === 'claude').name, 'Chief Architect');
    assert.equal(reloadedCfg.agents.find(a => a.id === 'claude').avatar, '🦊');
    assert.equal(reloadedCfg.agents.find(a => a.id === 'codex').name, 'Code Judge');
  } finally {
    await svc2.close();
  }
});
