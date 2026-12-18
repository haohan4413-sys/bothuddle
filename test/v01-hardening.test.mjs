import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { config, ROOT } from '../src/config.mjs';
import { createRoster } from '../src/roster.mjs';
import { startTestServer, eventually } from './support.mjs';
import { scanDirectory } from '../scripts/check-leak.mjs';

const execFileAsync = promisify(execFile);

test('P0-1: zero-key demo seeds showcase room, uses zero bridge hangs, and runs coherent English @ relay + decision card', async t => {
  const app = await startTestServer(t, { mock: true, demoSeed: true, mockDelay: 5 });

  // 1. All 3 default demo agents are mock (zero bridge hang!)
  const cfg = await app.get('config');
  assert.equal(cfg.appName, 'BotHuddle');
  assert.equal(cfg.agents.length, 3);
  assert.ok(cfg.agents.every(a => a.driver === 'mock' && a.desk === false));

  // 2. Showcase room is preloaded with thread, reactions, and 1 open decision card
  const { rooms } = await app.get('rooms');
  assert.equal(rooms.length, 1);
  const seeded = await app.get(`rooms/${rooms[0].id}`);
  assert.equal(seeded.messages.length, 6);
  assert.equal(seeded.decisions.filter(d => d.status === 'open').length, 1);
  assert.match(seeded.messages[3].content, /Fix P0s first, then launch/);

  // 3. Send a brand new English @all message -> English replies + 1 live @ relay + 1 English decision card + clean round finish
  const fresh = await app.create('Live Demo Check');
  await app.post(`rooms/${fresh.id}/messages`, { content: '@all Should we split caching into Redis?', mode: 'parallel' });

  const done = await eventually(async () => {
    const r = await app.get(`rooms/${fresh.id}`);
    return !r.activeRound && r.messages.length >= 5 ? r : null;
  });
  assert.equal(done.activeRound, null);
  const relayed = done.messages.find(m => m.meta?.relayedBy === 'claude');
  assert.ok(relayed, 'expected live @ relay from claude');
  assert.equal(/[\p{Script=Han}]/u.test(relayed.content), false, 'English prompt should produce coherent English demo reply');
  const openDec = done.decisions.find(d => d.status === 'open');
  assert.ok(openDec, 'expected auto-generated clickable decision card');
  assert.equal(/[\p{Script=Han}]/u.test(openDec.title), false, 'English prompt should produce English decision title');
});

test('P1-1 & P1-2: zero-CLI fallback isolates data/demo from real data/, and single-CLI startup never injects unattached bridge', async () => {
  // Zero CLIs in PATH -> fallbackDemo uses data/demo (never pollutes data/)
  const origPath = process.env.PATH;
  process.env.PATH = '';
  try {
    const fallbackCfg = await config({ IGNORE_LOCAL_ROSTER: '1' });
    assert.equal(fallbackCfg.fallbackDemo, true);
    assert.equal(fallbackCfg.mock, true);
    assert.equal(fallbackCfg.demoSeed, true);
    assert.equal(fallbackCfg.dataDir, join(ROOT, 'data', 'demo'));
    assert.ok(fallbackCfg.roster.agents.every(a => a.driver === 'mock'));

    // Single CLI installed (via explicit CLAUDE_BIN) -> uses real data/ and 1 member (NO unattached bridge!)
    const singleCliCfg = await config({ IGNORE_LOCAL_ROSTER: '1', CLAUDE_BIN: process.execPath });
    assert.equal(singleCliCfg.fallbackDemo, false);
    assert.equal(singleCliCfg.mock, false);
    assert.equal(singleCliCfg.dataDir, join(ROOT, 'data'));
    assert.deepEqual(singleCliCfg.detectedTools, ['claude']);
    assert.deepEqual(singleCliCfg.roster.agentIds, ['claude']);
    assert.deepEqual(singleCliCfg.desk, []);
  } finally {
    process.env.PATH = origPath;
  }
});

test('P0-2: canWrite enforces strict boolean type, rejects unverified drivers, and allows only codex-cli', () => {
  // String "false" must NOT coerce to truthy
  assert.throws(
    () => createRoster({
      agents: [{ id: 'strbool', name: 'Bad', driver: 'codex-cli', canWrite: 'false', writableRoot: '/tmp/sb' }]
    }),
    /must be a boolean/
  );
  for (const driver of ['claude-cli', 'gemini-cli', 'custom-cli', 'openai-compat', 'bridge', 'mock']) {
    assert.throws(
      () => createRoster({
        agents: [{ id: 'bad', name: 'Bad', driver, canWrite: true, writableRoot: '/tmp/sb' }]
      }),
      /only supported on verified sandboxed drivers: codex-cli/
    );
  }
  const ok = createRoster({
    agents: [
      { id: 'c', name: 'Claude', driver: 'claude-cli' },
      { id: 'x', name: 'Codex', driver: 'codex-cli', canWrite: true, writableRoot: '/tmp/sb' },
      { id: 'g', name: 'Gemini', driver: 'gemini-cli' }
    ]
  });
  assert.deepEqual(ok.writeAgents, ['x']);
  assert.equal(ok.get('c').sandboxLevel, 'cli-plan-readonly');
  assert.equal(ok.get('x').sandboxLevel, 'os-sandbox');
  assert.equal(ok.get('g').sandboxLevel, 'prompt-only');
});

test('P0-3: leak scanner never echoes matched secret values or custom denylist terms, and package.json defines strict files allowlist', async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'bothuddle-leak-test-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const fakeKey = 'sk' + '-' + 'syntheticSecretToken' + '9999888877776666';
  const customWord = 'ultraPrivateCodewordXYZ';
  await writeFile(join(scratch, 'sample.mjs'), `const a = "${fakeKey}";\nconst b = "${customWord}";\n`);

  let errOutput = '';
  let exitCode = 0;
  try {
    await execFileAsync(process.execPath, [join(ROOT, 'scripts', 'check-leak.mjs'), scratch], {
      env: { ...process.env, LEAK_EXTRA_PATTERNS: customWord }
    });
  } catch (err) {
    exitCode = err.code ?? 1;
    errOutput = String(err.stdout ?? '') + String(err.stderr ?? '');
  }
  assert.notEqual(exitCode, 0);
  assert.match(errOutput, /sample\.mjs:1 \[api-key \/ api-key-llm\]/);
  assert.match(errOutput, /sample\.mjs:2 \[custom-denylist \/ custom-denylist-1\]/);
  assert.equal(errOutput.includes(fakeKey), false, 'scanner must NOT echo matched API key');
  assert.equal(errOutput.includes(customWord), false, 'scanner must NOT echo custom denylist keyword');

  const pkg = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'bothuddle');
  assert.ok(Array.isArray(pkg.files) && pkg.files.includes('src/') && pkg.files.includes('public/') && pkg.files.includes('bin/'));
  assert.equal(pkg.files.includes('data/'), false);
  assert.equal(pkg.files.includes('roster.json'), false);
  assert.equal(pkg.files.includes('roster.local.json'), false);
});

test('local rosters stay private, force-added rosters fail checks and the example stays scanned', async t => {
  const cwd = await mkdtemp(join(ROOT, '.test-roster-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileAsync('git', args, { cwd, env: { PATH: process.env.PATH } });
  await git('init', '-q');
  await writeFile(join(cwd, '.gitignore'), await readFile(join(ROOT, '.gitignore')));
  const privateFiles = ['roster.json', 'roster.local.json'];
  const extraEnv = 'syntheticLocalConfig';
  for (const file of privateFiles) await writeFile(join(cwd, file), extraEnv);
  assert.deepEqual((await git('check-ignore', ...privateFiles)).stdout.trim().split('\n'), privateFiles);
  assert.deepEqual((await scanDirectory(cwd, { extraEnv })).findings, []);
  await writeFile(join(cwd, 'roster.example.json'), extraEnv);
  await git('add', '--', 'roster.example.json');
  await git('add', '-f', '--', ...privateFiles);
  const { findings } = await scanDirectory(cwd, { extraEnv });
  assert.deepEqual(findings.filter(f => f.ruleId === 'tracked-roster').map(f => f.file), privateFiles);
  assert.deepEqual(findings.filter(f => f.category === 'custom-denylist').map(f => f.file), ['roster.example.json']);
  assert.ok(!JSON.stringify(findings).includes(extraEnv));
});
