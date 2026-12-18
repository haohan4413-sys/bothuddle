import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { ROOT } from '../src/config.mjs';
import { createRoster } from '../src/roster.mjs';
import { executeCli, parseClaude, parseCodex, parseGemini } from '../src/adapters.mjs';
import { runCli } from '../bin/bridge.mjs';
import { startTestServer, eventually } from './support.mjs';

const execFileAsync = promisify(execFile);

test('unified bridge CLI handles watch, reply, hold, say, dispatch --queue, react, decide, status', async t => {
  const app = await startTestServer(t, {
    roster: {
      owner: { name: 'Boss' },
      agents: [
        { id: 'desk1', name: 'Desk One', driver: 'bridge' },
        { id: 'worker', name: 'Worker', driver: 'mock' }
      ]
    }
  });
  const env = { PORT: String(app.port) };
  const room = await app.create('Bridge Flow');

  // Status update + log
  const stOut = await runCli(['desk1', 'status', 'log', 'Inspecting files'], { env });
  assert.match(stOut, /已记录短日志/);

  // Owner mentions desk1 -> desk1 watches with --once
  await app.post(`rooms/${room.id}/messages`, { content: '@desk1 check this' });
  const waitRes = await fetch(app.baseUrl + '/api/bridge/desk1/wait?timeout=1').then(r => r.json());
  assert.equal(waitRes.status, 'task');
  const turnId = waitRes.task.turnId;

  // Hold lease
  const holdOut = await runCli(['desk1', 'reply', room.id, turnId, '--hold', '15m'], { env });
  assert.match(holdOut, /已续租/);

  // Reply via stdin with --done
  const replyOut = await runCli(['desk1', 'reply', room.id, turnId, '--done'], {
    env,
    stdin: Readable.from(['All checks passed!'])
  });
  assert.match(replyOut, /回复已保存/);

  // Dispatch to worker
  const dispOut = await runCli(['desk1', 'dispatch', room.id, 'worker', '--no-thread'], {
    env,
    stdin: Readable.from(['Please summarize'])
  });
  assert.match(dispOut, /正式派活给 worker/);
  await eventually(async () => !(await app.get(`rooms/${room.id}`)).activeRound);

  // Decide add + withdraw
  const decOut = await runCli(['desk1', 'decide', 'add', room.id, '--title', 'Launch?', '--options', 'Yes|No'], { env });
  const decId = decOut.match(/id:\s*([0-9a-f-]+)/i)[1];
  const wdOut = await runCli(['desk1', 'decide', 'withdraw', room.id, decId, 'No longer needed'], { env });
  assert.match(wdOut, /已撤回/);

  // Say proactively
  const sayOut = await runCli(['desk1', 'say', room.id, '--done', 'owner'], {
    env,
    stdin: Readable.from(['Proactive update'])
  });
  assert.match(sayOut, /完活/);
});

test('pluggable adapters execute claude-cli, codex-cli, gemini-cli, openai-compat, custom-cli and enforce protectedSessions', async () => {
  const roster = createRoster({
    owner: { name: 'Boss' },
    agents: [
      { id: 'c', name: 'Claude', driver: 'claude-cli', model: 'sonnet', protectedSessions: ['aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'] },
      { id: 'x', name: 'Codex', driver: 'codex-cli', model: 'codex-1' },
      { id: 'g', name: 'Gemini', driver: 'gemini-cli', model: 'gemini-2.5-pro' },
      { id: 'o', name: 'Ollama', driver: 'openai-compat', baseUrl: 'http://127.0.0.1:11434/v1', model: 'llama3' },
      { id: 'k', name: 'Custom', driver: 'custom-cli', bin: '/usr/bin/echo-bot', args: ['--fast'] }
    ]
  });
  const room = {
    id: 'r1', title: 'Test', effort: 'high', maxRelays: 0, writeMode: 'readonly',
    agentSessions: {}, lastSpokenSeq: {}, messages: [{ seq: 1, sender: 'owner', kind: 'message', content: 'Hi' }],
    activeRound: { id: 'rd1', number: 1, mode: 'parallel', triggerSeq: 1, turns: [{ id: 't1', agent: 'c' }] }
  };
  const cfg = { roster, workspaceRoot: ROOT, dataDir: ROOT, defaultTimeout: 5000, codexTimeout: 5000 };
  const ac = new AbortController();

  // Protected session rejection
  assert.throws(
    () => parseClaude(JSON.stringify({ result: 'hi', session_id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' }), undefined, ['aaaaaaaabbbbccccddddeeeeeeeeeeee']),
    /受保护/
  );

  // claude-cli
  const claudeOut = await executeCli(cfg, room, { id: 't1', agent: 'c', cutoffSeq: 1 }, ac.signal, async ({ args }) => {
    assert.ok(args.includes('--model'));
    assert.ok(args.includes('sonnet'));
    return JSON.stringify({ result: 'Claude says hi', session_id: 'sess-123' });
  });
  assert.deepEqual(claudeOut, { sessionId: 'sess-123', content: 'Claude says hi' });

  // gemini-cli
  const gemOut = await executeCli(cfg, room, { id: 't2', agent: 'g', cutoffSeq: 1 }, ac.signal, async ({ args }) => {
    assert.deepEqual(args, ['-m', 'gemini-2.5-pro']);
    return JSON.stringify({ response: 'Gemini says hi' });
  });
  assert.equal(gemOut.content, 'Gemini says hi');

  // custom-cli
  const custOut = await executeCli(cfg, room, { id: 't3', agent: 'k', cutoffSeq: 1 }, ac.signal, async ({ bin, args }) => {
    assert.equal(bin, '/usr/bin/echo-bot');
    assert.deepEqual(args, ['--fast']);
    return 'Custom bot reply\n';
  });
  assert.equal(custOut.content, 'Custom bot reply');

  // openai-compat
  const apiOut = await executeCli(cfg, room, { id: 't4', agent: 'o', cutoffSeq: 1 }, ac.signal, null, {
    request: async (url, init) => {
      assert.equal(url, 'http://127.0.0.1:11434/v1/chat/completions');
      const body = JSON.parse(init.body);
      assert.equal(body.model, 'llama3');
      return new Response(JSON.stringify({ choices: [{ message: { content: 'Llama says hello' } }] }), { status: 200 });
    }
  });
  assert.equal(apiOut.content, 'Llama says hello');

  // codex parser
  const codexParsed = parseCodex('{"thread_id":"th-99"}\n{"item":{"type":"agent_message","text":"Codex answer"}}\n', '', undefined);
  assert.deepEqual(codexParsed, { sessionId: 'th-99', content: 'Codex answer' });
  assert.equal(parseGemini('Plain Gemini reply').content, 'Plain Gemini reply');
});

test('automated leak checker passes with zero findings on the clean repository', async () => {
  const { stdout } = await execFileAsync(process.execPath, [join(ROOT, 'scripts', 'check-leak.mjs')]);
  assert.match(stdout, /Leak check passed/);
});
