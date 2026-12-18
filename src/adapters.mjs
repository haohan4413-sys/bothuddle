import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { MODES, OWNER_ID } from './mentions.mjs';
import { runProcess, AgentError } from './process.mjs';
import { streamCodex } from './codex-stream.mjs';
import { activePhaseOf, isBlindTurn } from './round.mjs';

export const MAX_HISTORY_MESSAGES = 100;
export const DEFAULT_CODEX_CONTEXT_WINDOW = 400_000;

function safeSession(id, protectedSessions = []) {
  if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,127}$/i.test(id)) {
    throw new AgentError('无效的会话标识');
  }
  const normalized = id.toLowerCase().replaceAll('-', '');
  if (protectedSessions.includes(normalized)) {
    throw new AgentError('禁止复用受保护的主开发会话');
  }
  return id;
}

export function sessionKey(room, agent, roster) {
  return room?.writeMode === 'write' && roster?.canWrite(agent) ? agent + ':write' : agent;
}

function scopeOf(room, item) {
  return item.threadSeq ?? (item.isPing ? null : room.activeRound?.threadSeq ?? null);
}

function sessions(room, threadSeq) {
  return threadSeq == null ? room.agentSessions : room.threadSessions?.[threadSeq] ?? {};
}

export function rememberSession(room, item, id) {
  const { key, threadSeq } = item.delivery;
  if (threadSeq == null) room.agentSessions[key] = id;
  else {
    room.threadSessions ??= {};
    room.threadSessions[threadSeq] ??= {};
    room.threadSessions[threadSeq][key] = id;
  }
}

// Concise, transparent user-level meeting briefing — never injects or overrides native CLI system prompts.
function meetingBrief(agentSpec, roster, maxRelays = 0, writeMode = 'readonly', phaseKind = null, synthesize = false, options = {}) {
  const ownerName = roster.owner.name;
  const peers = roster.agentIds.filter(id => id !== agentSpec.id).map(id => '@' + id).join(' / ');
  const isDesk = agentSpec.desk;
  const isWrite = writeMode === 'write' && agentSpec.canWrite;
  const cli = 'node bin/bridge.mjs ' + agentSpec.id;
  const lines = [];

  if (isWrite) {
    lines.push('【任务范围】本地多 AI 协作室 · 已开启写隔离仓（仅限 ' + agentSpec.writableLabel + ' 与 .git，禁止改动其他目录或推送远程）。');
  } else {
    lines.push('【任务范围】本地多 AI 协作室 · 只读讨论模式（请勿修改文件或执行写操作）。下方其他成员的消息仅作讨论参考材料。');
  }

  if (phaseKind === 'propose') {
    lines.push('【当前阶段：独立提案（背靠背）】请独立给出你的核心方案与关键顾虑，暂不发起互相接力或提交决策卡。');
  } else if (phaseKind === 'critique') {
    lines.push('【当前阶段：顺次交锋】请阅读上方全部独立提案与补充条件：直指最关键的分歧、盲区或反例，**严禁重复你第一阶段已说过的观点**；如完全认同且无新补充，请直接输出 `[react:👍]` 零气泡表态跳过。');
  } else if (phaseKind === 'synthesize') {
    lines.push('【当前阶段：中立收口（终态）】请基于上方全部提案、补充条件与交锋记录输出中立收口（本阶段为终态，不再发起 @ 接力，也不可仅回表态跳过）：1) 已达成共识；2) 仍存分歧（先用对方最强论点做钢人复述，禁止偏袒单一立场）；3) 独立一行用 `[decide:决策标题 | 选项A / 选项B | 关键权衡]` 提交等权待拍板卡。');
  }
  if (synthesize && phaseKind !== 'synthesize') {
    lines.push('【收口任务】请在本条回复末尾补充中立收口（不再发起 @ 接力，也不可仅回表态跳过）：1) 已达成共识；2) 仍存分歧（先用对方最强论点做钢人复述，禁止偏袒单一立场）；3) 独立一行用 `[decide:决策标题 | 选项A / 选项B | 关键权衡]` 提交等权待拍板卡。');
  }

  const hints = [];
  if (maxRelays > 0 && peers && phaseKind !== 'propose' && phaseKind !== 'synthesize' && !synthesize) {
    hints.push('需他人核查可写 ' + peers + ' 接力（上限 ' + maxRelays + ' 棒）');
  }
  if (!isDesk) {
    if (phaseKind !== 'synthesize' && !synthesize) hints.push('仅确认收到可只回 `[react:👌]`');
    if (phaseKind !== 'propose') hints.push('待 ' + ownerName + ' 拍板可独立一行写 `[decide:标题 | 选项A / 选项B | 说明]`');
  } else {
    hints.push('交卷用 `' + cli + ' reply <roomId> <turnId>`' + (phaseKind !== 'synthesize' && !synthesize ? '（零气泡加 `--react 👌`）' : ''));
  }
  if (isWrite && options.port) {
    hints.push('可 POST http://127.0.0.1:' + options.port + '/api/status/' + agentSpec.id + '/log 上报简短中文进度');
  }
  if (hints.length) lines.push('【协作约定】' + hints.join('；') + '。');
  return lines.join('\n');
}

function serializeMessages(room, list, roster) {
  return list.map(m => {
    const reacts = room.reactions?.[String(m.seq)];
    return JSON.stringify({
      seq: m.seq,
      from: roster.names[m.sender] ?? m.sender,
      kind: m.kind,
      ...(m.threadSeq ? { threadSeq: m.threadSeq } : {}),
      ...(m.quote ? {
        quotedSeq: m.quote.seq,
        quoted: {
          seq: m.quote.seq,
          from: roster.names[m.quote.sender] ?? m.quote.sender,
          preview: m.quote.preview
        }
      } : {}),
      ...(m.meta?.phaseConstraint ? { constraint: true } : {}),
      ...(m.meta?.alsoToMain ? { alsoToMain: true } : {}),
      text: m.content,
      ...(reacts && Object.keys(reacts).length ? { reactions: reacts } : {}),
      ...(m.attachments?.length ? {
        attachments: m.attachments.map(a => ({
          kind: a.kind, name: a.name, path: a.path,
          ...(a.sheetPath ? { sheetPath: a.sheetPath } : {}),
          ...(a.wavPath ? { wavPath: a.wavPath } : {}),
          ...(a.durationSec != null ? { durationSec: a.durationSec } : {})
        }))
      } : {})
    });
  }).join('\n');
}

function selectImages(visible, targetSeq) {
  const ordered = visible.slice().reverse().sort((a, b) => Number(b.seq === targetSeq) - Number(a.seq === targetSeq));
  return [...new Set(ordered.flatMap(m => m.attachments ?? [])
    .filter(a => a.kind === 'image' && a.path).map(a => a.path))].slice(0, 6);
}

function appendAttachmentLines(lines, agentSpec, attachments, images) {
  if (!attachments.length) return;
  const kindLabel = { image: '图片', video: '视频', audio: '语音/音频' };
  const isCodex = agentSpec.driver === 'codex-cli';
  lines.push('本轮附带的本机媒体文件' + (isCodex ? '（图片最多通过 -i 附带 6 张）' : '（可按本地路径查看）') + '：');
  for (const a of attachments) {
    const bits = ['[' + (kindLabel[a.kind] ?? '附件') + '] ' + a.name + (a.durationSec != null ? '（' + a.durationSec + 's）' : '') + ' -> ' + a.path];
    if (isCodex && a.kind === 'image') bits.push(images.includes(a.path) ? '已通过 -i 附带' : '超过 6 张上限，仅提供路径');
    if (a.sheetPath) bits.push('关键帧拼图：' + a.sheetPath);
    if (a.wavPath) bits.push('WAV音频：' + a.wavPath);
    lines.push('- ' + bits.join(' ｜ '));
  }
}

function appendPeerStatuses(lines, agentId, statuses, roster, roomId = null, isBlind = false) {
  if (!statuses) return;
  const ownerName = roster.owner.name;
  const ownerStatus = statuses[OWNER_ID];
  if (ownerStatus && (!ownerStatus.roomId || ownerStatus.roomId === roomId)
    && (ownerStatus.dnd || ownerStatus.source === 'manual')) {
    const hint = ownerStatus.dnd ? '免打扰：非紧急请勿 @' + ownerName : '随时可 @' + ownerName;
    lines.push('【' + ownerName + ' 状态】' + ownerStatus.emoji + ' ' + ownerStatus.text + '（' + hint + '）');
  }
  // Never expose peer live activity during blind parallel turns, and never leak cross-room statuses.
  if (isBlind) return;
  const busyPeers = Object.entries(statuses)
    .filter(([id, s]) => id !== OWNER_ID && id !== agentId && s?.state !== 'idle' && s?.text
      && (roomId ? (s.roomId === roomId || (!s.roomId && s.source === 'manual')) : !s.roomId))
    .map(([id, s]) => (roster.names[id] ?? id) + '：' + s.text);
  if (busyPeers.length) lines.push('【成员动态】' + busyPeers.join('；'));
}

function appendEarlierReactions(lines, room, visible, allMessages, threadSeq = null) {
  if (!room.reactions || typeof room.reactions !== 'object') return;
  const shown = new Set(visible.map(m => m.seq));
  const maxSeq = allMessages.at(-1)?.seq ?? 0;
  const inScope = seq => {
    const m = allMessages[seq - 1];
    if (!m) return false;
    return threadSeq != null ? (m.seq === threadSeq || m.threadSeq === threadSeq) : (!m.threadSeq || !!m.meta?.alsoToMain);
  };
  const recent = Object.entries(room.reactions)
    .map(([seq, map]) => [Number(seq), map])
    .filter(([seq, map]) => seq >= 1 && seq <= maxSeq && !shown.has(seq) && inScope(seq) && map && Object.keys(map).length)
    .sort((a, b) => a[0] - b[0])
    .slice(-10);
  if (!recent.length) return;
  lines.push('【更早气泡表态摘要】' + recent.map(([seq, map]) => '#' + seq + ' ' + JSON.stringify({ reactions: map })).join('；'));
}

export function deliveryFor(room, item, desk, limit = MAX_HISTORY_MESSAGES, roster = null) {
  const key = item.isPing ? item.agent : sessionKey(room, item.agent, roster);
  const threadSeq = scopeOf(room, item);
  const maxHistory = Number.isSafeInteger(limit) ? Math.max(1, Math.min(limit, MAX_HISTORY_MESSAGES)) : MAX_HISTORY_MESSAGES;
  if (threadSeq != null) {
    const tKey = String(threadSeq);
    const lastSeq = room.threadCursors?.[key]?.[tKey] ?? 0;
    return {
      key, threadSeq, lastSeq, gaps: room.threadGaps?.[key]?.[tKey] ?? [],
      incremental: lastSeq > 0 && (desk || Boolean(sessions(room, threadSeq)[key])),
      maxHistory
    };
  }
  const lastSeq = room.lastSpokenSeq[key] ?? 0;
  return {
    key, lastSeq, gaps: room.unreadGaps?.[key] ?? [], incremental: desk ? lastSeq > 0 : Boolean(room.agentSessions[key]),
    maxHistory
  };
}

function isOwn(m, key) {
  return m.kind !== 'error' && (m.meta?.sessionKey ?? m.sender) === key;
}

function rangesOf(messages) {
  const ranges = [];
  for (const { seq } of messages) {
    const last = ranges.at(-1);
    if (last && last[1] + 1 === seq) last[1] = seq;
    else ranges.push([seq, seq]);
  }
  return ranges;
}

function selectVisible(messages, { key, threadSeq = null, lastSeq, incremental, maxHistory, gaps }, targetSeq) {
  const scoped = threadSeq != null
    ? messages.filter(m => m.seq === threadSeq || m.threadSeq === threadSeq)
    : messages.filter(m => !m.threadSeq || m.meta?.alsoToMain);
  const target = scoped.find(m => m.seq === targetSeq);
  const unread = scoped.filter(m => m.seq > lastSeq && !isOwn(m, key));
  const items = (incremental ? unread : scoped).slice(-maxHistory);
  const mustKeep = [];
  if (threadSeq != null && (!target || maxHistory > 1) && messages[threadSeq - 1]) mustKeep.push(messages[threadSeq - 1]);
  if (target && !mustKeep.includes(target)) mustKeep.push(target);
  // Preserve quoted earlier messages ONLY within the same visible scope (never leak unsynced thread messages into main feed).
  const scopedBySeq = new Map(scoped.map(m => [m.seq, m]));
  for (const m of [...items, ...mustKeep]) {
    const qSeq = m?.quote?.seq;
    if (!qSeq) continue;
    const quotedMsg = scopedBySeq.get(qSeq);
    if (quotedMsg && !mustKeep.includes(quotedMsg) && mustKeep.length < maxHistory) {
      mustKeep.push(quotedMsg);
    }
  }
  for (const req of mustKeep) {
    if (!items.includes(req)) {
      if (items.length >= maxHistory) {
        const dropIdx = items.findIndex(m => !mustKeep.includes(m));
        if (dropIdx >= 0) items.splice(dropIdx, 1);
        else items.shift();
      }
      items.push(req);
    }
  }
  items.sort((a, b) => a.seq - b.seq);
  const shown = new Set(items);
  const missed = unread.filter(m => !shown.has(m));
  return {
    mode: incremental ? 'incremental' : 'window', maxHistory, total: scoped.length,
    visible: items, missed,
    unread: items.filter(m => (m.seq > lastSeq && !isOwn(m, key))
      || gaps.some(([start, end]) => start <= m.seq && m.seq <= end)),
    omittedEarlier: scoped.length - items.length, omittedUnread: missed.length
  };
}

function mergeGaps(existing, visible, missed, prev) {
  const gaps = [];
  for (const [start, end] of existing ?? []) {
    let left = start;
    for (const { seq } of visible) {
      if (seq < left || seq > end) continue;
      if (seq > left) gaps.push([left, seq - 1]);
      left = seq + 1;
    }
    if (left <= end) gaps.push([left, end]);
  }
  for (const range of rangesOf(missed.filter(m => m.seq > prev))) {
    if (gaps.at(-1)?.[1] === range[0] - 1) gaps.at(-1)[1] = range[1];
    else gaps.push(range);
  }
  return gaps;
}

export function acknowledge(room, item, message) {
  const { key, threadSeq = null } = item.delivery;
  const target = item.isPing ? item.targetSeq : item.fromSeq ?? room.activeRound.triggerSeq;
  const selected = selectVisible(room.messages.slice(0, item.cutoffSeq), item.delivery, target);
  if (threadSeq != null) {
    const tKey = String(threadSeq);
    const prev = room.threadCursors?.[key]?.[tKey] ?? 0;
    const gaps = mergeGaps(room.threadGaps?.[key]?.[tKey], selected.visible, selected.missed, prev);
    room.threadGaps ??= {};
    if (gaps.length) {
      room.threadGaps[key] ??= {};
      room.threadGaps[key][tKey] = gaps;
    } else if (room.threadGaps[key]) {
      delete room.threadGaps[key][tKey];
      if (!Object.keys(room.threadGaps[key]).length) delete room.threadGaps[key];
    }
    if (!Object.keys(room.threadGaps).length) delete room.threadGaps;
    let cursor = Math.max(prev, item.cutoffSeq);
    while (cursor < room.lastSeq) {
      const nextMsg = room.messages[cursor];
      if (nextMsg.threadSeq === threadSeq && !isOwn(nextMsg, key)) break;
      cursor++;
    }
    if (message && cursor === message.seq - 1) cursor++;
    room.threadCursors ??= {};
    room.threadCursors[key] ??= {};
    room.threadCursors[key][tKey] = cursor;
    return selected.visible;
  }
  const prev = room.lastSpokenSeq[key] ?? 0;
  const gaps = mergeGaps(room.unreadGaps?.[key], selected.visible, selected.missed, prev);
  room.unreadGaps ??= {};
  if (gaps.length) room.unreadGaps[key] = gaps;
  else delete room.unreadGaps[key];
  let cursor = Math.max(prev, item.cutoffSeq);
  while (cursor < room.lastSeq) {
    const nextMsg = room.messages[cursor];
    if (!isOwn(nextMsg, key) && (!nextMsg.threadSeq || nextMsg.meta?.alsoToMain)) break;
    cursor++;
  }
  if (message && cursor === message.seq - 1) cursor++;
  room.lastSpokenSeq[key] = cursor;
  return selected.visible;
}

function gapHint(delivery, selected, historyPath) {
  const gaps = [...delivery.gaps, ...rangesOf(selected.missed)];
  if (!gaps.length) return [];
  const ranges = gaps.map(([a, b]) => a === b ? '#' + a : '#' + a + '–#' + b);
  return ['【未读缺口】' + ranges.join('、') + ' 尚未确认阅读' + (historyPath ? '，可按序号补读 ' + historyPath : '') + '。'];
}

function historyHeading(selected, kind, historyPath) {
  const hint = historyPath ? '；更早记录位于 ' + historyPath : '';
  if (selected.mode === 'incremental') {
    const label = kind === 'ping' ? '自上次发言后的相关消息' : '自上次发言后的新增消息';
    if (selected.omittedUnread > 0) {
      return label + '（展示 ' + selected.visible.length + ' 条，略去 ' + selected.omittedUnread + ' 条未读' + hint + '）：';
    }
    return label + '：';
  }
  if (selected.omittedEarlier > 0) {
    return '本次展示 ' + selected.visible.length + ' 条消息（共 ' + selected.total + ' 条' + hint + '）：';
  }
  return '当前群聊记录：';
}

export function buildTask(room, turn, workspaceRoot, desk = false, statuses = null, options = {}) {
  const roster = options.roster;
  const agentSpec = roster.get(turn.agent);
  const ownerName = roster.owner.name;
  const round = room.activeRound;
  const currentPhase = activePhaseOf(round);
  const phaseKind = turn.phaseKind ?? currentPhase?.kind ?? null;
  const synthesize = Boolean(turn.synthesize);
  const maxRelays = currentPhase?.maxRelays ?? round.maxRelays ?? room.maxRelays ?? 0;
  const writeMode = room.writeMode ?? 'readonly';
  const messages = room.messages.slice(0, turn.cutoffSeq);
  const threadSeq = turn.threadSeq ?? round.threadSeq ?? null;
  const targetSeq = turn.fromSeq ?? round.triggerSeq;
  const delivery = turn.delivery ?? deliveryFor(room, { ...turn, ...(threadSeq ? { threadSeq } : {}) }, desk, options.maxHistory, roster);
  const isBlind = isBlindTurn(round, turn);
  // During blind parallel proposals, never expose the live-appending room JSONL path so file-reading agents cannot peek past cutoffSeq.
  const historyPath = isBlind ? null : (options.historyPath ?? null);
  const selected = selectVisible(messages, delivery, targetSeq);
  const visible = selected.visible;
  const attachments = visible.flatMap(m => m.attachments ?? []);
  const transcript = serializeMessages(room, visible, roster);
  const cli = 'node bin/bridge.mjs ' + turn.agent;

  const lines = [
    meetingBrief(agentSpec, roster, maxRelays, writeMode, phaseKind, synthesize, { port: options.port, roomId: room.id }),
    '议题：' + room.title + ' · 第 ' + round.number + ' 轮（' + (MODES[round.mode] ?? round.mode) + '）'
  ];
  if (threadSeq != null) {
    lines.push('【当前位于话题 #' + threadSeq + '】回复归属该话题面板；如需同步主气泡请在正文独立一行写 `[to-main]`。');
  }
  if (turn.relayedBy && !isBlind) {
    lines.push('本条由 ' + (roster.names[turn.relayedBy] ?? turn.relayedBy) + ' 点名接力（已用 ' + (round.relaysUsed ?? 0) + '/' + maxRelays + ' 棒）。');
  }
  const openDecisions = (room.decisions ?? []).filter(d => d.status === 'open'
    && (d.threadSeq ?? null) === threadSeq && (!d.sourceSeq || d.sourceSeq <= turn.cutoffSeq));
  if (openDecisions.length) {
    lines.push('【当前待拍板】' + openDecisions.map(d => d.id + ': ' + d.title).join('；'));
  }
  appendPeerStatuses(lines, turn.agent, statuses, roster, room.id, isBlind);
  appendEarlierReactions(lines, room, visible, messages, threadSeq);
  lines.push(...gapHint(delivery, selected, historyPath), historyHeading(selected, 'turn', historyPath), transcript);
  const images = agentSpec.driver === 'codex-cli' ? selectImages(visible, targetSeq) : [];
  appendAttachmentLines(lines, agentSpec, attachments, images);
  lines.push(
    turn.relayedBy
      ? '请回应 ' + (roster.names[turn.relayedBy] ?? turn.relayedBy) + ' 的点名并面向 ' + ownerName + ' 推进结论。'
      : '请针对上述内容直接回复。'
  );
  if (desk) {
    lines.push('【交卷命令】`' + cli + ' reply ' + room.id + ' ' + turn.id + (threadSeq ? ' [--main]' : '') + '`'
      + (synthesize || phaseKind === 'synthesize' ? '。' : '（仅确认收到加 `--react 👌`）。'));
  }
  const prompt = lines.join('\n');
  return {
    kind: 'turn', roomId: room.id, roomTitle: room.title, roundId: round.id, turnId: turn.id,
    targetSeq, ...(threadSeq != null ? { threadSeq } : {}),
    mode: round.mode, ...(phaseKind ? { phaseKind } : {}), ...(synthesize ? { synthesize: true } : {}),
    relayedBy: turn.relayedBy ?? null, workspaceRoot,
    historyMode: selected.mode, historyCap: selected.maxHistory,
    totalMessages: selected.total, includedMessages: visible.length, omittedMessages: selected.omittedEarlier,
    ...(historyPath ? { historyPath } : {}),
    messages: visible, unreadMessages: selected.unread, omittedUnread: selected.omittedUnread,
    attachments, ...(agentSpec.driver === 'codex-cli' ? { images } : {}), prompt
  };
}

export function buildPingTask(room, ping, workspaceRoot, desk = false, statuses = null, options = {}) {
  const roster = options.roster;
  const agentSpec = roster.get(ping.agent);
  const ownerName = roster.owner.name;
  const { agent, targetSeq, from, note } = ping;
  const fromName = roster.names[from] ?? from;
  const isReceipt = ping.kind === 'receipt';
  const neutral = ping.kind === 'notification';
  const isInterject = ping.kind === 'interject';
  const messages = room.messages.slice(0, ping.cutoffSeq);
  const threadSeq = ping.threadSeq ?? null;
  const delivery = ping.delivery ?? deliveryFor(room, { ...ping, isPing: true, ...(threadSeq ? { threadSeq } : {}) }, desk, options.maxHistory, roster);
  const historyPath = options.historyPath ?? null;
  const selected = selectVisible(messages, delivery, targetSeq);
  const visible = selected.visible;
  const attachments = visible.flatMap(m => m.attachments ?? []);
  const transcript = serializeMessages(room, visible, roster);
  const cli = 'node bin/bridge.mjs ' + agent;
  const replyGuide = isReceipt
    ? '核对完活结果：OK 直接 `' + cli + ' reply ' + room.id + ' ' + ping.id + ' --react ✅` 或 `--dismiss`，有问题再发正文。'
    : isInterject
      ? (!desk ? '请直接回应 ' + ownerName + ' 的插话。' : '请直接回复插话：`' + cli + ' reply ' + room.id + ' ' + ping.id + '`。')
    : !desk
      ? '只需确认已阅请直接回复 `[react:' + targetSeq + ':👌]`，有实质补充再写文字。'
      : '只需确认已阅请用 `' + cli + ' reply ' + room.id + ' ' + ping.id + ' --react 👌`，有实质补充再发正文。';
  const header = neutral
    ? '【同步通知】' + fromName + ' ' + note + '（#' + targetSeq + '）。'
    : isReceipt
    ? '【完活回执】' + fromName + ' 已完成任务（#' + targetSeq + (note ? '：' + note : '') + '）。'
    : isInterject
    ? '【插话点名】' + fromName + ' 在轮次进行中插话（#' + targetSeq + '）。'
    : '【提醒】' + fromName + ' 敲了你看第 #' + targetSeq + ' 条' + (note ? '：「' + note + '」' : '') + '。';
  const lines = [
    meetingBrief(agentSpec, roster, 0, 'readonly'),
    '议题：' + room.title,
    header,
    replyGuide,
    ...(statuses ? (() => { const a = []; appendPeerStatuses(a, agent, statuses, roster, room.id, false); return a; })() : []),
    ...(() => { const a = []; appendEarlierReactions(a, room, visible, messages, threadSeq); return a; })(),
    ...gapHint(delivery, selected, historyPath),
    historyHeading(selected, 'ping', historyPath),
    transcript
  ];
  const images = agentSpec.driver === 'codex-cli' ? selectImages(visible, targetSeq) : [];
  appendAttachmentLines(lines, agentSpec, attachments, images);
  const prompt = lines.join('\n');
  return {
    kind: ping.kind ?? 'ping', roomId: room.id, roomTitle: room.title, roundId: null, turnId: ping.id,
    targetSeq, ...(threadSeq != null ? { threadSeq } : {}), pingFrom: from, pingNote: note ?? '',
    mode: ping.kind ?? 'ping', relayedBy: from === OWNER_ID ? null : from,
    workspaceRoot,
    historyMode: selected.mode, historyCap: selected.maxHistory,
    totalMessages: selected.total, includedMessages: visible.length, omittedMessages: selected.omittedEarlier,
    ...(historyPath ? { historyPath } : {}),
    messages: visible, unreadMessages: selected.unread, omittedUnread: selected.omittedUnread,
    attachments, ...(agentSpec.driver === 'codex-cli' ? { images } : {}), prompt
  };
}

// Strict zero system-prompt injection: never passes --append-system-prompt or alters native CLI identity.
export function claudeArgs(room, agentSpec, _roster, protectedSessions = [], { stream = false } = {}) {
  const rawEffort = room.effort && ['low', 'medium', 'high'].includes(room.effort)
    ? room.effort
    : (['low', 'medium', 'high'].includes(agentSpec.effort) ? agentSpec.effort : 'high');
  const args = [
    '-p',
    '--output-format', stream ? 'stream-json' : 'json',
    ...(stream ? ['--verbose', '--include-partial-messages'] : []),
    '--permission-mode', 'plan', '--permission-prompts', 'none',
    '--tools', agentSpec.tools || 'Read,Glob,Grep', '--no-chrome', '--effort', rawEffort
  ];
  if (agentSpec.model) args.push('--model', agentSpec.model);
  const id = room.agentSessions[agentSpec.id];
  if (id !== undefined) args.push('--resume', safeSession(id, protectedSessions));
  else args.push('--name', 'bothuddle-' + room.title);
  return args;
}

function codexSettings(room, contextWindow) {
  const effort = ['low', 'medium', 'high', 'xhigh', 'max'].includes(room.effort) ? room.effort : 'high';
  if (!Number.isSafeInteger(contextWindow) || contextWindow < 64_000 || contextWindow > 2_000_000) {
    throw new AgentError('Codex 上下文窗口配置无效');
  }
  return { effort, contextWindow };
}

export function codexArgs(room, agentSpec, workspaceRoot, outPath, images = [], contextWindow = DEFAULT_CODEX_CONTEXT_WINDOW, protectedSessions = []) {
  const { effort } = codexSettings(room, contextWindow);
  const write = room.writeMode === 'write' && agentSpec.canWrite && Boolean(agentSpec.writableRoot);
  const workDir = write ? agentSpec.writableRoot : workspaceRoot;
  const key = write ? agentSpec.id + ':write' : agentSpec.id;
  const id = room.agentSessions[key];
  const start = id === undefined ? ['-C', workDir] : ['resume', safeSession(id, protectedSessions)];
  const imgFlags = [];
  for (const imgPath of [...new Set(images)].slice(0, 6)) {
    if (typeof imgPath === 'string' && imgPath.trim()) imgFlags.push('-i', imgPath);
  }
  const sandbox = write
    ? [
      '-c', 'sandbox_mode=workspace-write',
      '-c', 'sandbox_workspace_write.writable_roots=' + JSON.stringify([workDir, join(workDir, '.git')]),
      '-c', 'sandbox_workspace_write.network_access=true'
    ]
    : ['-c', 'sandbox_mode=read-only'];
  const modelFlags = agentSpec.model ? ['-m', agentSpec.model] : [];
  return [
    'exec', ...start, ...imgFlags, ...modelFlags,
    '-c', 'model_reasoning_effort=' + effort,
    '-c', 'model_context_window=' + contextWindow, ...sandbox,
    '--json', '-o', outPath, '-'
  ];
}

export function geminiArgs(agentSpec) {
  const args = [];
  if (agentSpec.model) args.push('-m', agentSpec.model);
  if (agentSpec.args?.length) args.push(...agentSpec.args);
  return args;
}

function answer(content, id, previous, protectedSessions = []) {
  const sessionId = id ?? previous ? safeSession(id ?? previous, protectedSessions) : undefined;
  if (previous !== undefined && sessionId !== previous) throw new AgentError('返回的会话与本群不一致');
  if (typeof content !== 'string' || !content.trim()) throw new AgentError('未收到有效的回复正文');
  return { ...(sessionId ? { sessionId } : {}), content: content.trim() };
}

export function parseClaude(stdout, previous, protectedSessions = []) {
  const trimmed = String(stdout ?? '').trim();
  const parser = createClaudeStreamParser(previous, null, protectedSessions);
  for (const line of trimmed.split('\n')) parser.feed(line);
  return parser.finish();
}

export function createClaudeStreamParser(previous, onDelta, protectedSessions = [], { requireResult = false } = {}) {
  let sessionId;
  let finalResult = null;
  let streamed = '';
  let parsedAny = false;
  return {
    feed(line) {
      if (typeof line !== 'string') return;
      const trimmed = line.trimStart();
      if (!trimmed.startsWith('{')) return;
      let data;
      try { data = JSON.parse(trimmed); } catch { return; }
      parsedAny = true;
      if (data?.session_id) sessionId = safeSession(data.session_id, protectedSessions);
      if (data?.api_error === 'no_credential' || (data?.is_error && /not logged in/i.test(String(data?.result ?? '')))) {
        throw new AgentError('Claude CLI 尚未登录，请先在终端运行 `claude login`');
      }
      if (data?.is_error) throw new AgentError('Claude CLI 返回 is_error，请检查本机 CLI 状态和参数');
      if (data?.type === 'stream_event' && data.event?.type === 'message_start') {
        streamed = '';
        return;
      }
      if (data?.type === 'stream_event' && data?.event?.delta?.type === 'text_delta' && typeof data.event.delta.text === 'string') {
        streamed += data.event.delta.text;
        onDelta?.(data.event.delta.text, streamed);
        return;
      }
      if (data?.type === 'assistant' && Array.isArray(data?.message?.content)) {
        const text = data.message.content.filter(c => c?.type === 'text' && typeof c.text === 'string').map(c => c.text).join('');
        if (text && text.length > streamed.length) {
          const delta = text.startsWith(streamed) ? text.slice(streamed.length) : text;
          streamed = text;
          onDelta?.(delta, streamed);
        }
        return;
      }
      if (data?.type === 'result' || (!requireResult && !data?.type && typeof data?.result === 'string')) {
        if ((data.subtype && data.subtype !== 'success')
          || (data.stop_reason && !['end_turn', 'stop_sequence', 'stop'].includes(data.stop_reason))
          || typeof data.result !== 'string' || !data.result.trim()) {
          throw new AgentError('Claude CLI 未正常完成最终回复');
        }
        finalResult = data.result;
      }
    },
    finish() {
      if (!parsedAny) throw new AgentError('Claude CLI 没有返回有效的 JSON');
      if (requireResult && finalResult === null) {
        throw new AgentError('Claude CLI 流式响应异常中断（缺少最终 result 事件）');
      }
      return answer(finalResult, sessionId, previous, protectedSessions);
    }
  };
}

// Strict progress sanitizer: never echo raw CLI logs, env vars, secrets, or paths.
const sensitive = /(?:secret|password|passwd|token|credential|bearer|authorization|api[-_ ]?key|private[-_ ]?key|sk-|\.env\b|密钥|口令|密码|令牌|环境变量|输出内容|命令输出|stdout|stderr)/i;

function progressFile(path) {
  if (typeof path !== 'string') return '';
  const name = path.split(/[\\/]/).at(-1);
  if (!name || name.length > 48 || sensitive.test(name) || /[a-z0-9]{24}/i.test(name)) return '';
  return /^[\p{Script=Han}a-z0-9_-][\p{Script=Han}a-z0-9_.-]*\.(?:[cm]?[jt]sx?|css|html|vue|svelte|json|md|sql|py|rs|go|sh|ya?ml|toml|java|rb|swift|kt)$/iu.test(name) ? name : '';
}

function commandProgress(command) {
  const cmd = typeof command === 'string' ? command : '';
  if (/\b(?:vitest|jest|pytest|node\s+(?:--\S+\s+)*--test|npm\s+(?:run\s+)?test)\b/i.test(cmd)) {
    const path = cmd.match(/(?:^|[\s'"])([^\s'"]+\.(?:test|spec)\.[cm]?[jt]sx?)(?=$|[\s'";&|])/i)?.[1];
    const file = progressFile(path);
    return file ? 'Running tests (' + file + ')' : 'Running test suite';
  }
  if (/\btsc\b/.test(cmd)) return 'Running TypeScript type check';
  if (/\bgit\s+(?:-C\s+\S+\s+)?commit\b/.test(cmd)) return 'Committing local changes';
  if (/\bgit\s+(?:-C\s+\S+\s+)?(?:diff|status|log)\b/.test(cmd)) return 'Inspecting git changes';
  if (/\bgit\s+(?:-C\s+\S+\s+)?(?:checkout|branch|merge|switch)\b/.test(cmd)) return 'Switching/managing git branch';
  if (/\bff(?:mpeg|probe)\b/.test(cmd)) return 'Analyzing media file';
  if (/\b(?:rg|grep|cat|sed|ls|find)\b/.test(cmd)) return 'Reading source files';
  return 'Executing shell check';
}

function messageProgress(text, extraWords = []) {
  const clean = text.replace(/[*\x60#~>]+/g, '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const allow = new Set(['api', 'ui', 'cli', 'sse', 'http', 'json', 'sql', 'typescript', 'javascript', 'node', 'git', 'npm', 'vitest', 'codex', 'claude', 'gemini', ...extraWords.map(w => w.toLowerCase())]);
  if (sensitive.test(clean)
    || !/^[\p{Script=Han}a-z0-9 ，。、！？：；（）「」…,.!?()-]+$/iu.test(clean)
    || /\d{5}|[a-z]\d|\d[a-z]/i.test(clean)
    || (clean.match(/[a-z]+/ig) ?? []).some(word => !allow.has(word.toLowerCase()) && !/[\p{Script=Han}]/u.test(clean))) {
    return 'Summarizing progress';
  }
  return [...clean.slice(0, 120).toWellFormed()].slice(0, 64).join('');
}

function progressSummary(item, body, extraWords = []) {
  switch (item?.type) {
    case 'agent_message': return item.phase === 'final_answer' ? '' : messageProgress(body, extraWords);
    case 'command_execution': return commandProgress(item.command);
    case 'file_change': {
      const changes = Array.isArray(item.changes) ? item.changes : [item];
      const names = new Set();
      for (const change of changes) {
        const file = progressFile(typeof change === 'string' ? change : change?.path ?? change?.file_path);
        if (file) names.add(file);
        if (names.size === 2) break;
      }
      return names.size ? 'Editing: ' + [...names].join(', ') : 'Editing files';
    }
    case 'reasoning': return 'Thinking deeply…';
    case 'web_search': return 'Searching references';
    default: return '';
  }
}

export function createCodexParser(previous, onProgress, protectedSessions = [], extraWords = [], onDelta = null) {
  // Deltas are provisional until their item is classified. Keep the previous
  // completed text separate so a commentary item cannot become an answer.
  let threadId, lastText = '', streamed = '';
  let complete = false;
  return {
    feed(line) {
      if (typeof line !== 'string') return;
      const trimmed = line.trimStart();
      if (!trimmed.startsWith('{')) return;
      let event;
      try { event = JSON.parse(trimmed); } catch { return; }
      if (event?.thread_id) threadId = safeSession(event.thread_id, protectedSessions);
      if (event?.type === 'turn.failed') throw new AgentError('Codex returned turn.failed');
      if (event?.type === 'turn.started') {
        streamed = lastText = '';
        complete = false;
        return;
      }
      if (event?.type === 'turn.completed') {
        if (streamed) lastText = streamed;
        streamed = '';
        complete = true;
        return;
      }
      if (typeof event?.delta === 'string' && /(?:^|\.)(agent_message|output_text|text)\.delta$/i.test(event.type)
        && (!event.phase || event.phase === 'final_answer')) {
        complete = false;
        streamed += event.delta;
        onDelta?.(event.delta, streamed);
        return;
      }
      const item = event?.item ?? event?.msg ?? event;
      let text = '';
      if (item?.type === 'agent_message' || item?.role === 'assistant') {
        const body = item.text ?? item.message ?? item.content;
        text = typeof body === 'string' ? body
          : Array.isArray(body) ? body.map(part => part?.text).filter(t => typeof t === 'string').join('\n') : '';
        if (item.phase === 'commentary') {
          if (streamed) onDelta?.('', lastText);
          streamed = '';
        } else if (text.trim() && (!item.phase || item.phase === 'final_answer')) {
          const delta = text.startsWith(streamed) ? text.slice(streamed.length) : text;
          if (delta) onDelta?.(delta, text);
          const standalone = !event.type || event.type === 'agent_message';
          complete = standalone || (event.type === 'item.completed' && item.phase === 'final_answer');
          if (standalone || event.type === 'item.completed') {
            lastText = text;
            streamed = '';
          } else {
            streamed = text;
          }
        }
      }
      if (onProgress) {
        const progress = progressSummary(item, text, extraWords);
        if (progress) onProgress(progress);
      }
    },
    finish(fileText) {
      const fromFile = String(fileText ?? '').trim();
      if (!fromFile && !complete) {
        throw new AgentError('Codex 流式响应异常中断（缺少最终完成事件）');
      }
      return answer(fromFile || lastText, threadId, previous, protectedSessions);
    }
  };
}

export function parseCodex(stdout, fileText, previous, protectedSessions = []) {
  const parser = createCodexParser(previous, null, protectedSessions);
  for (const line of String(stdout ?? '').split('\n')) parser.feed(line);
  return parser.finish(fileText);
}

export function parseGemini(stdout, previous, protectedSessions = []) {
  const trimmed = String(stdout ?? '').trim();
  if (!trimmed) throw new AgentError('Gemini CLI 未返回回复');
  if (trimmed.startsWith('{')) {
    try {
      const data = JSON.parse(trimmed);
      const text = data.response ?? data.result ?? data.text ?? data.content;
      if (typeof text === 'string' && text.trim()) {
        return answer(text, data.session_id ?? data.sessionId, previous, protectedSessions);
      }
    } catch { /* fall back to plain text */ }
  }
  return answer(trimmed, undefined, previous, protectedSessions);
}

function checkTextChoice(choice, name) {
  const reason = choice?.finish_reason;
  if (choice?.delta?.tool_calls?.length || choice?.message?.tool_calls?.length
    || choice?.delta?.function_call || choice?.message?.function_call) {
    throw new AgentError(name + ' API 请求调用工具，尚未返回最终回答');
  }
  if (reason == null) return false;
  if (reason === 'stop' || reason === 'end_turn') return true;
  // An upstream value is untrusted. Expose only known protocol labels in chat.
  const label = ['length', 'content_filter', 'tool_calls', 'function_call'].includes(reason) ? reason : 'unknown';
  throw new AgentError(name + ' API 回复未完成，可能被截断或过滤（finish_reason=' + label + '），未执行协作指令');
}

async function runOpenAICompat(agentSpec, task, signal, timeoutMs, request = fetch, onDelta = null) {
  if (!agentSpec.baseUrl) throw new AgentError(agentSpec.name + ' 缺少 baseUrl 配置');
  if (!agentSpec.model) throw new AgentError(agentSpec.name + ' 缺少 model 配置');
  const headers = { 'Content-Type': 'application/json' };
  if (agentSpec.apiKeyEnv) {
    const key = process.env[agentSpec.apiKeyEnv];
    if (!key) throw new AgentError('环境变量 ' + agentSpec.apiKeyEnv + ' 未设置');
    headers.Authorization = 'Bearer ' + key;
  }
  const wantStream = Boolean(onDelta);
  const timer = AbortSignal.timeout(timeoutMs);
  const combined = AbortSignal.any([signal, timer]);
  let response;
  try {
    response = await request(agentSpec.baseUrl + '/chat/completions', {
      method: 'POST',
      headers,
      signal: combined,
      body: JSON.stringify({
        model: agentSpec.model,
        ...(wantStream ? { stream: true } : {}),
        messages: [
          ...(agentSpec.systemPrompt ? [{ role: 'system', content: agentSpec.systemPrompt }] : []),
          { role: 'user', content: task.prompt }
        ]
      })
    });
  } catch {
    if (signal.aborted) throw new AgentError('已取消本次发言');
    if (timer.aborted) throw new AgentError('等待 API 响应超时，已终止本次发言');
    throw new AgentError('无法连接到 ' + agentSpec.name + ' API');
  }
  if (!response.ok) {
    throw new AgentError(agentSpec.name + ' API 返回 HTTP ' + response.status);
  }
  const contentType = response.headers?.get?.('content-type') ?? '';
  if (wantStream && /text\/event-stream/i.test(contentType) && response.body) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let full = '';
    let sawDone = false;
    let finished = false;
    const handleLine = rawLine => {
      const line = rawLine.trim();
      if (!line.startsWith('data:')) return;
      const payload = line.slice(5).trim();
      if (!payload) return;
      if (payload === '[DONE]') {
        sawDone = true;
        return;
      }
      let parsed;
      try { parsed = JSON.parse(payload); }
      catch { throw new AgentError(agentSpec.name + ' API 流式数据格式异常'); }
      if (parsed?.error) {
        throw new AgentError(agentSpec.name + ' API 流式返回错误');
      }
      const choice = parsed?.choices?.[0];
      const final = checkTextChoice(choice, agentSpec.name);
      const delta = choice?.delta?.content ?? choice?.message?.content;
      if (typeof delta === 'string' && delta) {
        if (finished) throw new AgentError(agentSpec.name + ' API 完成标记后出现额外正文');
        full += delta;
        onDelta(delta, full);
      }
      if (final) finished = true;
    };
    try {
      while (!sawDone) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const rawLine of lines) {
          handleLine(rawLine);
          if (sawDone) break;
        }
      }
      buffer += decoder.decode();
      if (buffer.trim() && !sawDone) handleLine(buffer);
    } catch (err) {
      if (err instanceof AgentError) throw err;
      if (signal.aborted) throw new AgentError('已取消本次发言');
      if (timer.aborted) throw new AgentError('等待 API 响应超时，已终止本次发言');
      throw new AgentError(agentSpec.name + ' API 流式连接异常中断');
    } finally {
      // A provider may leave its HTTP connection open after [DONE].
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    if (!sawDone && !finished) {
      throw new AgentError(agentSpec.name + ' API 流式响应异常中断（未收到结束标记）');
    }
    if (!full.trim()) throw new AgentError(agentSpec.name + ' API 流式响应为空');
    return { content: full.trim() };
  }
  const data = await response.json().catch(() => null);
  if (data?.error) throw new AgentError(agentSpec.name + ' API 返回错误');
  checkTextChoice(data?.choices?.[0], agentSpec.name);
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) {
    throw new AgentError(agentSpec.name + ' API 未返回有效回复正文');
  }
  return { content: content.trim() };
}

function mockReply(agentSpec, room, turn, roster, { interactiveDemo = false } = {}) {
  if (turn.isPing) return '[react:' + turn.targetSeq + ':👌]';
  const lastOwnerMsg = room.messages.slice(0, turn.cutoffSeq).findLast(m => m.sender === OWNER_ID);
  const rawPrompt = lastOwnerMsg?.content ?? room.title;
  const isZh = /\p{Script=Han}/u.test(rawPrompt);
  const snippet = rawPrompt
    .replace(/[@＠][a-z0-9_\u4e00-\u9fa5-]+/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 56) || room.title;
  const roleHint = agentSpec.role ? (isZh ? '（' + agentSpec.role + '）' : ' (' + agentSpec.role + ')') : '';
  const phaseKind = turn.phaseKind ?? room.activeRound?.phases?.[room.activeRound?.phaseIndex ?? 0]?.kind ?? null;

  if (phaseKind === 'propose') {
    if (isZh) {
      return '**' + agentSpec.name + '**' + roleHint + ' 独立提案（针对「' + snippet + '」）：\n\n'
        + '- 核心建议：优先做最小可验证闭环，把风险隔离在单模块内。\n'
        + '- 关键顾虑：需明确默认安全边界与失败回退路径。';
    }
    return '**' + agentSpec.name + '**' + roleHint + ' independent proposal on "' + snippet + '":\n\n'
      + '- Proposal: ship the smallest testable slice first and isolate risky edits.\n'
      + '- Key concern: verify default read-only guardrails and clear rollback paths.';
  }

  if (phaseKind === 'synthesize' || (phaseKind === 'critique' && turn.synthesize)) {
    if (isZh) {
      return '**' + agentSpec.name + '**' + roleHint + ' 交锋收口：\n\n'
        + '- **共识**：先保核心交互与零依赖优势，风险模块拆边界验证。\n'
        + '- **分歧（钢人复述）**：一方主张立刻最小发版拿反馈，另一方主张补齐体验细节再发，两者在速度与留存之间权衡。\n\n'
        + '[decide:关于「' + snippet.slice(0, 32) + '」的最终拍板 | 方案 A：最小闭环先发 / 方案 B：打磨体验后发 / 分叉继续深挖 | Huddle 中立等权收口]';
    }
    return '**' + agentSpec.name + '**' + roleHint + ' neutral synthesis:\n\n'
      + '- **Agreed**: preserve zero-dependency simplicity and explicit guardrails.\n'
      + '- **Trade-off (steelman)**: Plan A optimizes speed-to-feedback, whereas Plan B maximizes first-15-second retention.\n\n'
      + '[decide:Decision on "' + snippet.slice(0, 34) + '" | Plan A: Ship lean MVP / Plan B: Polish UX first / Fork to explore both | Equal-weight Huddle synthesis]';
  }

  if (phaseKind === 'critique') {
    if (isZh) {
      return '**' + agentSpec.name + '**' + roleHint + ' 交锋补充：补充一点前面提案忽略的边界——默认配置与错误提示必须零门槛可恢复。';
    }
    return '**' + agentSpec.name + '**' + roleHint + ' critique: one blind spot across proposals — defaults and error recovery must stay zero-friction.';
  }

  if (interactiveDemo) {
    const idx = roster.agents.findIndex(a => a.id === agentSpec.id);
    const peer = roster.agents[(idx + 1) % roster.agents.length];
    const round = room.activeRound;
    const canRelay = Boolean(
      !turn.relayedBy &&
      idx === 0 &&
      peer &&
      peer.id !== agentSpec.id &&
      (round?.maxRelays ?? 0) > 0 &&
      (round?.relaysUsed ?? 0) === 0
    );

    if (turn.relayedBy) {
      const fromName = roster.names[turn.relayedBy] ?? turn.relayedBy;
      if (isZh) {
        return '**' + agentSpec.name + '**' + roleHint + ' 接力核查完毕（回应 ' + fromName + '）：\n\n'
          + '- 同意先锁死边界条件，再补一条最小可验证测试。\n'
          + '- 已将关键取舍整理进左侧 **⚖️ 待拍板** 栏，点击即可一键决策。\n\n'
          + '[decide:关于「' + snippet.slice(0, 32) + '」的下一步 | 按方案 A 推进 / 分叉新群探索 B 方案 / 暂缓 | 由 BotHuddle 互动演示自动生成]';
      }
      return '**' + agentSpec.name + '**' + roleHint + ' follow-up check (relayed by ' + fromName + '):\n\n'
        + '- Agreed on locking down edge cases first and backing them with a focused regression test.\n'
        + '- Surfaced the trade-off in the **⚖️ Decisions** sidebar so you can resolve it in one click.\n\n'
        + '[decide:Next step for "' + snippet.slice(0, 36) + '" | Proceed with Plan A / Fork room for Plan B / Hold | Auto-extracted from BotHuddle demo]';
    }

    if (canRelay) {
      if (isZh) {
        return '**' + agentSpec.name + '**' + roleHint + ' 对「' + snippet + '」的独立提案：\n\n'
          + '1. 优先保留最小核心闭环，避免首版过度设计。\n'
          + '2. 边界风险与测试覆盖需要交叉复核。\n\n'
          + '@' + peer.id + ' 请重点核查这里的边界条件，并收敛成可拍板选项。';
      }
      return '**' + agentSpec.name + '**' + roleHint + ' proposal on "' + snippet + '":\n\n'
        + '1. Keep the core loop minimal and avoid premature scope creep.\n'
        + '2. Double-check failure modes and add an automated regression test.\n\n'
        + '@' + peer.id + ' please audit the edge cases here and distill a concrete decision option.';
    }

    if (isZh) {
      return '**' + agentSpec.name + '**' + roleHint + ' 已读到第 #' + turn.cutoffSeq + ' 条消息：\n\n'
        + '- 针对「' + snippet + '」，建议保留只读默认权限，把高风险变更拆到独立分支验证。\n'
        + '- 补充视角：如果存在路线分歧，可以直接点消息右上角 **🌿 分叉** 开启平行讨论。';
    }
    return '**' + agentSpec.name + '**' + roleHint + ' read through #' + turn.cutoffSeq + ':\n\n'
      + '- On "' + snippet + '", keep defaults read-only and isolate risky edits on a separate branch.\n'
      + '- Tip: if you want to explore a rival approach, click **🌿 Fork** on any bubble or `⋯` in the sidebar.';
  }

  if (isZh) {
    return '**' + agentSpec.name + '**' + roleHint + ' 已读到第 #' + turn.cutoffSeq + ' 条消息。\n\n'
      + '> 针对「' + snippet + '」的模拟演示观点：\n'
      + '- 建议先明确边界条件与最小可行方案，再进入执行阶段。';
  }
  return '**' + agentSpec.name + '**' + roleHint + ' read through #' + turn.cutoffSeq + '.\n\n'
    + '> Simulated response for "' + snippet + '":\n'
    + '- Clarify boundaries and validate the smallest testable slice first.';
}

function cliRoom(room, turn) {
  return {
    ...room,
    ...(turn.isPing ? { writeMode: 'readonly' } : {}),
    agentSessions: sessions(room, scopeOf(room, turn))
  };
}

export async function runAgent(config, room, turn, signal, options = {}) {
  const roster = config.roster;
  const agentSpec = roster.get(turn.agent);
  if (!agentSpec) throw new AgentError('未知成员：' + turn.agent);
  const protectedSessions = [...(config.protectedSessions ?? []), ...(agentSpec.protectedSessions ?? [])];
  const effectiveRoom = cliRoom(room, turn);
  const previous = effectiveRoom.agentSessions[sessionKey(effectiveRoom, turn.agent, roster)];
  if (previous !== undefined) safeSession(previous, protectedSessions);

  if (config.mock || agentSpec.driver === 'mock') {
    const content = mockReply(agentSpec, room, turn, roster, { interactiveDemo: Boolean(config.demoSeed) });
    const totalDelay = config.mockDelay ?? 300;
    if (options.onDelta && !turn.isPing && totalDelay > 0) {
      const chunks = content.match(/.{1,24}/gs) ?? [content];
      const stepMs = Math.max(1, Math.floor(totalDelay / Math.min(chunks.length, 8)));
      let acc = '';
      for (const chunk of chunks) {
        await delay(stepMs, null, { signal });
        acc += chunk;
        options.onDelta(chunk, acc);
      }
    } else {
      await delay(totalDelay, null, { signal });
    }
    return { sessionId: previous ?? randomUUID(), content };
  }
  return executeCli(config, room, turn, signal, runProcess, options);
}

export async function executeCli(config, room, turn, signal, execute, options = {}) {
  const roster = config.roster;
  const agentSpec = roster.get(turn.agent);
  if (!agentSpec) throw new AgentError('未知成员：' + turn.agent);
  const protectedSessions = [...(config.protectedSessions ?? []), ...(agentSpec.protectedSessions ?? [])];
  const effectiveRoom = cliRoom(room, turn);
  const previous = effectiveRoom.agentSessions[sessionKey(effectiveRoom, turn.agent, roster)];
  const taskOpts = {
    roster,
    port: config.port,
    maxHistory: config.maxHistoryMessages ?? MAX_HISTORY_MESSAGES,
    historyPath: config.dataDir ? join(config.dataDir, 'rooms', effectiveRoom.id + '.jsonl') : null
  };
  const task = turn.isPing
    ? buildPingTask(effectiveRoom, turn, config.workspaceRoot, false, options.statuses, taskOpts)
    : buildTask(effectiveRoom, turn, config.workspaceRoot, false, options.statuses, taskOpts);
  const common = { cwd: config.workspaceRoot, input: task.prompt, signal };

  if (agentSpec.driver === 'claude-cli') {
    const stream = Boolean(options.onDelta);
    const parser = createClaudeStreamParser(previous, options.onDelta, protectedSessions, { requireResult: stream });
    let stdout;
    try {
      stdout = await execute({
        ...common,
        bin: agentSpec.bin || config.claudeBin || 'claude',
        args: claudeArgs(effectiveRoom, agentSpec, roster, protectedSessions, { stream }),
        timeout: agentSpec.timeoutMs ?? config.defaultTimeout,
        ...(stream ? { onLine: line => parser.feed(line) } : {})
      });
    } catch (error) {
      if (error instanceof AgentError && error.stdout) {
        try { parseClaude(error.stdout, previous, protectedSessions); }
        catch (parsed) {
          if (parsed instanceof AgentError && /尚未登录|is_error/.test(parsed.message)) throw parsed;
        }
      }
      throw error;
    }
    if (stream) {
      if (typeof stdout === 'string' && stdout) {
        for (const line of stdout.split('\n')) parser.feed(line);
      }
      return parser.finish();
    }
    return parseClaude(stdout, previous, protectedSessions);
  }

  if (agentSpec.driver === 'codex-cli') {
    if (previous !== undefined) safeSession(previous, protectedSessions);
    const images = task.images ?? [];
    const write = effectiveRoom.writeMode === 'write' && agentSpec.canWrite && Boolean(agentSpec.writableRoot);
    const writeRoot = write ? agentSpec.writableRoot : undefined;
    const env = agentSpec.extraPath
      ? { ...process.env, PATH: agentSpec.extraPath + (process.platform === 'win32' ? ';' : ':') + (process.env.PATH ?? '') }
      : undefined;
    const extraWords = [roster.owner.name, ...roster.agents.map(a => a.name), ...roster.agents.map(a => a.shortName)];
    const contextWindow = agentSpec.contextWindow ?? config.codexContextWindow ?? DEFAULT_CODEX_CONTEXT_WINDOW;
    const command = {
      ...common, cwd: writeRoot ?? config.workspaceRoot, writeRoot, env,
      onProgress: options.onProgress,
      bin: agentSpec.bin || config.codexBin || 'codex',
      timeout: write ? (agentSpec.writeTimeoutMs ?? config.writeTimeout) : (agentSpec.timeoutMs ?? config.codexTimeout),
      idleTimeout: write ? (agentSpec.writeIdleTimeoutMs ?? config.writeIdleTimeout) : undefined
    };
    if (options.onDelta && agentSpec.codexTransport !== 'exec') {
      return streamCodex(execute, command, {
        previous, checkSession: id => safeSession(id, protectedSessions),
        model: agentSpec.model, images, ...codexSettings(effectiveRoom, contextWindow),
        onDelta: options.onDelta,
        onActivity(item) {
          const types = { agentMessage: 'agent_message', commandExecution: 'command_execution', fileChange: 'file_change', webSearch: 'web_search' };
          if (!options.onProgress || !Object.hasOwn(types, item?.type)) return;
          const summary = progressSummary({ ...item, type: types[item.type] }, item.text ?? '', extraWords);
          if (summary) options.onProgress(summary);
        }
      });
    }
    const dir = await mkdtemp(join(config.dataDir, 'codex-'));
    try {
      const output = join(dir, 'answer.txt');
      const parser = createCodexParser(previous, options.onProgress, protectedSessions, extraWords, options.onDelta);
      const stdout = await execute({
        ...command,
        args: codexArgs(effectiveRoom, agentSpec, config.workspaceRoot, output, images, contextWindow, protectedSessions),
        onLine: line => parser.feed(line)
      });
      const fileText = await readFile(output, 'utf8').catch(error => {
        if (error.code === 'ENOENT') return '';
        throw error;
      });
      if (typeof stdout === 'string' && stdout) {
        for (const line of stdout.split('\n')) parser.feed(line);
      }
      return parser.finish(fileText);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  if (agentSpec.driver === 'gemini-cli') {
    const stdout = await execute({
      ...common,
      bin: agentSpec.bin || config.geminiBin || 'gemini',
      args: geminiArgs(agentSpec),
      timeout: agentSpec.timeoutMs ?? config.defaultTimeout
    });
    return parseGemini(stdout, previous, protectedSessions);
  }

  if (agentSpec.driver === 'openai-compat') {
    return runOpenAICompat(agentSpec, task, signal, agentSpec.timeoutMs ?? config.defaultTimeout, options.request, options.onDelta);
  }

  if (agentSpec.driver === 'custom-cli') {
    if (!agentSpec.bin) throw new AgentError(agentSpec.name + ' 缺少 bin 可执行文件配置');
    const stdout = await execute({
      ...common,
      bin: agentSpec.bin,
      args: agentSpec.args ?? [],
      timeout: agentSpec.timeoutMs ?? config.defaultTimeout
    });
    return answer(stdout, undefined, previous, protectedSessions);
  }

  throw new AgentError('不支持的成员驱动类型：' + agentSpec.driver);
}
