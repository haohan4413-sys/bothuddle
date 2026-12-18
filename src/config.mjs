import { access, constants, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createRoster, defaultDemoRoster } from './roster.mjs';

export const ROOT = resolve(import.meta.dirname, '..');
export const HOST = '127.0.0.1';

export function integer(value, fallback, min, max = 2_147_483_647) {
  const n = Number(value ?? fallback);
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error('Numeric configuration out of range');
  return n;
}

export function port(env = process.env) {
  return integer(env.PORT, 4178, 0, 65535);
}

async function existsReadable(filePath) {
  try {
    await access(filePath, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

async function findExecutable(name, extraPaths = []) {
  const pathDirs = (process.env.PATH ?? '').split(process.platform === 'win32' ? ';' : ':').filter(Boolean);
  const candidates = [
    ...extraPaths,
    ...pathDirs.map(dir => join(dir, name))
  ];
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch { /* skip */ }
  }
  return null;
}

export async function detectInstalledRoster(env = process.env) {
  const detected = [];
  const claudeBin = env.CLAUDE_BIN || await findExecutable('claude');
  if (claudeBin) {
    detected.push({
      id: 'claude',
      name: 'Claude',
      shortName: 'Claude',
      role: 'Architect',
      aliases: ['claude', 'c', 'cl', '克劳德'],
      driver: 'claude-cli',
      bin: claudeBin,
      model: env.CLAUDE_MODEL || null,
      icon: 'claude',
      color: 'terracotta'
    });
  }
  const codexBin = env.CODEX_BIN || await findExecutable('codex');
  if (codexBin) {
    detected.push({
      id: 'codex',
      name: 'Codex',
      shortName: 'Codex',
      role: 'Code Sandbox',
      aliases: ['codex', 'gpt', 'openai'],
      driver: 'codex-cli',
      bin: codexBin,
      model: env.CODEX_MODEL || null,
      icon: 'codex',
      color: 'emerald',
      canWrite: Boolean(env.WRITABLE_ROOT),
      writableRoot: env.WRITABLE_ROOT || null
    });
  }
  const geminiBin = env.GEMINI_BIN || await findExecutable('gemini');
  if (geminiBin) {
    detected.push({
      id: 'gemini',
      name: 'Gemini',
      shortName: 'Gemini',
      role: 'Reviewer',
      aliases: ['gemini', 'g'],
      driver: 'gemini-cli',
      bin: geminiBin,
      model: env.GEMINI_MODEL || null,
      icon: 'gemini',
      color: 'cobalt'
    });
  }
  if (!detected.length) {
    return {
      raw: defaultDemoRoster({ allMock: true }),
      detectedTools: [],
      fallbackDemo: true
    };
  }
  const detectedTools = detected.map(d => d.id);
  return {
    raw: {
      appName: env.APP_NAME || 'BotHuddle',
      owner: {
        name: env.OWNER_NAME || 'Boss',
        shortName: env.OWNER_NAME || 'Boss',
        aliases: [env.OWNER_NAME || 'boss', 'boss', 'owner', 'you', '老板']
      },
      agents: detected
    },
    detectedTools,
    fallbackDemo: false
  };
}

async function loadRawRoster(env, mock) {
  if (env.ROSTER_JSON) {
    return { raw: JSON.parse(env.ROSTER_JSON), baseDir: ROOT, source: 'env', detectedTools: [], fallbackDemo: false };
  }
  if (env.ROSTER_FILE) {
    const filePath = resolve(ROOT, env.ROSTER_FILE);
    return { raw: JSON.parse(await readFile(filePath, 'utf8')), baseDir: dirname(filePath), source: filePath, detectedTools: [], fallbackDemo: false };
  }
  if (!mock && env.IGNORE_LOCAL_ROSTER !== '1') {
    for (const candidate of ['roster.local.json', 'roster.json']) {
      const filePath = join(ROOT, candidate);
      if (await existsReadable(filePath)) {
        return { raw: JSON.parse(await readFile(filePath, 'utf8')), baseDir: ROOT, source: filePath, detectedTools: [], fallbackDemo: false };
      }
    }
  }
  if (mock) {
    const allMock = env.KEEP_DEMO_BRIDGE !== '1';
    return { raw: defaultDemoRoster({ allMock }), baseDir: ROOT, source: 'demo', detectedTools: [], fallbackDemo: false };
  }
  const auto = await detectInstalledRoster(env);
  return { ...auto, baseDir: ROOT, source: auto.fallbackDemo ? 'auto-demo-fallback' : 'auto' };
}

export async function config(env = process.env) {
  const mock = env.MOCK_AGENTS === '1';
  const workspaceRoot = resolve(env.WORKSPACE_ROOT || ROOT);
  const writableRoot = env.WRITABLE_ROOT ? resolve(workspaceRoot, env.WRITABLE_ROOT) : null;
  const { raw, baseDir, source, detectedTools, fallbackDemo } = await loadRawRoster(env, mock);
  const effectiveMock = mock || fallbackDemo;
  // Keep explicit & auto-fallback demo data strictly isolated from real user chat data (`data/`).
  const defaultDataDir = effectiveMock ? 'data/demo' : 'data';
  const dataDir = resolve(ROOT, env.DATA_DIR || defaultDataDir);
  const demoSeed = env.DEMO_SEED === '1' || fallbackDemo;
  const roster = createRoster(raw, { baseDir, writableRoot });

  const protectedSessions = (env.PROTECTED_SESSIONS ?? '')
    .split(',')
    .map(s => s.trim().toLowerCase().replaceAll('-', ''))
    .filter(Boolean);

  return {
    port: port(env),
    mock: effectiveMock,
    demoSeed,
    fallbackDemo,
    detectedTools,
    dataDir,
    exportDir: effectiveMock ? join(dataDir, 'exports') : join(ROOT, 'exports'),
    workspaceRoot,
    writableRoot,
    roster,
    rosterSource: source,
    desk: [...roster.deskIds],
    protectedSessions,
    claudeBin: env.CLAUDE_BIN || 'claude',
    codexBin: env.CODEX_BIN || 'codex',
    geminiBin: env.GEMINI_BIN || 'gemini',
    defaultTimeout: integer(env.AGENT_TIMEOUT_MS, 180_000, 1),
    codexTimeout: integer(env.CODEX_TIMEOUT_MS, 300_000, 1),
    writeTimeout: integer(env.WRITE_TIMEOUT_MS, 2_700_000, 1),
    writeIdleTimeout: integer(env.WRITE_IDLE_TIMEOUT_MS, 600_000, 1),
    codexContextWindow: integer(env.CODEX_CONTEXT_WINDOW, 400_000, 64_000, 2_000_000),
    maxHistoryMessages: integer(env.MAX_HISTORY_MESSAGES, 100, 1, 100),
    mockDelay: integer(env.MOCK_DELAY_MS, 300, 0)
  };
}
