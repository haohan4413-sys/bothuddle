import test from 'node:test';
import assert from 'node:assert/strict';
import { createRoster } from '../src/roster.mjs';
import { createMentionEngine, hasDoneMarker, hasMainSyncMarker, parseDecisionDirectives, parseReactionReply } from '../src/mentions.mjs';
import { startTestServer } from './support.mjs';

test('dynamic 2-agent, 3-agent, and 5-agent rosters initialize cleanly with distinct palettes', () => {
  const two = createRoster({
    owner: { name: 'Alex', aliases: ['alex', 'lead'] },
    agents: [
      { id: 'alpha', name: 'Alpha', driver: 'claude-cli' },
      { id: 'beta', name: 'Beta', driver: 'bridge' }
    ]
  });
  assert.deepEqual(two.agentIds, ['alpha', 'beta']);
  assert.deepEqual(two.deskIds, ['beta']);
  assert.equal(two.owner.name, 'Alex');

  const five = createRoster({
    agents: [
      { id: 'a1', name: 'Architect', driver: 'claude-cli' },
      { id: 'a2', name: 'Builder', driver: 'codex-cli', canWrite: true, writableRoot: '/tmp/sb' },
      { id: 'a3', name: 'Reviewer', driver: 'gemini-cli' },
      { id: 'a4', name: 'LocalLLM', driver: 'openai-compat', baseUrl: 'http://127.0.0.1:11434/v1', model: 'llama3' },
      { id: 'a5', name: 'Desk', driver: 'bridge' }
    ]
  });
  assert.equal(five.agents.length, 5);
  assert.deepEqual(five.writeAgents, ['a2']);
  assert.equal(five.hasWriteMode, true);
  assert.equal(new Set(five.agents.map(a => a.palette.light)).size, 5);

  const pub = five.toPublicConfig();
  assert.equal(pub.agents[1].writableRoot, undefined);
  assert.equal(pub.agents[3].baseUrl, undefined);
  assert.equal(pub.agents[1].writableLabel, 'sb/');
});

test('mention engine respects custom aliases, ignores code blocks, and detects owner mentions', () => {
  const roster = createRoster({
    owner: { name: 'Taylor', aliases: ['taylor', 'pm'] },
    agents: [
      { id: 'claude', name: 'Claude', aliases: ['c', '克劳德'], driver: 'mock' },
      { id: 'local_qwen', name: 'Qwen', aliases: ['qwen', '千问'], driver: 'mock' }
    ]
  });
  const engine = createMentionEngine(roster);
  assert.deepEqual(engine.mentions('Hey @qwen and @克劳德 check this'), ['local_qwen', 'claude']);
  assert.deepEqual(engine.mentions('Ping @all please'), ['claude', 'local_qwen']);
  assert.deepEqual(engine.relayMentions('```js\n@all @qwen\n```\nAsk @claude only', 'local_qwen'), ['claude']);
  assert.deepEqual(engine.relayMentions('@claude self mention ignored', 'claude'), []);
  assert.equal(engine.mentionsOwner('Need @Taylor to approve'), true);
  assert.equal(engine.mentionsOwner('`not @Taylor` inside inline code'), false);
});

test('parses zero-bubble reactions, decision directives, done and to-main markers', () => {
  assert.deepEqual(parseReactionReply('👌'), { emoji: '👌', seq: null });
  assert.deepEqual(parseReactionReply('[react:12:👀]'), { emoji: '👀', seq: 12 });
  assert.equal(parseReactionReply('Normal sentence'), null);

  const dec = parseDecisionDirectives(
    'Some text\n```\n[decide:Ignored in code | A / B]\n```\n[decide:Ship v1? | Ship now / Wait | Ready to go]\n[withdraw-decision:12345678-aaaa]'
  );
  assert.equal(dec.create.length, 1);
  assert.equal(dec.create[0].title, 'Ship v1?');
  assert.deepEqual(dec.create[0].options, ['Ship now', 'Wait']);
  assert.deepEqual(dec.withdraw, ['12345678-aaaa']);

  assert.equal(hasDoneMarker('[完活] All checks green'), true);
  assert.equal(hasMainSyncMarker('[to-main]\nFinal summary'), true);
});

test('GET /api/config returns sanitized dynamic N-agent roster', async t => {
  const app = await startTestServer(t, {
    roster: {
      appName: 'Duo Room',
      owner: { name: 'Morgan' },
      agents: [
        { id: 'first', name: 'First AI', driver: 'mock', color: 'rose' },
        { id: 'second', name: 'Second AI', driver: 'bridge', color: 'teal' }
      ]
    }
  });
  const cfg = await app.get('config');
  assert.equal(cfg.appName, 'Duo Room');
  assert.equal(cfg.owner.name, 'Morgan');
  assert.deepEqual(cfg.agents.map(a => a.id), ['first', 'second']);
  assert.equal(cfg.hasWriteMode, false);
});
