import { randomUUID } from 'node:crypto';
import { constants, copyFile, lstat, mkdir, open, readdir, readFile, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { ROOT } from './config.mjs';
import { enrichMedia, mediaSpec, sanitizeName } from './media.mjs';
import { MODES } from './mentions.mjs';
import { check } from './validation.mjs';

export const now = () => new Date().toISOString();
const metaFile = /^([0-9a-f-]{36})\.meta\.json$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function ensureLocalDir(path) {
  const parts = relative(ROOT, path).split(sep);
  if (!parts[0] || parts[0] === '..') throw new Error('Data directory must stay inside project root');
  let dir = ROOT;
  for (const part of parts) {
    dir = join(dir, part);
    try {
      await mkdir(dir, { mode: 0o700 });
    } catch (error) {
      if (error.code !== 'EEXIST' || !(await lstat(dir)).isDirectory()) throw error;
    }
  }
}

async function acquireWriter(path) {
  try {
    await mkdir(path, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST' || !(await lstat(path)).isDirectory()) throw error;
    const owners = await readdir(path);
    const busy = new Error('Another server instance is already using this DATA_DIR');
    if (owners.length !== 1 || !/^[1-9]\d*$/.test(owners[0])) throw busy;
    let stale = false;
    try { process.kill(Number(owners[0]), 0); }
    catch (cause) { stale = cause.code === 'ESRCH'; }
    if (!stale) throw busy;
    await unlink(join(path, owners[0]));
  }
  const owner = join(path, String(process.pid));
  await writeFile(owner, '', { flag: 'wx', mode: 0o600 });
  return async () => {
    await unlink(owner);
    await rmdir(path);
  };
}

async function atomic(path, content) {
  const tmp = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(tmp, content, { flag: 'wx', mode: 0o600 });
    await rename(tmp, path);
  } catch (error) {
    await unlink(tmp).catch(() => {});
    throw error;
  }
}

export function draft(room) {
  const { messages, ...meta } = room;
  return { ...structuredClone(meta), messages };
}

async function readLog(path, lastSeq) {
  const file = await open(path, constants.O_RDWR | constants.O_NOFOLLOW);
  try {
    const bytes = await file.readFile();
    const messages = [];
    let offset = 0;
    for (let seq = 1; seq <= lastSeq; seq++) {
      const end = bytes.indexOf(10, offset);
      if (end < 0) throw new Error('Incomplete room message log');
      const message = JSON.parse(bytes.toString('utf8', offset, end));
      if (message.seq !== seq) throw new Error('Non-contiguous message sequence');
      messages.push(message);
      offset = end + 1;
    }
    if (offset < bytes.length) await file.truncate(offset);
    return messages;
  } finally {
    await file.close();
  }
}

async function safeUnlink(filePath) {
  if (!filePath) return;
  try { await unlink(filePath); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

export class RoomStore {
  #rooms = new Map();
  #release;

  constructor({ dataDir, exportDir, mock = false, desk = [], roster }) {
    this.dir = join(dataDir, 'rooms');
    this.attachDir = join(dataDir, 'attachments');
    this.index = join(dataDir, 'rooms.json');
    this.statusFile = join(dataDir, 'statuses.json');
    this.profilesFile = join(dataDir, 'profiles.json');
    this.lock = join(dataDir, '.writer.lock');
    this.exportDir = exportDir;
    this.mock = mock;
    this.desk = desk;
    this.roster = roster;
  }

  setRoster(roster) {
    this.roster = roster;
  }

  async loadProfiles() {
    try {
      const data = JSON.parse(await readFile(this.profilesFile, 'utf8'));
      return data && typeof data === 'object' && !Array.isArray(data) ? data : { owner: {}, agents: {} };
    } catch {
      return { owner: {}, agents: {} };
    }
  }

  saveProfiles(data) {
    return atomic(this.profilesFile, JSON.stringify(data, null, 2));
  }

  #displayName(actor) {
    return this.roster?.names?.[actor] ?? actor;
  }

  #summary(room) {
    const {
      id, title, createdAt, updatedAt, effort, maxRelays = 3, writeMode = 'readonly',
      archived = false, archivedAt = null, forkedFrom = null,
      roundCount, messages, activeRound, decisions = []
    } = room;
    const last = messages.findLast(m => !m.threadSeq || m.meta?.alsoToMain);
    const preview = last
      ? this.#displayName(last.sender) + ' · ' + (last.threadSeq ? '[#' + last.threadSeq + '] ' : '')
        + (last.content || (last.attachments?.length ? '[附件 ×' + last.attachments.length + ']' : '')).slice(0, 96).replace(/\s+/g, ' ')
      : '';
    const openDecisionCount = decisions.filter(d => d.status === 'open').length;
    return {
      id, title, createdAt, updatedAt, effort, maxRelays, writeMode,
      archived: Boolean(archived), archivedAt, forkedFrom,
      roundCount, active: !!activeRound,
      messageCount: messages.length, openDecisionCount, preview
    };
  }

  async init() {
    await ensureLocalDir(this.dir);
    await ensureLocalDir(this.attachDir);
    this.#release = await acquireWriter(this.lock);
    for (const name of await readdir(this.dir)) {
      const match = name.match(metaFile);
      if (!match) continue;
      const path = join(this.dir, name);
      const meta = JSON.parse(await readFile(path, 'utf8'));
      if (meta.id !== match[1] || !Number.isSafeInteger(meta.lastSeq) || meta.lastSeq < 0) {
        throw new Error('Invalid room metadata');
      }
      const messages = await readLog(join(this.dir, meta.id + '.jsonl'), meta.lastSeq);
      if (meta.maxRelays === undefined) meta.maxRelays = 3;
      if (meta.writeMode === undefined) meta.writeMode = 'readonly';
      if (meta.archived === undefined) meta.archived = false;
      if (meta.archivedAt === undefined) meta.archivedAt = null;
      if (meta.forkedFrom === undefined) meta.forkedFrom = null;
      if (!meta.reactions || typeof meta.reactions !== 'object') meta.reactions = {};
      if (!Array.isArray(meta.pings)) meta.pings = [];
      if (!Array.isArray(meta.decisions)) meta.decisions = [];
      if (!Array.isArray(meta.queuedDispatches)) meta.queuedDispatches = [];
      if (!Array.isArray(meta.queuedMessages)) meta.queuedMessages = [];
      if (meta.activeRound || meta.pings.length || meta.queuedDispatches.length || meta.queuedMessages.length) {
        meta.activeRound = null;
        meta.pings = this.pendingNotices(meta);
        meta.queuedDispatches = [];
        meta.queuedMessages = [];
        await atomic(path, JSON.stringify(meta));
      }
      this.#rooms.set(meta.id, { ...meta, messages });
    }
    await this.writeIndex();
  }

  async close() {
    await this.#release?.();
    this.#release = undefined;
  }

  pendingNotices(room) {
    return room.pings.filter(p => this.desk.includes(p.agent)
      && (p.kind === 'receipt' || p.kind === 'notification' || p.kind === 'interject' || p.decisionId))
      .map(({ claimedAt, ...ping }) => ({ ...ping, status: 'queued' }));
  }

  get(id) {
    const room = this.#rooms.get(id);
    check(room, '没有这个议题群', 404);
    return room;
  }

  values() {
    return this.#rooms.values();
  }

  list() {
    return [...this.values()].map(r => this.#summary(r)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  writeIndex() {
    return atomic(this.index, JSON.stringify(this.list(), null, 2));
  }

  async loadStatuses() {
    try {
      const data = JSON.parse(await readFile(this.statusFile, 'utf8'));
      return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
    } catch {
      return {};
    }
  }

  saveStatuses(map) {
    return atomic(this.statusFile, JSON.stringify(map, null, 2));
  }

  async save(room, message) {
    const { messages, ...meta } = room;
    const logPath = join(this.dir, room.id + '.jsonl');
    meta.updatedAt = now();
    meta.lastSeq = messages.length + Number(!!message);
    if (message && message.seq !== meta.lastSeq) throw new Error('Message sequence mismatch');
    const creating = !this.#rooms.has(room.id);
    let file, originalSize;
    try {
      if (creating || message) {
        const flags = constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW;
        file = await open(logPath, flags | (creating ? constants.O_CREAT | constants.O_EXCL : 0), 0o600);
        originalSize = (await file.stat()).size;
        if (message) await file.writeFile(JSON.stringify(message) + '\n');
      }
      await atomic(join(this.dir, room.id + '.meta.json'), JSON.stringify(meta));
    } catch (error) {
      if (originalSize !== undefined) await file.truncate(originalSize);
      throw error;
    } finally {
      await file?.close();
    }
    const saved = { ...meta, messages: message ? [...messages, message] : messages };
    this.#rooms.set(meta.id, saved);
    await this.writeIndex().catch(() => console.error('Failed to write rooms.json index'));
    return saved;
  }

  async createWithMessages(room) {
    const { messages, ...meta } = room;
    const logPath = join(this.dir, room.id + '.jsonl');
    const metaPath = join(this.dir, room.id + '.meta.json');
    meta.updatedAt = now();
    meta.lastSeq = messages.length;
    const logContent = messages.map(m => JSON.stringify(m)).join('\n') + (messages.length ? '\n' : '');
    await atomic(logPath, logContent);
    await atomic(metaPath, JSON.stringify(meta));
    const saved = { ...meta, messages };
    this.#rooms.set(meta.id, saved);
    await this.writeIndex().catch(() => console.error('Failed to write rooms.json index'));
    return saved;
  }

  async cloneAttachmentForRoom(sourceRoomId, sourceAttId, targetRoomId) {
    const src = await this.getAttachment(sourceRoomId, sourceAttId);
    const newId = randomUUID();
    const newPath = join(this.attachDir, newId + '.' + src.ext);
    await copyFile(src.path, newPath);
    let wavPath = null;
    if (src.wavPath) {
      wavPath = join(this.attachDir, newId + '.wav');
      await copyFile(src.wavPath, wavPath).catch(() => { wavPath = null; });
    }
    let posterPath = null;
    if (src.posterPath) {
      posterPath = join(this.attachDir, newId + '.poster.jpg');
      await copyFile(src.posterPath, posterPath).catch(() => { posterPath = null; });
    }
    let sheetPath = null;
    if (src.sheetPath) {
      sheetPath = join(this.attachDir, newId + '.sheet.jpg');
      await copyFile(src.sheetPath, sheetPath).catch(() => { sheetPath = null; });
    }
    const baseUrl = '/api/rooms/' + targetRoomId + '/attachments/' + newId;
    const record = {
      ...src,
      id: newId,
      roomId: targetRoomId,
      path: newPath,
      url: baseUrl,
      posterPath,
      posterUrl: posterPath ? baseUrl + '?variant=poster' : null,
      sheetPath,
      sheetUrl: sheetPath ? baseUrl + '?variant=sheet' : null,
      wavPath,
      createdAt: now()
    };
    await atomic(join(this.attachDir, newId + '.json'), JSON.stringify(record));
    return {
      id: record.id, kind: record.kind, name: record.name, mime: record.mime, size: record.size,
      path: record.path, url: record.url,
      posterUrl: record.posterUrl, sheetPath: record.sheetPath, sheetUrl: record.sheetUrl, wavPath: record.wavPath,
      durationSec: record.durationSec, width: record.width, height: record.height
    };
  }

  async deleteRoom(id) {
    this.get(id);
    this.#rooms.delete(id);
    await safeUnlink(join(this.dir, id + '.meta.json'));
    await safeUnlink(join(this.dir, id + '.jsonl'));
    const entries = await readdir(this.attachDir).catch(() => []);
    for (const name of entries) {
      if (!name.endsWith('.json')) continue;
      const metaPath = join(this.attachDir, name);
      try {
        const record = JSON.parse(await readFile(metaPath, 'utf8'));
        if (record.roomId !== id) continue;
        await safeUnlink(record.path);
        await safeUnlink(record.wavPath);
        await safeUnlink(record.posterPath);
        await safeUnlink(record.sheetPath);
        await safeUnlink(metaPath);
      } catch { /* ignore unreadable sidecar */ }
    }
    await this.writeIndex().catch(() => console.error('Failed to update rooms.json after delete'));
    return { ok: true, id };
  }

  async export(id) {
    const room = this.get(id);
    await ensureLocalDir(this.exportDir);
    const title = room.title.normalize('NFKC').replace(/[^\p{L}\p{N}_-]+/gu, '_');
    const safe = [...title].slice(0, 48).join('').replace(/^_+|_+$/g, '') || 'topic';
    const date = new Date().toLocaleDateString('sv-SE');
    const path = join(this.exportDir, date + '_' + safe + '_' + id.slice(0, 8) + '.md');
    const out = ['# ' + room.title, '', '导出于 ' + now() + ' · 共 ' + room.messages.length + ' 条记录', ''];
    if (room.forkedFrom) {
      out.push('> 分叉自「' + room.forkedFrom.roomTitle + '」（截至 #' + room.forkedFrom.upToSeq + '）', '');
    }
    let lastRound;
    for (const m of room.messages) {
      if (m.roundId && m.roundId !== lastRound) {
        out.push('## 第 ' + m.meta.roundNumber + ' 轮 · ' + (MODES[m.mode] ?? m.mode), '');
      } else if (!m.roundId && lastRound) {
        out.push('## 群内留言', '');
      }
      lastRound = m.roundId;
      const who = m.kind === 'system' ? '再讨论' : this.#displayName(m.sender);
      const seconds = m.durationMs == null ? '' : ' · ' + (m.durationMs / 1000).toFixed(1) + 's';
      const threadTag = m.threadSeq ? ' [话题 #' + m.threadSeq + (m.meta?.alsoToMain ? ' · 同步主气泡' : '') + ']' : '';
      const targets = (m.mentions ?? []).map(a => '@' + this.#displayName(a)).join(' ');
      out.push('### ' + who + (m.kind === 'error' ? '（出错）' : '') + threadTag + ' · #' + m.seq + ' · ' + m.createdAt + seconds, '');
      if (targets) out.push('点名 ' + targets, '');
      if (m.quote) out.push('> 引用 #' + m.quote.seq + '（' + this.#displayName(m.quote.sender) + '）：' + m.quote.preview, '');
      if (m.attachments?.length) {
        const kinds = { image: '图片', video: '视频', audio: '语音' };
        for (const a of m.attachments) out.push('- [' + (kinds[a.kind] ?? '附件') + '] ' + a.name + '（`' + a.path + '`）');
        out.push('');
      }
      if (m.content) out.push(m.content, '');
      const reacts = room.reactions?.[String(m.seq)];
      if (reacts && Object.keys(reacts).length) {
        const line = Object.entries(reacts)
          .map(([emoji, actors]) => emoji + ' ' + actors.map(a => this.#displayName(a)).join('、'))
          .join(' ｜ ');
        out.push('> 表态：' + line, '');
      }
    }
    if (room.decisions?.length) {
      out.push('## 待决策与拍板记录', '');
      const labels = { open: '待拍板', approved: '已批准', rejected: '已否决', resolved: '已拍板', withdrawn: '已撤回' };
      for (const d of room.decisions) {
        const res = d.resolution ? ' → ' + d.resolution.label + (d.resolution.note ? '（' + d.resolution.note + '）' : '') : '';
        const scope = d.threadSeq ? '[话题 #' + d.threadSeq + '] ' : '';
        out.push('- [' + (labels[d.status] ?? d.status) + '] ' + scope + '**' + d.title + '**（提议：' + this.#displayName(d.proposer) + '）' + res);
      }
      out.push('');
    }
    const preview = out.join('\n');
    await atomic(path, preview);
    return { path, preview };
  }

  async saveAttachment(roomId, { buffer, contentType, rawName }) {
    this.get(roomId);
    const spec = mediaSpec(contentType);
    check(spec, '不支持的文件类型，仅支持常见图片、视频与音频格式', 415);
    check(buffer.length > 0, '上传的文件为空');
    const id = randomUUID();
    const name = sanitizeName(rawName, spec.ext);
    const filePath = join(this.attachDir, id + '.' + spec.ext);
    await writeFile(filePath, buffer, { flag: 'wx', mode: 0o600 });
    const extra = await enrichMedia(filePath, spec, { mock: this.mock });
    const baseUrl = '/api/rooms/' + roomId + '/attachments/' + id;
    const record = {
      id, roomId, kind: spec.kind, name, mime: spec.mime, ext: spec.ext, size: buffer.length,
      path: filePath, url: baseUrl,
      posterPath: extra.posterPath, posterUrl: extra.posterPath ? baseUrl + '?variant=poster' : null,
      sheetPath: extra.sheetPath, sheetUrl: extra.sheetPath ? baseUrl + '?variant=sheet' : null,
      wavPath: extra.wavPath,
      durationSec: extra.durationSec, width: extra.width, height: extra.height, hasAudio: extra.hasAudio,
      createdAt: now()
    };
    await atomic(join(this.attachDir, id + '.json'), JSON.stringify(record));
    return record;
  }

  async getAttachment(roomId, attId) {
    this.get(roomId);
    check(typeof attId === 'string' && uuidPattern.test(attId), '附件不存在', 404);
    let record;
    try { record = JSON.parse(await readFile(join(this.attachDir, attId + '.json'), 'utf8')); }
    catch { check(false, '附件不存在', 404); }
    check(record.roomId === roomId, '附件不存在', 404);
    return record;
  }

  async resolveAttachments(roomId, ids = []) {
    const out = [];
    for (const attId of ids) {
      const a = await this.getAttachment(roomId, attId);
      out.push({
        id: a.id, kind: a.kind, name: a.name, mime: a.mime, size: a.size,
        path: a.path, url: a.url,
        posterUrl: a.posterUrl, sheetPath: a.sheetPath, sheetUrl: a.sheetUrl, wavPath: a.wavPath,
        durationSec: a.durationSec, width: a.width, height: a.height
      });
    }
    return out;
  }
}
