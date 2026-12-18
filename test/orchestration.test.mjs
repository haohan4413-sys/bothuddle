import test from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, eventually } from './support.mjs';

const THREE_ROSTER = {
  owner: { name: 'Boss' },
  agents: [
    { id: 'alpha', name: 'Alpha', driver: 'codex-cli', canWrite: true, writableRoot: '/tmp/sandbox-test' },
    { id: 'beta', name: 'Beta', driver: 'claude-cli' },
    { id: 'gamma', name: 'Gamma', driver: 'bridge' }
  ]
};

test('sequential round, @ relay circuit breaker, and relay_extend decision card', async t => {
  const app = await startTestServer(t, {
    roster: THREE_ROSTER,
    runner: async (_cfg, _room, turn) => {
      if (turn.agent === 'alpha') return { content: 'Alpha checked. @beta please verify.' };
      if (turn.agent === 'beta') return { content: 'Beta found edge case. @alpha please double check.' };
      return { content: 'ok' };
    }
  });

  const room = await app.create('Relay Test', { maxRelays: 1 });
  await app.post(`rooms/${room.id}/messages`, { content: '@alpha start', mode: 'sequential' });

  // Alpha speaks (#2) -> relays 1/1 to beta (#3) -> beta tries to relay back to alpha -> capped! Decision created.
  const state = await eventually(async () => {
    const r = await app.get(`rooms/${room.id}`);
    return !r.activeRound && r.decisions.length === 1 ? r : null;
  });
  assert.deepEqual(state.messages.map(m => m.sender), ['owner', 'alpha', 'beta']);
  assert.equal(state.decisions[0].kind, 'relay_extend');
  assert.deepEqual(state.decisions[0].relay.targets, ['alpha']);

  // Approve 1 more hop -> alpha wakes up and replies (#5)
  await app.post(`rooms/${room.id}/decisions/${state.decisions[0].id}/resolve`, { optionId: 'once' });
  const after = await eventually(async () => {
    const r = await app.get(`rooms/${room.id}`);
    return !r.activeRound && r.messages.length >= 5 ? r : null;
  });
  assert.equal(after.messages.at(-1).sender, 'alpha');
});

test('threads, [to-main], interject mid-round, and zero-bubble ping reaction', async t => {
  const app = await startTestServer(t, {
    roster: THREE_ROSTER,
    runner: async (_cfg, _room, turn) => {
      if (turn.isPing) return { content: '[react:' + turn.targetSeq + ':👌]' };
      return { content: '[to-main]\nPinned conclusion from ' + turn.agent };
    }
  });

  const room = await app.create('Thread & Ping');
  await app.post(`rooms/${room.id}/messages`, { content: 'Root topic' });
  // Start a thread under #1 mentioning alpha
  await app.post(`rooms/${room.id}/messages`, { content: '@alpha dive in', threadSeq: 1 });
  const afterThread = await eventually(async () => {
    const r = await app.get(`rooms/${room.id}`);
    return !r.activeRound && r.messages.length === 3 ? r : null;
  });
  assert.equal(afterThread.messages[2].threadSeq, 1);
  assert.equal(afterThread.messages[2].meta.alsoToMain, true);

  // Zero-bubble ping to beta on #1
  await app.post(`rooms/${room.id}/messages/1/pings`, { target: 'beta', note: 'FYI' });
  const afterPing = await eventually(async () => {
    const r = await app.get(`rooms/${room.id}`);
    return r.reactions['1']?.['👌']?.includes('beta') ? r : null;
  });
  assert.equal(afterPing.messages.length, 3); // zero extra chat bubbles!

  // Start round waiting on bridge agent gamma, then interject mentioning beta
  await app.post(`rooms/${room.id}/messages`, { content: '@gamma hold the floor' });
  const interject = await app.post(`rooms/${room.id}/messages`, { content: '@beta quick side question', interject: true });
  assert.equal(interject.interjected, true);
  assert.deepEqual(interject.woken, ['beta']);
  await app.post(`rooms/${room.id}/stop`, {});
});

test('write-sandbox mode isolates concurrent write turns across rooms', async t => {
  let releaseFirst;
  const firstHold = new Promise(r => { releaseFirst = r; });
  const app = await startTestServer(t, {
    roster: THREE_ROSTER,
    runner: async (_cfg, room, turn) => {
      if (room.writeMode === 'write' && turn.agent === 'alpha') {
        await firstHold;
      }
      return { content: 'done' };
    }
  });

  const r1 = await app.create('Write A', { writeMode: 'write' });
  const r2 = await app.create('Write B', { writeMode: 'write' });
  await app.post(`rooms/${r1.id}/messages`, { content: '@alpha edit code' });
  // Second room cannot start alpha in writeMode while r1 holds alpha write turn
  await app.request(`rooms/${r2.id}/messages`, 'POST', { content: '@alpha edit concurrently' }, 409);
  releaseFirst();
  await eventually(async () => !(await app.get(`rooms/${r1.id}`)).activeRound);
  await app.post(`rooms/${r2.id}/messages`, { content: '@alpha edit now' });
  await eventually(async () => !(await app.get(`rooms/${r2.id}`)).activeRound);
});
