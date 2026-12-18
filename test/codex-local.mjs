// Optional smoke test: BOTHUDDLE_TEST_CODEX_BIN=/absolute/path/to/codex node --test test/codex-local.mjs
// Run the installed CLI against a loopback Responses fixture with an empty
// home, a separate workspace and no inherited credentials.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { isAbsolute, join } from 'node:path';
import test from 'node:test';
import { executeCli } from '../src/adapters.mjs';
import { ROOT } from '../src/config.mjs';
import { runProcess } from '../src/process.mjs';
import { eventually, openSse, startTestServer } from './support.mjs';

const bin = process.env.BOTHUDDLE_TEST_CODEX_BIN;
test('installed Codex must forward each delta to room SSE while the provider is paused',
  { skip: !bin, timeout: 25_000 }, t => exerciseTurns(t, false));
test('installed Codex resumes consecutive write turns through the process-group guard',
  { skip: !bin || process.platform === 'win32', timeout: 55_000 }, t => exerciseTurns(t, true));

async function exerciseTurns(t, write) {
  assert.ok(isAbsolute(bin));
  let upstream;
  const provider = createServer((req, res) => {
    req.resume();
    if (req.method !== 'POST' || req.url !== '/v1/responses') return res.writeHead(404).end();
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    upstream = res;
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  t.after(() => { provider.close(); provider.closeAllConnections(); });

  const workspace = await mkdtemp(join(ROOT, '.test-codex-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const agent = { id: 'local', driver: 'codex-cli', model: 'gpt-5', bin };
  if (write) Object.assign(agent, { canWrite: true, writableRoot: workspace });
  const app = await startTestServer(t, {
    mock: false, roster: { agents: [agent] },
    runner: (config, room, turn, signal, options) => executeCli(
      { ...config, workspaceRoot: workspace }, room, turn, signal,
      command => {
        assert.equal(command.writeRoot, write ? workspace : undefined);
        return runProcess({ ...command, env, lockBase: app.dataDir, timeout: write ? 45_000 : 15_000 });
      }, options
    )
  });
  const home = join(app.dataDir, 'home');
  const tmp = join(app.dataDir, 'tmp');
  for (const dir of [home, tmp]) await mkdir(dir);
  const env = {
    HOME: home, CODEX_HOME: home, TMPDIR: tmp, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home,
    // First-run background sync must not depend on external Git hosts.
    PATH: process.env.PATH, LANG: 'en_US.UTF-8', GIT_ALLOW_PROTOCOL: 'file'
  };
  await writeFile(join(home, 'config.toml'), `
model_provider = "fixture"
check_for_update_on_startup = false
[model_providers.fixture]
name = "Fixture"
base_url = "http://127.0.0.1:${provider.address().port}/v1"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
[analytics]
enabled = false
`);
  const path = 'rooms/' + (await app.create('Test', { writeMode: write ? 'write' : 'readonly' })).id;
  const key = write ? 'local:write' : 'local';
  const sse = openSse(app.baseUrl + '/api/' + path + '/events');
  await sse.ready;
  t.after(sse.close);
  let session;
  for (const n of [1, 2]) {
    upstream = null;
    const start = sse.events.length;
    await app.post(path + '/messages', { content: '@local test ' + n });
    const res = await eventually(() => upstream, { timeoutMs: write && n === 2 ? 37_000 : 7000 });
    const send = (type, data) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n');
    const response = { id: 'r_' + n, object: 'response', model: 'gpt-5', created_at: Math.floor(Date.now() / 1000) };
    const item = { id: 'msg_' + n, type: 'message', role: 'assistant', phase: 'final_answer' };
    const pos = { item_id: item.id, output_index: 0, content_index: 0 };
    send('response.created', { response: { ...response, status: 'in_progress', output: [] } });
    send('response.output_item.added', { output_index: 0, item: { ...item, status: 'in_progress', content: [] } });
    send('response.content_part.added', { ...pos, part: { type: 'output_text', text: '', annotations: [] } });
    let text = '';
    for (const delta of ['第一段', ' + second', ' + 最后']) {
      text += delta;
      send('response.output_text.delta', { ...pos, delta });
      await eventually(() => sse.events.slice(start).some(e => e.type === 'stream' && e.data.text === text));
      assert.equal((await app.get(path)).messages.at(-1).sender, 'owner');
    }
    const done = { ...item, status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
    send('response.output_text.done', { ...pos, text });
    send('response.output_item.done', { output_index: 0, item: done });
    send('response.completed', { response: { ...response, status: 'completed', output: [done] } });
    res.end();
    await eventually(async () => !(await app.get(path)).activeRound);
    const state = await app.get(path);
    assert.equal(state.messages.at(-1).content, text);
    assert.deepEqual(state.streams, []);
    assert.ok(state.agentSessions[key]);
    if (session) assert.equal(state.agentSessions[key], session);
    session = state.agentSessions[key];
  }
}
