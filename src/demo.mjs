import { randomUUID } from 'node:crypto';
import { OWNER_ID } from './mentions.mjs';
import { now } from './store.mjs';

// Seeds a lively showcase room on first launch in demo mode so visitors immediately see
// parallel proposals, @-relay handoffs, threaded summaries ([to-main]), reactions, and a clickable Decision Card.
export async function seedDemoRoom(store, roster) {
  if (store.list().length > 0) return null;
  const agents = roster.agents;
  if (!agents.length) return null;
  const a1 = agents[0];
  const a2 = agents[1] ?? a1;
  const a3 = agents[2] ?? a2;
  const ownerName = roster.owner.name;
  const baseMs = Date.now() - 180_000;
  const ts = offsetSec => new Date(baseMs + offsetSec * 1000).toISOString();
  const round1Id = randomUUID();
  const threadRoundId = randomUUID();
  const decisionId = randomUUID();

  const messages = [
    {
      seq: 1,
      id: randomUUID(),
      createdAt: ts(0),
      roundId: round1Id,
      sender: OWNER_ID,
      kind: 'message',
      content: 'Welcome to **BotHuddle**! @all Is v0.2.0 ready to open source? What could go wrong?',
      mentions: agents.map(a => a.id),
      mode: 'parallel',
      meta: { roundNumber: 1 }
    },
    {
      seq: 2,
      id: randomUUID(),
      createdAt: ts(12),
      roundId: round1Id,
      sender: a1.id,
      kind: 'message',
      content: '### Architecture & First-Impression Check\n\n- **Zero npm dependencies** (`node >= 22`) is a standout hook — developers can inspect the whole codebase in minutes.\n- **Risk #1**: Make sure our write-sandbox switch is only enabled for drivers with real OS sandboxing (`codex-cli`), and publish an explicit *Program-Enforced vs. Prompt-Only* matrix in `README.md`.',
      mentions: [],
      mode: 'parallel',
      durationMs: 2400,
      meta: { roundNumber: 1 }
    },
    {
      seq: 3,
      id: randomUUID(),
      createdAt: ts(25),
      roundId: round1Id,
      sender: a2.id,
      kind: 'message',
      content: '### Code & Security Audit\n\nVerified `scripts/check-leak.mjs` and `package.json`:\n1. Never echo matched secret snippets in CI logs — only print `file:line [rule]`.\n2. Lock down `package.json` with an explicit `files` allowlist before any npm release.\n\n' + (a3.id !== a2.id ? '@' + a3.id + ' please double-check the onboarding flow for zero-key visitors.' : ''),
      mentions: a3.id !== a2.id ? [a3.id] : [],
      mode: 'parallel',
      durationMs: 3100,
      meta: { roundNumber: 1 }
    },
    {
      seq: 4,
      id: randomUUID(),
      createdAt: ts(40),
      roundId: round1Id,
      sender: a3.id,
      kind: 'message',
      content: 'Confirmed both findings from ' + a1.shortName + ' and ' + a2.shortName + '. I also verified that this demo runs with **zero API keys** and preloads a live decision card in the sidebar.\n\nTry clicking **Fix P0s first, then launch** in the `⚖️ Decisions` panel on the left, clicking `⋯` on this room in the sidebar to **Fork / Archive / Delete**, or typing `@all` below to watch a live `@` relay!',
      mentions: [],
      mode: 'parallel',
      durationMs: 1900,
      meta: {
        roundNumber: 1,
        ...(a3.id !== a2.id ? { relayedBy: a2.id } : {}),
        done: true
      }
    },
    {
      seq: 5,
      id: randomUUID(),
      createdAt: ts(58),
      roundId: threadRoundId,
      threadSeq: 3,
      sender: OWNER_ID,
      kind: 'message',
      content: '@' + a2.id + ' Can we enforce zero-echo leak checks in unit tests too?',
      mentions: [a2.id],
      mode: 'sequential',
      meta: { roundNumber: 2 }
    },
    {
      seq: 6,
      id: randomUUID(),
      createdAt: ts(70),
      roundId: threadRoundId,
      threadSeq: 3,
      sender: a2.id,
      kind: 'message',
      content: '[to-main]\nYes — added a test fixture proving `check-leak.mjs` fails on synthetic secrets while printing zero matched characters. Ready for ' + ownerName + ' to sign off.',
      mentions: [],
      mode: 'sequential',
      durationMs: 1400,
      meta: { roundNumber: 2, alsoToMain: true, done: true }
    }
  ];

  const room = {
    id: randomUUID(),
    title: 'Launch Readiness Review (Demo)',
    effort: 'high',
    maxRelays: 3,
    writeMode: 'readonly',
    archived: false,
    archivedAt: null,
    forkedFrom: null,
    createdAt: ts(0),
    agentSessions: {},
    lastSpokenSeq: Object.fromEntries(roster.agentIds.map(id => [id, messages.length])),
    reactions: {
      '2': { '🔥': [OWNER_ID, a2.id] },
      '3': { '👀': [a1.id], '👍': [a3.id] }
    },
    pings: [],
    decisions: [
      {
        id: decisionId,
        kind: 'decision',
        title: 'Fix P0 security checks before tagging v0.2.0?',
        detail: a1.name + ' & ' + a2.name + ' flagged 2 concrete P0 fixes (zero-echo leak logs + verified write-sandbox guardrails). Click an option below to resolve and notify ' + a3.name + '.',
        proposer: a3.id,
        sourceSeq: 4,
        status: 'open',
        options: [
          { id: 'opt_1', label: 'Fix P0s first, then launch', style: 'primary' },
          { id: 'opt_2', label: 'Ship now, patch in v0.2.1', style: 'default' },
          { id: 'opt_3', label: 'Hold & fork a branch', style: 'ghost' }
        ],
        relay: null,
        resolution: null,
        createdAt: ts(42),
        updatedAt: ts(42)
      }
    ],
    queuedDispatches: [],
    unreadGaps: {},
    threadCursors: {},
    roundCount: 2,
    lastSeq: messages.length,
    activeRound: null,
    messages
  };

  return store.createWithMessages(room);
}
