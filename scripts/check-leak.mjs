#!/usr/bin/env node
// Automated sanitization & secret-leak self-check before publishing.
// SECURITY: Never echoes matched secret snippets or custom denylist terms to stdout/stderr
// so CI logs can never suffer secondary secret leakage.

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { extname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const DEFAULT_ROOT = resolve(import.meta.dirname, '..');
const IGNORE_DIRS = new Set(['.git', 'data', 'exports', '.local', 'node_modules']);
const LOCAL_ROSTERS = ['roster.json', 'roster.local.json'];
const TEXT_EXTS = new Set(['.mjs', '.js', '.json', '.html', '.css', '.md', '.sh', '.txt', '.yml', '.yaml']);

const UNIVERSAL_RULES = [
  { id: 'home-path-macos', category: 'personal-home-path', regex: /\/Users\/[A-Za-z0-9._-]+\//g },
  { id: 'home-path-linux', category: 'personal-home-path', regex: /\/home\/[A-Za-z0-9._-]+\//g },
  { id: 'home-path-win', category: 'personal-home-path', regex: /[A-Z]:\\Users\\[A-Za-z0-9._-]+\\/g },
  { id: 'api-key-llm', category: 'api-key', regex: /\b(?:sk-[A-Za-z0-9_-]{20,}|sk-ant-[A-Za-z0-9_-]{20,})\b/g },
  { id: 'api-key-google', category: 'api-key', regex: /\bAIza[0-9A-Za-z_-]{30,}\b/g },
  { id: 'token-github', category: 'auth-token', regex: /\b(?:ghp_|gho_|github_pat_)[A-Za-z0-9_]{20,}\b/g },
  { id: 'token-chat', category: 'auth-token', regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { id: 'local-app-codex', category: 'machine-specific-path', regex: /\/Applications\/ChatGPT\.app/g },
  { id: 'local-app-claude', category: 'machine-specific-path', regex: /Application Support\/Claude\/claude-code/g },
  { id: 'personal-email', category: 'email-address', regex: /\b[A-Za-z0-9._%+-]+@(?!example\.com\b|localhost\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g }
];

const CODE_ONLY_RULES = [
  { id: 'hardcoded-uuid', category: 'hardcoded-uuid', regex: /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi }
];

async function loadExtraRules(root, extraEnv = process.env.LEAK_EXTRA_PATTERNS ?? '') {
  const rules = [];
  const lines = extraEnv.split('\n').map(s => s.trim()).filter(Boolean);
  try {
    const localFile = await readFile(join(root, '.local', 'leak-patterns.txt'), 'utf8');
    for (const line of localFile.split('\n')) {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith('#')) lines.push(trimmed);
    }
  } catch { /* optional local denylist */ }
  lines.forEach((pat, idx) => {
    rules.push({
      id: 'custom-denylist-' + (idx + 1),
      category: 'custom-denylist',
      regex: new RegExp(pat.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi')
    });
  });
  return rules;
}

async function walk(dir, files = [], root = dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith('.test-') || entry.name.endsWith('.lock')) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (IGNORE_DIRS.has(entry.name)) continue;
      await walk(full, files, root);
    } else if (entry.isFile()) {
      if (dir === root && LOCAL_ROSTERS.includes(entry.name)) continue;
      if (TEXT_EXTS.has(extname(entry.name)) || entry.name === '.gitignore' || entry.name === 'LICENSE') {
        files.push(full);
      }
    }
  }
  return files;
}

export async function scanDirectory(root = DEFAULT_ROOT, { extraEnv = process.env.LEAK_EXTRA_PATTERNS ?? '' } = {}) {
  const extraRules = await loadExtraRules(root, extraEnv);
  const files = await walk(root);
  const findings = [];
  // Private configuration is normal locally, but must never enter a commit,
  // even via git add -f. Check the index without reading the credentials.
  if (existsSync(join(root, '.git'))) {
    const tracked = execFileSync('git', ['ls-files', '-z', '--', ...LOCAL_ROSTERS], {
      cwd: root, encoding: 'utf8'
    });
    for (const file of tracked.split('\0').filter(Boolean)) {
      findings.push({ file, line: 1, ruleId: 'tracked-roster', category: 'local-config' });
    }
  }
  for (const file of files) {
    const rel = relative(root, file);
    const text = await readFile(file, 'utf8');
    const isRuntimeCode = /^(src|public|bin)\//.test(rel);
    const rules = [...UNIVERSAL_RULES, ...(isRuntimeCode ? CODE_ONLY_RULES : []), ...extraRules];
    const lines = text.split('\n');
    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx];
      for (const rule of rules) {
        rule.regex.lastIndex = 0;
        if (rule.regex.test(line)) {
          // Never store or print matched text or custom pattern strings.
          findings.push({ file: rel, line: idx + 1, ruleId: rule.id, category: rule.category });
        }
      }
    }
  }
  return { filesScanned: files.length, findings };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const targetRoot = process.argv[2] ? resolve(process.argv[2]) : DEFAULT_ROOT;
  const { filesScanned, findings } = await scanDirectory(targetRoot);
  if (findings.length) {
    console.error('❌ Leak check FAILED (' + findings.length + ' finding(s), matched values redacted):');
    for (const f of findings) {
      console.error(`  - ${f.file}:${f.line} [${f.category} / ${f.ruleId}]`);
    }
    process.exit(1);
  }
  console.log('✅ Leak check passed (' + filesScanned + ' files scanned, 0 issues).');
}
