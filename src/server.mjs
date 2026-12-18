#!/usr/bin/env node
import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT, HOST, config } from './config.mjs';
import { MAX_ATTACHMENT_BYTES } from './media.mjs';
import { MODES, OWNER_ID, REACTIONS, STATUS_PRESETS } from './mentions.mjs';
import { applyProfileOverrides, findProfileConflict, PALETTES } from './roster.mjs';
import { RoomStore } from './store.mjs';
import { seedDemoRoom } from './demo.mjs';
import { Orchestrator } from './orchestrator.mjs';
import { DeskBridge } from './bridge.mjs';
import { check, HttpError, profilePatchInput } from './validation.mjs';

const assets = new Map([
  ['/', ['public/index.html', 'text/html']],
  ['/index.html', ['public/index.html', 'text/html']],
  ['/style.css', ['public/style.css', 'text/css']],
  ['/app.js', ['public/app.js', 'text/javascript']],
  ['/i18n.js', ['public/i18n.js', 'text/javascript']],
  ['/favicon.svg', ['public/favicon.svg', 'image/svg+xml']],
  ['/markdown.js', ['public/markdown.js', 'text/javascript']],
  ['/mentions.mjs', ['src/mentions.mjs', 'text/javascript']]
]);

function respond(res, data, status = 200, type = 'application/json') {
  if (res.destroyed) return;
  res.writeHead(status, { 'Content-Type': type + '; charset=utf-8' });
  res.end(type === 'application/json' ? JSON.stringify(data) : data);
}

async function body(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    check(size <= 2 * 1024 * 1024, '请求体过大', 413);
    chunks.push(chunk);
  }
  if (!size) return {};
  check(/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? ''), '请使用 JSON', 415);
  let value;
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new HttpError(400, 'JSON 格式不正确'); }
  check(value && typeof value === 'object' && !Array.isArray(value), '请求体须为 JSON 对象');
  return value;
}

async function rawBody(req, maxBytes = MAX_ATTACHMENT_BYTES) {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > maxBytes) throw new HttpError(413, '文件超过 120 MiB 上限');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    check(size <= maxBytes, '文件超过 120 MiB 上限', 413);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function parseRange(header, size) {
  const match = String(header).match(/^bytes=(\d*)-(\d*)$/);
  if (!match) return null;
  let start = match[1] === '' ? null : Number(match[1]);
  let end = match[2] === '' ? null : Number(match[2]);
  if (start === null && end === null) return null;
  if (start === null) {
    if (!Number.isSafeInteger(end) || end <= 0) return null;
    start = Math.max(0, size - end);
    end = size - 1;
  } else {
    if (end === null || end >= size) end = size - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || start >= size) return null;
  }
  return { start, end };
}

function publicAttachment(a) {
  const { id, roomId, kind, name, mime, size, url, posterUrl, sheetUrl, durationSec, width, height, createdAt } = a;
  return { id, roomId, kind, name, mime, size, url, posterUrl, sheetUrl, durationSec, width, height, createdAt };
}

async function serveFile(req, res, filePath, contentType, downloadName) {
  let info;
  try { info = await stat(filePath); }
  catch { throw new HttpError(404, '附件文件不存在'); }
  const size = info.size;
  const headers = { 'Content-Type': contentType, 'Accept-Ranges': 'bytes' };
  if (downloadName) {
    headers['Content-Disposition'] = "attachment; filename*=UTF-8''" + encodeURIComponent(downloadName);
  }
  const rangeHeader = req.headers.range;
  if (rangeHeader && size > 0) {
    const range = parseRange(rangeHeader, size);
    if (!range) {
      res.writeHead(416, { ...headers, 'Content-Range': 'bytes */' + size });
      return res.end();
    }
    const { start, end } = range;
    res.writeHead(206, {
      ...headers,
      'Content-Range': 'bytes ' + start + '-' + end + '/' + size,
      'Content-Length': String(end - start + 1)
    });
    if (req.method === 'HEAD') return res.end();
    const stream = createReadStream(filePath, { start, end });
    stream.on('error', () => res.destroy());
    return stream.pipe(res);
  }
  res.writeHead(200, { ...headers, 'Content-Length': String(size) });
  if (req.method === 'HEAD') return res.end();
  const stream = createReadStream(filePath);
  stream.on('error', () => res.destroy());
  return stream.pipe(res);
}

function localUrl(req) {
  const { host, origin } = req.headers;
  const port = req.socket.localPort;
  const suffix = port === 80 ? '' : ':' + port;
  check(host === HOST + suffix || host === 'localhost' + suffix, '仅限本机访问', 403);
  const base = 'http://' + host;
  check((!origin || origin === base) && req.headers['sec-fetch-site'] !== 'cross-site', '拒绝跨站请求', 403);
  check(req.url.startsWith('/') && !req.url.startsWith('//'), '无效路径');
  const url = new URL(req.url, base);
  check(url.origin === base, '无效来源', 403);
  return url;
}

function events(res, type, data) {
  if (res.destroyed) return;
  if (res.writableLength > 2 * 1024 * 1024) return res.destroy();
  res.write('event: ' + type + '\ndata: ' + JSON.stringify(data) + '\n\n');
}

export function createService(cfg, options = {}) {
  const baseRoster = cfg.roster;
  let activeRoster = baseRoster;
  let profileOverrides = { owner: {}, agents: {} };
  const store = new RoomStore(cfg);
  const scheduler = new Orchestrator(store, cfg, options.runner);
  const bridges = new Map(scheduler.desk.map(agent => [agent, new DeskBridge(scheduler, options, agent)]));

  const presence = () => ({
    online: Object.fromEntries(activeRoster.agentIds.map(id => [id, bridges.has(id) ? bridges.get(id).online : null])),
    statuses: scheduler.statuses(),
    queuedCounts: scheduler.queuedCounts()
  });

  const publicConfig = () => activeRoster.toPublicConfig({
    mock: cfg.mock,
    modes: MODES,
    statusPresets: STATUS_PRESETS,
    reactions: REACTIONS
  });

  const peers = new Map();
  const snapshot = room => ({ ...room, ...presence(), streams: scheduler.activeStreams(room.id) });
  const broadcast = (type, data, roomId) => {
    for (const [res, id] of peers) if (!roomId || roomId === id) events(res, type, data);
  };
  scheduler.on('event', (id, type, data) => broadcast(type, data, id));
  scheduler.on('stream', (id, data) => broadcast('stream', data, id));
  scheduler.on('stream-clear', (id, data) => broadcast('stream-clear', data, id));
  scheduler.on('mention', data => broadcast('mention', data));
  scheduler.on('status', () => broadcast('presence', presence()));
  scheduler.on('deleted', id => {
    for (const [res, subRoomId] of [...peers]) {
      if (subRoomId === id) {
        events(res, 'deleted', { id });
        res.end();
        peers.delete(res);
      }
    }
  });
  for (const bridge of bridges.values()) bridge.on('presence', () => broadcast('presence', presence()));

  let profileTail = Promise.resolve();
  function updateProfiles(work) {
    const op = profileTail.then(work);
    profileTail = op.catch(() => {});
    return op;
  }

  async function persistProfiles(targetActorId, patch, buildNext) {
    return updateProfiles(async () => {
      const conflict = findProfileConflict(activeRoster, targetActorId, patch);
      if (conflict) {
        throw new HttpError(409, '昵称或别名「' + conflict.key + '」与「' + conflict.owner + '」冲突，请更换');
      }
      const nextOverrides = buildNext(profileOverrides);
      const nextRoster = applyProfileOverrides(baseRoster, nextOverrides);
      await store.saveProfiles(nextOverrides);
      profileOverrides = nextOverrides;
      activeRoster = nextRoster;
      scheduler.updateRoster(nextRoster);
      broadcast('config', publicConfig());
      return publicConfig();
    });
  }

  async function route(req, res) {
    const { pathname, searchParams } = localUrl(req);
    const method = req.method;
    if (method === 'GET' && pathname === '/favicon.ico') {
      res.writeHead(204);
      return res.end();
    }
    if (method === 'GET' && assets.has(pathname)) {
      const [file, type] = assets.get(pathname);
      return respond(res, await readFile(join(ROOT, file)), 200, type);
    }
    const uploadMatch = method === 'POST' && pathname.match(/^\/api\/rooms\/([^/]+)\/attachments$/);
    if (uploadMatch) {
      const buffer = await rawBody(req);
      const saved = await store.saveAttachment(uploadMatch[1], {
        buffer,
        contentType: req.headers['content-type'] ?? '',
        rawName: req.headers['x-file-name'] ?? ''
      });
      return respond(res, publicAttachment(saved), 201);
    }
    const mediaMatch = (method === 'GET' || method === 'HEAD') && pathname.match(/^\/api\/rooms\/([^/]+)\/attachments\/([^/]+)$/);
    if (mediaMatch) {
      const [, rId, attId] = mediaMatch;
      const att = await store.getAttachment(rId, attId);
      const variant = searchParams.get('variant');
      let targetPath = att.path;
      let contentType = att.mime;
      if (variant === 'poster') {
        check(att.posterPath, '没有封面图', 404);
        targetPath = att.posterPath;
        contentType = 'image/jpeg';
      } else if (variant === 'sheet') {
        check(att.sheetPath, '没有关键帧拼图', 404);
        targetPath = att.sheetPath;
        contentType = 'image/jpeg';
      }
      const dl = searchParams.get('download') === '1' ? att.name : null;
      return serveFile(req, res, targetPath, contentType, dl);
    }
    const input = ['POST', 'PATCH'].includes(method) ? await body(req) : {};
    const action = method + ' ' + pathname;
    switch (action) {
      case 'GET /api/config':
        return respond(res, publicConfig());
      case 'GET /api/health':
        return respond(res, { ok: true, ...presence(), mock: cfg.mock, agents: activeRoster.agentIds });
      case 'PATCH /api/roster/owner': {
        const patch = profilePatchInput(input, Object.keys(PALETTES), true);
        return respond(res, await persistProfiles(OWNER_ID, patch, prev => ({
          owner: { ...(prev.owner ?? {}), ...patch },
          agents: { ...(prev.agents ?? {}) }
        })));
      }
      case 'GET /api/status':
        return respond(res, { ok: true, ...presence() });
      case 'GET /api/rooms':
        return respond(res, { rooms: store.list() });
      case 'POST /api/rooms':
        return respond(res, snapshot(await scheduler.create(input)), 201);
    }
    const profileMatch = method === 'PATCH' && pathname.match(/^\/api\/roster\/agents\/([a-z][a-z0-9_-]*)$/);
    if (profileMatch) {
      const targetId = profileMatch[1];
      check(activeRoster.hasAgent(targetId), '没有这位 AI 成员', 404);
      const patch = profilePatchInput(input, Object.keys(PALETTES), false);
      return respond(res, await persistProfiles(targetId, patch, prev => ({
        owner: { ...(prev.owner ?? {}) },
        agents: {
          ...(prev.agents ?? {}),
          [targetId]: { ...(prev.agents?.[targetId] ?? {}), ...patch }
        }
      })));
    }
    const desk = pathname.match(/^\/api\/bridge\/([a-z][a-z0-9_-]*)\/(heartbeat|reply|say|dispatch|react|ping|decide|status|log|stream|wait)$/);
    if (desk) {
      const [, agent, verb] = desk;
      const bridge = bridges.get(agent);
      check(bridge, '这位成员不走值班接单', 404);
      if (method === 'POST' && verb !== 'wait') bridge.heartbeat();
      if (method === 'POST' && verb === 'heartbeat') return respond(res, presence());
      if (method === 'POST' && verb === 'stream') return respond(res, await scheduler.pushStream(agent, input));
      if (method === 'POST' && (verb === 'status' || verb === 'log')) {
        return updateStatus(res, agent, input, verb === 'log');
      }
      if (method === 'POST' && verb === 'say') return respond(res, await scheduler.say(input, agent));
      if (method === 'POST' && verb === 'dispatch') return respond(res, await scheduler.dispatch(input, agent));
      if (method === 'POST' && verb === 'react') {
        check(typeof input.roomId === 'string', '缺少房间标识');
        return respond(res, await scheduler.react(input.roomId, input.seq, agent, input));
      }
      if (method === 'POST' && verb === 'ping') {
        check(typeof input.roomId === 'string', '缺少房间标识');
        return respond(res, await scheduler.ping(input.roomId, input.seq, agent, input));
      }
      if (method === 'POST' && verb === 'decide') {
        check(typeof input.roomId === 'string', '缺少房间标识');
        if (input.action === 'withdraw') {
          check(typeof input.decisionId === 'string', '缺少决策标识');
          return respond(res, await scheduler.withdrawDecision(input.roomId, input.decisionId, agent, input.reason));
        }
        return respond(res, await scheduler.createDecision(input.roomId, agent, input), 201);
      }
      if (method === 'POST' && verb === 'reply') return respond(res, await scheduler.reply(input, agent));
      if (method === 'GET' && verb === 'wait') {
        const timeout = Number(searchParams.get('timeout') ?? 25);
        check(Number.isFinite(timeout) && timeout >= 0, '等待时间无效');
        const controller = new AbortController();
        res.once('close', () => controller.abort());
        return respond(res, await bridge.wait(timeout, controller.signal));
      }
    }
    const agentStatus = pathname.match(/^\/api\/status\/([a-z][a-z0-9_-]*)(\/log)?$/);
    if (agentStatus && method === 'POST') {
      return updateStatus(res, agentStatus[1], input, !!agentStatus[2]);
    }
    const match = pathname.match(/^\/api\/rooms\/([^/]+)(\/.*)?$/);
    check(match, '没有这个接口', 404);
    const [, id, suffix = ''] = match;
    switch (method + ' ' + suffix) {
      case 'GET ':
        return respond(res, snapshot(store.get(id)));
      case 'PATCH ':
        return respond(res, snapshot(await scheduler.patch(id, input)));
      case 'DELETE ':
        return respond(res, await scheduler.deleteRoom(id));
      case 'POST /fork':
        return respond(res, snapshot(await scheduler.forkRoom(id, input)), 201);
      case 'GET /events': {
        const state = snapshot(store.get(id));
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Connection': 'keep-alive', 'X-Accel-Buffering': 'no'
        });
        peers.set(res, id);
        res.once('close', () => peers.delete(res));
        return events(res, 'snapshot', state);
      }
      case 'POST /messages':
        return respond(res, await scheduler.post(id, input));
      case 'POST /next-round':
        return respond(res, await scheduler.post(id, input, true));
      case 'POST /stop':
        return respond(res, await scheduler.stop(id, input.roundId));
      case 'POST /synthesize':
        return respond(res, await scheduler.synthesizeNow(id, input));
      case 'POST /constraints':
        return respond(res, await scheduler.addConstraint(id, input), 201);
      case 'POST /export':
        return respond(res, await store.export(id));
      case 'POST /decisions':
        return respond(res, await scheduler.createDecision(id, OWNER_ID, input), 201);
    }
    const constraintDel = suffix.match(/^\/constraints\/([^/]+)$/);
    if (constraintDel && method === 'DELETE') {
      return respond(res, await scheduler.removeConstraint(id, constraintDel[1], searchParams.get('roundId') ?? ''));
    }
    const queueMatch = suffix.match(/^\/queue\/([^/]+)$/);
    if (queueMatch && method === 'PATCH') return respond(res, await scheduler.editQueuedMessage(id, queueMatch[1], input));
    if (queueMatch && method === 'DELETE') return respond(res, await scheduler.cancelQueuedMessage(id, queueMatch[1]));
    const skip = suffix.match(/^\/turns\/([^/]+)\/skip$/);
    if (skip && method === 'POST') return respond(res, await scheduler.skip(id, skip[1]));
    const msgReact = suffix.match(/^\/messages\/(\d+)\/reactions$/);
    if (msgReact && method === 'POST') return respond(res, await scheduler.react(id, msgReact[1], OWNER_ID, input));
    const msgPing = suffix.match(/^\/messages\/(\d+)\/pings$/);
    if (msgPing && method === 'POST') return respond(res, await scheduler.ping(id, msgPing[1], OWNER_ID, input));
    const pingCancel = suffix.match(/^\/pings\/([^/]+)\/cancel$/);
    if (pingCancel && method === 'POST') return respond(res, await scheduler.cancelPing(id, pingCancel[1]));
    const decAction = suffix.match(/^\/decisions\/([^/]+)\/(resolve|withdraw)$/);
    if (decAction && method === 'POST') {
      if (decAction[2] === 'resolve') return respond(res, await scheduler.resolveDecision(id, decAction[1], input));
      return respond(res, await scheduler.withdrawDecision(id, decAction[1], OWNER_ID, input.reason));
    }
    throw new HttpError(404, '没有这个接口');
  }

  async function updateStatus(res, actor, input, isLog) {
    if (isLog) {
      const log = scheduler.pushLog(actor, input);
      return respond(res, { ok: true, log, deduped: !log, ...presence() });
    }
    await scheduler.setStatus(actor, input);
    return respond(res, { ok: true, ...presence() });
  }

  let ready = false;
  const server = createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy',
      "default-src 'self'; img-src 'self' blob:; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    if (!ready) return respond(res, { error: '服务准备中' }, 503);
    route(req, res).catch(error => {
      if (res.headersSent) return res.destroy();
      if (error instanceof HttpError) respond(res, { error: error.message }, error.status);
      else {
        console.error('Request failed:', error.code ?? error.name);
        respond(res, { error: '服务器处理失败，请检查本机数据目录' }, 500);
      }
    });
  });

  let ping, closing;
  async function init() {
    await store.init();
    profileOverrides = await store.loadProfiles();
    if (Object.keys(profileOverrides.owner ?? {}).length || Object.keys(profileOverrides.agents ?? {}).length) {
      activeRoster = applyProfileOverrides(baseRoster, profileOverrides);
      scheduler.updateRoster(activeRoster);
    }
    if (cfg.demoSeed) await seedDemoRoom(store, activeRoster);
    if (server.listening) scheduler.config = { ...scheduler.config, port: server.address().port };
    await scheduler.initStatuses();
    ping = setInterval(() => broadcast('ping', { time: Date.now() }), options.pingMs ?? 15_000);
    ready = true;
  }
  async function shutdown() {
    ready = false;
    clearInterval(ping);
    for (const bridge of bridges.values()) bridge.close();
    const stopped = server.listening ? new Promise(resolve => server.close(resolve)) : Promise.resolve();
    for (const res of peers.keys()) res.end();
    server.closeAllConnections();
    try {
      await Promise.all([scheduler.close(), stopped]);
    } finally {
      await store.close();
    }
  }
  return { server, init, close: () => closing ??= shutdown() };
}

export async function start(env = process.env, options = {}) {
  const cfg = await config(env);
  const app = createService(cfg, options);
  const { server } = app;
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(cfg.port, HOST, () => {
        server.off('error', reject);
        resolve();
      });
    });
    await app.init();
    return { server, url: 'http://' + HOST + ':' + server.address().port, close: app.close, config: cfg };
  } catch (error) {
    await app.close();
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const app = await start();
  const cfg = app.config;
  const names = cfg.roster.agents.map(a => a.name + ' (' + a.driver + ')').join(', ');
  console.log(cfg.roster.appName + '  ' + app.url + (cfg.mock ? '  [DEMO MODE]' : ''));
  console.log('Members: ' + names);
  if (cfg.rosterSource === 'auto') {
    console.log('Auto-detected CLIs: ' + cfg.detectedTools.join(', ') + ' (customize via roster.json)');
    if (cfg.detectedTools.length === 1) {
      console.log('Tip: Only 1 AI CLI was detected. Add a 2nd AI (another CLI, Ollama, or OpenAI-compatible API) in roster.json to unlock multi-AI debates.');
    }
  } else if (cfg.fallbackDemo) {
    console.log('No local AI CLIs (claude / codex / gemini) found in PATH — launched interactive Demo mode (isolated in data/demo/).');
    console.log('Install a CLI or add roster.json (e.g., Ollama / OpenAI-compatible API) to connect real models.');
  }
  const exit = () => app.close().catch(() => { process.exitCode = 1; });
  process.once('SIGINT', exit);
  process.once('SIGTERM', exit);
}
