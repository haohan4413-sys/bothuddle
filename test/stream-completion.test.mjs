import test from 'node:test';
import assert from 'node:assert/strict';
import { createClaudeStreamParser, createCodexParser, executeCli } from '../src/adapters.mjs';
import { eventually, startTestServer } from './support.mjs';

const draft = '@peer check\n[decide:Draft | A / B]';

test('Claude stream requires successful result text, never a trailing draft or tool result', () => {
  for (const end of [
    { type: 'result', subtype: 'error_max_turns' },
    { type: 'result', stop_reason: 'max_tokens', result: draft },
    { type: 'result' },
    { type: 'tool_result', result: draft }
  ]) {
    const parser = createClaudeStreamParser(undefined, null, [], { requireResult: true });
    parser.feed(JSON.stringify({ type: 'stream_event', event: { delta: { type: 'text_delta', text: draft } } }));
    assert.throws(() => {
      parser.feed(JSON.stringify(end));
      parser.finish();
    }, /Claude/);
  }
});

test('Codex progress, incomplete items and previous answers cannot certify a later draft', () => {
  const item = { type: 'agent_message', text: draft };
  for (const frames of [
    [{ type: 'item.started', item: { ...item, phase: 'final_answer' } }],
    [{ type: 'item.completed', item }],
    [{ type: 'item.completed', item: { ...item, phase: 'final_answer' } }, { type: 'item.agent_message.delta', delta: draft }]
  ]) {
    const parser = createCodexParser();
    for (const frame of frames) parser.feed(JSON.stringify(frame));
    assert.throws(() => parser.finish(''), /Codex/);
  }
  const parser = createCodexParser();
  parser.feed(JSON.stringify({ type: 'item.completed', item }));
  parser.feed(JSON.stringify({ type: 'turn.completed' }));
  assert.equal(parser.finish('').content, draft);
  assert.equal(parser.finish('Final answer').content, 'Final answer');
});

test('Codex reclassifies unphased deltas as commentary without committing them or prefixing the answer', () => {
  const preview = [];
  const parser = createCodexParser(undefined, null, [], [], (_, full) => preview.push(full));
  const feed = event => parser.feed(JSON.stringify(event));
  const delta = text => feed({ type: 'item.agent_message.delta', delta: text });
  const commentary = { type: 'agent_message', phase: 'commentary', text: draft };
  delta(draft);
  feed({ type: 'item.completed', item: commentary });
  feed({ type: 'turn.completed' });
  assert.throws(() => parser.finish(''), /正文/);
  assert.equal(preview.at(-1), '');
  assert.equal(parser.finish('Answer from file').content, 'Answer from file');

  feed({ type: 'turn.started' });
  delta(draft);
  feed({ type: 'item.completed', item: { ...commentary, text: '' } });
  delta('Final ');
  delta('answer');
  feed({ type: 'turn.completed' });
  assert.equal(preview.at(-1), 'Final answer');
  assert.equal(parser.finish('').content, 'Final answer');
});

test('progress reclassification clears the live preview before exit and cannot trigger actions', async t => {
  const gate = Promise.withResolvers();
  let parser;
  const app = await startTestServer(t, {
    roster: { agents: ['author', 'peer'].map(id => ({ id, driver: 'mock' })) },
    runner: async (_cfg, _room, turn, _signal, { onDelta }) => {
      if (turn.agent === 'peer') return { content: 'Unexpected relay' };
      parser = createCodexParser(undefined, null, [], [], onDelta);
      await gate.promise;
      return parser.finish('');
    }
  });
  const path = 'rooms/' + (await app.create()).id;
  try {
    await app.post(path + '/messages', { content: '@author review' });
    parser.feed(JSON.stringify({ type: 'item.agent_message.delta', delta: draft }));
    assert.equal((await app.get(path)).streams[0].text, draft);
    parser.feed(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', phase: 'commentary', text: draft } }));
    assert.deepEqual((await app.get(path)).streams, []);
    parser.feed(JSON.stringify({ type: 'turn.completed' }));
  } finally {
    gate.resolve();
  }
  const room = await eventually(async () => {
    const state = await app.get(path);
    return !state.activeRound && state;
  });
  assert.deepEqual(room.decisions, []);
  assert.deepEqual(room.messages.map(m => [m.sender, m.kind]), [['owner', 'message'], ['author', 'error']]);
});

function sse(...frames) {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream({
    start(controller) {
      for (const frame of frames) {
        const data = typeof frame === 'string' ? frame : JSON.stringify({ choices: [frame] });
        controller.enqueue(encoder.encode('data: ' + data + '\n\n'));
      }
      controller.close();
    }
  }), { headers: { 'Content-Type': 'text/event-stream' } });
}

test('API tool calls and conflicting finish reasons cannot create decisions or relays', async t => {
  const responses = [
    sse({ delta: { content: draft }, finish_reason: 'tool_calls' }, '[DONE]'),
    sse({ delta: { content: draft }, finish_reason: 'length' }, { finish_reason: 'stop' }, '[DONE]'),
    Response.json({ choices: [{ message: { content: draft }, finish_reason: 'tool_calls' }] }),
    sse({ delta: { content: 'Complete' }, finish_reason: 'stop' }, '[DONE]', { delta: { content: draft } })
  ];
  const app = await startTestServer(t, {
    roster: { agents: [
      { id: 'api', name: 'Local', driver: 'openai-compat', model: 'demo', baseUrl: 'http://127.0.0.1:11434/v1' },
      { id: 'peer', name: 'Peer', driver: 'mock' }
    ] },
    runner: (cfg, room, turn, signal, options) => turn.agent === 'peer' ? { content: 'Unexpected relay' }
      : executeCli(cfg, room, turn, signal, null, { ...options, request: async () => responses.shift() })
  });
  const room = await app.create();
  const path = 'rooms/' + room.id;
  for (const expected of ['error', 'error', 'error', 'message']) {
    await app.post(path + '/messages', { content: '@api go' });
    const state = await eventually(async () => {
      const current = await app.get(path);
      return !current.activeRound && current;
    });
    assert.deepEqual(state.streams, []);
    assert.deepEqual(state.decisions, []);
    assert.equal(state.messages.at(-1).sender, 'api');
    assert.equal(state.messages.at(-1).kind, expected);
    if (expected === 'message') assert.equal(state.messages.at(-1).content, 'Complete');
  }
});
