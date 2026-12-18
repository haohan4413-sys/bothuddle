import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { guardScript, LOCK_BUSY, releaseIfExited, writeLockPath } from './write-lock.mjs';

const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_LINE_CHARS = 2 * 1024 * 1024;

// Only controlled AgentError messages are surfaced into chat history; never raw CLI logs or env vars.
export class AgentError extends Error {
  constructor(message, details = {}) {
    super(message);
    if (details.stdout !== undefined) this.stdout = details.stdout;
  }
}

export function runProcess({
  bin, args, input, cwd, timeout, idleTimeout, signal, env, writeRoot, lockBase,
  onLine, onProgress, maxBytes = DEFAULT_MAX_BYTES, maxLineChars = DEFAULT_MAX_LINE_CHARS
}) {
  signal.throwIfAborted();
  const group = process.platform !== 'win32';
  if (writeRoot && !group) throw new AgentError('Write-sandbox process-group lock is only supported on macOS/Linux');
  const lock = writeRoot && writeLockPath(writeRoot, lockBase);
  const nonce = lock && randomUUID();
  let marker;
  return new Promise((resolve, reject) => {
    if (lock) {
      args = [guardScript, lock, nonce, bin, ...args];
      bin = process.execPath;
    }
    // Keep guard notifications off the CLI stdout protocol.
    const child = spawn(bin, args, {
      cwd, shell: false, detached: group, stdio: lock ? ['pipe', 'pipe', 'ignore', 'ipc'] : ['pipe', 'pipe', 'ignore'],
      ...(env ? { env } : {})
    });
    if (lock && child.pid) marker = child.pid + '-' + nonce;
    const chunks = [];
    const decoder = onLine ? new StringDecoder('utf8') : null;
    let size = 0;
    let pending = '';
    let dropping = false;
    let reason, force, idleTimer, closed = false, waitingForHelpers = false;

    function send(name) {
      if (!child.pid) return false;
      try {
        process.kill(group ? -child.pid : child.pid, name);
        return true;
      } catch { return false; }
    }

    function stop(error) {
      if (reason) return;
      reason = error;
      clearTimeout(timer);
      clearTimeout(idleTimer);
      send('SIGTERM');
      force = setTimeout(() => {
        force = undefined;
        send('SIGKILL');
        if (closed) reject(reason);
      }, 3000);
    }

    function armIdle() {
      if (!idleTimeout || reason || closed) return;
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => stop(new AgentError('等待超时（长时间无输出活动），已终止本次发言')), idleTimeout);
    }

    function emitLine(line) {
      if (reason) return;
      try {
        onLine(line.endsWith('\r') ? line.slice(0, -1) : line);
      } catch (error) {
        const err = error instanceof AgentError ? error : new AgentError('解析命令输出失败');
        if (closed) reason = err;
        else stop(err);
      }
    }

    function pushText(text) {
      let start = 0;
      while (!reason) {
        const nl = text.indexOf('\n', start);
        if (nl === -1) {
          const rest = text.slice(start);
          if (!dropping) {
            if (pending.length + rest.length > maxLineChars) {
              pending = '';
              dropping = true;
            } else {
              pending += rest;
            }
          }
          return;
        }
        const part = text.slice(start, nl);
        start = nl + 1;
        if (dropping) {
          dropping = false;
          continue;
        }
        if (pending.length + part.length <= maxLineChars) emitLine(pending + part);
        pending = '';
      }
    }

    const abort = () => stop(new AgentError('已取消本次发言'));
    const timer = setTimeout(() => stop(new AgentError('等待超时，已终止本次发言')), timeout);
    armIdle();
    signal.addEventListener('abort', abort, { once: true });
    if (lock) child.on('message', event => {
      if (closed || reason || (event?.type !== 'lock-draining' && event?.type !== 'lock-acquired')) return;
      waitingForHelpers = event.type === 'lock-draining';
      try {
        onProgress?.(waitingForHelpers
          ? '等待上轮写仓辅助进程退出，随后自动接棒' + (event.seconds ? '（已等待 ' + event.seconds + ' 秒）' : '')
          : '已取得写仓锁，正在启动本次发言');
      } catch { /* A status update is best-effort and cannot invalidate a lock. */ }
    });
    child.on('error', () => { reason ??= new AgentError('无法启动命令，请检查可执行文件和工作目录'); });
    child.stdin.on('error', () => {});
    child.stdout.on('error', () => stop(new AgentError('读取命令输出失败')));
    child.stdout.on('data', chunk => {
      if (reason) return;
      if (chunk.length) armIdle();
      if (onLine) {
        pushText(decoder.write(chunk));
        return;
      }
      size += chunk.length;
      if (size > maxBytes) stop(new AgentError('命令输出超过 8 MiB'));
      else chunks.push(chunk);
    });
    child.once('close', (code, exitSignal) => {
      closed = true;
      clearTimeout(timer);
      clearTimeout(idleTimer);
      signal.removeEventListener('abort', abort);
      if (onLine && !reason) {
        const tail = decoder.end();
        if (tail) pushText(tail);
        if (!reason && !dropping && pending) emitLine(pending);
        pending = '';
      }
      if (force && group && send(0)) return;
      clearTimeout(force);
      if (reason) reject(reason);
      else if (lock && code === LOCK_BUSY) reject(new AgentError(waitingForHelpers
        ? '等待上轮写仓进程退出后仍未取得写仓锁，本次发言未启动。请稍后重试。'
        : '未取得隔离仓写锁，本次发言未启动。请确认其他写仓任务已结束后重试。'));
      else if (code !== 0) {
        const details = onLine ? {} : { stdout: Buffer.concat(chunks).toString('utf8') };
        reject(new AgentError('命令异常退出（' + (code ?? exitSignal) + '）', details));
      } else {
        resolve(onLine ? '' : Buffer.concat(chunks).toString('utf8'));
      }
    });
    // A stdio protocol owns stdin through its final response. Ordinary CLI
    // prompts still get EOF immediately after the input has been written.
    if (typeof input === 'function') {
      try { input(child.stdin); }
      catch { stop(new AgentError('初始化命令输入失败')); }
    } else child.stdin.end(input);
  }).finally(() => {
    if (marker) releaseIfExited(lock, marker);
  });
}
