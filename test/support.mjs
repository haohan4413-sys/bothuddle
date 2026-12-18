import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { config, HOST, ROOT } from '../src/config.mjs';
import { createService } from '../src/server.mjs';

export function openSse(url) {
  const events = [];
  const ac = new AbortController();
  const ready = fetch(url, { signal: ac.signal }).then(async res => {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const frames = buf.split('\n\n');
          buf = frames.pop();
          for (const frame of frames) {
            let type = 'message', data = '';
            for (const line of frame.split('\n')) {
              if (line.startsWith('event:')) type = line.slice(6).trim();
              else if (line.startsWith('data:')) data += line.slice(5).trim();
            }
            if (data) events.push({ type, data: JSON.parse(data) });
          }
        }
      } catch { /* aborted */ }
    })();
  });
  return { events, ready, close: () => ac.abort() };
}

export async function startTestServer(t, { roster, mock = true, demoSeed = false, mockDelay = 10, runner, onlineMs = 40_000, leaseMs = 300_000 } = {}) {
  const dataDir = await mkdtemp(join(ROOT, '.test-'));
  const env = {
    PORT: '0',
    MOCK_AGENTS: mock ? '1' : '0',
    DEMO_SEED: demoSeed ? '1' : '0',
    MOCK_DELAY_MS: String(mockDelay),
    DATA_DIR: dataDir,
    IGNORE_LOCAL_ROSTER: '1',
    ...(roster ? { ROSTER_JSON: JSON.stringify(roster) } : {})
  };
  const cfg = await config(env);
  const service = createService(cfg, { runner, onlineMs, leaseMs, pingMs: 60_000 });
  await new Promise((resolve, reject) => {
    service.server.once('error', reject);
    service.server.listen(0, HOST, () => {
      service.server.off('error', reject);
      resolve();
    });
  });
  await service.init();
  const actualPort = service.server.address().port;
  const baseUrl = 'http://' + HOST + ':' + actualPort;
  t.after(async () => {
    await service.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  async function request(path, method = 'GET', body = undefined, expectStatus = 200) {
    const res = await fetch(baseUrl + '/api/' + path, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const data = await res.json();
    if (expectStatus !== null && res.status !== expectStatus) {
      throw new Error(`Expected HTTP ${expectStatus} for ${method} /api/${path}, got ${res.status}: ${JSON.stringify(data)}`);
    }
    return { status: res.status, data };
  }

  return {
    cfg,
    port: actualPort,
    baseUrl,
    dataDir,
    service,
    request,
    get: (path, status = 200) => request(path, 'GET', undefined, status).then(r => r.data),
    post: (path, body = {}, status = 200) => request(path, 'POST', body, status).then(r => r.data),
    patch: (path, body = {}, status = 200) => request(path, 'PATCH', body, status).then(r => r.data),
    del: (path, status = 200) => request(path, 'DELETE', undefined, status).then(r => r.data),
    create: (title = 'Test Room', extra = {}) => request('rooms', 'POST', { title, ...extra }, 201).then(r => r.data),
    close: () => service.close()
  };
}

export async function eventually(fn, { timeoutMs = 4000, intervalMs = 20 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) { lastErr = err; }
    await new Promise(r => setTimeout(r, intervalMs));
  }
  throw lastErr ?? new Error('Timed out waiting for condition');
}
