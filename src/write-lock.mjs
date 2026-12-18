import { spawn } from 'node:child_process';
import { mkdirSync, readdirSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { ROOT } from './config.mjs';

export const guardScript = fileURLToPath(import.meta.url);
export const LOCK_BUSY = 73;
const HELPER_GRACE_MS = 90_000;

// Shared per-directory lock keyed by device + inode so path aliases also mutually exclude.
export function writeLockPath(root, base = ROOT) {
  const { dev, ino } = statSync(root, { bigint: true });
  return join(base, '.write-sandbox-' + dev + '-' + ino + '.lock');
}

function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

// A finished CLI can leave helpers winding down in its process group. Only
// wait for that case. A live writer must still fail fast, and acquire() must
// recheck the marker and the entire process group before reclaiming the lock.
async function waitForHelpers(path) {
  let owners;
  try { owners = readdirSync(path); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  const owner = owners.length === 1 && /^([1-9]\d*)-[a-f0-9-]+$/.exec(owners[0]);
  if (!owner) return;
  const pid = Number(owner[1]);
  if (alive(pid) || !alive(-pid)) return;
  // App Server helpers can outlive the CLI by more than five seconds. Keep
  // the lock in place and wait before launching anything, never replay a turn.
  const start = performance.now();
  let nextUpdate = 0;
  while (alive(-pid) && !alive(pid)) {
    const elapsed = performance.now() - start;
    if (elapsed >= HELPER_GRACE_MS) break;
    if (elapsed >= nextUpdate) {
      process.send?.({ type: 'lock-draining', seconds: Math.floor(elapsed / 1000) });
      nextUpdate += 15_000;
    }
    await delay(100);
  }
  return true;
}

// Each marker embeds a random nonce so concurrent reclaimers only unlink the exact stale owner they checked.
export function releaseIfExited(path, marker) {
  const match = /^([1-9]\d*)-[a-f0-9-]+$/.exec(marker);
  if (!match) return false;
  const pid = Number(match[1]);
  if (alive(pid) || alive(-pid)) return false;
  try { unlinkSync(join(path, marker)); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  try { rmdirSync(path); }
  catch (error) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error; }
  return true;
}

function acquire(path, marker) {
  const tmp = path + '.' + marker;
  mkdirSync(tmp, { mode: 0o700 });
  let published = false;
  try {
    writeFileSync(join(tmp, marker), '', { flag: 'wx', mode: 0o600 });
    for (;;) {
      try {
        renameSync(tmp, path);
        published = true;
        return true;
      } catch (error) {
        if (!['ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
      }
      let owners;
      try { owners = readdirSync(path); }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      if (!owners.length) continue;
      if (owners.length !== 1 || !releaseIfExited(path, owners[0])) return false;
    }
  } finally {
    if (!published) {
      try { unlinkSync(join(tmp, marker)); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      rmdirSync(tmp);
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === guardScript) {
  const [path, nonce, bin, ...args] = process.argv.slice(2);
  const waited = await waitForHelpers(path);
  if (!acquire(path, process.pid + '-' + nonce)) process.exitCode = LOCK_BUSY;
  else {
    if (waited) process.send?.({ type: 'lock-acquired' });
    const child = spawn(bin, args, { stdio: 'inherit', shell: false });
    child.on('error', () => { process.exitCode = 1; });
    child.once('close', code => { process.exitCode = code === LOCK_BUSY ? 1 : code ?? 1; });
  }
}
