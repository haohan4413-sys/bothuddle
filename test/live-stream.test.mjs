import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { join } from 'node:path';
import { runCli } from '../bin/bridge.mjs';
import { executeCli } from '../src/adapters.mjs';
import { ROOT } from '../src/config.mjs';
import { createRoster } from '../src/roster.mjs';
import { eventually, openSse, startTestServer } from './support.mjs';

const agent = { id: 'author', name: 'Author', driver: 'codex-cli', model: 'test-model' };
const ids = { threadId: 'thread-1', turnId: 'turn-1' };
const item = { id: 'answer', type: 'agentMessage', phase: 'final_answer' };
const draft = '@peer review this\n[decide:Preview | A / B]';

// Drive the real adapter one JSONL event at a time. The test controls when
// the upstream turn finishes independently of when its text is available.
function connect({ input, onLine, args, cwd, writeRoot }, overrides = {}) {
  assert.deepEqual(args, ['app-server', '--stdio']);
  const sent = [];
  let closed = false;
  input({ write: line => sent.push(JSON.parse(line)), end: () => { closed = true; } });
  const feed = message => onLine(JSON.stringify(message));
  const notify = (method, params) => feed({ method, params: { ...ids, ...params } });
  assert.equal(sent[0].method, 'initialize');
  feed({ id: 1, result: {} });
  assert.equal(sent[1].method, 'initialized');
  feed({ id: 2, result: {
    thread: { id: ids.threadId }, cwd,
    sandbox: { type: writeRoot ? 'workspaceWrite' : 'readOnly' }, ...overrides
  } });
  assert.equal(sent[3].method, 'turn/start');
  feed({ id: 3, result: { turn: { id: ids.turnId } } });
  return {
    sent, feed, notify, closed: () => closed,
    start: () => notify('item/started', { item }),
    delta: (delta, extra = {}) => notify('item/agentMessage/delta', { itemId: item.id, delta, ...extra }),
    finish: text => notify('item/completed', { item: { ...item, text } }),
    complete: status => notify('turn/completed', { turn: { id: ids.turnId, status } })
  };
}

test('Codex sends live text over room SSE before completion, including the last chunk before a pause', async t => {
  const gate = Promise.withResolvers();
  let rpc;
  const app = await startTestServer(t, {
    mock: false, roster: { agents: [agent, { id: 'peer', driver: 'mock' }] },
    runner: (cfg, room, turn, signal, options) => executeCli(cfg, room, turn, signal, async command => {
      rpc = connect(command);
      await gate.promise;
    }, options)
  });
  const path = 'rooms/' + (await app.create()).id;
  assert.equal((await app.get('config')).agents[0].codexTransport, 'app-server');
  await app.patch('roster/agents/author', { name: 'Review', codexTransport: 'exec' }, 400);
  const sse = openSse(app.baseUrl + '/api/' + path + '/events');
  t.after(sse.close);
  await sse.ready;
  const frames = () => sse.events.filter(e => e.type === 'stream').map(e => e.data.text);
  try {
    await app.post(path + '/messages', { content: '@author review this' });
    assert.equal(rpc.sent[2].method, 'thread/start');
    assert.equal(rpc.sent[3].params.sandboxPolicy.type, 'readOnly');
    const progress = { ...item, id: 'progress', phase: 'commentary' };
    rpc.notify('item/started', { item: progress });
    rpc.delta('not an answer', { itemId: 'progress' });
    rpc.notify('item/completed', { item: { ...progress, text: 'Progress' } });
    rpc.start();
    rpc.delta('wrong room', { threadId: 'elsewhere' });
    rpc.delta('old turn', { turnId: 'old' });
    rpc.delta('wrong item', { itemId: 'other' });
    rpc.notify('item/reasoning/textDelta', { delta: 'private' });
    rpc.delta('第一段');
    rpc.delta('x'.repeat(60));
    await eventually(() => frames().length >= 2);
    assert.deepEqual(frames(), ['第一段', '第一段' + 'x'.repeat(60)]);
    rpc.delta(draft);
    await eventually(() => frames().at(-1).endsWith(draft));
    const during = await app.get(path);
    assert.equal(during.activeRound.turns.length, 1);
    assert.equal(during.messages.length, 1);
    assert.deepEqual(during.decisions, []);
    assert.equal(rpc.closed(), false);
    rpc.finish('Complete');
    rpc.complete('completed');
    assert.equal(rpc.closed(), true);
  } finally { gate.resolve(); }
  await eventually(() => sse.events.some(e => e.type === 'stream-clear'));
  await eventually(async () => !(await app.get(path)).activeRound);
  const after = await app.get(path);
  assert.deepEqual(after.messages.map(m => m.content), ['@author review this', 'Complete']);
  assert.deepEqual(after.streams, []);
  assert.deepEqual(after.decisions, []);
  assert.equal(after.agentSessions.author, ids.threadId);
});

function invoke(execute, { write = false, modelSession, onDelta = () => {} } = {}) {
  const roster = createRoster({ agents: [{ ...agent, canWrite: true, writableRoot: ROOT }] });
  const turn = { agent: 'author', id: 'a', cutoffSeq: 1 };
  const room = {
    id: 'room', title: 'QA', effort: 'high', writeMode: write ? 'write' : 'readonly',
    agentSessions: modelSession ? { [write ? 'author:write' : 'author']: modelSession } : {}, lastSpokenSeq: {},
    messages: [{ seq: 1, sender: 'owner', content: 'Review', kind: 'message', attachments: [{ kind: 'image', path: '/test.png' }] }],
    activeRound: { mode: 'parallel', number: 1, turns: [turn], triggerSeq: 1 }
  };
  return executeCli({ roster, workspaceRoot: ROOT, protectedSessions: ['protected'] }, room, turn,
    new AbortController().signal, execute, { onDelta });
}

test('Codex resumes the same write session with the lock, images, sandbox and approval denials', async () => {
  const result = await invoke(async command => {
    assert.equal(command.writeRoot, ROOT);
    const rpc = connect(command);
    const [, , thread, turn] = rpc.sent;
    assert.equal(thread.method, 'thread/resume');
    assert.equal(thread.params.threadId, ids.threadId);
    assert.equal(thread.params.model, agent.model);
    assert.equal(thread.params.sandbox, 'workspace-write');
    assert.equal(turn.params.effort, 'high');
    assert.equal(turn.params.sandboxPolicy.type, 'workspaceWrite');
    assert.deepEqual(turn.params.sandboxPolicy.writableRoots, [ROOT, join(ROOT, '.git')]);
    assert.deepEqual(turn.params.input[1], { type: 'localImage', path: '/test.png' });
    rpc.feed({ id: 1, method: 'item/commandExecution/requestApproval' });
    assert.deepEqual(rpc.sent.at(-1), { id: 1, result: { decision: 'decline' } });
    rpc.start();
    rpc.finish('Final');
    rpc.complete('completed');
  }, { write: true, modelSession: ids.threadId });
  assert.deepEqual(result, { sessionId: ids.threadId, content: 'Final' });
});

test('Codex rejects unverified sessions and incomplete turns without replaying the request', async () => {
  for (const status of ['failed', 'interrupted', 'disconnected', 'no-final-item']) {
    let attempts = 0;
    await assert.rejects(invoke(async command => {
      attempts++;
      const rpc = connect(command);
      rpc.start();
      rpc.delta(draft);
      if (status !== 'no-final-item') rpc.finish(draft);
      if (status !== 'disconnected') rpc.complete(status === 'no-final-item' ? 'completed' : status);
    }), /未正常完成|中断/);
    assert.equal(attempts, 1);
  }
  await assert.rejects(invoke(c => connect(c, { sandbox: { type: 'dangerFullAccess' } })), /沙箱/);
  await assert.rejects(invoke(c => connect(c, { thread: { id: 'protected' } })), /受保护/);
  await assert.rejects(invoke(c => connect(c), { modelSession: 'different' }), /不一致/);
});

test('Bridge stream and reply both forward UTF-8 chunks before EOF, only reply commits', async t => {
  const app = await startTestServer(t, { roster: { agents: [{ id: 'desk', driver: 'bridge' }] } });
  const room = await app.create();
  const path = 'rooms/' + room.id;
  await app.post(path + '/messages', { content: '@desk check' });
  const { task } = await app.get('bridge/desk/wait?timeout=0');
  for (const command of ['stream', 'reply']) {
    const stdin = new PassThrough();
    const pending = runCli(['desk', command, room.id, task.turnId], { env: { PORT: String(app.port) }, stdin });
    try {
      const bytes = Buffer.from(command + '中文');
      stdin.write(bytes.subarray(0, command.length + 1));
      await eventually(async () => (await app.get(path)).streams[0]?.text === command);
      stdin.write(bytes.subarray(command.length + 1));
      await eventually(async () => (await app.get(path)).streams[0]?.text === command + '中文');
      assert.equal((await app.get(path)).messages.length, 1);
    } finally {
      stdin.end();
      await pending;
    }
  }
  const result = await app.get(path);
  assert.deepEqual(result.messages.map(m => m.content), ['@desk check', 'reply中文']);
  assert.deepEqual(result.streams, []);
});
