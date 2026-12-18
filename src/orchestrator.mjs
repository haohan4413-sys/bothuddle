import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { acknowledge, buildPingTask, buildTask, deliveryFor, rememberSession, runAgent, sessionKey } from './adapters.mjs';
import { createMentionEngine, hasDoneMarker, hasMainSyncMarker, OWNER_ID, parseDecisionDirectives, parseReactionReply } from './mentions.mjs';
import { AgentError } from './process.mjs';
import { activePhaseOf, buildRound, enterPhase, isBlindTurn } from './round.mjs';
import { draft, now } from './store.mjs';
import { activityLogInput, attachmentIds, check, decisionCreateInput, decisionResolveInput, emojiField, forkInput, optionalText, pingInput, reactionInput, roomFields, seqField, statusInput, textField, turnOptions } from './validation.mjs';

const again = '请阅读最新各方发言，直接指出分歧、补充盲区或给出收敛建议，简洁不重复。';
const pending = t => ['pending', 'queued', 'running'].includes(t.status);
const ACK_EMOJIS = new Set(['👌', '👍', '✅']);
const MAX_STREAM_CHARS = 500_000;

function resolveThreadSeq(room, raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const seq = seqField(raw, '话题根消息序号');
  check(seq >= 1 && seq <= room.lastSeq, '没有这条话题根消息', 404);
  const target = room.messages[seq - 1];
  check(target.kind !== 'system', '系统提示不能作为话题起点');
  return target.threadSeq ?? target.seq;
}

function checkDecisionScope(room, actor, threadSeq) {
  const round = room.activeRound;
  if (actor === OWNER_ID || activePhaseOf(round)?.kind !== 'propose') return;
  check((round.threadSeq ?? null) !== (threadSeq ?? null), '独立提案阶段暂不能在当前话题提交或撤回决策卡', 409);
}

function resolveQuote(room, raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const seq = seqField(raw, '引用消息序号');
  check(seq >= 1 && seq <= room.lastSeq, '没有这条被引用消息', 404);
  const target = room.messages[seq - 1];
  return {
    seq: target.seq,
    sender: target.sender,
    preview: (target.content || (target.attachments?.length ? '[Attachment]' : '')).replace(/\s+/g, ' ').trim().slice(0, 140)
  };
}

function advanceSelfCursor(room, agent, message) {
  if (message.threadSeq) {
    const tKey = String(message.threadSeq);
    const prev = room.threadCursors?.[agent]?.[tKey] ?? 0;
    const hasUnread = room.messages.some(m => m.seq > prev && m.seq < message.seq
      && m.threadSeq === message.threadSeq && (m.sender !== agent || m.kind === 'error'));
    if (!hasUnread) {
      room.threadCursors ??= {};
      room.threadCursors[agent] ??= {};
      room.threadCursors[agent][tKey] = message.seq;
    }
    return;
  }
  const prev = room.lastSpokenSeq[agent] ?? 0;
  if (!room.messages.slice(prev).some(m => (!m.threadSeq || m.meta?.alsoToMain)
    && (m.sender !== agent || m.kind === 'error'))) room.lastSpokenSeq[agent] = message.seq;
}

function applyReaction(room, seq, actor, emoji, action = 'add') {
  check(seq >= 1 && seq <= room.lastSeq, '没有这条消息', 404);
  if (!room.reactions || typeof room.reactions !== 'object') room.reactions = {};
  const key = String(seq);
  const bucket = room.reactions[key] ?? (room.reactions[key] = {});
  const list = bucket[emoji] ?? [];
  const has = list.includes(actor);
  const want = action === 'toggle' ? !has : action === 'add';
  let next = list;
  if (want && !has) next = [...list, actor];
  else if (!want && has) next = list.filter(id => id !== actor);
  if (next.length) bucket[emoji] = next;
  else delete bucket[emoji];
  if (!Object.keys(bucket).length) delete room.reactions[key];
  return { roomId: room.id, seq, emoji, actor, added: want, reactions: room.reactions[key] ? { ...room.reactions[key] } : {} };
}

function parseReplyReact(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'string') return { emoji: emojiField(raw), seq: null };
  check(typeof raw === 'object' && !Array.isArray(raw), '表态参数无效');
  const emoji = emojiField(raw.emoji);
  const seq = raw.seq === undefined || raw.seq === null ? null : seqField(raw.seq);
  return { emoji, seq };
}

function messageFor(room, sender, kind, content, extra = {}) {
  const round = room.activeRound;
  return {
    seq: room.messages.length + 1, id: randomUUID(), createdAt: now(),
    roundId: round?.id ?? null, sender, kind, content, mentions: [], mode: round?.mode ?? null,
    meta: round ? { roundNumber: round.number } : {}, ...extra
  };
}

function pingBusy(room, key) {
  return room.pings?.some(p => p.agent === key && p.status === 'running');
}

function turnBusy(room, key, roster) {
  return room.activeRound?.turns.some(t => pending(t) && sessionKey(room, t.agent, roster) === key);
}

function takeConstraints(room) {
  const round = room.activeRound;
  const constraints = round.pendingConstraints ?? [];
  if (!constraints.length) return null;
  round.pendingConstraints = [];
  const text = constraints.length === 1
    ? '【阶段补充条件】' + constraints[0].content
    : '【阶段补充条件】\n' + constraints.map((c, i) => (i + 1) + '. ' + c.content).join('\n');
  return messageFor(room, OWNER_ID, 'message', text, {
    ...(round.threadSeq != null ? { threadSeq: round.threadSeq } : {}),
    meta: { roundNumber: round.number, phaseConstraint: true }
  });
}

function advance(room, latestSeq, desk, roster) {
  const started = [];
  const round = room.activeRound;
  if (!round) return started;
  const remaining = round.turns.filter(pending);
  if (round.threadSeq) for (const turn of remaining) turn.threadSeq = round.threadSeq;
  if (!remaining.length) {
    return started; // caller checks phase transition before clearing activeRound
  }
  const phase = activePhaseOf(round);
  const runMode = phase ? phase.mode : round.mode;
  const activeAgents = new Set(remaining.filter(t => t.status === 'queued' || t.status === 'running').map(t => t.agent));
  const candidates = runMode === 'parallel' ? remaining : remaining.slice(0, 1);
  for (const turn of candidates) {
    if (turn.status !== 'pending') continue;
    if (activeAgents.has(turn.agent) || (!desk.includes(turn.agent) && pingBusy(room, sessionKey(room, turn.agent, roster)))) continue;
    turn.status = desk.includes(turn.agent) ? 'queued' : 'running';
    turn.startedAt = now();
    turn.cutoffSeq = isBlindTurn(round, turn) ? (turn.phaseCutoffSeq ?? round.triggerSeq) : latestSeq;
    activeAgents.add(turn.agent);
    started.push(turn);
  }
  return started;
}

export class Orchestrator extends EventEmitter {
  #tail = Promise.resolve();
  #jobs = new Map();
  #streams = new Map();
  #streamTimers = new Map();
  #blindContexts = new Map();
  #statuses = new Map();
  #logs = new Map();
  #liveText = new Map();
  #statusTimers = new Map();
  #lastStatusSig = '';
  #closed = false;

  constructor(store, config, runner = runAgent) {
    super();
    this.store = store;
    this.config = config;
    this.roster = config.roster;
    this.mentionEngine = createMentionEngine(this.roster);
    this.desk = config.desk ?? [...this.roster.deskIds];
    this.runner = runner;
  }

  updateRoster(nextRoster) {
    this.roster = nextRoster;
    this.config = { ...this.config, roster: nextRoster };
    this.mentionEngine = createMentionEngine(nextRoster);
    this.store.setRoster(nextRoster);
    this.#emitStatusIfChanged();
  }

  #name(actor) {
    return this.roster.names[actor] ?? actor;
  }

  #write(action) {
    const operation = this.#tail.then(() => {
      check(!this.#closed, '服务正在关闭', 503);
      return action();
    });
    this.#tail = operation.catch(() => {});
    return operation;
  }

  #setStream(roomId, item, fullText) {
    const text = String(fullText ?? '').slice(0, MAX_STREAM_CHARS);
    if (!text) return;
    const entry = {
      roomId,
      turnId: item.id,
      agent: item.agent,
      threadSeq: item.threadSeq ?? null,
      text,
      updatedAt: now()
    };
    this.#streams.set(item.id, entry);
    if (!this.#streamTimers.has(item.id)) this.#publishStream(entry);
  }

  #publishStream(entry) {
    const { roomId, turnId } = entry;
    // Push the first chunk immediately, then coalesce bursts. If the provider
    // pauses, publish the last pending text without waiting for another chunk.
    const timer = setTimeout(() => {
      this.#streamTimers.delete(turnId);
      const latest = this.#streams.get(turnId);
      if (!this.#closed && latest && latest !== entry) this.#publishStream(latest);
    }, 30);
    timer.unref();
    this.#streamTimers.set(turnId, timer);
    this.emit('stream', roomId, entry);
  }

  #clearStream(roomId, turnId) {
    clearTimeout(this.#streamTimers.get(turnId));
    this.#streamTimers.delete(turnId);
    const had = this.#streams.delete(turnId);
    if (had) this.emit('stream-clear', roomId, { turnId });
  }

  activeStreams(roomId) {
    const out = [];
    for (const s of this.#streams.values()) {
      if (s.roomId === roomId) out.push(s);
    }
    return out;
  }

  pushStream(agent, input = {}) {
    // A reply or cancellation can be awaiting disk I/O. Validate the turn only
    // after that operation settles, so a late preview cannot revive it.
    return this.#write(() => {
      check(this.desk.includes(agent), '这位成员不走值班接单', 404);
      const { roomId, turnId, text, delta, replace } = input;
      check(typeof roomId === 'string' && typeof turnId === 'string', '缺少房间或发言标识');
      const room = this.store.get(roomId);
      const slot = room.activeRound?.turns.find(t => t.id === turnId) ?? room.pings?.find(p => p.id === turnId);
      check(slot && slot.agent === agent && slot.status === 'running', '任务未在进行中', 409);
      const append = replace === false || (replace === undefined && text === undefined);
      check(replace === undefined || typeof replace === 'boolean', '流式更新模式无效');
      check(append ? typeof delta === 'string' && text === undefined : typeof text === 'string' && delta === undefined,
        '请提供完整预览 text 或增量文本 delta');
      const next = append ? (this.#streams.get(turnId)?.text ?? '') + delta : text;
      if (next) this.#setStream(roomId, slot, next);
      else this.#clearStream(roomId, turnId);
      return { ok: true, length: Math.min(next.length, MAX_STREAM_CHARS) };
    });
  }

  #writeBusy(agentId, excludeRoomId) {
    const targetSpec = this.roster.get(agentId);
    if (!targetSpec?.canWrite) return false;
    for (const r of this.store.values()) {
      if (r.id === excludeRoomId || (r.writeMode ?? 'readonly') !== 'write') continue;
      if (r.activeRound?.turns.some(t => {
        if (!pending(t)) return false;
        const spec = this.roster.get(t.agent);
        return spec?.canWrite && (t.agent === agentId || (targetSpec.writableRoot && spec.writableRoot === targetSpec.writableRoot));
      })) return true;
    }
    return false;
  }

  #canStartTurns(room, agents) {
    for (const agent of agents) {
      if (this.desk.includes(agent)) continue;
      const key = sessionKey(room, agent, this.roster);
      if (pingBusy(room, key)) return false;
      if (room.writeMode === 'write' && this.#writeBusy(agent, room.id)) return false;
    }
    return true;
  }

  #extendActiveLeases(actor, durationMs, preferredRoomId = null) {
    if (!this.desk.includes(actor) || this.#closed) return Promise.resolve();
    return this.#write(async () => {
      const targetUntil = Date.now() + durationMs;
      for (const stored of this.store.values()) {
        if (preferredRoomId && stored.id !== preferredRoomId) continue;
        const hits = [
          ...(stored.activeRound?.turns ?? []),
          ...(stored.pings ?? [])
        ].filter(item => item.agent === actor && item.status === 'running');
        if (!hits.length) continue;
        const room = draft(stored);
        let changed = false;
        for (const item of [...(room.activeRound?.turns ?? []), ...(room.pings ?? [])]) {
          if (item.agent !== actor || item.status !== 'running') continue;
          const prev = item.leaseUntil ? Date.parse(item.leaseUntil) : 0;
          if (targetUntil > prev) {
            item.leaseUntil = new Date(targetUntil).toISOString();
            changed = true;
          }
        }
        if (changed) await this.store.save(room);
      }
    }).catch(() => {});
  }

  #activateDispatch(room, spec) {
    const { agent, order, mode, content, attachments, explicitThread = null, autoThread = true, alsoToMain = false } = spec;
    const nextSeq = room.lastSeq + 1;
    const roundThreadSeq = explicitThread ?? (autoThread ? nextSeq : null);
    room.activeRound = buildRound(room, {
      mode, order, triggerSeq: nextSeq, threadSeq: roundThreadSeq, dispatchedBy: agent
    });
    const message = messageFor(room, agent, 'message', content, {
      mentions: order, mode: room.activeRound.mode,
      ...(explicitThread != null ? { threadSeq: explicitThread } : {}),
      meta: {
        roundNumber: room.activeRound.number, dispatch: true,
        ...(explicitThread == null && roundThreadSeq != null ? { threadRoot: true } : {}),
        ...(alsoToMain ? { alsoToMain: true } : {})
      },
      ...(attachments?.length ? { attachments } : {})
    });
    if (this.mentionEngine.mentionsOwner(message.content)) message.meta.mentionsOwner = true;
    advanceSelfCursor(room, agent, message);
    if (explicitThread == null && roundThreadSeq != null) {
      room.threadCursors ??= {};
      room.threadCursors[agent] ??= {};
      room.threadCursors[agent][String(roundThreadSeq)] = message.seq;
    }
    return message;
  }

  async #drainQueuedDispatch(saved) {
    if (saved.activeRound || !saved.queuedDispatches?.length || this.#closed) return saved;
    const nextSpec = saved.queuedDispatches[0];
    if (!this.#canStartTurns(saved, nextSpec.order)) return saved;
    const room = draft(saved);
    const spec = room.queuedDispatches.shift();
    const message = this.#activateDispatch(room, spec);
    return this.#commit(room, message);
  }

  async #drainQueuedMessage(saved) {
    if (saved.activeRound || !saved.queuedMessages?.length || this.#closed) return saved;
    const nextSpec = saved.queuedMessages[0];
    if (!this.#canStartTurns(saved, nextSpec.order)) return saved;
    const room = draft(saved);
    const spec = room.queuedMessages.shift();
    if (spec.order.length) {
      room.activeRound = buildRound(room, {
        mode: spec.mode,
        order: spec.order,
        triggerSeq: room.lastSeq + 1,
        threadSeq: spec.threadSeq ?? null
      });
    }
    const message = messageFor(room, OWNER_ID, 'message', spec.content, {
      mentions: spec.order,
      mode: room.activeRound?.mode ?? spec.mode,
      ...(spec.threadSeq != null ? { threadSeq: spec.threadSeq } : {}),
      ...(spec.quote ? { quote: spec.quote } : {}),
      ...(spec.attachments?.length ? { attachments: spec.attachments } : {}),
      meta: {
        ...(room.activeRound ? { roundNumber: room.activeRound.number } : {}),
        ...(spec.alsoToMain ? { alsoToMain: true } : {}),
        fromQueue: true
      }
    });
    return this.#commit(room, message);
  }

  #checkTurns(room, agents) {
    for (const agent of agents) {
      if (this.desk.includes(agent)) continue;
      const key = sessionKey(room, agent, this.roster);
      check(!pingBusy(room, key), this.#name(agent) + ' 正在处理本群提醒，请稍后再试', 409);
      if (room.writeMode === 'write' && this.roster.canWrite(agent)) {
        check(!this.#writeBusy(agent, room.id), '另一个议题群里 ' + this.#name(agent) + ' 正在写隔离仓，请稍后再试', 409);
      }
    }
  }

  #freeze(room, item) {
    const snapshot = this.#blindContext(room, item);
    item.delivery ??= deliveryFor(snapshot?.room ?? room, item, this.desk.includes(item.agent),
      this.config.maxHistoryMessages, snapshot?.roster ?? this.roster);
  }

  #blindContext(room, turn) {
    if (!isBlindTurn(room.activeRound, turn)) return null;
    const snapshot = this.#blindContexts.get(room.id);
    return snapshot?.room.activeRound.id === room.activeRound.id ? snapshot : null;
  }

  #updateBlindContext(saved) {
    const round = saved.activeRound;
    if (!round?.turns.some(t => pending(t) && isBlindTurn(round, t))) {
      this.#blindContexts.delete(saved.id);
    } else if (this.#blindContexts.get(saved.id)?.room.activeRound.id !== round.id) {
      // RoomStore publishes a new immutable room on each save. Keep the original
      // view in memory so a delayed claim cannot see later reactions or decisions.
      this.#blindContexts.set(saved.id, {
        room: saved, roster: this.roster, statuses: { [OWNER_ID]: this.statuses()[OWNER_ID] }
      });
    }
  }

  #consumeNotices(room, agent, scope, matches) {
    if (!this.desk.includes(agent)) return false;
    const before = room.pings.length;
    room.pings = room.pings.filter(p => {
      if (p.agent !== agent || p.decisionId || (p.threadSeq ?? null) !== (scope ?? null)
        || !['receipt', 'notification'].includes(p.kind) || !matches(p.targetSeq)) return true;
      this.#rememberSilent(room, p, { dismissed: true, notification: 'none' });
      return false;
    });
    return before !== room.pings.length;
  }

  #advancePhase(saved) {
    const room = draft(saved);
    const message = takeConstraints(room);
    enterPhase(room.activeRound, room.activeRound.phaseIndex + 1, message?.seq ?? room.lastSeq);
    return this.#commit(room, message);
  }

  async #commit(room, message, pingsChanged = false, endReason = null) {
    const before = room.updatedAt ? this.store.get(room.id) : null;
    if (message?.kind === 'message') {
      pingsChanged = this.#consumeNotices(room, message.sender, message.threadSeq, seq => seq < message.seq) || pingsChanged;
    }
    const started = advance(room, message?.seq ?? room.lastSeq, this.desk, this.roster);
    // Clear activeRound immediately only for single-phase rounds with no remaining turns.
    if (room.activeRound && !room.activeRound.turns.some(pending)
      && (!room.activeRound.phases || (room.activeRound.phaseIndex ?? 0) + 1 >= room.activeRound.phases.length)) {
      room.activeRound = null;
    }
    for (const turn of started) if (turn.status === 'running') this.#freeze(room, turn);
    const cliPings = [];
    for (const ping of room.pings ?? []) {
      if (ping.status !== 'queued' || this.desk.includes(ping.agent)
        || turnBusy(room, ping.agent, this.roster) || turnBusy(room, sessionKey(room, ping.agent, this.roster), this.roster)) continue;
      if (pingBusy(room, ping.agent)) continue;
      ping.status = 'running';
      ping.startedAt = now();
      this.#freeze(room, ping);
      cliPings.push(ping);
    }
    const saved = await this.store.save(room, message);
    this.#updateBlindContext(saved);
    this.#endActivity(before, saved, message?.kind === 'error' ? '任务未完成' : endReason);
    const {
      id, title, effort, maxRelays = 3, writeMode = 'readonly',
      archived = false, archivedAt = null, updatedAt, activeRound, roundCount, queuedMessages = []
    } = saved;
    if (message) this.emit('event', id, 'message', message);
    if (message?.meta?.mentionsOwner) {
      this.emit('mention', {
        roomId: id, roomTitle: title, seq: message.seq, sender: message.sender,
        ...(message.threadSeq ? { threadSeq: message.threadSeq } : {}),
        preview: message.content.replace(/\s+/g, ' ').slice(0, 120)
      });
    }
    this.emit('event', id, 'round', { title, effort, maxRelays, writeMode, archived, archivedAt, updatedAt, activeRound, roundCount, queuedMessages });
    this.#emitStatusIfChanged();
    if (activeRound?.turns.some(t => t.status === 'queued')
      || saved.pings.some(p => p.status === 'queued' && this.desk.includes(p.agent))) this.emit('ready');
    if (cliPings.length || pingsChanged) {
      this.emit('event', id, 'pings', { pings: saved.pings });
    }
    for (const ping of cliPings) if (!this.#closed) this.#launchPing(saved, ping);
    for (const turn of started) {
      if (!this.desk.includes(turn.agent) && !this.#closed) this.#launch(saved, turn);
    }
    // Advance multi-phase Huddle cleanly once all turns in current phase finish.
    if (saved.activeRound && !saved.activeRound.turns.some(pending) && endReason !== '已停止本轮') {
      return this.#advancePhase(saved);
    }
    if (!saved.activeRound && endReason !== '已停止本轮') {
      if (saved.queuedMessages?.length) return this.#drainQueuedMessage(saved);
      if (saved.queuedDispatches?.length) return this.#drainQueuedDispatch(saved);
    }
    return saved;
  }

  queuedCounts() {
    const counts = Object.fromEntries(this.desk.map(id => [id, 0]));
    for (const room of this.store.values()) {
      for (const item of [...(room.activeRound?.turns ?? []), ...room.pings]) {
        if (item.status === 'queued' && this.desk.includes(item.agent)) counts[item.agent]++;
      }
    }
    return counts;
  }

  #emitStatusIfChanged() {
    const current = this.statuses();
    const sig = JSON.stringify([current, this.queuedCounts()]);
    if (sig === this.#lastStatusSig) return;
    this.#lastStatusSig = sig;
    this.emit('status', current);
  }

  async initStatuses() {
    const saved = await this.store.loadStatuses();
    for (const actor of this.roster.allActorIds) {
      const entry = saved[actor];
      if (!entry || !Number.isFinite(Date.parse(entry.updatedAt))) continue;
      const { updatedAt, expiresAt = null } = entry;
      if (expiresAt !== null && (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now())) continue;
      try {
        const { state, emoji, text, dnd, roomId } = statusInput(entry, actor);
        const badge = { state, emoji, text, dnd, roomId, updatedAt, expiresAt };
        this.#statuses.set(actor, badge);
        this.#armExpiry(actor, badge);
      } catch {
        console.warn('Skipping invalid persisted status for', actor);
      }
    }
  }

  #armExpiry(actor, badge) {
    clearTimeout(this.#statusTimers.get(actor));
    this.#statusTimers.delete(actor);
    if (this.#closed || badge.expiresAt === null) return;
    const timer = setTimeout(() => {
      this.#write(async () => {
        if (this.#statuses.get(actor) !== badge) return;
        if (Date.now() < badge.expiresAt) return this.#armExpiry(actor, badge);
        this.#statusTimers.delete(actor);
        this.#statuses.delete(actor);
        this.#emitStatusIfChanged();
        await this.store.saveStatuses(Object.fromEntries(this.#statuses));
      }).catch(() => {});
    }, Math.min(86_400_000, Math.max(0, badge.expiresAt - Date.now())));
    timer.unref();
    this.#statusTimers.set(actor, timer);
  }

  setStatus(actor, input) {
    return this.#write(async () => {
      check(this.roster.hasActor(actor), '未知成员', 404);
      const { ttlMs, log, ...fields } = statusInput(input, actor);
      const badge = { ...fields, updatedAt: now(), expiresAt: ttlMs === null ? null : Date.now() + ttlMs };
      await this.store.saveStatuses({ ...Object.fromEntries(this.#statuses), [actor]: badge });
      this.#statuses.set(actor, badge);
      this.#armExpiry(actor, badge);
      if (log && badge.state !== 'idle' && input.text?.trim()) this.#recordLog(actor, fields, 'manual');
      this.#emitStatusIfChanged();
      return this.statuses();
    });
  }

  #recordLog(actor, { text, roomId }, source) {
    const entries = this.#logs.get(actor) ?? [];
    const at = now();
    const cutoff = Date.parse(at) - 2000;
    if (entries.some(e => e.text === text && e.roomId === roomId && Date.parse(e.at) > cutoff)) return null;
    const entry = { at, text, roomId, source };
    this.#logs.set(actor, [...entries.slice(-19), entry]);
    return entry;
  }

  pushLog(actor, input, source = 'manual', taskId = null) {
    check(this.roster.hasActor(actor), '未知成员', 404);
    check(['manual', 'stream', 'auto'].includes(source), '日志来源无效');
    const data = activityLogInput(input);
    const active = this.#running().find(({ item, room }) => item.agent === actor
      && (!taskId || item.id === taskId) && (!data.roomId || data.roomId === room.id));
    if (taskId && !active) return null;
    data.roomId ??= active?.room.id ?? null;
    const entry = this.#recordLog(actor, data, source);
    if (!entry && (!active || this.#liveText.has(active.item.id))) return null;
    if (active && source !== 'auto') this.#liveText.set(active.item.id, entry ?? { at: now(), text: data.text });
    if (active && source === 'manual' && this.desk.includes(actor)) {
      void this.#extendActiveLeases(actor, 20 * 60_000, active.room.id);
    }
    this.#emitStatusIfChanged();
    return entry;
  }

  #running() {
    const tasks = [];
    for (const room of this.store.values()) {
      for (const item of [...(room.activeRound?.turns ?? []), ...room.pings]) {
        if (item.status === 'running') tasks.push({ item, room });
      }
    }
    return tasks;
  }

  #endActivity(before, saved, reason) {
    if (!before) return;
    const current = new Set([...(saved.activeRound?.turns ?? []), ...saved.pings].filter(pending).map(t => t.id));
    for (const item of [...(before.activeRound?.turns ?? []), ...before.pings]) {
      if (item.status !== 'running' || current.has(item.id)) continue;
      this.#liveText.delete(item.id);
      this.#clearStream(saved.id, item.id);
      const text = reason ?? (item.isPing ? 'Handled ping' : 'Reply submitted');
      this.#recordLog(item.agent, { text, roomId: saved.id }, 'auto');
    }
  }

  statuses() {
    const ts = Date.now();
    const out = {};
    const running = this.#running();
    for (const actor of this.roster.allActorIds) {
      const badge = this.#statuses.get(actor);
      const manual = badge && (!badge.expiresAt || ts < badge.expiresAt) ? badge : null;
      const logs = this.#logs.get(actor) ?? [];
      const active = running.filter(t => t.item.agent === actor);
      const latest = active.reduce((best, task) => {
        const at = this.#liveText.get(task.item.id)?.at ?? '';
        return !best || at > (this.#liveText.get(best.item.id)?.at ?? '') ? task : best;
      }, null);
      if (manual && (manual.state !== 'idle' || !latest)) {
        out[actor] = { ...manual, source: 'manual', roomId: manual.roomId ?? latest?.room.id ?? null, logs };
      } else if (latest) {
        const { item, room } = latest;
        const live = this.#liveText.get(item.id);
        const fallback = item.isPing
          ? (item.kind === 'interject' ? 'Replying to #' + item.targetSeq : 'Checking ping #' + item.targetSeq)
          : this.roster.canWrite(actor) && room.writeMode === 'write' ? 'Editing in sandbox' : 'Thinking…';
        out[actor] = {
          state: 'busy', emoji: '🛠️', dnd: false, source: 'auto', text: live?.text ?? fallback,
          roomId: room.id, updatedAt: live?.at ?? item.startedAt ?? null, logs
        };
      } else {
        out[actor] = {
          state: 'idle', emoji: '🟢', text: '空闲中', dnd: false, source: 'auto', roomId: null, updatedAt: null, logs
        };
      }
    }
    return out;
  }

  create(input) {
    return this.#write(() => {
      const fields = roomFields(input, true);
      if (fields.writeMode === 'write') check(this.roster.hasWriteMode, '当前未配置支持写隔离仓的成员');
      const lastSpokenSeq = Object.fromEntries(this.roster.agentIds.map(id => [id, 0]));
      return this.#commit({
        id: randomUUID(), ...fields, archivedAt: fields.archived ? now() : null, forkedFrom: null,
        createdAt: now(), agentSessions: {}, lastSpokenSeq,
        reactions: {}, pings: [], decisions: [], queuedDispatches: [], queuedMessages: [], unreadGaps: {}, threadCursors: {},
        roundCount: 0, lastSeq: 0, activeRound: null, messages: []
      });
    });
  }

  deleteRoom(id) {
    return this.#write(async () => {
      const room = this.store.get(id);
      check(!room.activeRound, '请先停止当前进行中的轮次再删除议题群', 409);
      const runningCliPing = (room.pings ?? []).some(p => p.status === 'running' && !this.desk.includes(p.agent));
      check(!runningCliPing, '有成员正在处理提醒，请稍后再删除', 409);
      const result = await this.store.deleteRoom(id);
      for (const ping of room.pings) this.#clearStream(id, ping.id);
      this.emit('deleted', id);
      this.#emitStatusIfChanged();
      return result;
    });
  }

  forkRoom(sourceId, rawInput = {}) {
    return this.#write(async () => {
      const source = this.store.get(sourceId);
      const { upToSeq, title, includeDecisions } = forkInput(rawInput, source.lastSeq);
      const newId = randomUUID();
      const copied = structuredClone(source.messages.slice(0, upToSeq));
      const clonedAtts = new Map();
      for (const m of copied) {
        if (!m.attachments?.length) continue;
        const nextAtts = [];
        for (const att of m.attachments) {
          if (!clonedAtts.has(att.id)) {
            clonedAtts.set(att.id, await this.store.cloneAttachmentForRoom(source.id, att.id, newId));
          }
          nextAtts.push(clonedAtts.get(att.id));
        }
        m.attachments = nextAtts;
      }
      const reactions = {};
      for (const [seqStr, map] of Object.entries(source.reactions ?? {})) {
        const seq = Number(seqStr);
        if (seq >= 1 && seq <= upToSeq) reactions[seqStr] = structuredClone(map);
      }
      const decisions = includeDecisions
        ? (source.decisions ?? [])
          .filter(d => d.sourceSeq == null || d.sourceSeq <= upToSeq)
          .map(d => ({ ...structuredClone(d), id: randomUUID() }))
        : [];
      const defaultSuffix = upToSeq < source.lastSeq ? ' · Fork #' + upToSeq : ' · Fork';
      const baseTitle = title || ([...source.title].slice(0, 100 - defaultSuffix.length).join('') + defaultSuffix);
      const lastSpokenSeq = Object.fromEntries(this.roster.agentIds.map(id => [id, 0]));
      const forked = {
        id: newId,
        title: baseTitle,
        effort: source.effort ?? 'high',
        maxRelays: source.maxRelays ?? 3,
        writeMode: 'readonly',
        archived: false,
        archivedAt: null,
        forkedFrom: {
          roomId: source.id,
          roomTitle: source.title,
          upToSeq,
          forkedAt: now()
        },
        createdAt: now(),
        agentSessions: {},
        lastSpokenSeq,
        reactions,
        pings: [],
        decisions,
        queuedDispatches: [],
        queuedMessages: [],
        unreadGaps: {},
        threadCursors: {},
        roundCount: source.roundCount ?? 0,
        lastSeq: copied.length,
        activeRound: null,
        messages: copied
      };
      return this.store.createWithMessages(forked);
    });
  }

  addConstraint(roomId, input = {}) {
    return this.#write(async () => {
      const room = draft(this.store.get(roomId));
      const round = room.activeRound;
      check(typeof input.roundId === 'string' && input.roundId.trim(), '缺少目标轮次标识 roundId');
      check(Number.isSafeInteger(input.phaseIndex), '缺少当前阶段编号 phaseIndex');
      check(round && round.phases && (round.phaseIndex ?? 0) + 1 < round.phases.length,
        '当前不在可追加下阶段条件的碰头会阶段', 409);
      check(round.id === input.roundId, '目标轮次已结束或已切换，补充条件未生效', 409);
      check((round.phaseIndex ?? 0) === input.phaseIndex, '当前阶段已推进，补充条件未生效', 409);
      const content = textField(input.content, '补充条件', 2000);
      round.pendingConstraints ??= [];
      check(round.pendingConstraints.length < 5, '待生效补充条件最多 5 条', 409);
      const entry = { id: randomUUID(), content, createdAt: now() };
      round.pendingConstraints.push(entry);
      const saved = await this.#commit(room);
      return { constraint: entry, activeRound: saved.activeRound };
    });
  }

  removeConstraint(roomId, constraintId, roundId) {
    return this.#write(async () => {
      const room = draft(this.store.get(roomId));
      const round = room.activeRound;
      check(typeof roundId === 'string' && roundId.trim(), '缺少目标轮次标识 roundId');
      check(round?.id === roundId, '目标轮次已结束或已切换', 409);
      check(round?.pendingConstraints?.some(c => c.id === constraintId), '没有这条待生效补充条件', 404);
      round.pendingConstraints = round.pendingConstraints.filter(c => c.id !== constraintId);
      const saved = await this.#commit(room);
      return { activeRound: saved.activeRound };
    });
  }

  synthesizeNow(roomId, input = {}) {
    return this.#write(async () => {
      const room = draft(this.store.get(roomId));
      const round = room.activeRound;
      const roundId = typeof input === 'string' ? input : input?.roundId;
      const phaseIndex = typeof input === 'object' && input !== null ? input.phaseIndex : undefined;
      check(typeof roundId === 'string' && roundId.trim(), '缺少目标轮次标识 roundId');
      check(round && round.id === roundId, '目标轮次已结束或已切换，未取消当前轮次', 409);
      if (round.phases?.length) {
        check(Number.isSafeInteger(phaseIndex), '多阶段碰头会提前收口须提供当前 phaseIndex');
        check((round.phaseIndex ?? 0) === phaseIndex, '讨论阶段已推进，请确认最新状态后再提前收口', 409);
      }
      check(!round.skippedToSynthesis && activePhaseOf(round)?.kind !== 'synthesize',
        '当前已进入收口阶段', 409);
      const runningOrPending = round.turns.filter(pending);
      await this.#cancel(runningOrPending);
      for (const t of runningOrPending) {
        this.#clearStream(room.id, t.id);
        t.status = 'skipped';
      }
      const constraintMsg = takeConstraints(room);
      round.skippedToSynthesis = true;
      if (round.phases?.length) {
        enterPhase(round, round.phases.length - 1, constraintMsg?.seq ?? room.lastSeq);
      } else {
        const agent = round.turns.at(-1)?.agent;
        check(agent && this.roster.hasAgent(agent), '没有可用的收口成员');
        round.turns.push({
          id: randomUUID(), agent, status: 'pending', phaseIndex: 0, phaseKind: 'synthesize', synthesize: true
        });
      }
      const saved = await this.#commit(room, constraintMsg);
      return { activeRound: saved.activeRound };
    });
  }

  editQueuedMessage(roomId, queueId, input = {}) {
    return this.#write(async () => {
      const room = draft(this.store.get(roomId));
      const item = (room.queuedMessages ?? []).find(q => q.id === queueId);
      check(item, '这条排队消息已执行或已取消', 404);
      check(input.expectedContent === undefined || input.expectedContent === item.content,
        '排队消息已在其他窗口修改，请核对后重新编辑', 409);
      const nextContent = 'content' in input ? optionalText(input.content, '消息') : item.content;
      check(nextContent || item.attachments?.length, '消息和附件不能同时为空');
      // Keep manual pill-selected targets separate from @mentions parsed from content so removing @a never leaves stale recipients.
      const rawTargets = 'targets' in input ? input.targets : (item.targets ?? []);
      const rawMode = 'mode' in input ? input.mode : item.mode;
      const { mode, targets } = turnOptions({ mode: rawMode, targets: rawTargets }, false, this.roster.agentIds);
      item.content = nextContent;
      item.mode = mode;
      item.targets = targets;
      item.order = this.mentionEngine.mentions(nextContent, targets);
      if (item.threadSeq != null) item.alsoToMain = Boolean(item.pinToMain || hasMainSyncMarker(nextContent));
      const saved = await this.#commit(room);
      return { queueItem: item, queuedMessages: saved.queuedMessages };
    });
  }

  cancelQueuedMessage(roomId, queueId) {
    return this.#write(async () => {
      const room = draft(this.store.get(roomId));
      const before = room.queuedMessages?.length ?? 0;
      room.queuedMessages = (room.queuedMessages ?? []).filter(q => q.id !== queueId);
      check(room.queuedMessages.length !== before, '这条排队消息已执行或已取消', 404);
      const saved = await this.#commit(room);
      return { queuedMessages: saved.queuedMessages };
    });
  }

  #pushDecision(room, proposer, rawInput) {
    const data = decisionCreateInput(rawInput, room.maxRelays ?? 3, this.roster.agentIds);
    if (data.sourceSeq !== null) check(data.sourceSeq <= room.lastSeq, '没有这条消息', 404);
    const explicitThread = resolveThreadSeq(room, rawInput?.threadSeq);
    const source = data.relay?.fromSeq ?? data.sourceSeq;
    const round = room.activeRound;
    const phase = activePhaseOf(round);
    // The proposal scope also applies before a Bridge claim and after an
    // individual reply, while the other invitees are still proposing.
    const participating = phase?.kind === 'propose' ? phase.order.includes(proposer)
      : round?.turns.some(t => t.agent === proposer && t.status === 'running');
    const inferred = participating ? round.threadSeq : null;
    const threadSeq = explicitThread ?? (source == null ? inferred : room.messages[source - 1]?.threadSeq) ?? null;
    for (const seq of [data.sourceSeq, data.relay?.fromSeq]) {
      if (seq == null) continue;
      check(seq <= room.lastSeq, '没有这条来源消息', 404);
      check(seq === threadSeq || (room.messages[seq - 1].threadSeq ?? null) === threadSeq, '来源消息不属于该话题');
    }
    checkDecisionScope(room, proposer, threadSeq);
    const relay = data.relay
      ? { ...data.relay, fromSeq: source ?? room.messages.findLast(m => (m.threadSeq ?? null) === threadSeq)?.seq ?? threadSeq, relayedBy: proposer }
      : null;
    const entry = {
      ...(relay ? { sourceRoundId: data.relay.fromSeq != null
        ? room.messages[relay.fromSeq - 1].roundId : room.activeRound?.id ?? null } : {}),
      ...(threadSeq != null ? { threadSeq } : {}),
      id: randomUUID(), kind: data.kind, title: data.title, detail: data.detail,
      proposer, sourceSeq: data.sourceSeq, status: 'open',
      options: data.options, relay, resolution: null,
      createdAt: now(), updatedAt: now()
    };
    room.decisions = [...(room.decisions ?? []), entry];
    return entry;
  }

  #notifyDecision(room, entry) {
    this.emit('event', room.id, 'decisions', { decisions: room.decisions });
    if (entry.proposer !== OWNER_ID) {
      this.emit('mention', {
        kind: 'decision', decisionId: entry.id,
        threadSeq: entry.threadSeq ?? null, sourceSeq: entry.sourceSeq,
        roomId: room.id, roomTitle: room.title, seq: 'decision-' + entry.id,
        sender: entry.proposer, preview: '⚖️ ' + entry.title
      });
    }
  }

  createDecision(roomId, proposer, input) {
    return this.#write(async () => {
      const room = draft(this.store.get(roomId));
      const entry = this.#pushDecision(room, proposer, input);
      const saved = await this.store.save(room);
      this.#notifyDecision(saved, entry);
      return { decision: entry, decisions: saved.decisions };
    });
  }

  withdrawDecision(roomId, decisionId, actor, reason = '') {
    return this.#write(async () => {
      const room = draft(this.store.get(roomId));
      const entry = room.decisions?.find(d => d.id === decisionId);
      check(entry, '没有这项待决策', 404);
      check(actor === OWNER_ID || actor === entry.proposer, '仅群主或提议人可撤回决策卡', 403);
      checkDecisionScope(room, actor, entry.threadSeq);
      check(entry.status === 'open', '这项决策已经处理或撤回', 409);
      const note = optionalText(reason, '撤回原因', 300);
      entry.status = 'withdrawn';
      entry.resolution = { optionId: 'withdrawn', label: '已撤回', note, by: actor, at: now() };
      entry.updatedAt = now();
      const saved = await this.store.save(room);
      this.emit('event', saved.id, 'decisions', { decisions: saved.decisions });
      return { decision: entry, decisions: saved.decisions };
    });
  }

  resolveDecision(roomId, decisionId, input) {
    return this.#write(async () => {
      const room = draft(this.store.get(roomId));
      const entry = room.decisions?.find(d => d.id === decisionId);
      check(entry, '没有这项待决策', 404);
      check(entry.status === 'open', '这项决策已经处理或撤回', 409);
      const { optionId, label, note, notifyProposer } = decisionResolveInput(input);
      if (entry.kind === 'relay_extend') {
        check(['approve', 'once', 'reject', 'dismiss'].includes(optionId), '续棒必须明确选择批准、只放行一棒或拒绝');
      }
      let chosen = null;
      if (optionId) {
        chosen = entry.options?.find(o => o.id === optionId) ?? null;
        if (!chosen && entry.kind === 'relay_extend' && ['reject', 'dismiss'].includes(optionId)) {
          chosen = { id: optionId, label: '先停，不续了' };
        }
        check(chosen, '所选决策项无效');
      }
      const chosenLabel = chosen?.label ?? (label || note);
      const resolution = { optionId: chosen?.id ?? 'custom', label: chosenLabel, note, by: OWNER_ID, at: now() };

      if (entry.kind === 'relay_extend') {
        if (resolution.optionId === 'dismiss' || resolution.optionId === 'reject') {
          entry.status = 'rejected';
          entry.resolution = resolution;
          entry.updatedAt = now();
          const saved = await this.store.save(room);
          this.emit('event', saved.id, 'decisions', { decisions: saved.decisions });
          return { decision: entry, decisions: saved.decisions, activeRound: saved.activeRound };
        }
        check(!room.activeRound || room.activeRound.id === entry.sourceRoundId,
          '当前轮次与申请来源不同，请先结束本轮', 409);
        const curPhase = activePhaseOf(room.activeRound);
        check(curPhase?.kind !== 'propose', '独立提案阶段暂不能续棒', 409);
        check(!room.activeRound || (!curPhase?.terminal && curPhase?.kind !== 'synthesize' && !room.activeRound.skippedToSynthesis),
          '当前轮次已进入终态收口阶段，请等待收口完成后再批准续棒（将自动开启新一轮）', 409);
        const granted = resolution.optionId === 'once' ? 1 : entry.relay.extraRelays;
        const targets = [...new Set(entry.relay.targets)].filter(id => this.roster.hasAgent(id)
          && !room.activeRound?.turns.some(t => t.agent === id && pending(t))).slice(0, granted);
        check(targets.length > 0, '目标成员已有发言位，请稍后再试', 409);
        this.#checkTurns(room, targets);
        entry.status = 'approved';
        entry.resolution = resolution;
        entry.updatedAt = now();
        const fromSeq = entry.relay?.fromSeq || entry.sourceSeq || room.lastSeq + 1;
        const relayedBy = entry.relay?.relayedBy ?? entry.proposer;
        const threadSeq = entry.threadSeq ?? (fromSeq <= room.lastSeq ? room.messages[fromSeq - 1]?.threadSeq ?? null : null);
        check(!room.activeRound || (room.activeRound.threadSeq ?? null) === threadSeq, '不能跨话题续棒', 409);
        const sysText = this.roster.owner.name + ' 批准「' + entry.title + '」→ ' + chosenLabel + (note ? '（' + note + '）' : '')
          + '，已继续唤醒 ' + targets.map(a => '@' + this.#name(a)).join(' ');
        if (room.activeRound) {
          room.activeRound.maxRelays = (room.activeRound.maxRelays ?? 0) + granted;
          if (curPhase) curPhase.maxRelays = room.activeRound.maxRelays;
          room.activeRound.relayCapped = false;
          for (const target of targets) {
            room.activeRound.relaysUsed = (room.activeRound.relaysUsed ?? 0) + 1;
            room.activeRound.turns.push({
              id: randomUUID(), agent: target, status: 'pending',
              ...(curPhase ? { phaseIndex: room.activeRound.phaseIndex, phaseKind: curPhase.kind } : {}),
              relayedBy: this.roster.hasAgent(relayedBy) ? relayedBy : undefined, fromSeq
            });
          }
        } else {
          room.activeRound = {
            id: randomUUID(), number: ++room.roundCount, mode: 'parallel', startedAt: now(),
            triggerSeq: room.lastSeq + 1, ...(threadSeq != null ? { threadSeq } : {}),
            maxRelays: granted, relaysUsed: targets.length, relayCapped: false,
            turns: targets.map(agent => ({
              id: randomUUID(), agent, status: 'pending',
              relayedBy: this.roster.hasAgent(relayedBy) ? relayedBy : undefined, fromSeq
            }))
          };
        }
        const activeThread = room.activeRound.threadSeq ?? threadSeq;
        const message = messageFor(room, OWNER_ID, 'system', sysText, {
          mentions: targets, mode: room.activeRound.mode,
          ...(activeThread != null ? { threadSeq: activeThread } : {}),
          meta: { roundNumber: room.activeRound.number, decisionId: entry.id }
        });
        const saved = await this.#commit(room, message);
        this.emit('event', saved.id, 'decisions', { decisions: saved.decisions });
        return { decision: entry, decisions: saved.decisions, message, activeRound: saved.activeRound };
      }

      const rejected = resolution.optionId === 'reject' || resolution.optionId === 'dismiss';
      entry.status = rejected ? 'rejected' : 'resolved';
      entry.resolution = resolution;
      entry.updatedAt = now();
      const isZh = /[\u4e00-\u9fff]/.test(entry.title + chosenLabel + note);
      const body = isZh
        ? '【拍板】' + entry.title + ' → **' + chosenLabel + '**' + (note ? '\n批示：' + note : '')
        : '[Decision] ' + entry.title + ' → **' + chosenLabel + '**' + (note ? '\nNote: ' + note : '');
      const proposer = this.roster.hasAgent(entry.proposer) ? entry.proposer : null;
      const wake = notifyProposer && proposer;
      const threadSeq = entry.threadSeq ?? (entry.sourceSeq && entry.sourceSeq <= room.lastSeq ? room.messages[entry.sourceSeq - 1]?.threadSeq ?? null : null);
      const startRound = wake && !room.activeRound;
      if (startRound) {
        this.#checkTurns(room, [proposer]);
        room.activeRound = {
          id: randomUUID(), number: ++room.roundCount, mode: 'parallel', startedAt: now(),
          triggerSeq: room.lastSeq + 1, ...(threadSeq != null ? { threadSeq } : {}),
          maxRelays: room.maxRelays ?? 3, relaysUsed: 0, relayCapped: false,
          turns: [{ id: randomUUID(), agent: proposer, status: 'pending' }]
        };
      }
      const sameRound = room.activeRound && (room.activeRound.threadSeq ?? null) === threadSeq;
      const message = messageFor(room, OWNER_ID, 'message', body, {
        mentions: startRound ? [proposer] : [],
        roundId: sameRound ? room.activeRound.id : null,
        mode: sameRound ? room.activeRound.mode : null,
        ...(threadSeq != null ? { threadSeq } : {}),
        meta: {
          ...(sameRound ? { roundNumber: room.activeRound.number } : {}),
          ...(threadSeq != null ? { alsoToMain: true } : {}),
          decisionId: entry.id
        }
      });
      const queuedPing = wake && !startRound;
      if (queuedPing) {
        room.pings.push({
          id: randomUUID(), isPing: true, agent: proposer, targetSeq: message.seq, decisionId: entry.id,
          ...(threadSeq != null ? { threadSeq } : {}),
          from: OWNER_ID, note: '已拍板：' + chosenLabel, status: 'queued',
          cutoffSeq: message.seq, createdAt: now(), startedAt: now()
        });
      }
      const saved = await this.#commit(room, message, queuedPing);
      this.emit('event', saved.id, 'decisions', { decisions: saved.decisions });
      return { decision: entry, decisions: saved.decisions, message, activeRound: saved.activeRound,
        notification: startRound ? 'turn' : queuedPing ? 'queued' : 'none' };
    });
  }

  #enqueueReceipt(room, { owner, from, seq, note, sourceSeq = null, done = false, threadSeq = null }) {
    if (!owner || owner === from || owner === OWNER_ID) return 'none';
    if (!this.desk.includes(owner)) return 'unsupported';
    const round = room.activeRound;
    const resolvedThread = threadSeq ?? room.messages[seq - 1]?.threadSeq ?? null;
    if ((round?.threadSeq ?? null) === resolvedThread && round?.turns.some(t => t.agent === owner && !t.delivery
      && (t.status === 'pending' || (t.status === 'queued' && t.cutoffSeq >= seq))
      && (t.fromSeq ?? round.triggerSeq) === seq)) return 'merged';
    const kind = done ? 'receipt' : 'notification';
    if (room.pings.some(p => p.agent === owner && p.targetSeq === seq && p.from === from
      && (p.threadSeq ?? null) === resolvedThread && p.kind === kind && p.sourceSeq === sourceSeq)) return 'merged';
    room.pings.push({
      id: randomUUID(), isPing: true, kind, agent: owner, targetSeq: seq,
      ...(resolvedThread != null ? { threadSeq: resolvedThread } : {}),
      from, note, sourceSeq, status: 'queued',
      cutoffSeq: Math.max(room.lastSeq, seq), createdAt: now(), startedAt: now()
    });
    return 'queued';
  }

  #rememberSilent(room, item, result) {
    room.silentReplies = [...(room.silentReplies ?? []).slice(-199), { id: item.id, agent: item.agent, result }];
  }

  react(roomId, rawSeq, actor, input) {
    return this.#write(async () => {
      const room = draft(this.store.get(roomId));
      const seq = seqField(rawSeq);
      const { emoji, action } = reactionInput(input, actor === OWNER_ID ? 'toggle' : 'add');
      const openTurn = this.desk.includes(actor)
        ? room.activeRound?.turns.find(t => t.agent === actor && ['queued', 'running'].includes(t.status))
        : null;
      const openTarget = openTurn ? (openTurn.fromSeq ?? room.activeRound.triggerSeq) : null;
      if (openTurn && action === 'add' && !input.keepOpen && openTarget === seq && ACK_EMOJIS.has(emoji)) {
        this.#freeze(room, openTurn);
        const finished = await this.#finish(room, openTurn, { ok: true, react: { emoji, seq } });
        return { ...finished.reaction, closedTurnId: openTurn.id, notification: finished.notification };
      }
      const result = applyReaction(room, seq, actor, emoji, action);
      if (this.desk.includes(actor) && action === 'add' && (emoji === '🛠️' || emoji === '⏳')) {
        const until = Date.now() + 20 * 60_000;
        for (const item of [...(room.activeRound?.turns ?? []), ...(room.pings ?? [])]) {
          if (item.agent !== actor || item.status !== 'running') continue;
          const prev = item.leaseUntil ? Date.parse(item.leaseUntil) : 0;
          if (until > prev) item.leaseUntil = new Date(until).toISOString();
        }
      }
      const saved = await this.store.save(room);
      this.emit('event', saved.id, 'reaction', result);
      return openTurn ? { ...result, openTurnId: openTurn.id } : result;
    });
  }

  ping(roomId, rawSeq, from, input) {
    return this.#write(async () => {
      const room = draft(this.store.get(roomId));
      const seq = seqField(rawSeq);
      check(seq >= 1 && seq <= room.lastSeq, '没有这条消息', 404);
      const { target, note } = pingInput(input, this.roster.agentIds);
      check(target !== from, '不用敲自己');
      const pings = room.pings ?? [];
      const targetThread = resolveThreadSeq(room, input.threadSeq) ?? room.messages[seq - 1]?.threadSeq ?? null;
      check(seq === targetThread || (room.messages[seq - 1].threadSeq ?? null) === targetThread, '提醒目标不属于该话题');
      check(!pings.some(p => p.agent === target && p.targetSeq === seq && (p.threadSeq ?? null) === targetThread
        && !p.kind && !p.decisionId), '已经敲过这位成员了，请稍候', 409);
      const isDesk = this.desk.includes(target);
      if (!isDesk) {
        const busyInRoom = turnBusy(room, sessionKey(room, target, this.roster), this.roster) || pingBusy(room, target)
          || pings.some(p => p.agent === target && p.status === 'queued');
        check(!busyInRoom, this.#name(target) + ' 正在本群忙着，请等这一轮结束再敲', 409);
      }
      const entry = {
        id: randomUUID(), isPing: true, agent: target, targetSeq: seq,
        ...(targetThread != null ? { threadSeq: targetThread } : {}),
        from, note, status: isDesk ? 'queued' : 'running',
        cutoffSeq: room.lastSeq, createdAt: now(), startedAt: now()
      };
      if (!isDesk) this.#freeze(room, entry);
      room.pings = [...pings, entry];
      const saved = await this.store.save(room);
      this.emit('event', saved.id, 'pings', { pings: saved.pings });
      this.#emitStatusIfChanged();
      if (isDesk) this.emit('ready');
      else if (!this.#closed) this.#launchPing(saved, entry);
      return { ping: entry, pings: saved.pings };
    });
  }

  cancelPing(roomId, pingId) {
    return this.#write(async () => {
      const room = draft(this.store.get(roomId));
      const hit = room.pings?.find(p => p.id === pingId);
      check(hit, '这条提醒已结束', 404);
      await this.#cancel([hit]);
      room.pings = room.pings.filter(p => p.id !== pingId);
      const saved = await this.#commit(room, null, true, '已取消提醒');
      return { pings: saved.pings };
    });
  }

  #launchPing(room, ping) {
    this.#launch({ ...room, writeMode: 'readonly' }, ping);
  }

  async #finishPing(room, ping, { ok, content, sessionId, react, dismiss = false, done: explicitDone, alsoToMain: explicitMain }) {
    room.pings = (room.pings ?? []).filter(p => p.id !== ping.id);
    this.#clearStream(room.id, ping.id);
    const isReceipt = ping.kind === 'receipt' || ping.kind === 'notification';
    const reactSpec = ok && !dismiss ? (react ?? parseReactionReply(content)) : null;
    const threadSeq = ping.threadSeq ?? null;
    if (ok && sessionId) rememberSession(room, ping, sessionId);
    let notification = 'none';
    let message, reaction;
    if (reactSpec) {
      const targetSeq = reactSpec.seq && reactSpec.seq <= room.lastSeq ? reactSpec.seq : ping.targetSeq;
      reaction = applyReaction(room, targetSeq, ping.agent, reactSpec.emoji, 'add');
      if (!isReceipt && reactSpec.emoji === '✅') {
        notification = this.#enqueueReceipt(room, {
          owner: ping.from, from: ping.agent, seq: targetSeq, sourceSeq: ping.targetSeq, done: true, threadSeq,
          note: '已在 #' + targetSeq + ' 贴了 ✅ 完活标记'
        });
      }
    } else if (!dismiss) {
      const done = ok && (explicitDone || hasDoneMarker(content));
      const alsoToMain = Boolean(threadSeq && ok && (explicitMain || hasMainSyncMarker(content)));
      message = messageFor(room, ping.agent, ok ? 'message' : 'error', content, {
        roundId: null, mode: null,
        ...(threadSeq != null ? { threadSeq } : {}),
        durationMs: Math.max(0, Date.now() - Date.parse(ping.startedAt)),
        meta: {
          pingId: ping.id, pingSeq: ping.targetSeq, pingFrom: ping.from,
          ...(ping.kind === 'interject' ? { interjectReply: true } : {}),
          ...(done ? { done: true } : {}),
          ...(alsoToMain ? { alsoToMain: true } : {}),
          ...(ok && this.mentionEngine.mentionsOwner(content) ? { mentionsOwner: true } : {})
        }
      });
      if (ok && !isReceipt) {
        notification = this.#enqueueReceipt(room, {
          owner: ping.from, from: ping.agent, seq: message.seq, sourceSeq: ping.targetSeq, done, threadSeq,
          note: done ? '已完成你在 #' + ping.targetSeq + ' 派的活' : '已回复你在 #' + ping.targetSeq + ' 的提醒'
        });
      }
    }
    if (ok) acknowledge(room, ping, message);
    const result = { notification, ...(message ? { message } : reaction ? { reaction } : { dismissed: true }) };
    if (message) message.meta.notification = notification;
    else this.#rememberSilent(room, ping, result);
    const saved = await this.#commit(room, message, true);
    if (reaction) this.emit('event', saved.id, 'reaction', reaction);
    return result;
  }

  patch(id, input) {
    return this.#write(() => {
      const room = draft(this.store.get(id));
      const fields = roomFields(input);
      if ('writeMode' in fields && fields.writeMode !== (room.writeMode ?? 'readonly')) {
        if (fields.writeMode === 'write') check(this.roster.hasWriteMode, '当前未配置支持写隔离仓的成员');
        check(!room.activeRound, '本轮结束后再切换写仓权限', 409);
      }
      if ('archived' in fields && fields.archived !== Boolean(room.archived)) {
        if (fields.archived) check(!room.activeRound, '请先停止当前进行中的轮次再归档', 409);
        fields.archivedAt = fields.archived ? now() : null;
      }
      Object.assign(room, fields);
      return this.#commit(room);
    });
  }

  post(id, input, next = false) {
    return this.#write(async () => {
      const room = draft(this.store.get(id));
      check(!room.archived, '此议题群已归档，请先取消归档再发消息', 409);
      const queueMode = Boolean(room.activeRound && !next && input.queue === true);
      const interjecting = Boolean(room.activeRound && !next && !queueMode && input.interject === true);
      if (!interjecting && !queueMode) check(!room.activeRound, '这一轮仍在进行，请等候或先停止本轮', 409);
      const { mode, targets } = turnOptions(input, next, this.roster.agentIds);
      if (next) check(room.lastSeq, '请先在群里发一条消息');
      const threadSeq = resolveThreadSeq(room, input.threadSeq);
      const quote = next ? null : resolveQuote(room, input.quoteSeq);
      const attIds = next ? [] : attachmentIds(input.attachmentIds);
      const content = next
        ? textField(input.prompt === undefined ? again : input.prompt, '续轮要求')
        : optionalText(input.content, '消息');
      check(content || attIds.length, '消息和附件不能同时为空');
      const alsoToMain = threadSeq && !next && (input.alsoToMain === true || hasMainSyncMarker(content));
      const attachments = attIds.length ? await this.store.resolveAttachments(id, attIds) : [];
      let order = next ? targets : this.mentionEngine.mentions(content, targets);
      if (next && input.phaseKind === 'critique' && input.synthesizeLast) {
        const review = this.mentionEngine.mainCritique(room.messages);
        check(threadSeq == null && review && review.roundId === input.sourceRoundId,
          '原提案已变化或不足两人，请重新确认交锋成员', 409);
        order = review.targets;
      }

      if (queueMode) {
        const list = room.queuedMessages ?? [];
        check(list.length < 5, '排队消息已满（最多 5 条）', 409);
        const queued = {
          id: randomUUID(),
          content,
          mode,
          targets,
          order,
          ...(threadSeq != null && input.alsoToMain === true ? { pinToMain: true } : {}),
          ...(threadSeq != null ? { threadSeq } : {}),
          ...(quote ? { quote } : {}),
          ...(attachments.length ? { attachments } : {}),
          ...(alsoToMain ? { alsoToMain: true } : {}),
          createdAt: now()
        };
        room.queuedMessages = [...list, queued];
        const saved = await this.#commit(room);
        return { queued: true, queueItem: queued, queuedMessages: saved.queuedMessages, activeRound: saved.activeRound };
      }

      if (interjecting) {
        const message = messageFor(room, OWNER_ID, 'message', content, {
          roundId: null, mode: null, mentions: order,
          ...(threadSeq != null ? { threadSeq } : {}),
          ...(quote ? { quote } : {}),
          ...(attachments.length ? { attachments } : {}),
          meta: {
            interject: true,
            ...(alsoToMain ? { alsoToMain: true } : {})
          }
        });
        const woken = [], busy = [];
        const pings = [...(room.pings ?? [])];
        for (const agent of order) {
          const isDesk = this.desk.includes(agent);
          const isBusy = isDesk
            ? (room.activeRound?.turns ?? []).some(t => t.agent === agent && (t.status === 'queued' || t.status === 'running'))
            : (turnBusy(room, sessionKey(room, agent, this.roster), this.roster) || turnBusy(room, agent, this.roster) || pingBusy(room, agent)
              || pings.some(p => p.agent === agent && p.status === 'queued'));
          if (isBusy) {
            busy.push(agent);
            continue;
          }
          pings.push({
            id: randomUUID(), isPing: true, kind: 'interject', agent, targetSeq: message.seq,
            ...(threadSeq != null ? { threadSeq } : {}),
            from: OWNER_ID, note: '插话点名，请直接回复（不打断当前轮次）',
            status: 'queued', cutoffSeq: message.seq, createdAt: now(), startedAt: now()
          });
          woken.push(agent);
        }
        if (woken.length) room.pings = pings;
        const saved = await this.#commit(room, message, woken.length > 0);
        return { message, activeRound: saved.activeRound, interjected: true, woken, busy };
      }

      this.#checkTurns(room, order);
      if (order.length) {
        room.activeRound = buildRound(room, {
          mode,
          order,
          triggerSeq: room.lastSeq + 1,
          threadSeq,
          phaseKind: next && input.phaseKind === 'critique' ? 'critique' : null,
          synthesizeLast: Boolean(next && input.synthesizeLast)
        });
      }
      const extra = {
        mentions: order, mode: room.activeRound?.mode ?? mode,
        ...(threadSeq != null ? { threadSeq } : {}),
        ...(quote ? { quote } : {}),
        ...(attachments.length ? { attachments } : {}),
        meta: {
          ...(room.activeRound ? { roundNumber: room.activeRound.number } : {}),
          ...(alsoToMain ? { alsoToMain: true } : {})
        }
      };
      const message = messageFor(room, OWNER_ID, next ? 'system' : 'message', content, extra);
      const saved = await this.#commit(room, message);
      return { message, activeRound: saved.activeRound };
    });
  }

  #launch(room, item) {
    const snapshot = this.#blindContext(room, item);
    const config = snapshot ? { ...this.config, roster: snapshot.roster } : this.config;
    const controller = new AbortController();
    const { signal } = controller;
    this.#liveText.delete(item.id);
    let accepting = true;
    const options = {
      statuses: snapshot?.statuses ?? this.statuses(),
      onProgress: text => {
        if (accepting && !signal.aborted && !this.#closed) {
          this.pushLog(item.agent, { text, roomId: room.id }, 'stream', item.id);
        }
      },
      onDelta: (_delta, fullText) => {
        if (!accepting || signal.aborted || this.#closed) return;
        if (fullText) this.#setStream(room.id, item, fullText);
        else this.#clearStream(room.id, item.id);
      }
    };
    const result = Promise.resolve().then(() => this.runner(config, snapshot?.room ?? room, item, signal, options))
      .then(data => ({ ok: true, ...data }), error => ({
        ok: false, content: error instanceof AgentError ? error.message : '成员调用失败，请检查本地配置'
      })).finally(() => { accepting = false; });
    this.#jobs.set(item.id, { controller, result });
    result.then(reply => {
      if (signal.aborted || this.#closed) {
        this.#clearStream(room.id, item.id);
        return;
      }
      return this.#write(() => {
        const current = draft(this.store.get(room.id));
        const slots = item.isPing ? current.pings : current.activeRound?.turns;
        const slot = slots?.find(t => t.id === item.id);
        if (slot?.status !== 'running' || signal.aborted) {
          this.#clearStream(room.id, item.id);
          return;
        }
        return item.isPing ? this.#finishPing(current, slot, reply) : this.#finish(current, slot, reply);
      });
    }).catch(() => {
      this.#clearStream(room.id, item.id);
      if (!this.#closed) console.error('Failed to persist agent reply');
    }).finally(() => {
      this.#jobs.delete(item.id);
      this.#liveText.delete(item.id);
    });
  }

  async #finish(room, turn, { ok, content, sessionId, react, dismiss = false, done: explicitDone, alsoToMain: explicitMain }) {
    this.#clearStream(room.id, turn.id);
    const reactSpec = ok && !dismiss ? (react ?? parseReactionReply(content)) : null;
    const key = sessionKey(room, turn.agent, this.roster);
    const threadSeq = room.activeRound?.threadSeq ?? null;
    const isSynthesis = Boolean(turn.synthesize || turn.phaseKind === 'synthesize');
    if (ok && sessionId) rememberSession(room, turn, sessionId);
    if (ok && (dismiss || reactSpec)) {
      if (isSynthesis) {
        // Synthesis is terminal and must produce an explicit synthesis message; lightweight reactions/dismissals cannot silently end the huddle.
        ok = false;
        content = this.#name(turn.agent) + ' 在收口阶段仅返回了表态或空回复，未产出收口结论；请重试收口或直接拍板。';
      } else {
        const result = { notification: 'none' };
        if (dismiss) result.dismissed = true;
        else {
          const fallbackSeq = turn.fromSeq ?? room.activeRound.triggerSeq;
          const targetSeq = reactSpec.seq && reactSpec.seq <= room.lastSeq ? reactSpec.seq : fallbackSeq;
          result.reaction = applyReaction(room, targetSeq, turn.agent, reactSpec.emoji, 'add');
          if (reactSpec.emoji === '✅' && turn.relayedBy) {
            result.notification = this.#enqueueReceipt(room, {
              owner: turn.relayedBy, from: turn.agent, seq: targetSeq, sourceSeq: turn.fromSeq ?? null,
              done: true, threadSeq, note: '已在 #' + targetSeq + ' 贴了 ✅ 完活标记'
            });
          }
        }
        turn.status = 'done';
        const visible = acknowledge(room, turn);
        const seen = new Set(visible.map(m => m.seq));
        const consumed = turn.claimedAt && this.#consumeNotices(room, turn.agent, threadSeq, seq => seen.has(seq));
        this.#rememberSilent(room, turn, result);
        const saved = await this.#commit(room, null, consumed || result.notification === 'queued');
        if (result.reaction) this.emit('event', saved.id, 'reaction', result.reaction);
        return result;
      }
    }
    const alsoToMain = Boolean(threadSeq && ok && (explicitMain || hasMainSyncMarker(content)));
    const message = messageFor(room, turn.agent, ok ? 'message' : 'error', content, {
      ...(threadSeq != null ? { threadSeq } : {}),
      durationMs: Math.max(0, Date.now() - Date.parse(turn.startedAt))
    });
    message.meta.turnId = turn.id;
    if (turn.phaseKind) message.meta.phaseKind = turn.phaseKind;
    if (turn.synthesize) message.meta.synthesize = true;
    if (turn.relayedBy) message.meta.relayedBy = turn.relayedBy;
    if (ok && (explicitDone || hasDoneMarker(content))) message.meta.done = true;
    if (alsoToMain) message.meta.alsoToMain = true;
    turn.status = ok ? 'done' : 'error';
    if (ok) {
      if (this.mentionEngine.mentionsOwner(content)) message.meta.mentionsOwner = true;
      if (key !== turn.agent) message.meta.sessionKey = key;
      acknowledge(room, turn, message);
      const round = room.activeRound;
      const phase = activePhaseOf(round);
      const turnPhaseKind = turn.phaseKind ?? phase?.kind ?? null;
      const maxRelays = phase ? phase.maxRelays : (round?.maxRelays ?? 0);
      const allowRelays = Boolean(round && maxRelays > 0 && turnPhaseKind !== 'propose' && !isSynthesis);
      const allowDecisions = turnPhaseKind !== 'propose';
      const createdDecisions = [];
      let decisionsChanged = false;
      if (allowRelays) {
        const relayed = [];
        const blockedRelays = [];
        for (const target of this.mentionEngine.relayMentions(content, turn.agent)) {
          if ((room.writeMode ?? 'readonly') === 'write' && this.#writeBusy(target, room.id)) continue;
          const runMode = phase ? phase.mode : round.mode;
          const alreadyPending = round.turns.some(
            t => t.agent === target && t.status === 'pending' && (runMode === 'sequential' || t.relayedBy)
          );
          if (alreadyPending) continue;
          if ((round.relaysUsed ?? 0) >= maxRelays) {
            round.relayCapped = true;
            blockedRelays.push(target);
            continue;
          }
          round.relaysUsed = (round.relaysUsed ?? 0) + 1;
          round.turns.push({
            id: randomUUID(), agent: target, status: 'pending',
            ...(phase ? { phaseIndex: round.phaseIndex, phaseKind: phase.kind } : {}),
            relayedBy: turn.agent, fromSeq: message.seq
          });
          relayed.push(target);
        }
        if (relayed.length) message.mentions = relayed;
        if (blockedRelays.length) {
          const extra = Math.max(1, room.maxRelays ?? maxRelays ?? 3);
          const alreadyOpen = (room.decisions ?? []).some(
            d => d.status === 'open' && d.kind === 'relay_extend' && d.sourceSeq === message.seq
          );
          if (!alreadyOpen) {
            const entry = {
              id: randomUUID(), kind: 'relay_extend', sourceRoundId: round.id,
              ...(threadSeq != null ? { threadSeq } : {}),
              title: '是否继续接力 +' + extra + ' 棒？',
              detail: this.#name(turn.agent) + ' 在第 #' + message.seq + ' 条想继续接力给 '
                + blockedRelays.map(a => '@' + this.#name(a)).join(' ')
                + '，但本轮 ' + round.relaysUsed + '/' + maxRelays + ' 棒接力已用完。',
              proposer: turn.agent, sourceSeq: message.seq, status: 'open',
              options: [
                { id: 'approve', label: '批准续 ' + extra + ' 棒并继续', style: 'primary' },
                { id: 'once', label: '只放行这 1 棒', style: 'default' },
                { id: 'dismiss', label: '先停，不续了', style: 'ghost' }
              ],
              relay: { extraRelays: extra, targets: blockedRelays, fromSeq: message.seq, relayedBy: turn.agent },
              resolution: null, createdAt: now(), updatedAt: now()
            };
            room.decisions = [...(room.decisions ?? []), entry];
            createdDecisions.push(entry);
            decisionsChanged = true;
          }
        }
      }
      const directives = allowDecisions ? parseDecisionDirectives(content) : { create: [], withdraw: [] };
      for (const wid of directives.withdraw) {
        const hit = (room.decisions ?? []).find(d => d.id === wid && d.status === 'open'
          && d.proposer === turn.agent && (d.threadSeq ?? null) === threadSeq);
        if (hit) {
          hit.status = 'withdrawn';
          hit.resolution = { optionId: 'withdrawn', label: '已撤回', note: '由 ' + this.#name(turn.agent) + ' 自行撤回', by: turn.agent, at: now() };
          hit.updatedAt = now();
          decisionsChanged = true;
        }
      }
      for (const item of directives.create.slice(0, 3)) {
        try {
          const data = decisionCreateInput({ ...item, sourceSeq: message.seq }, room.maxRelays ?? 3, this.roster.agentIds);
          const entry = {
            id: randomUUID(), kind: data.kind, title: data.title, detail: data.detail,
            ...(threadSeq != null ? { threadSeq } : {}),
            proposer: turn.agent, sourceSeq: message.seq, status: 'open',
            options: data.options, relay: null, resolution: null,
            createdAt: now(), updatedAt: now()
          };
          room.decisions = [...(room.decisions ?? []), entry];
          createdDecisions.push(entry);
          decisionsChanged = true;
        } catch { /* ignore malformed directive line */ }
      }
      const done = !!message.meta.done;
      const notification = this.#enqueueReceipt(room, {
        owner: turn.relayedBy, from: turn.agent, seq: message.seq, sourceSeq: turn.fromSeq ?? null, done, threadSeq,
        note: done ? '已完成你在 #' + turn.fromSeq + ' 派的活' : '已回复你在 #' + turn.fromSeq + ' 的接力'
      });
      if (notification !== 'none') message.meta.notification = notification;
      const saved = await this.#commit(room, message, notification === 'queued');
      if (decisionsChanged) this.emit('event', saved.id, 'decisions', { decisions: saved.decisions });
      for (const entry of createdDecisions) {
        this.emit('mention', {
          kind: 'decision', decisionId: entry.id,
          threadSeq: entry.threadSeq ?? null, sourceSeq: entry.sourceSeq,
          roomId: saved.id, roomTitle: saved.title, seq: 'decision-' + entry.id,
          sender: entry.proposer, preview: '⚖️ ' + entry.title
        });
      }
      return { message, notification };
    }
    await this.#commit(room, message);
    return { message, notification: 'none' };
  }

  async #cancel(turns) {
    const jobs = turns ? turns.map(t => this.#jobs.get(t.id)).filter(Boolean) : [...this.#jobs.values()];
    for (const job of jobs) job.controller.abort();
    await Promise.all(jobs.map(job => job.result));
  }

  stop(id, roundId) {
    return this.#write(async () => {
      const room = draft(this.store.get(id));
      const round = room.activeRound;
      check(round && (roundId === undefined || round.id === roundId), '这一轮已结束', 409);
      await this.#cancel(round.turns);
      for (const t of round.turns) this.#clearStream(room.id, t.id);
      room.activeRound = null;
      room.queuedDispatches = [];
      room.queuedMessages = [];
      await this.#commit(room, null, false, '已停止本轮');
      return { activeRound: null };
    });
  }

  skip(id, turnId) {
    return this.#write(async () => {
      const room = draft(this.store.get(id));
      const turn = room.activeRound?.turns.find(t => t.id === turnId);
      check(turn && pending(turn), '这次发言已结束', 409);
      await this.#cancel([turn]);
      this.#clearStream(room.id, turn.id);
      turn.status = 'skipped';
      const saved = await this.#commit(room, null, false, '已跳过本次发言');
      return { activeRound: saved.activeRound };
    });
  }

  claim(signal, leaseMs, agent) {
    return this.#write(async () => {
      let selected, retryMs = Infinity;
      const consider = (room, item, isPing) => {
        const leaseEnd = Math.max(
          item.claimedAt ? Date.parse(item.claimedAt) + leaseMs : 0,
          item.leaseUntil ? Date.parse(item.leaseUntil) : 0
        );
        const left = leaseEnd > 0 ? leaseEnd - Date.now() : 0;
        if (left > 0) retryMs = Math.min(retryMs, left);
        else if (!selected || item.startedAt < selected.item.startedAt) selected = { room, item, isPing };
      };
      for (const room of this.store.values()) {
        const turn = room.activeRound?.turns.find(t => t.agent === agent && ['queued', 'running'].includes(t.status));
        if (turn) consider(room, turn, false);
        // Do not deliver a second task with live history to a blind participant.
        if (turn && isBlindTurn(room.activeRound, turn)) continue;
        for (const p of room.pings ?? []) {
          if (p.agent === agent && ['queued', 'running'].includes(p.status)) consider(room, p, true);
        }
      }
      if (!selected || signal.aborted) return { retryMs };
      const room = draft(selected.room);
      if (selected.isPing) {
        const ping = room.pings.find(p => p.id === selected.item.id);
        this.#freeze(room, ping);
        ping.status = 'running';
        ping.claimedAt = now();
        delete ping.leaseUntil;
        ping.deliveries = (ping.deliveries ?? 0) + 1;
        const redelivered = ping.deliveries - 1;
        const saved = await this.store.save(room);
        this.emit('event', saved.id, 'pings', { pings: saved.pings });
        this.#emitStatusIfChanged();
        if (signal.aborted) {
          const released = draft(this.store.get(room.id));
          const slot = released.pings?.find(p => p.id === ping.id);
          if (slot) {
            slot.status = 'queued';
            delete slot.claimedAt;
            slot.deliveries = Math.max(0, (slot.deliveries ?? 1) - 1);
            const back = await this.store.save(released);
            this.emit('event', back.id, 'pings', { pings: back.pings });
            this.#emitStatusIfChanged();
          }
          return { retryMs: 0 };
        }
        const taskOpts = {
          roster: this.roster,
          port: this.config.port,
          maxHistory: this.config.maxHistoryMessages,
          historyPath: this.config.dataDir ? join(this.config.dataDir, 'rooms', saved.id + '.jsonl') : null
        };
        const task = buildPingTask(saved, ping, this.config.workspaceRoot, true, this.statuses(), taskOpts);
        task.redelivered = redelivered;
        return { task };
      }
      const turn = room.activeRound.turns.find(t => t.id === selected.item.id);
      this.#freeze(room, turn);
      turn.status = 'running';
      turn.claimedAt = now();
      delete turn.leaseUntil;
      turn.deliveries = (turn.deliveries ?? 0) + 1;
      const redelivered = turn.deliveries - 1;
      await this.#commit(room);
      if (signal.aborted) {
        const released = draft(this.store.get(room.id));
        const slot = released.activeRound?.turns.find(t => t.id === turn.id);
        if (slot) {
          slot.status = 'queued';
          delete slot.claimedAt;
          slot.deliveries = Math.max(0, (slot.deliveries ?? 1) - 1);
          await this.#commit(released);
        }
        return { retryMs: 0 };
      }
      const snapshot = this.#blindContext(room, turn);
      const taskOpts = {
        roster: snapshot?.roster ?? this.roster,
        port: this.config.port,
        maxHistory: this.config.maxHistoryMessages,
        historyPath: this.config.dataDir ? join(this.config.dataDir, 'rooms', room.id + '.jsonl') : null
      };
      const task = buildTask(snapshot?.room ?? room, turn, this.config.workspaceRoot, true,
        snapshot?.statuses ?? this.statuses(), taskOpts);
      task.redelivered = redelivered;
      return { task };
    });
  }

  reply(input, agent) {
    return this.#write(async () => {
      const { roomId, turnId, ok = true } = input;
      check(typeof roomId === 'string' && typeof turnId === 'string', '缺少房间或发言标识');
      const room = draft(this.store.get(roomId));
      const prior = room.messages.find(m => m.sender === agent && (m.meta.turnId === turnId || m.meta.pingId === turnId));
      if (prior) return { ok: true, message: prior, notification: prior.meta.notification ?? 'none' };
      const silent = room.silentReplies?.find(r => r.id === turnId && r.agent === agent);
      if (silent) return { ok: true, ...silent.result };
      if (input.holdMs !== undefined) {
        const holdMs = Number(input.holdMs);
        check(Number.isSafeInteger(holdMs) && holdMs >= 1000 && holdMs <= 7_200_000, '续租时长须在 1 秒到 120 分钟之间');
        const ping = room.pings?.find(p => p.id === turnId);
        const turn = room.activeRound?.turns.find(t => t.id === turnId);
        const slot = ping ?? turn;
        check(slot && slot.agent === agent && ['queued', 'running'].includes(slot.status), '任务已取消、跳过或已完成', 409);
        slot.status = 'running';
        slot.claimedAt ??= now();
        const targetUntil = Date.now() + holdMs;
        const prev = slot.leaseUntil ? Date.parse(slot.leaseUntil) : 0;
        slot.leaseUntil = new Date(Math.max(targetUntil, prev)).toISOString();
        await this.store.save(room);
        return { ok: true, held: true, turnId, leaseUntil: slot.leaseUntil, holdMs };
      }
      check(typeof ok === 'boolean', '交卷状态无效');
      const dismiss = ok && Boolean(input.dismiss);
      const react = ok && !dismiss ? parseReplyReact(input.react) : null;
      const content = !ok
        ? textField(input.error ?? this.#name(agent) + ' 未能完成发言', '错误说明', 2000)
        : (dismiss || react) ? '' : textField(input.content, '回复', 500_000);
      const ping = room.pings?.find(p => p.id === turnId);
      if (ping) {
        check(ping.agent === agent && ['queued', 'running'].includes(ping.status), '提醒已取消或已完成', 409);
        this.#freeze(room, ping);
        const result = await this.#finishPing(room, ping, { ok, content, react, dismiss, done: input.done === true, alsoToMain: input.alsoToMain === true });
        return { ok: true, ...result };
      }
      const turn = room.activeRound?.turns.find(t => t.id === turnId);
      check(turn?.agent === agent && ['queued', 'running'].includes(turn.status), '任务已取消、跳过或尚未轮到', 409);
      this.#freeze(room, turn);
      const result = await this.#finish(room, turn, { ok, content, react, dismiss, done: input.done === true, alsoToMain: input.alsoToMain === true });
      return { ok: true, ...result };
    });
  }

  say(input, agent) {
    return this.#write(async () => {
      check(typeof input.roomId === 'string', '缺少房间标识');
      const room = draft(this.store.get(input.roomId));
      check(!room.archived, '此议题群已归档', 409);
      const threadSeq = resolveThreadSeq(room, input.threadSeq);
      const attIds = attachmentIds(input.attachmentIds);
      const attachments = attIds.length ? await this.store.resolveAttachments(room.id, attIds) : [];
      const content = textField(input.content, '汇报', 500_000);
      const done = input.done === true || hasDoneMarker(content);
      const alsoToMain = Boolean(threadSeq && (input.alsoToMain === true || hasMainSyncMarker(content)));
      const rawNotify = input.notify === undefined || input.notify === null ? null : String(input.notify);
      const notify = rawNotify ? this.mentionEngine.resolveActor(rawNotify) : null;
      if (rawNotify !== null) check(notify !== null, '完活通知对象无效');
      const message = messageFor(room, agent, 'message', content, {
        roundId: null, mode: null,
        ...(threadSeq != null ? { threadSeq } : {}),
        meta: { report: true, ...(done ? { done: true } : {}), ...(alsoToMain ? { alsoToMain: true } : {}) },
        ...(attachments.length ? { attachments } : {})
      });
      if (this.mentionEngine.mentionsOwner(message.content) || notify === OWNER_ID) message.meta.mentionsOwner = true;
      advanceSelfCursor(room, agent, message);
      const notification = this.#enqueueReceipt(room, {
        owner: notify, from: agent, seq: message.seq, done, threadSeq,
        note: done ? '主动提交了完活汇报' : '发来一条同步汇报'
      });
      await this.#commit(room, message, notification === 'queued');
      return { ok: true, message, notification };
    });
  }

  dispatch(input, agent) {
    return this.#write(async () => {
      check(typeof input.roomId === 'string', '缺少房间标识');
      const room = draft(this.store.get(input.roomId));
      check(!room.archived, '此议题群已归档', 409);
      const queueMode = input.queue === true;
      if (!queueMode) check(!room.activeRound, '这一轮仍在进行，请等候或先停止本轮', 409);
      const explicitThread = resolveThreadSeq(room, input.threadSeq);
      const rawList = typeof input.targets === 'string'
        ? input.targets.split(/[,\s]+/).filter(Boolean)
        : Array.isArray(input.targets) ? input.targets : [];
      const resolvedTargets = rawList.map(t => this.mentionEngine.resolveActor(t) ?? t);
      const { mode, targets } = turnOptions({ mode: input.mode ?? 'sequential', targets: resolvedTargets }, false, this.roster.agentIds);
      const order = targets.filter(id => id !== agent);
      check(order.length > 0 && order.length === targets.length, '请指定至少一位其他成员（不能派活给自己）');
      const attIds = attachmentIds(input.attachmentIds);
      const content = optionalText(input.content, '派活正文', 500_000);
      check(content || attIds.length, '派活正文和附件不能同时为空');
      const alsoToMain = Boolean(explicitThread && (input.alsoToMain === true || hasMainSyncMarker(content)));
      const attachments = attIds.length ? await this.store.resolveAttachments(room.id, attIds) : [];
      const autoThread = input.noThread !== true && input.thread !== false;
      const spec = { agent, order, mode, content, attachments, explicitThread, autoThread, alsoToMain };
      if (room.activeRound) {
        const list = room.queuedDispatches ?? [];
        check(list.length < 5, '排队派活已满（最多 5 条）', 409);
        const queued = { id: randomUUID(), ...spec, createdAt: now() };
        room.queuedDispatches = [...list, queued];
        const saved = await this.store.save(room);
        return { ok: true, queued: true, queueId: queued.id, position: saved.queuedDispatches.length, activeRound: saved.activeRound };
      }
      this.#checkTurns(room, order);
      const message = this.#activateDispatch(room, spec);
      const saved = await this.#commit(room, message);
      return { ok: true, message, activeRound: saved.activeRound };
    });
  }

  async close() {
    this.#closed = true;
    for (const timer of this.#statusTimers.values()) clearTimeout(timer);
    this.#statusTimers.clear();
    await this.#tail;
    await this.#cancel();
    for (const timer of this.#streamTimers.values()) clearTimeout(timer);
    this.#streamTimers.clear();
    this.#streams.clear();
    this.#blindContexts.clear();
    for (const stored of this.store.values()) {
      if (!stored.activeRound && !stored.pings?.length && !stored.queuedDispatches?.length && !stored.queuedMessages?.length) continue;
      const room = draft(stored);
      room.activeRound = null;
      room.pings = this.store.pendingNotices(room);
      room.queuedDispatches = [];
      room.queuedMessages = [];
      await this.store.save(room);
    }
  }
}
