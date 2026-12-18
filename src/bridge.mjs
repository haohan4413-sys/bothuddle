import { EventEmitter } from 'node:events';

export class DeskBridge extends EventEmitter {
  #waiters = new Set();
  #version = 0;
  #timer;
  #closed = false;
  lastSeenAt = 0;

  constructor(scheduler, { onlineMs = 40_000, leaseMs = 300_000 } = {}, agent) {
    super();
    this.agent = agent;
    this.scheduler = scheduler;
    this.onlineMs = onlineMs;
    this.leaseMs = leaseMs;
    this.ready = () => {
      this.#version++;
      for (const wake of this.#waiters) wake();
    };
    scheduler.on('ready', this.ready);
  }

  get online() {
    return Date.now() - this.lastSeenAt < this.onlineMs;
  }

  heartbeat() {
    if (this.#closed) return { online: false };
    const wasOnline = this.online;
    this.lastSeenAt = Date.now();
    clearTimeout(this.#timer);
    const expire = () => {
      const remaining = this.lastSeenAt + this.onlineMs - Date.now();
      if (remaining > 0) this.#timer = setTimeout(expire, remaining);
      else this.emit('presence', false);
    };
    this.#timer = setTimeout(expire, this.onlineMs);
    if (!wasOnline) this.emit('presence', true);
    return { online: true };
  }

  #pause(ms, signal) {
    return new Promise(resolve => {
      const wake = () => {
        clearTimeout(timer);
        this.#waiters.delete(wake);
        signal.removeEventListener('abort', wake);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      this.#waiters.add(wake);
      signal.addEventListener('abort', wake, { once: true });
    });
  }

  async wait(seconds, signal) {
    this.heartbeat();
    const deadline = Date.now() + Math.min(30, seconds) * 1000;
    do {
      const version = this.#version;
      const { task, retryMs } = await this.scheduler.claim(signal, this.leaseMs, this.agent);
      if (task) return { status: 'task', task };
      const left = deadline - Date.now();
      if (left <= 0 || signal.aborted || this.#closed) break;
      if (version === this.#version) await this.#pause(Math.min(left, retryMs), signal);
    } while (!this.#closed && !signal.aborted && Date.now() < deadline);
    return { status: 'idle' };
  }

  close() {
    this.#closed = true;
    clearTimeout(this.#timer);
    this.scheduler.off('ready', this.ready);
    this.ready();
  }
}
