import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRound, isBlindTurn } from '../src/round.mjs';
import { startTestServer } from './support.mjs';

// Explicit claims let tests pause at a phase boundary without timers or live models.
async function setup(t) {
  const app = await startTestServer(t, {
    roster: {
      owner: { name: 'Boss' },
      agents: ['alpha', 'beta', 'host'].map(id => ({ id, name: id, driver: 'bridge' }))
    }
  });
  const { id: roomId } = await app.create();
  const path = 'rooms/' + roomId;
  const send = body => app.post(path + '/messages', body);
  const bridge = (id, action, body, status) => app.post('bridge/' + id + '/' + action, { roomId, ...body }, status);
  async function claim(id) {
    const result = await app.get('bridge/' + id + '/wait?timeout=0');
    assert.equal(result.status, 'task');
    return result.task;
  }
  return { ...app, path, send, bridge, claim };
}

test('solo default turns keep room history, same-room presence and timely Bridge reminders', async t => {
  const { send, bridge, claim, post, path } = await setup(t);
  await send({ content: 'Earlier context' });
  await send({ content: '@alpha review this' });
  await bridge('beta', 'status', { text: 'Reading the design' });
  const task = await claim('alpha');
  assert.match(task.historyPath, /\.jsonl$/);
  assert.match(task.prompt, /Reading the design/);
  await post(path + '/messages/1/pings', { target: 'alpha' });
  assert.equal((await claim('alpha')).kind, 'ping');
});

test('blindness depends on the initial invitation, regardless of completion order or later relays', () => {
  for (const dispatchedBy of [undefined, 'host']) {
    for (const mode of ['parallel', 'huddle']) {
      const roundFor = order => buildRound({ roundCount: 0 }, { mode, order, triggerSeq: 1, dispatchedBy });
      const solo = roundFor(['alpha']);
      const relay = { agent: 'beta', relayedBy: 'alpha', fromSeq: 2 };
      solo.turns.push(relay);
      assert.equal(isBlindTurn(solo, solo.turns[0]), false);
      assert.equal(isBlindTurn(solo, relay), false);
      const pair = roundFor(['alpha', 'beta']);
      pair.turns[0].status = 'done';
      assert.equal(isBlindTurn(pair, pair.turns[1]), true);
    }
  }
});

for (const mode of ['parallel', 'huddle']) {
  test(mode + ' dispatch freezes reactions, decisions and history for late claims', async t => {
    const { path, send, bridge, claim, post } = await setup(t);
    await send({ content: 'Before the round' });
    await post(path + '/messages/1/reactions', { emoji: '👌' });
    await post(path + '/decisions', { title: 'Earlier question' }, 201);
    await bridge('host', 'dispatch', {
      targets: ['alpha', 'beta'], content: 'Compare', mode, noThread: true
    });
    const first = await claim('alpha');
    await bridge('alpha', 'reply', { turnId: first.turnId, react: '👍' });
    await post(path + '/decisions', { title: 'Later question' }, 201);
    const late = await claim('beta');
    assert.equal(late.historyPath, undefined);
    assert.match(late.prompt, /Earlier question/);
    assert.match(late.prompt, /"👌":\["owner"\]/);
    assert.doesNotMatch(late.prompt, /Later question|👍/);
    if (mode === 'huddle') {
      await bridge('beta', 'reply', { turnId: late.turnId, content: 'My proposal' });
      const critique = await claim('beta');
      assert.equal(critique.phaseKind, 'critique');
      assert.match(critique.prompt, /Later question/);
      assert.match(critique.prompt, /"👍":\["alpha"\]/);
    }
  });
}

test('queue edits recompute thread sync from text and preserve explicit pins and recipients', async t => {
  const { send, path, patch, get, bridge, claim } = await setup(t);
  await send({ content: '@host hold' });
  const host = await claim('host');
  const edit = async (input, content) => {
    const { queueItem } = await send({ threadSeq: 1, queue: true, ...input });
    const saved = await patch(path + '/queue/' + queueItem.id, { content });
    return saved.queueItem;
  };
  const removed = await edit({ content: '[to-main]\nShare this' }, 'Thread only');
  const added = await edit({ content: 'Draft' }, '[to-main]\nSummary');
  const pinned = await edit({ content: '@alpha initial', targets: ['host'], alsoToMain: true }, '@beta updated');
  await patch(path + '/queue/' + pinned.id, { content: 'Stale edit', expectedContent: '@alpha initial' }, 409);
  assert.equal(Boolean(removed.alsoToMain), false);
  assert.equal(added.alsoToMain, true);
  assert.equal(pinned.alsoToMain, true);
  assert.deepEqual(pinned.order, ['beta', 'host']);
  await bridge('host', 'reply', { turnId: host.turnId, content: 'Done' });
  const room = await get(path);
  assert.deepEqual(room.messages.filter(m => m.meta.fromQueue).map(m => Boolean(m.meta.alsoToMain)), [false, true, true]);
  assert.deepEqual(room.activeRound.turns.map(turn => turn.agent), ['beta', 'host']);
});

test('critique follows the original participants in reverse order, never a fallback to all agents', async t => {
  const { send, claim, bridge, path, post } = await setup(t);
  const start = await send({ content: '@alpha @beta review' });
  for (const agent of ['beta', 'alpha']) {
    const { turnId } = await claim(agent);
    await bridge(agent, 'reply', { turnId, content: agent + ' proposal' });
  }
  const next = (sourceRoundId, status) => post(path + '/next-round', {
    mode: 'sequential', phaseKind: 'critique', synthesizeLast: true, sourceRoundId
  }, status);
  await next('stale', 409);
  const review = await next(start.activeRound.id, 200);
  assert.deepEqual(review.activeRound.phases.map(p => p.order), [['beta'], ['alpha']]);
  await post(path + '/stop', { roundId: review.activeRound.id });
  const solo = await send({ content: '@alpha follow up' });
  const { turnId } = await claim('alpha');
  await bridge('alpha', 'reply', { turnId, content: 'Reply' });
  await next(solo.activeRound.id, 409);
});

test('a pending blind proposal defers reminders that reveal a peer answer until the proposal is in', async t => {
  const { path, send, bridge, claim, post, get } = await setup(t);
  await send({ content: '@alpha @beta review', mode: 'parallel' });
  const alpha = await claim('alpha');
  const beta = await claim('beta');
  await bridge('alpha', 'reply', { turnId: alpha.turnId, content: 'Independent answer' });
  await post(path + '/messages/2/pings', { target: 'beta' });
  assert.equal((await get('bridge/beta/wait?timeout=0')).status, 'idle');
  await bridge('beta', 'reply', { turnId: beta.turnId, content: 'My answer' });
  assert.equal((await claim('beta')).kind, 'ping');
});

test('Bridge decision actions honor proposal phase and card ownership just like reply directives', async t => {
  const { send, path, bridge, claim, post, get } = await setup(t);
  const { decision } = await bridge('alpha', 'decide', { title: 'Keep open' }, 201);
  const withdraw = { action: 'withdraw', decisionId: decision.id };
  await send({ content: '@alpha @beta review', mode: 'huddle' });
  const first = await claim('alpha');
  await bridge('alpha', 'decide', { title: 'Too soon' }, 409);
  await bridge('alpha', 'decide', withdraw, 409);
  await bridge('alpha', 'reply', { turnId: first.turnId, content: 'A' });
  const second = await claim('beta');
  await bridge('beta', 'reply', { turnId: second.turnId, content: 'B' });
  const critique = await claim('beta');
  await bridge('beta', 'decide', withdraw, 403);
  await bridge('beta', 'reply', { turnId: critique.turnId, content: '[withdraw-decision:' + decision.id + ']' });
  assert.equal((await get(path)).decisions[0].status, 'open');
  await post(path + '/decisions/' + decision.id + '/withdraw', {});
});

test('thread proposal guards follow the resolved decision scope, leaving other discussions usable', async t => {
  const { send, bridge, claim, path, post } = await setup(t);
  await send({ content: 'Topic A' });
  await send({ content: 'Topic B' });
  const topicA = await bridge('host', 'decide', { threadSeq: 1, title: 'Open before proposals' }, 201);
  await send({ content: '@alpha @beta review', mode: 'huddle', threadSeq: 1 });
  const withdraw = id => ({ action: 'withdraw', decisionId: id });
  const main = await bridge('host', 'decide', { title: 'Main room decision' }, 201);
  assert.equal(main.decision.threadSeq, undefined);
  await bridge('host', 'decide', withdraw(main.decision.id));
  const topicB = await bridge('host', 'decide', { title: 'Separate decision', threadSeq: 2 }, 201);
  await bridge('host', 'decide', withdraw(topicB.decision.id));
  await bridge('host', 'decide', { title: 'Explicit', threadSeq: 1 }, 409);
  await bridge('host', 'decide', { title: 'Inferred from source', sourceSeq: 3 }, 409);
  await bridge('host', 'decide', { ...withdraw(topicA.decision.id), threadSeq: 2 }, 409);
  await bridge('alpha', 'decide', { title: 'Queued participant' }, 409);
  await claim('alpha');
  await bridge('alpha', 'decide', { title: 'Active participant' }, 409);
  await post(path + '/decisions/' + topicA.decision.id + '/withdraw', {});
});

test('early synthesis preserves constraints once and rejects late Bridge drafts and replies', async t => {
  const { send, path, post, get, bridge, claim } = await setup(t);
  const { activeRound } = await send({ content: '@alpha @beta compare', mode: 'huddle' });
  const tag = { roundId: activeRound.id, phaseIndex: 0 };
  const { turnId } = await claim('beta');
  await bridge('beta', 'stream', { turnId, text: 'Draft' });
  await bridge('beta', 'stream', { turnId, delta: 13 }, 400);
  await post(path + '/constraints', { ...tag, content: 'Preserve compatibility' }, 201);
  await post(path + '/synthesize', tag);
  await bridge('beta', 'stream', { turnId, delta: 'late' }, 409);
  await bridge('beta', 'reply', { turnId, content: 'late' }, 409);
  const synthesis = await claim('alpha');
  assert.equal(synthesis.phaseKind, 'synthesize');
  assert.doesNotMatch(synthesis.prompt, /--react|Draft/);
  assert.match(synthesis.prompt, /Preserve compatibility/);
  await bridge('alpha', 'reply', { turnId: synthesis.turnId, content: 'Concluded' });
  const room = await get(path);
  assert.deepEqual(room.streams, []);
  assert.equal(room.activeRound, null);
  assert.equal(room.messages.filter(m => m.meta.phaseConstraint).length, 1);
});
