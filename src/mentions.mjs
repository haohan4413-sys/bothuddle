// Shared mention, reaction, decision-directive, and marker rules for both Node server and browser UI.

export const OWNER_ID = 'owner';

export const MODES = Object.freeze({
  parallel: '背靠背独立',
  sequential: '顺次交锋',
  huddle: '碰头会'
});

export const STATUS_PRESETS = Object.freeze([
  Object.freeze({ id: 'idle', state: 'idle', emoji: '🟢', text: '空闲中', textEn: 'Available', hint: '随时滴滴我', hintEn: 'Ping anytime', dnd: false }),
  Object.freeze({ id: 'busy', state: 'busy', emoji: '🟡', text: '忙碌中', textEn: 'Busy', hint: '尽量别滴滴', hintEn: 'Try not to ping', dnd: true }),
  Object.freeze({ id: 'dnd', state: 'dnd', emoji: '🔕', text: '勿扰 / 开会中', textEn: 'Do Not Disturb', hint: '静音免打扰', hintEn: 'Muted alerts', dnd: true }),
  Object.freeze({ id: 'away', state: 'away', emoji: '☕', text: '暂离一会儿', textEn: 'Away', hint: '回来再看', hintEn: 'Back soon', dnd: true })
]);

export const REACTIONS = Object.freeze([
  Object.freeze({ emoji: '👌', label: '收到', labelEn: 'Got it' }),
  Object.freeze({ emoji: '👀', label: '在看', labelEn: 'Looking' }),
  Object.freeze({ emoji: '⏳', label: '稍等', labelEn: 'Wait' }),
  Object.freeze({ emoji: '🛠️', label: '正在处理', labelEn: 'Working' }),
  Object.freeze({ emoji: '✅', label: '已搞定', labelEn: 'Done' }),
  Object.freeze({ emoji: '👍', label: '赞同', labelEn: 'Agree' }),
  Object.freeze({ emoji: '❓', label: '有疑问', labelEn: 'Question' }),
  Object.freeze({ emoji: '🔥', label: '漂亮', labelEn: 'Nice' })
]);

const presetEmojis = new Map(REACTIONS.map(r => [r.emoji, r.emoji]));
presetEmojis.set('🛠', '🛠️');

export function normalizeEmoji(value) {
  const cleaned = String(value ?? '').replace(/[\x00-\x1f\x7f]+/g, '').trim();
  return cleaned === '🛠' ? '🛠️' : cleaned;
}

export function parseReactionReply(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return null;
  if (presetEmojis.has(trimmed)) return { emoji: presetEmojis.get(trimmed), seq: null };
  const match = trimmed.match(/^\[react:(?:(\d+):)?([^\s\]]{1,16})\]$/i);
  if (!match) return null;
  const seq = match[1] ? Number(match[1]) : null;
  if (seq !== null && (!Number.isSafeInteger(seq) || seq < 1)) return null;
  const emoji = normalizeEmoji(match[2]);
  if (!emoji || /\s/.test(emoji)) return null;
  return { emoji, seq };
}

export function stripCode(text) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let fence = null;
  for (const line of lines) {
    const open = !fence && line.match(/^\s*(`{3,}|~{3,})/);
    if (open) { fence = open[1]; continue; }
    if (fence) {
      if (line.trimStart().startsWith(fence)) fence = null;
      continue;
    }
    out.push(line.replace(/`[^`\n]*`/g, ' '));
  }
  return out.join('\n');
}

export function parseDecisionDirectives(text) {
  const clean = stripCode(text);
  const create = [];
  const withdraw = [];
  for (const raw of clean.split('\n')) {
    const line = raw.trim();
    const w = line.match(/^\[withdraw-decision:([0-9a-f-]{8,64})\]$/i);
    if (w) { withdraw.push(w[1]); continue; }
    const m = line.match(/^\[decide:(.+)\]$/i);
    if (!m) continue;
    const parts = m[1].split('|').map(s => s.trim()).filter(Boolean);
    if (!parts.length) continue;
    const title = parts[0].slice(0, 140);
    const options = parts[1]
      ? parts[1].split('/').map(s => s.trim()).filter(Boolean).slice(0, 5)
      : undefined;
    const detail = parts[2] ? parts.slice(2).join(' | ').slice(0, 600) : '';
    create.push({ title, ...(options?.length ? { options } : {}), detail });
  }
  return { create, withdraw };
}

const doneMarkerPattern = /(?:^|\n)\s*(?:\[(?:完活|done)\]|✅\s*(?:完活|已完成|交卷|done))/i;
export function hasDoneMarker(text) {
  return doneMarkerPattern.test(stripCode(text));
}

const mainSyncPattern = /(?:^|\n)\s*\[(?:to-main|同步主群|同步主气泡)\](?:\s|$)/i;
export function hasMainSyncMarker(text) {
  return mainSyncPattern.test(stripCode(text));
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function createMentionEngine(rosterLike) {
  const owner = rosterLike?.owner ?? { id: OWNER_ID, name: 'Boss', shortName: 'Boss', aliases: ['boss', 'owner', 'you', '老板'] };
  const agentList = Array.isArray(rosterLike?.agents) ? rosterLike.agents : [];
  const agents = agentList.map(a => a.id);
  const allActors = [OWNER_ID, ...agents];
  const names = { [OWNER_ID]: owner.name };
  const shortNames = { [OWNER_ID]: owner.shortName ?? owner.name };
  const ownerAliases = [...new Set([
    OWNER_ID,
    owner.name,
    owner.shortName,
    ...(owner.aliases ?? []),
    'boss',
    '老板'
  ].filter(Boolean).map(s => String(s).replace(/\s+/g, '').trim().toLowerCase()))].sort((a, b) => b.length - a.length);
  const ownerReserved = new Set(ownerAliases);

  const aliases = new Map([
    ['all', 'all'],
    ['everyone', 'all'],
    ['所有人', 'all'],
    ['全员', 'all']
  ]);

  // Pass 1: register immutable agent IDs first so custom nicknames/aliases can never override another member's ID.
  for (const agent of agentList) {
    names[agent.id] = agent.name;
    shortNames[agent.id] = agent.shortName ?? agent.name;
    const idKey = String(agent.id).replace(/\s+/g, '').trim().toLowerCase();
    if (idKey && !aliases.has(idKey)) aliases.set(idKey, agent.id);
  }

  // Pass 2: register display names, shortNames, and custom aliases only when non-conflicting.
  for (const agent of agentList) {
    const keys = [agent.shortName, agent.name, ...(agent.aliases ?? [])];
    for (const raw of keys) {
      if (typeof raw !== 'string') continue;
      const key = raw.replace(/\s+/g, '').trim().toLowerCase();
      if (!key || aliases.has(key) || ownerReserved.has(key)) continue;
      aliases.set(key, agent.id);
    }
  }

  const sortedKeys = [...aliases.keys()].sort((a, b) => b.length - a.length);
  const agentPattern = sortedKeys.length
    ? new RegExp('(?<![a-z0-9_.+-])[@＠](' + sortedKeys.map(escapeRegExp).join('|') + ')(?![a-z0-9_-])', 'gi')
    : null;

  const ownerPattern = ownerAliases.length
    ? new RegExp('(?<![a-z0-9_.+-])[@＠](?:' + ownerAliases.map(escapeRegExp).join('|') + ')(?![a-z0-9_-])', 'i')
    : null;

  function mentions(text, selected = []) {
    const order = new Set();
    if (agentPattern && typeof text === 'string' && text) {
      for (const match of text.matchAll(agentPattern)) {
        const id = aliases.get(match[1].toLowerCase());
        if (id === 'all') agents.forEach(name => order.add(name));
        else if (id) order.add(id);
      }
    }
    for (const id of selected ?? []) if (agents.includes(id)) order.add(id);
    return [...order];
  }

  function relayMentions(text, sender) {
    return mentions(stripCode(text)).filter(id => id !== sender);
  }

  // Use the recorded invitation order. Response timing and extra relays should
  // never decide who reviews a proposal or who gets the final word.
  function mainCritique(messages = []) {
    const responders = new Set();
    let invitation = null;
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m.threadSeq || !m.roundId) continue;
      if (invitation && invitation.roundId !== m.roundId) break;
      if (m.mode !== 'parallel' || m.meta?.threadRoot || m.meta?.synthesize) return null;
      invitation = m;
      if (m.kind === 'message' && agents.includes(m.sender)) responders.add(m.sender);
    }
    const targets = invitation?.mentions?.filter(id => responders.has(id)) ?? [];
    return targets.length >= 2 ? { roundId: invitation.roundId, targets: targets.reverse() } : null;
  }

  function mentionsOwner(text) {
    return Boolean(ownerPattern && ownerPattern.test(stripCode(text)));
  }

  function resolveActor(token) {
    const clean = String(token ?? '').replace(/^[@＠]+/, '').trim().toLowerCase();
    if (!clean) return null;
    if (clean === OWNER_ID || ownerAliases.includes(clean)) return OWNER_ID;
    const hit = aliases.get(clean);
    return hit && hit !== 'all' ? hit : null;
  }

  function candidates(allLabel = 'All Agents', allDesc = 'Everyone') {
    const items = agentList.map(agent => ({
      id: agent.id,
      handle: agent.id,
      label: agent.name,
      desc: agent.role || '',
      keys: [...new Set([
        agent.id,
        agent.id[0],
        agent.name.toLowerCase(),
        (agent.shortName ?? '').toLowerCase(),
        ...(agent.aliases ?? []).map(a => a.toLowerCase())
      ].filter(Boolean))]
    }));
    items.push({
      id: 'all',
      handle: 'all',
      label: allLabel,
      desc: allDesc,
      keys: ['all', 'everyone', '所有人', '全部', '全员', '大家']
    });
    return items;
  }

  return {
    ownerId: OWNER_ID,
    owner,
    agents,
    allActors,
    names,
    shortNames,
    mentions,
    relayMentions,
    mainCritique,
    mentionsOwner,
    resolveActor,
    candidates
  };
}
