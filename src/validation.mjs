import { MODES, OWNER_ID, normalizeEmoji } from './mentions.mjs';

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function check(condition, message, status = 400) {
  if (!condition) throw new HttpError(status, message);
}

export function textField(value, label, max = 100_000) {
  check(typeof value === 'string' && value.trim(), label + '不能为空');
  check(value.length <= max, label + '过长');
  return value.trim();
}

export function optionalText(value, label, max = 100_000) {
  if (value === undefined || value === null) return '';
  check(typeof value === 'string', label + '须为文本');
  check(value.length <= max, label + '过长');
  return value.trim();
}

export function attachmentIds(value, max = 10) {
  if (value === undefined) return [];
  check(Array.isArray(value), '附件列表格式无效');
  const unique = [...new Set(value)];
  check(unique.length <= max, '单条消息最多附带 ' + max + ' 个附件');
  for (const id of unique) check(typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id), '附件编号无效');
  return unique;
}

export function roomFields(input, create = false) {
  const fields = {};
  if (create || 'title' in input) {
    const title = input.title === undefined ? 'New Topic' : textField(input.title, '议题名', 100);
    fields.title = title.replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
    check(fields.title, '议题名不能为空');
  }
  if (create || 'effort' in input) {
    fields.effort = input.effort === undefined ? 'high' : input.effort;
    check(['low', 'medium', 'high', 'xhigh', 'max'].includes(fields.effort), '思考档须为 low、medium、high、xhigh 或 max');
  }
  if (create || 'maxRelays' in input) {
    const value = input.maxRelays === undefined ? 3 : input.maxRelays;
    check(typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 10,
      '互 @ 接力上限须为 0 到 10 的整数');
    fields.maxRelays = value;
  }
  if (create || 'writeMode' in input) {
    const mode = input.writeMode === undefined ? 'readonly' : input.writeMode;
    check(mode === 'readonly' || mode === 'write', '写仓权限须为 readonly 或 write');
    fields.writeMode = mode;
  }
  if (create || 'archived' in input) {
    const archived = input.archived === undefined ? false : input.archived;
    check(typeof archived === 'boolean', '归档状态须为布尔值');
    fields.archived = archived;
  }
  check(Object.keys(fields).length, '请提供议题名、思考档、接力上限、写仓权限或归档状态');
  return fields;
}

export function forkInput(input = {}, maxSeq = 0) {
  check(input && typeof input === 'object' && !Array.isArray(input), '分叉参数无效');
  let upToSeq = maxSeq;
  if (input.upToSeq !== undefined && input.upToSeq !== null && input.upToSeq !== '') {
    upToSeq = seqField(input.upToSeq, '分叉起点序号');
    check(upToSeq >= 1 && upToSeq <= maxSeq, '分叉消息序号超出范围', 404);
  }
  const rawTitle = optionalText(input.title, '分叉议题名', 100).replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
  const includeDecisions = input.includeDecisions === undefined ? true : Boolean(input.includeDecisions);
  return { upToSeq, title: rawTitle || null, includeDecisions };
}

export function turnOptions({ mode, targets }, next, agentIds) {
  if (mode === undefined) mode = next ? 'sequential' : 'parallel';
  if (targets === undefined) targets = next ? agentIds : [];
  check(typeof mode === 'string' && Object.hasOwn(MODES, mode), '讨论模式无效');
  check(Array.isArray(targets) && targets.every(id => agentIds.includes(id)), '点名成员无效');
  check(!next || targets.length > 0, '再讨论需要至少一名成员');
  return { mode, targets: [...new Set(targets)] };
}

export function seqField(value, label = '消息序号') {
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  check(typeof n === 'number' && Number.isSafeInteger(n) && n >= 1, label + '无效');
  return n;
}

export function emojiField(value) {
  check(typeof value === 'string', '表态内容无效');
  const emoji = normalizeEmoji(value);
  check(emoji && [...emoji].length <= 16 && !/\s/.test(emoji), '表态须为 1~16 字的单个 emoji 或短标识');
  return emoji;
}

export function reactionInput(input, defaultAction = 'toggle') {
  const emoji = emojiField(input.emoji);
  const action = input.action === undefined ? defaultAction : input.action;
  check(['toggle', 'add', 'remove'].includes(action), '表态操作无效');
  return { emoji, action };
}

export function pingInput(input, agentIds) {
  const target = input.target;
  check(typeof target === 'string' && agentIds.includes(target), '提醒对象无效');
  const note = optionalText(input.note, '附言', 200);
  return { target, note };
}

export function decisionCreateInput(input, fallbackMaxRelays = 3, agentIds = []) {
  const kind = input.kind === undefined ? 'decision' : input.kind;
  check(kind === 'decision' || kind === 'relay_extend', '决策类型无效');
  const sourceSeq = input.sourceSeq === undefined || input.sourceSeq === null ? null : seqField(input.sourceSeq);
  const detail = optionalText(input.detail, '说明', 600);
  let relay = null;
  if (kind === 'relay_extend') {
    const raw = input.relay ?? {};
    check(raw && typeof raw === 'object' && !Array.isArray(raw), '续接力参数无效');
    const extraRelays = raw.extraRelays === undefined ? Math.max(1, fallbackMaxRelays || 3) : Number(raw.extraRelays);
    check(Number.isSafeInteger(extraRelays) && extraRelays >= 1 && extraRelays <= 10, '续接力棒数须为 1 到 10 的整数');
    const targets = Array.isArray(raw.targets) ? [...new Set(raw.targets)] : [];
    check(targets.length > 0 && targets.every(id => agentIds.includes(id)), '续接力对象无效');
    const fromSeq = raw.fromSeq === undefined || raw.fromSeq === null ? sourceSeq : seqField(raw.fromSeq);
    relay = { extraRelays, targets, fromSeq };
  }
  const defaultTitle = kind === 'relay_extend'
    ? '是否继续接力 +' + relay.extraRelays + ' 棒？'
    : undefined;
  const title = input.title === undefined && defaultTitle
    ? defaultTitle
    : textField(input.title, '决策标题', 140);
  let options;
  if (input.options !== undefined) {
    check(Array.isArray(input.options) && input.options.length >= 1 && input.options.length <= 5, '决策选项须为 1 到 5 项');
    options = input.options.map((item, idx) => {
      if (typeof item === 'string') {
        const label = textField(item, '选项文案', 60);
        // Equal-weight styling for all multi-option decision choices (no UI framing bias toward option #1).
        return { id: 'opt_' + (idx + 1), label, style: 'default' };
      }
      check(item && typeof item === 'object', '选项格式无效');
      const label = textField(item.label, '选项文案', 60);
      const id = typeof item.id === 'string' && /^[a-z0-9_-]{1,32}$/i.test(item.id) ? item.id : 'opt_' + (idx + 1);
      const style = ['primary', 'default', 'ghost'].includes(item.style) ? item.style : 'default';
      return { id, label, style };
    });
  } else if (kind === 'relay_extend') {
    options = [
      { id: 'approve', label: '批准续 ' + relay.extraRelays + ' 棒并继续', style: 'primary' },
      { id: 'once', label: '只放行这 1 棒', style: 'default' },
      { id: 'dismiss', label: '先停，不续了', style: 'ghost' }
    ];
  } else {
    options = [
      { id: 'approve', label: '批准 / Approve', style: 'default' },
      { id: 'reject', label: '暂缓 / Reject', style: 'ghost' }
    ];
  }
  return { kind, title, detail, sourceSeq, options, relay };
}

export function decisionResolveInput(input) {
  const optionId = input.optionId === undefined || input.optionId === null ? null : String(input.optionId);
  const label = optionalText(input.label, '决定', 140);
  const note = optionalText(input.note, '批示', 500);
  check(optionId || label || note, '请选择一个选项或填写决定');
  const notifyProposer = input.notifyProposer === undefined ? true : Boolean(input.notifyProposer);
  return { optionId, label, note, notifyProposer };
}

const STATUS_STATES = new Set(['idle', 'busy', 'dnd', 'away']);
const STATUS_DEFAULTS = {
  idle: { emoji: '🟢', text: '空闲中', dnd: false },
  busy: { emoji: '🛠️', text: '正在处理中', dnd: false },
  dnd: { emoji: '🔕', text: '勿扰中', dnd: true },
  away: { emoji: '☕', text: '暂离中', dnd: true }
};

export function statusInput(input = {}, actor = '') {
  const isOwner = actor === OWNER_ID;
  const rawText = optionalText(input.text, '状态说明', 80).replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
  const state = input.state === undefined ? (rawText ? 'busy' : 'idle') : String(input.state);
  check(STATUS_STATES.has(state), '状态须为 idle、busy、dnd 或 away');
  const def = STATUS_DEFAULTS[state];
  const defaultEmoji = isOwner && state === 'busy' ? '🟡' : def.emoji;
  const rawEmoji = input.emoji === undefined || input.emoji === null || input.emoji === '' ? defaultEmoji : emojiField(input.emoji);
  const text = rawText || (isOwner && state === 'busy' ? '忙碌中' : def.text);
  const dnd = input.dnd === undefined ? (isOwner && state !== 'idle' ? true : def.dnd) : Boolean(input.dnd);
  const roomId = input.roomId === undefined || input.roomId === null ? null : String(input.roomId);
  let ttlMs;
  if (input.ttlMs === null || input.ttlMs === 0) {
    ttlMs = null;
  } else if (input.ttlMs === undefined) {
    ttlMs = isOwner || state === 'idle' ? null : 2_700_000;
  } else {
    ttlMs = Number(input.ttlMs);
    check(Number.isSafeInteger(ttlMs) && ttlMs >= 1000 && ttlMs <= 86_400_000, '状态有效期超出范围');
  }
  const log = input.log === undefined ? (state !== 'idle' && Boolean(rawText)) : Boolean(input.log);
  return { state, emoji: rawEmoji, text, dnd, roomId, ttlMs, log };
}

const IMMUTABLE_PROFILE_FIELDS = Object.freeze([
  'id', 'driver', 'codexTransport', 'bin', 'args', 'canWrite', 'writableRoot', 'writableLabel',
  'baseUrl', 'apiKeyEnv', 'protectedSessions', 'systemPrompt', 'sandboxLevel'
]);

export function profilePatchInput(input = {}, validColors = [], isOwner = false) {
  check(input && typeof input === 'object' && !Array.isArray(input), '成员资料参数无效');
  for (const key of IMMUTABLE_PROFILE_FIELDS) {
    check(!(key in input), '底层配置字段 ' + key + ' 不可通过资料编辑修改，请在 roster.json 中配置');
  }
  const out = {};
  if ('name' in input) {
    out.name = textField(input.name, '昵称', 40).replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
    check(out.name, '昵称不能为空');
  }
  if ('shortName' in input) {
    out.shortName = textField(input.shortName, '简称', 24).replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
    check(out.shortName, '简称不能为空');
  }
  if ('avatar' in input) {
    out.avatar = optionalText(input.avatar, '头像', 8).replace(/[\x00-\x1f\x7f]+/g, '').trim();
    check([...out.avatar].length <= 4, '头像最多 4 个字符或单个 emoji');
  }
  if (!isOwner && 'role' in input) {
    out.role = optionalText(input.role, '角色描述', 32).replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
  }
  if ('aliases' in input) {
    const list = typeof input.aliases === 'string'
      ? input.aliases.split(/[,，\s]+/).map(s => s.trim()).filter(Boolean)
      : Array.isArray(input.aliases) ? input.aliases.map(s => String(s ?? '').trim()).filter(Boolean) : null;
    check(list !== null && list.length <= 12, '别名列表须为最多 12 项');
    out.aliases = list.map(s => s.slice(0, 24));
  }
  if (!isOwner && 'color' in input) {
    check(typeof input.color === 'string' && validColors.includes(input.color), '配色方案无效');
    out.color = input.color;
  }
  check(Object.keys(out).length > 0, '请至少提供一项可修改的资料字段');
  return out;
}

export function activityLogInput(input = {}) {
  const raw = textField(input.text, '实时短日志', 120).replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
  check(raw, '实时短日志不能为空');
  const roomId = input.roomId === undefined || input.roomId === null ? null : String(input.roomId);
  const emoji = input.emoji === undefined || input.emoji === null || input.emoji === '' ? null : emojiField(input.emoji);
  return { text: raw, roomId, emoji };
}
