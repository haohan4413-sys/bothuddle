import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { startTestServer, eventually } from './support.mjs';

const TWO_AGENT_ROSTER = {
  owner: { name: 'Boss' },
  agents: [
    { id: 'alpha', name: 'Alpha', driver: 'mock' },
    { id: 'beta', name: 'Beta', driver: 'bridge' }
  ]
};

test('archive & unarchive room: blocks active rounds, blocks posting while archived, and restores cleanly', async t => {
  const app = await startTestServer(t, { roster: TWO_AGENT_ROSTER });
  const room = await app.create('Sprint Review');
  await app.post(`rooms/${room.id}/messages`, { content: 'Initial note' });

  // Archive idle room
  const archived = await app.patch(`rooms/${room.id}`, { archived: true });
  assert.equal(archived.archived, true);
  assert.ok(archived.archivedAt);

  // Posting to an archived room returns 409
  await app.request(`rooms/${room.id}/messages`, 'POST', { content: 'Blocked' }, 409);

  // Room list exposes archived flag
  const { rooms } = await app.get('rooms');
  assert.equal(rooms[0].archived, true);

  // Unarchive restores posting
  const restored = await app.patch(`rooms/${room.id}`, { archived: false });
  assert.equal(restored.archived, false);
  assert.equal(restored.archivedAt, null);
  await app.post(`rooms/${room.id}/messages`, { content: 'Back in business' });

  // Cannot archive while a round is active (beta is bridge, so it stays queued)
  await app.post(`rooms/${room.id}/messages`, { content: '@beta please review' });
  await app.request(`rooms/${room.id}`, 'PATCH', { archived: true }, 409);
  await app.post(`rooms/${room.id}/stop`, {});
  await app.patch(`rooms/${room.id}`, { archived: true });
});

test('fork room (full & partial #seq): isolates attachments, resets CLI sessions, filters reactions/decisions', async t => {
  const seenSessions = [];
  const app = await startTestServer(t, {
    roster: TWO_AGENT_ROSTER,
    runner: async (_cfg, room, turn) => {
      seenSessions.push({ roomId: room.id, prev: room.agentSessions[turn.agent] ?? null });
      return { sessionId: 'sess-' + room.id.slice(0, 8), content: 'Alpha reply #' + turn.cutoffSeq };
    }
  });

  const src = await app.create('Architecture');
  // Upload a tiny PNG attachment
  const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);
  const uploadRes = await fetch(app.baseUrl + '/api/rooms/' + src.id + '/attachments', {
    method: 'POST',
    headers: { 'Content-Type': 'image/png', 'X-File-Name': 'diagram.png' },
    body: pngBytes
  });
  assert.equal(uploadRes.status, 201);
  const att = await uploadRes.json();

  // #1 owner message with attachment & mention alpha -> #2 alpha reply
  await app.post(`rooms/${src.id}/messages`, { content: '@alpha see diagram', attachmentIds: [att.id] });
  await eventually(async () => (await app.get(`rooms/${src.id}`)).messages.length === 2);

  // Add reaction on #1 and decision referencing #2
  await app.post(`rooms/${src.id}/messages/1/reactions`, { emoji: '👍' });
  await app.post(`rooms/${src.id}/decisions`, { title: 'Decision at #2', sourceSeq: 2 }, 201);

  // #3 later message + decision referencing #3
  await app.post(`rooms/${src.id}/messages`, { content: 'Later tangent' });
  await app.post(`rooms/${src.id}/decisions`, { title: 'Decision at #3', sourceSeq: 3 }, 201);

  // Partial fork up to #2
  const forked = await app.post(`rooms/${src.id}/fork`, { upToSeq: 2, title: 'Branch B' }, 201);
  assert.equal(forked.title, 'Branch B');
  assert.equal(forked.messages.length, 2);
  assert.equal(forked.forkedFrom.roomId, src.id);
  assert.equal(forked.forkedFrom.upToSeq, 2);
  assert.deepEqual(forked.agentSessions, {});
  assert.equal(forked.lastSpokenSeq.alpha, 0);
  assert.deepEqual(forked.reactions['1']['👍'], ['owner']);
  assert.equal(forked.decisions.length, 1);
  assert.equal(forked.decisions[0].title, 'Decision at #2');

  // Cloned attachment has a brand new ID & URL under forked room
  const clonedAtt = forked.messages[0].attachments[0];
  assert.notEqual(clonedAtt.id, att.id);
  assert.ok(clonedAtt.url.includes(forked.id));

  // Delete the ORIGINAL room -> forked room's attachment must still be downloadable!
  await app.del(`rooms/${src.id}`);
  const imgRes = await fetch(app.baseUrl + clonedAtt.url);
  assert.equal(imgRes.status, 200);
  assert.deepEqual(Buffer.from(await imgRes.arrayBuffer()), pngBytes);

  // Speaking in forked room starts a fresh session (prev === null)
  await app.post(`rooms/${forked.id}/messages`, { content: '@alpha explore branch B' });
  await eventually(async () => (await app.get(`rooms/${forked.id}`)).messages.length === 4);
  assert.equal(seenSessions.at(-1).roomId, forked.id);
  assert.equal(seenSessions.at(-1).prev, null);
});

test('delete room blocks active rounds (409), cleans disk files & attachments, and notifies SSE', async t => {
  const app = await startTestServer(t, { roster: TWO_AGENT_ROSTER });
  const room = await app.create('Disposable');

  // Upload attachment so we verify disk cleanup
  const uploadRes = await fetch(app.baseUrl + '/api/rooms/' + room.id + '/attachments', {
    method: 'POST',
    headers: { 'Content-Type': 'image/png', 'X-File-Name': 'temp.png' },
    body: Buffer.from([137, 80, 78, 71])
  });
  assert.equal(uploadRes.status, 201);

  // Active round blocks deletion
  await app.post(`rooms/${room.id}/messages`, { content: '@beta waiting' });
  await app.request(`rooms/${room.id}`, 'DELETE', undefined, 409);
  await app.post(`rooms/${room.id}/stop`, {});

  // Connect SSE listener and watch for deleted event
  const ac = new AbortController();
  const sseRes = await fetch(app.baseUrl + `/api/rooms/${room.id}/events`, { signal: ac.signal });
  const reader = sseRes.body.getReader();
  const firstChunk = await reader.read();
  assert.match(Buffer.from(firstChunk.value).toString(), /event: snapshot/);

  await app.del(`rooms/${room.id}`);
  const nextChunk = await reader.read();
  assert.match(Buffer.from(nextChunk.value).toString(), /event: deleted/);
  ac.abort();

  await app.request(`rooms/${room.id}`, 'GET', undefined, 404);
  assert.equal((await app.get('rooms')).rooms.length, 0);

  // Attachment directory should now be empty
  const left = await readdir(join(app.dataDir, 'attachments'));
  assert.equal(left.length, 0);
});
