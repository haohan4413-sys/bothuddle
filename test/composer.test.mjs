import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import * as mentions from '../src/mentions.mjs';
import { markdown } from '../public/markdown.js';
import { startTestServer } from './support.mjs';

// Exercise the actual event handlers without a browser, network or third-party DOM.
const source = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
const translations = await readFile(new URL('../public/i18n.js', import.meta.url), 'utf8');
class Element {
  children = [];
  value = '';
  style = { setProperty(key, value) { this[key] = value; } };
  dataset = {};
  classList = { toggle() {}, remove() {}, add: name => { this.className += ' ' + name; } };
  addEventListener() {}
  showModal() { assert.ok(!this.open); this.open = true; }
  close() { this.open = false; }
  select() {}
  focus() {}
  setAttribute(name, value) { this[name] = value; }
  append(...nodes) { for (const node of nodes) this.insertBefore(node, null); }
  prepend(node) { this.insertBefore(node, this.children[0] ?? null); }
  insertBefore(node, ref) {
    this.children.splice(ref ? this.children.indexOf(ref) : this.children.length, 0, node);
    node.remove = () => this.children.splice(this.children.indexOf(node), 1);
  }
  replaceChildren(...nodes) { this.children = []; this.innerHTML = ''; this.append(...nodes); }
  contains(node) { return this === node || this.children.some(c => c.contains(node)); }
  getBoundingClientRect() { return { top: 0, bottom: 0, height: 0 }; }
  setRangeText(text, start, end) {
    this.value = this.value.slice(0, start) + text + this.value.slice(end);
    this.selectionStart = this.selectionEnd = start + text.length;
  }
  querySelector(selector) {
    const [head, tail] = selector.split(' ');
    const turn = head.match(/\[data-turn-id="([^"]+)"\]$/);
    const seq = head.match(/\[data-seq="(\d+)"\]$/);
    for (const child of this.children) {
      const classes = child.className?.split(' ') ?? [];
      if (head === child.tag || (head.startsWith('.') && classes.includes(head.slice(1)))
        || (turn && child.dataset.turnId === turn[1] && (!head.includes('.pending') || classes.includes('pending')))
        || (seq && child.dataset.seq === seq[1])
        || (head === 'button[type=button]' && child.type === 'button')) {
        return tail ? child.querySelector(tail) : child;
      }
      const found = child.querySelector(selector);
      if (found) return found;
    }
    return null;
  }
}

class StyleGroup {
  cssRules = [];
  insertRule(text, index) {
    const rule = text === '@media all {}' ? new StyleGroup() : { text, style: new Element().style };
    this.cssRules.splice(index, 0, rule);
    return index;
  }
  deleteRule(index) { this.cssRules.splice(index, 1); }
}

function composer({ translate = false, request } = {}) {
  const nodes = new Map();
  const frames = [], observers = [], events = new Map();
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, new Element());
    return nodes.get(id);
  };
  get('app-styles').sheet = new StyleGroup();
  const buttons = new Map();
  for (const [attribute, property, values] of [
    ['data-mode', 'mode', ['parallel', 'sequential', 'huddle']],
    ['data-thread-mode', 'threadMode', ['parallel', 'sequential', 'huddle']],
    ['data-send-mode', 'sendMode', ['queue', 'interject']]
  ]) {
    buttons.set('[' + attribute + ']', values.map(value => {
      const button = get(property + '-' + value);
      button.dataset[property] = value;
      return button;
    }));
  }
  const round = { id: 'first', turns: [], phaseIndex: 0,
    phases: ['propose', 'critique', 'synthesize'].map(kind => ({ kind })) };
  get('timeline').append(get('history'), get('thinking'));
  get('thread-timeline').append(get('thread-root'), get('thread-history'), get('thread-thinking'));
  // Provide the browser imports and an isolated room, leaving startup requests pending.
  const labels = translate ? translations.replace(/^export /gm, '') : '';
  const app = runInNewContext(labels + '\n' + source.replace(/^import .*$/gm, '') + `
    connected = true;
    roomId = 'r';
    room = { id: roomId, activeRound: round };
    ({
      renderHuddleBar, thinking, updateStreamBubble, clearStreamBubble, jumpToSeq, followDecision,
      applyConfig, bubble, openStatusPopover, openThread, closeThread,
      connect() {
        openRoom('r', null, true);
        room = { id: roomId, activeRound: round, messages: [], lastSeq: 0 };
        connected = true;
      },
      markBusy() { statuses.author = { state: 'busy', text: 'Working' }; },
      setBusy(value) { busy = value; controls(); },
      setOnline(value) { status(value); },
      edit(item) {
        room.queuedMessages = [item];
        queueDrafts.set(roomId, { roomId, item, text: item.content });
        renderQueueStrip();
      }
    });
  `, {
    ...mentions, markdown, round, t: key => key, modeLabel: value => value,
    CSS: { escape: id => id, supports: (name, value) => name === 'color' && /^#[a-f0-9]{6}$/i.test(value) },
    EventSource: class { addEventListener(name, fn) { events.set(name, fn); } },
    ResizeObserver: class {
      constructor(fn) { this.fn = fn; }
      observe(el) { observers.push({ target: el, callback: this.fn }); }
    },
    requestAnimationFrame(fn) { frames.push(fn); },
    document: {
      body: new Element(), documentElement: get('html'), getElementById: get, createElement: tag => Object.assign(new Element(), { tag }),
      createElementNS: () => new Element(), createTextNode: textContent => Object.assign(new Element(), { textContent }),
      querySelector: () => null,
      addEventListener() {}, querySelectorAll: selector => buttons.get(selector) ?? []
    },
    window: new Element(), matchMedia: () => ({}), localStorage: { getItem() {}, setItem() {} },
    fetch: (url, init) => request && init.method !== 'GET' ? request(url, init) : new Promise(() => {}),
    setInterval() {}, setTimeout() {}, clearTimeout() {}, queueMicrotask
  });
  return {
    ...app, round, get, strip: get('queue-strip'),
    emit(name, payload) { events.get(name)({ data: JSON.stringify(payload) }); },
    paint(changed) {
      for (const fn of frames.splice(0)) fn();
      for (const { target, callback } of observers) if (target === get(changed)) callback([{ target }]);
    }
  };
}

test('Huddle applies to one accepted message and restores the previous regular mode', async () => {
  const sent = [];
  const ui = composer({ request(_url, init) {
    sent.push(JSON.parse(init.body));
    return Response.json({});
  } });
  ui.connect();
  ui.emit('round', { activeRound: null });
  for (const regular of ['parallel', 'sequential']) {
    ui.get('input').value = 'First';
    ui.get('mode-' + regular).onclick();
    ui.get('mode-huddle').onclick();
    ui.get('mode-huddle').onclick();
    await ui.get('composer').onsubmit({ preventDefault() {} });
    assert.equal(sent.at(-1).mode, 'huddle');
    assert.equal(ui.get('mode-' + regular)['aria-pressed'], 'true');
    ui.get('input').value = 'Follow-up';
    ui.get('input').oninput();
    await ui.get('composer').onsubmit({ preventDefault() {} });
    assert.equal(sent.at(-1).mode, regular);
  }
});

test('a late Huddle acknowledgement leaves a fresh selection intact', async () => {
  const pending = Promise.withResolvers();
  const ui = composer({ request: () => pending.promise });
  ui.connect();
  ui.emit('round', { activeRound: null });
  ui.get('input').value = 'First';
  ui.get('mode-huddle').onclick();
  const sending = ui.get('composer').onsubmit({ preventDefault() {} });
  ui.get('mode-sequential').onclick();
  ui.get('mode-huddle').onclick();
  pending.resolve(Response.json({}));
  await sending;
  assert.equal(ui.get('mode-huddle')['aria-pressed'], 'true');
});

test('queued Huddles keep their mode, failed sends retain it, and threads reset independently', async () => {
  const sent = [];
  const ui = composer({ request(_url, init) {
    sent.push(JSON.parse(init.body));
    if (sent.length === 1) return Response.json({ error: 'Queue full' }, { status: 409 });
    return Response.json({ queued: true });
  } });
  ui.connect();
  ui.emit('message', { seq: 1, sender: 'owner', kind: 'message', content: 'Topic', meta: {} });
  ui.get('input').value = 'Main';
  ui.get('mode-huddle').onclick();
  await ui.get('composer').onsubmit({ preventDefault() {} });
  assert.equal(ui.get('input').value, 'Main');
  assert.equal(ui.get('mode-huddle')['aria-pressed'], 'true');
  ui.openThread(1);
  ui.get('thread-input').value = 'Thread';
  ui.get('thread-input').oninput();
  ui.get('threadMode-sequential').onclick();
  ui.get('threadMode-huddle').onclick();
  await ui.get('thread-composer').onsubmit({ preventDefault() {} });
  assert.equal(sent.at(-1).threadSeq, 1);
  assert.equal(sent.at(-1).mode, 'huddle');
  assert.equal(sent.at(-1).queue, true);
  assert.equal(ui.get('threadMode-sequential')['aria-pressed'], 'true');
  assert.equal(ui.get('mode-huddle')['aria-pressed'], 'true');
  ui.closeThread();
  await ui.get('composer').onsubmit({ preventDefault() {} });
  assert.equal(sent.at(-1).mode, 'huddle');
  assert.equal(sent.at(-1).queue, true);
  assert.equal(ui.get('mode-parallel')['aria-pressed'], 'true');
});

test('an interjection never silently starts a hidden Huddle if the round ends mid-send', async () => {
  let sent;
  const ui = composer({ request(_url, init) {
    sent = JSON.parse(init.body);
    return Response.json({});
  } });
  ui.connect();
  ui.get('input').value = 'Interjection';
  ui.get('mode-huddle').onclick();
  ui.get('sendMode-interject').onclick();
  await ui.get('composer').onsubmit({ preventDefault() {} });
  assert.equal(sent.interject, true);
  assert.equal(sent.mode, 'parallel');
  assert.equal(ui.get('mode-parallel')['aria-pressed'], 'true');
});

// Clamp scrollTop like a browser does when the pending bubble shrinks.
function scroller(ui, id = 'timeline') {
  const view = ui.get(id);
  view.clientHeight = 400;
  let height = 1200, top = 800;
  Object.defineProperties(view, {
    scrollTop: {
      get: () => top,
      set(value) { top = Math.max(0, Math.min(value, height - view.clientHeight)); }
    },
    scrollHeight: {
      get: () => height,
      set(value) { height = value; view.scrollTop = top; }
    }
  });
  view.onscroll?.();
  return view;
}

test('late media, dock resize and thread reflow follow the bottom independently', () => {
  const ui = composer();
  const main = scroller(ui), thread = scroller(ui, 'thread-timeline');
  main.scrollHeight += 350;
  ui.paint('history');
  assert.equal(main.scrollTop, 1150);
  thread.scrollTop = 350;
  thread.onscroll?.();
  thread.scrollHeight += 160;
  main.clientHeight = 260;
  ui.paint('thread-history');
  ui.paint('timeline');
  assert.equal(main.scrollTop, 1290);
  assert.equal(thread.scrollTop, 350);
  assert.equal(ui.get('thread-latest').hidden, false);
  ui.get('thread-latest').onclick();
  assert.equal(ui.get('thread-latest').hidden, true);
  thread.scrollHeight += 100;
  ui.paint('thread-thinking');
  assert.equal(thread.scrollTop, 1060);
});

test('a small manual scroll pauses live updates until Latest is clicked', () => {
  const ui = composer();
  ui.round.turns = [{ id: 'live', agent: 'author', status: 'running' }];
  ui.thinking();
  const view = scroller(ui);
  view.scrollTop -= 36;
  view.onscroll();
  ui.updateStreamBubble({ turnId: 'live', text: 'First text' });
  ui.paint('thinking');
  assert.equal(view.scrollTop, 764);
  assert.equal(ui.get('latest').hidden, false);
  ui.get('latest').onclick();
  view.scrollHeight += 320;
  view.onscroll();
  ui.paint('thinking');
  assert.equal(view.scrollTop, 1120);
  assert.equal(ui.get('latest').hidden, true);
});

test('an automatic queued message must not pull the reader away from history', () => {
  const ui = composer();
  ui.connect();
  const view = scroller(ui);
  view.scrollTop = 180;
  view.onscroll();
  ui.emit('message', { seq: 1, sender: 'owner', kind: 'message', content: 'Queued', meta: { fromQueue: true } });
  ui.paint('history');
  assert.equal(view.scrollTop, 180);
  ui.followDecision({ threadSeq: 1 });
  assert.equal(view.scrollTop, 180);
  ui.followDecision({});
  assert.equal(view.scrollTop, 800);
});

test('a quote jump wins over a pending scroll frame, and reconnect keeps the same message in view', () => {
  const ui = composer();
  ui.connect();
  const view = scroller(ui);
  const message = { seq: 1, sender: 'author', kind: 'message', content: 'Quote target', meta: {} };
  ui.emit('message', message);
  const original = ui.get('history').children[0];
  original.scrollIntoView = () => { view.scrollTop = 240; view.onscroll(); };
  original.getBoundingClientRect = () => ({ top: 270 - view.scrollTop, bottom: 390 - view.scrollTop });
  ui.jumpToSeq(1);
  ui.paint('history');
  assert.equal(view.scrollTop, 240);
  ui.emit('snapshot', { id: 'r', messages: [message], lastSeq: 1, activeRound: null });
  const replacement = ui.get('history').children[0];
  assert.notEqual(original, replacement);
  replacement.getBoundingClientRect = () => ({ top: 420 - view.scrollTop, bottom: 540 - view.scrollTop });
  ui.paint('history');
  assert.equal(view.scrollTop, 390);
});

test('the lower parallel reply stays in view while the other member streams above it', () => {
  const ui = composer();
  ui.connect();
  ui.round.turns = ['a', 'b'].map(id => ({ id, agent: id, status: 'running' }));
  ui.thinking();
  const view = scroller(ui);
  const [first, second] = ui.get('thinking').children;
  let split = 460;
  first.getBoundingClientRect = () => ({ top: 220 - view.scrollTop, bottom: split - view.scrollTop });
  second.getBoundingClientRect = () => ({ top: split - view.scrollTop, bottom: 1200 - view.scrollTop });
  view.scrollTop = 600;
  view.onscroll();
  ui.emit('stream', { turnId: 'a', text: 'A growing answer' });
  split += 245;
  view.scrollHeight += 245;
  ui.paint('thinking');
  assert.equal(view.scrollTop, 845);
  ui.emit('stream', { turnId: 'b', text: 'More content below' });
  view.scrollHeight += 320;
  ui.paint('thinking');
  assert.equal(view.scrollTop, 845);
});

test('a reader keeps the same visible message when an earlier attachment grows or history is rebuilt', () => {
  const ui = composer();
  const view = scroller(ui);
  const history = ui.get('history');
  let start = 210;
  const message = () => Object.assign(new Element(), {
    dataset: { seq: '3' }, className: 'message',
    getBoundingClientRect: () => ({ top: start - view.scrollTop, bottom: start + 540 - view.scrollTop })
  });
  history.append(message());
  view.scrollTop = 260;
  view.onscroll();
  start += 155;
  view.scrollHeight += 155;
  ui.paint('history');
  assert.equal(view.scrollTop, start + 50);
  history.replaceChildren(message());
  start += 64;
  ui.paint('history');
  assert.equal(view.scrollTop, start + 50);
});

test('reading a long preview survives stream-clear, native clamping and the final message', () => {
  const ui = composer();
  ui.connect();
  ui.round.turns = [{ id: 'live', agent: 'author', status: 'running' }];
  ui.thinking();
  ui.emit('stream', { turnId: 'live', text: 'Long preview' });
  const view = scroller(ui);
  const pending = ui.get('thinking').children[0];
  pending.getBoundingClientRect = () => ({ top: 400 - view.scrollTop, bottom: 1200 - view.scrollTop, height: 800 });
  view.scrollTop = 580;
  view.onscroll();
  ui.emit('stream-clear', { turnId: 'live' });
  view.scrollHeight = 500;
  view.onscroll();
  ui.paint('thinking');
  ui.emit('message', { seq: 1, sender: 'author', kind: 'message', content: 'Final text', meta: { turnId: 'live' } });
  ui.emit('round', { activeRound: null, queuedMessages: [] });
  view.scrollHeight = 1300;
  const final = ui.get('history').children[0];
  final.getBoundingClientRect = () => ({ top: 440 - view.scrollTop, bottom: 1300 - view.scrollTop });
  ui.paint('history');
  assert.equal(view.scrollTop, 620);
});

test('a delayed browser scroll event after finalization does not turn off following', () => {
  const ui = composer();
  ui.connect();
  ui.round.turns = [{ id: 'live', agent: 'author', status: 'running' }];
  ui.thinking();
  ui.emit('stream', { turnId: 'live', text: 'Preview' });
  const view = scroller(ui);
  ui.emit('stream-clear', { turnId: 'live' });
  view.scrollHeight = 500;
  // The browser has clamped scrollTop, but dispatches scroll only after the
  // next SSE message has already expanded the history.
  ui.emit('message', { seq: 1, sender: 'author', kind: 'message', content: 'Final', meta: { turnId: 'live' } });
  view.scrollHeight = 1300;
  view.onscroll();
  ui.paint('history');
  assert.equal(view.scrollTop, 900);
  assert.equal(ui.get('latest').hidden, true);
});

test('the pending bubble renders live markdown even with a busy status and survives a redraw', () => {
  const ui = composer();
  ui.round.turns = [{ id: 'live', agent: 'author', status: 'running' }];
  ui.markBusy();
  ui.thinking();
  const host = ui.get('thinking');
  const preview = () => host.querySelector('.stream-preview');
  const label = () => host.querySelector('.turn-head p').textContent;
  assert.equal(label(), 'Working');
  ui.updateStreamBubble({ turnId: 'live', text: 'First' });
  assert.match(preview().innerHTML, /First/);
  assert.equal(label(), 'streamingLabel');
  ui.thinking();
  assert.equal(label(), 'streamingLabel');
  assert.match(preview().innerHTML, /First/);
  ui.updateStreamBubble({ turnId: 'live', text: 'First **second**' });
  assert.match(preview().innerHTML, /First <strong>second<\/strong>/);
  ui.clearStreamBubble('live');
  assert.equal(preview().innerHTML, '');
  assert.equal(label(), 'Working');
});

test('unsent constraints survive phase changes but never migrate into another round', () => {
  const { get, round, renderHuddleBar } = composer();
  const field = get('constraint-input');
  renderHuddleBar();
  field.value = 'No third-party dependencies';
  round.phaseIndex = 1;
  renderHuddleBar();
  assert.equal(field.value, 'No third-party dependencies');
  round.id = 'next';
  round.phaseIndex = 0;
  renderHuddleBar();
  assert.equal(field.value, '');
});

test('queue editor saves only valid online drafts and permits attachment-only messages', () => {
  for (const attachments of [[], [{ id: 'image' }]]) {
    const { strip, edit, setBusy, setOnline } = composer();
    edit({ id: 'queued', content: 'before', attachments });
    const field = strip.querySelector('textarea');
    const save = strip.querySelector('.primary');
    field.value = ' \n ';
    field.oninput();
    assert.equal(save.disabled, !attachments.length);
    field.value = 'after';
    field.oninput();
    assert.equal(save.disabled, false);
    setBusy(true);
    assert.equal(save.disabled, true);
    setOnline(false);
    setBusy(false);
    assert.equal(save.disabled, true);
    setOnline(true);
    assert.equal(save.disabled, false);
  }
});

test('queue shortcuts insert line breaks at the selection and keep Escape local to the editor', () => {
  const { strip, edit } = composer();
  edit({ id: 'queued', content: 'one two' });
  const field = strip.querySelector('textarea');
  let submits = 0;
  strip.querySelector('form').requestSubmit = () => { submits++; };
  const key = (key, flags = {}) => {
    const event = { key, ...flags, preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; } };
    field.onkeydown(event);
    return event;
  };
  field.selectionStart = 3;
  field.selectionEnd = 4;
  key('Enter', { metaKey: true });
  key('Enter', { ctrlKey: true });
  assert.equal(field.value, 'one\n\ntwo');
  key('Enter', { isComposing: true });
  key('Enter', { shiftKey: true });
  assert.equal(submits, 0);
  key('Enter');
  assert.equal(submits, 1);
  const escape = key('Escape');
  assert.ok(escape.prevented && escape.stopped);
  assert.equal(strip.querySelector('textarea'), null);
});

test('the initial HTML opts out of translation and exposes a labelled profile button before the badges', async () => {
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  const head = html.slice(0, html.indexOf('</head>'));
  assert.match(head, /<html\b[^>]*\btranslate="no"/);
  assert.match(head, /<meta name="google" content="notranslate">/);
  const header = html.match(/<header>[\s\S]*?<\/header>/)[0];
  assert.match(header, /<button[^>]*id="member-profiles"[^>]*aria-controls="profile-dialog"[^>]*>[\s\S]*?id="member-profiles-label">Member profiles<\/span>[\s\S]*?id="members-list"/);
  assert.match(html, /<dialog id="profile-dialog"[\s\S]*?id="profile-picker-list"[\s\S]*?id="profile-form"/);
});

test('profile colors refresh both themes under the original CSP without accumulating rules', async t => {
  const server = await startTestServer(t, { roster: { agents: [{ id: 'alpha', driver: 'mock', color: 'rose' }] } });
  const response = await fetch(server.baseUrl + '/');
  const csp = response.headers.get('content-security-policy');
  assert.match(csp, /default-src 'self'/);
  assert.doesNotMatch(csp, /unsafe-inline/);
  const html = await response.text();
  assert.match(html, /<link id="app-styles" rel="stylesheet" href="\/style.css">/);
  assert.doesNotMatch(html, /<style\b|\sstyle=/i);
  const ui = composer({ translate: true });
  ui.connect();
  const sheet = ui.get('app-styles').sheet;
  sheet.insertRule('body {}', 0);
  for (const color of ['rose', 'cobalt']) {
    await server.patch('roster/agents/alpha', { color });
    const cfg = await server.get('config');
    ui.applyConfig(cfg);
    assert.equal(sheet.cssRules.length, 2);
    assert.equal(sheet.cssRules[0].text, 'body {}');
    const rules = sheet.cssRules[1].cssRules;
    assert.equal(rules.length, 2);
    assert.equal(rules[0].text, '[data-actor="alpha"] {}');
    assert.equal(rules[1].text, ':root[data-theme="dark"] [data-actor="alpha"] {}');
    for (const [i, theme] of ['light', 'dark'].entries()) {
      assert.equal(rules[i].style['--member'], cfg.palettes[color][theme]);
      assert.equal(rules[i].style['--tint'], cfg.palettes[color][theme + 'Soft']);
    }
  }
});

test('bilingual member picker saves the owner and each AI through the existing roster API', async t => {
  const server = await startTestServer(t, { roster: {
    owner: { name: 'Alex' },
    agents: [{ id: 'alpha', name: 'Alpha', driver: 'mock' }, { id: 'beta', name: 'Beta', driver: 'bridge' }]
  } });
  const calls = [];
  const ui = composer({ translate: true, request(url, init) {
    calls.push([url, JSON.parse(init.body)]);
    return fetch(server.baseUrl + url, init);
  } });
  const { get } = ui;
  ui.connect();
  assert.equal(get('member-profiles').disabled, true);
  ui.applyConfig(await server.get('config'));
  assert.equal(get('member-profiles').disabled, false);
  assert.equal(get('member-profiles-label').textContent, 'Member profiles');
  get('lang-btn').onclick();
  assert.equal(get('html').lang, 'zh-CN');
  assert.equal(get('member-profiles-label').textContent, '成员资料');
  get('member-profiles').onclick();
  const list = get('profile-picker-list');
  assert.deepEqual(list.children.map(row => row.dataset.actor), ['owner', 'alpha', 'beta']);
  assert.equal(get('profile-dialog').open, true);
  const save = () => get('profile-form').onsubmit({ preventDefault() {} });
  list.children[0].onclick();
  assert.equal(get('profile-name').value, 'Alex');
  assert.equal(get('profile-role-field').hidden, true);
  assert.equal(get('profile-color-field').hidden, true);
  get('profile-name').value = 'River';
  get('profile-avatar').value = '🌿';
  const saving = save();
  assert.equal(get('profile-save').disabled, true);
  await save();
  await saving;
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], '/api/roster/owner');
  assert.ok(!('role' in calls[0][1]) && !('color' in calls[0][1]));
  assert.equal(get('owner-avatar').textContent, '🌿');
  assert.equal(get('profile-picker').hidden, false);
  list.children[1].onclick();
  assert.equal(get('profile-name').value, 'Alpha');
  assert.equal(get('profile-role-field').hidden, false);
  get('profile-name').value = 'Scout';
  get('profile-avatar').value = '🧭';
  get('profile-role').value = 'Reviewer';
  await server.patch('roster/agents/beta', { name: 'Beta II' });
  ui.applyConfig(await server.get('config'));
  assert.equal(get('profile-name').value, 'Scout');
  await save();
  assert.equal(calls[1][0], '/api/roster/agents/alpha');
  assert.ok(!('driver' in calls[1][1]) && !('canWrite' in calls[1][1]));
  const saved = await server.get('config');
  assert.equal(saved.owner.name, 'River');
  assert.equal(saved.agents[0].name, 'Scout');
  assert.equal(saved.agents[0].avatar, '🧭');
  assert.equal(saved.agents[0].role, 'Reviewer');
  assert.equal(saved.agents[1].name, 'Beta II');
  assert.equal(list.children[1].querySelector('strong').textContent, 'Scout');
  assert.equal(list.children[1].querySelector('.avatar-emoji').textContent, '🧭');
  assert.match(list.children[1].querySelector('small').textContent, /Reviewer/);
  list.children[2].onclick();
  assert.equal(get('profile-name').value, 'Beta II');
  get('profile-cancel').onclick();
  assert.equal(get('profile-picker').hidden, false);
  assert.equal(calls.length, 2);
  get('profile-dialog').close();
  get('lang-btn').onclick();
  assert.equal(get('html').lang, 'en');
  assert.equal(get('member-profiles-label').textContent, 'Member profiles');
});

test('a conflicting nickname keeps the editor open and the avatar draft intact', async t => {
  const server = await startTestServer(t, { roster: { agents: [
    { id: 'alpha', driver: 'mock' }, { id: 'beta', driver: 'mock' }
  ] } });
  const ui = composer({ translate: true, request: (url, init) => fetch(server.baseUrl + url, init) });
  const { get } = ui;
  ui.connect();
  ui.applyConfig(await server.get('config'));
  get('member-profiles').onclick();
  get('profile-picker-list').children[1].onclick();
  get('profile-name').value = 'beta';
  get('profile-avatar').value = '🐾';
  await get('profile-form').onsubmit({ preventDefault() {} });
  assert.equal(get('profile-picker').hidden, true);
  assert.equal(get('profile-dialog').open, true);
  assert.equal(get('profile-avatar').value, '🐾');
  assert.match(get('toast').textContent, /冲突/);
  ui.setOnline(false);
  assert.equal(get('profile-save').disabled, true);
  assert.equal(get('profile-cancel').disabled, false);
  ui.setOnline(true);
  get('profile-name').value = 'Helper';
  await get('profile-form').onsubmit({ preventDefault() {} });
  assert.equal(get('profile-picker').hidden, false);
  assert.equal((await server.get('config')).agents[0].avatar, '🐾');
});

test('message avatars and the existing status action open the correct editor, including in threads', async t => {
  const server = await startTestServer(t, { roster: {
    owner: { name: 'Alex' }, agents: [{ id: 'alpha', name: 'Alpha', driver: 'mock' }]
  } });
  const ui = composer({ translate: true });
  ui.connect();
  ui.applyConfig(await server.get('config'));
  for (const [actor, name] of [['owner', 'Alex'], ['alpha', 'Alpha']]) {
    const { wrapper } = ui.bubble(actor, null, null, [], 1, true);
    const avatar = wrapper.querySelector('.avatar');
    assert.equal(avatar.tag, 'button');
    assert.equal(avatar.type, 'button');
    assert.ok(avatar['aria-label'].includes(name));
    avatar.onclick();
    assert.equal(ui.get('profile-picker').hidden, true);
    assert.equal(ui.get('profile-name').value, name);
    ui.get('profile-cancel').onclick();
    assert.equal(ui.get('profile-dialog').open, false);
  }
  assert.equal(ui.bubble('former', null, null).wrapper.querySelector('.avatar').tag, 'span');
  ui.openStatusPopover('alpha', ui.get('agent-badge-alpha'));
  ui.get('react-pop').querySelector('.status-edit-btn').onclick();
  assert.equal(ui.get('profile-name').value, 'Alpha');
});
