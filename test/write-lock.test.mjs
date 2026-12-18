import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { ROOT } from '../src/config.mjs';
import { runProcess } from '../src/process.mjs';
import { writeLockPath } from '../src/write-lock.mjs';

const posix = { skip: process.platform === 'win32' };

async function isolatedWriter(t) {
  const cwd = await mkdtemp(join(ROOT, '.test-writer-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const run = (code, options = {}) => runProcess({
    bin: process.execPath, args: ['-e', code], input: '', signal: new AbortController().signal,
    cwd, writeRoot: cwd, lockBase: cwd, timeout: 8_000, ...options
  });
  return { run, cwd, markers: () => readdir(writeLockPath(cwd, cwd)) };
}

test('a live writer keeps its lock and a competing command never runs', posix, async t => {
  const { run, markers } = await isolatedWriter(t);
  const ready = Promise.withResolvers();
  let stdin;
  const first = run('process.stdin.resume(); console.log("ready")', {
    input(pipe) { stdin = pipe; },
    onLine: line => ready.resolve(line)
  });
  try {
    assert.equal(await Promise.race([first, ready.promise]), 'ready');
    const lock = await markers();
    await assert.rejects(run('console.log("unexpected")'), /写锁.*未启动/);
    assert.deepEqual(await markers(), lock);
  } finally {
    stdin.end();
    await first;
  }
  assert.equal(await run('process.stdout.write("ok")'), 'ok');
});

test('a pending handoff is cancellable and starts once only after the previous helper exits', posix, async t => {
  const { run, cwd, markers } = await isolatedWriter(t);
  // The helper inherits the CLI process group but keeps no stdio pipes open.
  const helper = `
    const fs = require('node:fs');
    setInterval(() => {
      if (fs.existsSync('release')) {
        fs.writeFileSync('done', 'ok');
        process.exit(0);
      }
    }, 20);
    setTimeout(() => process.exit(1), 5000);
  `;
  await run(`require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(helper)}], { stdio: 'ignore' }).unref()`);
  const lock = await markers();
  const controller = new AbortController();
  await assert.rejects(run('process.exit(1)', {
    signal: controller.signal, onProgress: () => controller.abort()
  }), /已取消/);
  assert.deepEqual(await markers(), lock);

  const waiting = Promise.withResolvers();
  const progress = [];
  const next = run('process.stdout.write(require("node:fs").readFileSync("done"))', {
    onProgress(text) { progress.push(text); waiting.resolve(); }
  });
  await Promise.race([waiting.promise, next]);
  await writeFile(join(cwd, 'release'), '');
  assert.equal(await next, 'ok');
  assert.match(progress[0], /等待/);
  assert.match(progress[1], /已取得/);
});
