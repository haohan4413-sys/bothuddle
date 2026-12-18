import { basename, resolve } from 'node:path';

export const OWNER_ID = 'owner';

export const DRIVERS = Object.freeze([
  'claude-cli',
  'codex-cli',
  'gemini-cli',
  'openai-compat',
  'custom-cli',
  'bridge',
  'mock'
]);

// Only drivers with verified programmatic filesystem sandboxing + process-group write-lock may enable write-sandbox mode.
export const VERIFIED_WRITE_DRIVERS = Object.freeze(['codex-cli']);

export function sandboxLevelFor(driver) {
  if (driver === 'codex-cli') return 'os-sandbox';
  if (driver === 'claude-cli') return 'cli-plan-readonly';
  if (driver === 'openai-compat' || driver === 'mock') return 'api-stateless';
  return 'prompt-only';
}

export const ICONS = Object.freeze(['claude', 'codex', 'gemini', 'spark', 'bot', 'terminal', 'cube']);

export const PALETTES = Object.freeze({
  terracotta: Object.freeze({ light: '#b4532a', dark: '#e59a6f', lightSoft: '#fbede3', darkSoft: '#3b2a21' }),
  emerald: Object.freeze({ light: '#1f6f5c', dark: '#79cfb5', lightSoft: '#e0f0e9', darkSoft: '#203c34' }),
  cobalt: Object.freeze({ light: '#2563eb', dark: '#94b8ff', lightSoft: '#e7efff', darkSoft: '#22334f' }),
  violet: Object.freeze({ light: '#6d28d9', dark: '#c4b5fd', lightSoft: '#f1ecfe', darkSoft: '#2e2249' }),
  amber: Object.freeze({ light: '#b45309', dark: '#fbbf24', lightSoft: '#fef3c7', darkSoft: '#3d2b12' }),
  rose: Object.freeze({ light: '#be123c', dark: '#fda4af', lightSoft: '#ffe4e8', darkSoft: '#3f1e28' }),
  teal: Object.freeze({ light: '#0f766e', dark: '#5eead4', lightSoft: '#dff7f4', darkSoft: '#193a38' }),
  slate: Object.freeze({ light: '#475569', dark: '#cbd5e1', lightSoft: '#eef2f6', darkSoft: '#29303b' })
});

const PALETTE_KEYS = Object.keys(PALETTES);
const RESERVED_IDS = new Set(['owner', 'all', 'system', 'everyone']);
const AGENT_ID_RE = /^[a-z][a-z0-9_-]{0,23}$/;

function cleanString(value, fallback = '', max = 80) {
  if (typeof value !== 'string') return fallback;
  const cleaned = value.replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
  return [...cleaned].slice(0, max).join('') || fallback;
}

function uniqueAliases(values) {
  const seen = new Set();
  const out = [];
  for (const raw of values) {
    if (typeof raw !== 'string') continue;
    const cleaned = raw.replace(/[\x00-\x1f\x7f\s@＠]+/g, '').trim().toLowerCase();
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

function resolvePalette(color, index) {
  if (typeof color === 'string' && Object.hasOwn(PALETTES, color)) return PALETTES[color];
  if (color && typeof color === 'object' && typeof color.light === 'string' && typeof color.dark === 'string') {
    return Object.freeze({
      light: color.light,
      dark: color.dark,
      lightSoft: typeof color.lightSoft === 'string' ? color.lightSoft : color.light + '1c',
      darkSoft: typeof color.darkSoft === 'string' ? color.darkSoft : color.dark + '24'
    });
  }
  return PALETTES[PALETTE_KEYS[index % PALETTE_KEYS.length]];
}

function defaultIcon(driver, id) {
  if (driver === 'claude-cli' || id === 'claude') return 'claude';
  if (driver === 'codex-cli' || id === 'codex') return 'codex';
  if (driver === 'gemini-cli' || id === 'gemini') return 'gemini';
  if (driver === 'bridge') return 'spark';
  if (driver === 'openai-compat') return 'bot';
  if (driver === 'custom-cli') return 'terminal';
  return 'cube';
}

function effortLevelsFor(driver) {
  if (driver === 'codex-cli') return ['medium', 'high', 'xhigh', 'max'];
  if (driver === 'claude-cli') return ['low', 'medium', 'high'];
  return [];
}

function normalizeOwner(raw = {}) {
  const name = cleanString(raw.name, 'Boss', 40);
  const shortName = cleanString(raw.shortName, name, 24);
  const avatar = cleanString(raw.avatar, [...name][0]?.toUpperCase() || 'B', 2);
  const baseAliases = Array.isArray(raw.aliases) ? raw.aliases : ['boss', 'owner', 'you', '老板'];
  const aliases = uniqueAliases([name, shortName, ...baseAliases, 'owner']);
  return Object.freeze({ id: OWNER_ID, name, shortName, avatar, aliases: Object.freeze(aliases) });
}

function normalizeAgent(raw, index, defaults = {}) {
  if (!raw || typeof raw !== 'object') throw new Error('Invalid agent entry in roster');
  const id = String(raw.id ?? '').trim().toLowerCase();
  if (!AGENT_ID_RE.test(id) || RESERVED_IDS.has(id)) {
    throw new Error('Invalid agent id: ' + raw.id + ' (must match /^[a-z][a-z0-9_-]{0,23}$/ and not be reserved)');
  }
  const driver = raw.driver ?? 'mock';
  if (!DRIVERS.includes(driver)) {
    throw new Error('Unsupported driver for agent "' + id + '": ' + driver);
  }
  const name = cleanString(raw.name, id[0].toUpperCase() + id.slice(1), 40);
  const shortName = cleanString(raw.shortName, name, 24);
  const avatar = cleanString(raw.avatar, '', 4);
  const role = cleanString(raw.role, driver === 'bridge' ? 'Live Session' : 'AI Member', 32);
  const aliases = uniqueAliases([
    id,
    shortName,
    name,
    ...(Array.isArray(raw.aliases) ? raw.aliases : [])
  ]);
  const icon = ICONS.includes(raw.icon) ? raw.icon : defaultIcon(driver, id);
  const colorKey = typeof raw.color === 'string' && Object.hasOwn(PALETTES, raw.color)
    ? raw.color
    : PALETTE_KEYS[index % PALETTE_KEYS.length];
  const palette = resolvePalette(raw.color, index);
  const desk = driver === 'bridge';
  if (driver === 'codex-cli' && raw.codexTransport !== undefined
    && !['app-server', 'exec'].includes(raw.codexTransport)) {
    throw new Error('codexTransport must be "app-server" or "exec"');
  }
  if (raw.canWrite !== undefined && typeof raw.canWrite !== 'boolean') {
    throw new Error('Field "canWrite" for agent "' + id + '" must be a boolean (got ' + typeof raw.canWrite + ')');
  }
  const wantsWrite = raw.canWrite === true;
  if (wantsWrite && !VERIFIED_WRITE_DRIVERS.includes(driver)) {
    throw new Error(
      'Write-sandbox mode (canWrite) for agent "' + id + '" is only supported on verified sandboxed drivers: '
      + VERIFIED_WRITE_DRIVERS.join(', ') + ' (got "' + driver + '")'
    );
  }
  const writableRoot = raw.writableRoot
    ? resolve(defaults.baseDir ?? process.cwd(), raw.writableRoot)
    : (wantsWrite && defaults.writableRoot ? resolve(defaults.writableRoot) : null);
  const canWrite = Boolean(wantsWrite && writableRoot && VERIFIED_WRITE_DRIVERS.includes(driver));
  const sandboxLevel = sandboxLevelFor(driver);
  const writableLabel = cleanString(raw.writableLabel, writableRoot ? basename(writableRoot) + '/' : 'sandbox/', 48);
  const levels = Array.isArray(raw.effortLevels) && raw.effortLevels.length
    ? raw.effortLevels.filter(v => ['low', 'medium', 'high', 'xhigh', 'max'].includes(v))
    : effortLevelsFor(driver);
  const protectedSessions = Array.isArray(raw.protectedSessions)
    ? raw.protectedSessions.map(s => String(s).trim().toLowerCase().replaceAll('-', '')).filter(Boolean)
    : [];

  return Object.freeze({
    id,
    name,
    shortName,
    avatar,
    role,
    aliases: Object.freeze(aliases),
    driver,
    ...(driver === 'codex-cli' ? { codexTransport: raw.codexTransport ?? 'app-server' } : {}),
    desk,
    deskHint: cleanString(raw.deskHint, '', 160),
    icon,
    color: colorKey,
    palette,
    canWrite,
    sandboxLevel,
    writableRoot,
    writableLabel,
    supportsEffort: levels.length > 0,
    effortLevels: Object.freeze(levels),
    bin: typeof raw.bin === 'string' && raw.bin.trim() ? raw.bin.trim() : null,
    args: Array.isArray(raw.args) ? raw.args.map(String) : null,
    model: typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : null,
    effort: typeof raw.effort === 'string' && raw.effort.trim() ? raw.effort.trim() : 'high',
    tools: typeof raw.tools === 'string' && raw.tools.trim() ? raw.tools.trim() : 'Read,Glob,Grep',
    contextWindow: Number.isSafeInteger(raw.contextWindow) ? raw.contextWindow : null,
    timeoutMs: Number.isSafeInteger(raw.timeoutMs) && raw.timeoutMs > 0 ? raw.timeoutMs : null,
    writeTimeoutMs: Number.isSafeInteger(raw.writeTimeoutMs) && raw.writeTimeoutMs > 0 ? raw.writeTimeoutMs : null,
    writeIdleTimeoutMs: Number.isSafeInteger(raw.writeIdleTimeoutMs) && raw.writeIdleTimeoutMs > 0 ? raw.writeIdleTimeoutMs : null,
    extraPath: typeof raw.extraPath === 'string' && raw.extraPath.trim() ? raw.extraPath.trim() : null,
    baseUrl: typeof raw.baseUrl === 'string' && raw.baseUrl.trim() ? raw.baseUrl.trim().replace(/\/+$/, '') : null,
    apiKeyEnv: typeof raw.apiKeyEnv === 'string' && raw.apiKeyEnv.trim() ? raw.apiKeyEnv.trim() : null,
    systemPrompt: typeof raw.systemPrompt === 'string' ? raw.systemPrompt.trim() : '',
    protectedSessions: Object.freeze(protectedSessions)
  });
}

export function createRoster(raw = {}, defaults = {}) {
  const appName = cleanString(raw.appName, 'BotHuddle', 48);
  const owner = normalizeOwner(raw.owner);
  const list = Array.isArray(raw.agents) ? raw.agents : [];
  if (!list.length) throw new Error('Roster must define at least one AI agent');
  const seen = new Set();
  const agents = list.map((entry, idx) => {
    const spec = normalizeAgent(entry, idx, defaults);
    if (seen.has(spec.id)) throw new Error('Duplicate agent id in roster: ' + spec.id);
    seen.add(spec.id);
    return spec;
  });

  const agentMap = new Map(agents.map(a => [a.id, a]));
  const agentIds = Object.freeze(agents.map(a => a.id));
  const allActorIds = Object.freeze([OWNER_ID, ...agentIds]);
  const deskIds = Object.freeze(agents.filter(a => a.desk).map(a => a.id));
  const writeAgents = Object.freeze(agents.filter(a => a.canWrite).map(a => a.id));
  const names = Object.freeze({
    [OWNER_ID]: owner.name,
    ...Object.fromEntries(agents.map(a => [a.id, a.name]))
  });
  const shortNames = Object.freeze({
    [OWNER_ID]: owner.shortName,
    ...Object.fromEntries(agents.map(a => [a.id, a.shortName]))
  });
  const effortLevels = Object.freeze([
    ...new Set(agents.flatMap(a => a.effortLevels))
  ]);

  return Object.freeze({
    appName,
    owner,
    agents: Object.freeze(agents),
    agentIds,
    allActorIds,
    deskIds,
    writeAgents,
    hasWriteMode: writeAgents.length > 0,
    effortLevels,
    names,
    shortNames,
    get(id) {
      return agentMap.get(id) ?? null;
    },
    hasAgent(id) {
      return agentMap.has(id);
    },
    hasActor(id) {
      return id === OWNER_ID || agentMap.has(id);
    },
    isDesk(id) {
      return agentMap.get(id)?.desk === true;
    },
    canWrite(id) {
      return agentMap.get(id)?.canWrite === true;
    },
    toPublicConfig(extra = {}) {
      return {
        appName,
        owner: {
          id: owner.id,
          name: owner.name,
          shortName: owner.shortName,
          avatar: owner.avatar,
          aliases: [...owner.aliases]
        },
        agents: agents.map(a => ({
          id: a.id,
          name: a.name,
          shortName: a.shortName,
          avatar: a.avatar || '',
          role: a.role,
          aliases: [...a.aliases],
          driver: a.driver,
          ...(a.driver === 'codex-cli' ? { codexTransport: a.codexTransport } : {}),
          desk: a.desk,
          deskHint: a.deskHint,
          icon: a.icon,
          color: a.color,
          palette: a.palette,
          canWrite: a.canWrite,
          sandboxLevel: a.sandboxLevel,
          writableLabel: a.canWrite ? a.writableLabel : null,
          supportsEffort: a.supportsEffort,
          effortLevels: [...a.effortLevels]
        })),
        palettes: PALETTES,
        writeAgents: [...writeAgents],
        hasWriteMode: writeAgents.length > 0,
        effortLevels: [...effortLevels],
        ...extra
      };
    }
  });
}

const RESERVED_BROADCAST_ALIASES = Object.freeze(['all', 'everyone', '所有人', '全员', 'system']);

function normAliasKey(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\x00-\x1f\x7f\s@＠]+/g, '').trim().toLowerCase();
}

export function findProfileConflict(roster, targetActorId, patch = {}) {
  const isOwner = targetActorId === OWNER_ID;
  const candidateKeys = new Set();
  for (const raw of [patch.name, patch.shortName, ...(Array.isArray(patch.aliases) ? patch.aliases : [])]) {
    const k = normAliasKey(raw);
    if (k) candidateKeys.add(k);
  }
  if (!candidateKeys.size) return null;

  const blocked = new Map();
  for (const r of RESERVED_BROADCAST_ALIASES) blocked.set(r, '全员/系统保留标识');
  if (!isOwner) {
    blocked.set(OWNER_ID, roster.owner.name);
    for (const raw of [roster.owner.name, roster.owner.shortName, ...(roster.owner.aliases ?? []), 'boss', '老板']) {
      const k = normAliasKey(raw);
      if (k && !blocked.has(k)) blocked.set(k, roster.owner.name);
    }
  }
  for (const a of roster.agents) {
    if (a.id === targetActorId) continue;
    for (const raw of [a.id, a.name, a.shortName, ...(a.aliases ?? [])]) {
      const k = normAliasKey(raw);
      if (k && !blocked.has(k)) blocked.set(k, a.name + ' (' + a.id + ')');
    }
  }
  for (const key of candidateKeys) {
    if (blocked.has(key)) {
      return { key, owner: blocked.get(key) };
    }
  }
  return null;
}

export function applyProfileOverrides(roster, overrides = {}) {
  const ownerPatch = overrides?.owner && typeof overrides.owner === 'object' ? overrides.owner : {};
  const agentPatches = overrides?.agents && typeof overrides.agents === 'object' ? overrides.agents : {};
  const raw = {
    appName: roster.appName,
    owner: {
      name: ownerPatch.name ?? roster.owner.name,
      shortName: ownerPatch.shortName ?? ownerPatch.name ?? roster.owner.shortName,
      avatar: ownerPatch.avatar ?? roster.owner.avatar,
      aliases: Array.isArray(ownerPatch.aliases) ? ownerPatch.aliases : [...roster.owner.aliases]
    },
    agents: roster.agents.map(a => {
      const p = agentPatches[a.id];
      if (!p || typeof p !== 'object') return { ...a, aliases: [...a.aliases], effortLevels: [...a.effortLevels], protectedSessions: [...a.protectedSessions] };
      // Only presentation fields may be overridden; driver, bin, writableRoot, and canWrite stay immutable!
      return {
        ...a,
        name: p.name ?? a.name,
        shortName: p.shortName ?? p.name ?? a.shortName,
        avatar: p.avatar !== undefined ? p.avatar : a.avatar,
        role: p.role !== undefined ? p.role : a.role,
        aliases: Array.isArray(p.aliases) ? p.aliases : [...a.aliases],
        color: p.color && Object.hasOwn(PALETTES, p.color) ? p.color : a.color,
        effortLevels: [...a.effortLevels],
        protectedSessions: [...a.protectedSessions]
      };
    })
  };
  return createRoster(raw);
}

export function defaultDemoRoster({ allMock = true } = {}) {
  return {
    appName: 'BotHuddle',
    owner: { name: 'Boss', shortName: 'Boss', aliases: ['boss', 'owner', 'you', '老板'] },
    agents: [
      {
        id: 'claude',
        name: 'Claude',
        shortName: 'Claude',
        role: 'Architect',
        aliases: ['claude', 'c', 'cl', '克劳德'],
        driver: allMock ? 'mock' : 'claude-cli',
        icon: 'claude',
        color: 'terracotta',
        effort: 'high'
      },
      {
        id: 'codex',
        name: 'Codex',
        shortName: 'Codex',
        role: 'Code Auditor',
        aliases: ['codex', 'gpt', 'openai'],
        driver: allMock ? 'mock' : 'codex-cli',
        icon: 'codex',
        color: 'emerald',
        ...(allMock ? {} : { canWrite: true, writableRoot: './sandbox', writableLabel: 'sandbox/' })
      },
      {
        id: 'gemini',
        name: 'Gemini',
        shortName: 'Gemini',
        role: 'Reviewer',
        aliases: ['gemini', 'g'],
        driver: allMock ? 'mock' : 'bridge',
        icon: 'gemini',
        color: 'cobalt'
      }
    ]
  };
}
