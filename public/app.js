import { createMentionEngine, hasMainSyncMarker, MODES, OWNER_ID, REACTIONS, STATUS_PRESETS } from './mentions.mjs';
import { markdown } from './markdown.js';
import { getLang, modeLabel, setLang, t } from './i18n.js';

const $ = id => document.getElementById(id);
const all = selector => document.querySelectorAll(selector);
const icon = name => {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  const use = document.createElementNS(ns, 'use');
  use.setAttribute('href', '#i-' + name);
  svg.setAttribute('aria-hidden', 'true');
  svg.append(use);
  return svg;
};
function node(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text != null) el.textContent = text;
  return el;
}

const time = s => new Date(s).toLocaleTimeString(getLang() === 'zh' ? 'zh-CN' : 'en-US', { hour: '2-digit', minute: '2-digit' });
const duration = ms => (Math.max(ms, 0) / 1000).toFixed(1) + 's';
const timeline = $('timeline');
const input = $('input');
const drafts = new Map();
const threads = new Map();
const threadDrafts = new Map();
const liveStreams = new Map();
const threadTimeline = $('thread-timeline');
const threadInput = $('thread-input');

let cfg = null;
let mentionEngine = createMentionEngine({ owner: { name: 'Boss' }, agents: [] });
let agentMap = new Map();
let threadSeq = null, threadDraft = null, lastThreadRound = null, activeThread = null;
let rooms = [], room = null, stream = null, roomId = null, online = {}, statuses = {};
let selected = [], mainMode = modeChoice(), effort = 'high', maxRelays = 3, writeMode = 'readonly';
let quoteSeq = null, activeSendMode = 'queue';
const queueDrafts = new Map();
let pendingFiles = [], uploading = 0, recorder = null, recordChunks = [], recordTick = null, recordStart = 0;
let busy = false, connected = false, lastRound = null, listVersion = 0;
let decShowHistory = false, activeDecisionId = null, archivedExpanded = false;
let forkTargetRoom = null, forkTargetSeq = null, deleteTargetRoom = null, editTargetRoom = null;
let profileTarget = null, profileColor = null, profileFromList = false;
let alertsOn = true, audioCtx = null, titleBlink = null, baseTitle = 'BotHuddle';
const seenMentions = new Set();
try { if (localStorage.getItem('alerts') === 'off') alertsOn = false; } catch {}

const nameOf = actor => mentionEngine.names[actor] ?? actor;
const shortOf = actor => mentionEngine.shortNames[actor] ?? actor;

// Keep dynamic rules in their own group in the same-origin sheet. Inline
// style blocks are blocked by CSP. A config refresh replaces just this group.
let rosterRules;
function applyRosterColors(agents) {
  const sheet = $('app-styles').sheet;
  if (!sheet) return;
  rosterRules ??= sheet.cssRules[sheet.insertRule('@media all {}', sheet.cssRules.length)];
  while (rosterRules.cssRules.length) rosterRules.deleteRule(0);
  for (const { id, palette } of agents) {
    if (!palette) continue;
    const selector = `[data-actor="${CSS.escape(id)}"]`;
    for (const theme of ['light', 'dark']) {
      const scope = theme === 'dark' ? ':root[data-theme="dark"] ' : '';
      const index = rosterRules.insertRule(scope + selector + ' {}', rosterRules.cssRules.length);
      const { style } = rosterRules.cssRules[index];
      const tint = palette[theme + 'Soft'];
      if (CSS.supports('color', palette[theme])) style.setProperty('--member', palette[theme]);
      if (CSS.supports('color', tint)) style.setProperty('--tint', tint);
    }
  }
}

function applyStaticLabels() {
  document.documentElement.lang = getLang() === 'zh' ? 'zh-CN' : 'en';
  $('lang-btn').textContent = getLang() === 'zh' ? 'EN' : '中文';
  $('member-profiles-label').textContent = t('memberProfiles');
  $('member-profiles').title = t('memberProfilesHint');
  $('profile-picker-hint').textContent = t('memberProfilesHint');
  $('profile-close').setAttribute('aria-label', t('close'));
  $('brand-name').textContent = cfg?.appName || 'BotHuddle';
  $('create-label').textContent = t('newRoom');
  $('rooms-label').textContent = t('roomsLabel');
  $('archived-label').textContent = t('archivedLabel');
  $('dec-heading').textContent = t('decisionsTitle');
  $('rename').title = $('rename').ariaLabel = t('renameTitle');
  $('effort-label').textContent = t('effortLabel');
  $('write-mode-label').textContent = t('writeModeLabel');
  $('btn-readonly').textContent = t('readonlyMode');
  $('btn-write').textContent = t('writeMode');
  $('relays-label').textContent = t('relaysLabel');
  $('btn-relays-0').textContent = t('relaysOff');
  $('btn-relays-3').textContent = t('relaysN', 3);
  $('btn-relays-6').textContent = t('relaysN', 6);
  $('empty-heading').textContent = t('emptyHeading');
  $('empty-sub').textContent = t('emptySub');
  $('latest-label').textContent = $('thread-latest-label').textContent = t('latestBtn');
  $('critique-next-label').textContent = t('critiqueNext');
  $('seq-next-label').textContent = t('seqNext');
  $('par-next-label').textContent = t('parNext');
  $('synth-early-label').textContent = t('synthEarly');
  $('stop-label').textContent = t('stopRound');
  $('open-active-thread').textContent = t('openActiveThread');
  $('export-label').textContent = t('exportMd');
  input.placeholder = t('inputPlaceholder');
  $('mode-parallel-label').textContent = t('parallel');
  $('mode-sequential-label').textContent = t('sequential');
  $('mode-huddle-label').textContent = t('huddle');
  $('send-mode-queue').textContent = $('t-send-queue').textContent = t('sendModeQueue');
  $('send-mode-interject').textContent = $('t-send-interject').textContent = t('sendModeInterject');
  $('constraint-input').placeholder = t('constraintPlaceholder');
  $('key-hint').textContent = t('keyHint');
  $('send-label').textContent = t('send');
  $('thread-locate').textContent = t('threadLocate');
  $('thread-divider').textContent = t('threadDivider');
  $('thread-empty').textContent = t('threadEmpty');
  threadInput.placeholder = t('threadPlaceholder');
  $('thread-sync-label').textContent = t('threadSync');
  $('t-seq-label').textContent = t('seqNext');
  $('t-par-label').textContent = t('parNext');
  $('thread-stop').textContent = t('stopRound');
  $('t-mode-par').textContent = t('parallelShort');
  $('t-mode-seq').textContent = t('sequentialShort');
  $('t-mode-hud').textContent = t('huddleShort');
  $('thread-send-label').textContent = t('send');
  $('topic-name-label').textContent = t('topicNameLabel');
  $('title-input').placeholder = t('topicPlaceholder');
  $('editor-cancel').textContent = $('fork-cancel').textContent = $('delete-cancel').textContent = $('profile-cancel').textContent = t('cancel');
  $('profile-name-label').textContent = t('profileNameLabel');
  $('profile-short-label').textContent = t('profileShortLabel');
  $('profile-avatar-label').textContent = t('profileAvatarLabel');
  $('profile-role-label').textContent = t('profileRoleLabel');
  $('profile-aliases-label').textContent = t('profileAliasesLabel');
  $('profile-color-label').textContent = t('profileColorLabel');
  $('profile-note').textContent = t('profileNote');
  $('profile-save').textContent = t('save');
  $('fork-dialog-title').textContent = t('forkDialogTitle');
  $('fork-title-label').textContent = t('forkTitleLabel');
  $('fork-submit').textContent = t('forkSubmit');
  $('delete-dialog-title').textContent = t('deleteDialogTitle');
  $('delete-confirm').textContent = t('deleteConfirm');
  $('export-title').textContent = t('exportTitle');
  $('copy-path').textContent = t('copyPath');
  $('export-done').textContent = t('done');
  $('drop-hint').textContent = t('dropHint');
  $('lb-download').textContent = t('downloadOrig');
  $('archived-banner-text').textContent = t('archivedBanner');
  $('unarchive-banner-btn').textContent = t('unarchiveRoom');
  $('fork-source-btn').textContent = t('jumpSource');
  $('local').textContent = cfg?.mock ? t('localDemo') : t('localOnly');
  if (cfg) {
    if ($('profile-dialog').open && !$('profile-picker').hidden) {
      showMemberProfiles(document.activeElement?.dataset?.actor);
    }
    renderTargetPills();
    renderHeaderBanners();
    renderAlertButton();
    listRooms();
    if (room) snapshot(room, false);
    else showTitle(t('newRoom'));
  }
}

$('lang-btn').onclick = () => {
  setLang(getLang() === 'zh' ? 'en' : 'zh');
  applyStaticLabels();
};

function renderRosterChrome() {
  if (!cfg) return;
  applyRosterColors(cfg.agents);
  $('owner-name').textContent = cfg.owner.name;
  $('owner-avatar').textContent = cfg.owner.avatar;

  // Effort bar (only if any agent supports effort)
  const effortEl = $('effort');
  if (cfg.effortLevels?.length) {
    effortEl.hidden = false;
    const btns = cfg.effortLevels.map(lvl => {
      const b = node('button', '', lvl === 'medium' ? 'mid' : lvl);
      b.type = 'button';
      b.dataset.effort = lvl;
      b.setAttribute('aria-pressed', String(effort === lvl));
      b.onclick = () => action(async () => {
        if (roomId && effort !== lvl) await api(current(), 'PATCH', { effort: lvl });
        effort = lvl;
      });
      return b;
    });
    $('effort-buttons').replaceChildren(...btns);
  } else {
    effortEl.hidden = true;
  }

  // Write mode toggle (only if any agent has canWrite)
  $('write-mode').hidden = !cfg.hasWriteMode;

  // Member badges
  const list = $('members-list');
  const ownerBadge = node('button', 'badge');
  ownerBadge.type = 'button';
  ownerBadge.id = 'owner-badge';
  ownerBadge.setAttribute('aria-controls', 'react-pop');
  ownerBadge.setAttribute('aria-haspopup', 'dialog');
  const ownerSmall = node('small', '', '🟢 ' + t('idle'));
  ownerSmall.id = 'owner-presence';
  ownerBadge.append(node('span', 'badge-name', cfg.owner.name), ownerSmall);
  ownerBadge.onclick = event => { event.stopPropagation(); openStatusPopover(OWNER_ID, ownerBadge); };

  const agentBadges = cfg.agents.map(a => {
    const b = node('button', 'badge');
    b.type = 'button';
    b.id = 'agent-badge-' + a.id;
    b.dataset.actor = a.id;
    b.setAttribute('aria-controls', 'react-pop');
    b.setAttribute('aria-haspopup', 'dialog');
    const graphic = a.avatar ? node('span', 'badge-avatar', a.avatar) : icon(a.icon || 'cube');
    b.append(graphic, node('span', 'badge-name', a.name), node('span', 'light'));
    const sm = node('small', '', a.desk ? t('offline') : t('idle'));
    sm.id = 'agent-presence-' + a.id;
    b.append(sm);
    b.onclick = event => { event.stopPropagation(); openStatusPopover(a.id, b); };
    return b;
  });
  list.replaceChildren(ownerBadge, ...agentBadges);

  renderTargetPills();
}

function applyConfig(nextCfg) {
  if (!nextCfg) return;
  cfg = nextCfg;
  agentMap = new Map(cfg.agents.map(a => [a.id, a]));
  mentionEngine = createMentionEngine(cfg);
  renderRosterChrome();
  applyStaticLabels();
  presence({ online, statuses });
}

function renderTargetPills() {
  if (!cfg) return;
  const makePills = (host, attr, onClick) => {
    const nodes = [];
    const allBtn = node('button', '', t('allMembers', cfg.agents.length));
    allBtn.type = 'button';
    allBtn.dataset[attr] = 'all';
    allBtn.setAttribute('aria-pressed', 'false');
    allBtn.onclick = () => onClick('all');
    nodes.push(allBtn);
    for (const a of cfg.agents) {
      const btn = node('button', '', '@' + a.shortName);
      btn.type = 'button';
      btn.dataset[attr] = a.id;
      btn.dataset.actor = a.id;
      btn.setAttribute('aria-pressed', 'false');
      btn.onclick = () => onClick(a.id);
      nodes.push(btn);
    }
    if (attr === 'target') {
      const aud = node('span', '');
      aud.id = 'audience';
      nodes.push(aud);
    }
    host.replaceChildren(...nodes);
  };
  makePills($('targets'), 'target', id => {
    selected = toggleTarget(id, input.value, selected);
    controls();
    input.focus();
  });
  makePills($('thread-targets'), 'threadTarget', id => {
    if (!threadDraft) return;
    threadDraft.targets = toggleTarget(id, threadInput.value, threadDraft.targets);
    threadControls(!connected || busy);
    threadInput.focus();
  });
}

function unlockAudio() {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    if (!audioCtx) audioCtx = new Ctx();
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    return audioCtx;
  } catch { return null; }
}
document.addEventListener('pointerdown', unlockAudio, { once: true, passive: true });
document.addEventListener('keydown', unlockAudio, { once: true, passive: true });

function playChime() {
  const ctx = unlockAudio();
  if (!ctx) return;
  const start = ctx.currentTime + 0.01;
  const master = ctx.createGain();
  master.gain.setValueAtTime(0.65, start);
  master.connect(ctx.destination);
  const notes = [[880.0, 0, 0.36, 0.72], [1108.7, 0.16, 0.36, 0.78], [1318.5, 0.32, 0.42, 0.85], [1760.0, 0.5, 0.82, 0.9]];
  for (const [freq, offset, dur, peak] of notes) {
    const t0 = start + offset;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(freq, t0);
    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(peak, t0 + 0.018);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    osc.connect(gain);
    gain.connect(master);
    osc.start(t0);
    osc.stop(t0 + dur + 0.03);
  }
}

function stopBlink() {
  if (!titleBlink) return;
  clearInterval(titleBlink);
  titleBlink = null;
  document.title = baseTitle;
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) stopBlink(); });
window.addEventListener('focus', stopBlink);

function renderAlertButton() {
  const btn = $('alert-btn');
  const perm = 'Notification' in window ? Notification.permission : 'unsupported';
  const state = !alertsOn || statuses[OWNER_ID]?.dnd ? 'off' : perm === 'granted' ? 'ready' : 'ask';
  btn.dataset.state = state;
  btn.title = state === 'off' ? 'Alerts muted' : state === 'ready' ? 'Alerts active' : 'Enable desktop notifications';
}

function sendDesktopNotice(title, body, targetRoomId, tag, data) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return false;
  try {
    const notice = new Notification(title, { body, tag, requireInteraction: true });
    notice.onclick = () => {
      window.focus();
      notice.close();
      stopBlink();
      if (targetRoomId && (targetRoomId !== roomId || !room)) openRoom(targetRoomId, null, false, data);
      else followNotice(data);
    };
    return true;
  } catch { return false; }
}

function onOwnerMention(data) {
  const key = data.roomId + ':' + data.seq;
  if (seenMentions.has(key)) return;
  seenMentions.add(key);
  const who = nameOf(data.sender);
  const isDec = data.kind === 'decision';
  const heading = (isDec ? '⚖️ ' : who + ' @ ') + (data.roomTitle || cfg?.appName || 'BotHuddle');
  const quiet = statuses[OWNER_ID]?.dnd === true;
  if (quiet) {
    $('alert-btn').classList.add('has-mention');
    notify((isDec ? '⚖️ ' + data.preview : who + ' @ you') + ' (DND)');
  } else if (alertsOn) {
    playChime();
    sendDesktopNotice(heading, data.preview || '', data.roomId, 'bothuddle-' + key, data);
    notify(isDec ? (data.preview || 'New decision') : '🔔 ' + who + ' @ ' + nameOf(OWNER_ID));
  }
  if (isDec) refreshList().catch(() => {});
  if (!quiet && document.hidden && !titleBlink) {
    let flip = true;
    const flash = isDec ? '⚖️ Decision!' : '🔔 ' + who + ' @ you!';
    document.title = flash;
    titleBlink = setInterval(() => {
      flip = !flip;
      document.title = flip ? flash : baseTitle;
    }, 1000);
  }
}

$('alert-btn').onclick = async event => {
  $('alert-btn').classList.remove('has-mention');
  if (statuses[OWNER_ID]?.dnd) {
    event.stopPropagation();
    return openStatusPopover(OWNER_ID, $('alert-btn'));
  }
  const perm = 'Notification' in window ? Notification.permission : 'unsupported';
  if (alertsOn && perm === 'default') {
    await Notification.requestPermission().catch(() => 'denied');
    renderAlertButton();
    playChime();
    return;
  }
  alertsOn = !alertsOn;
  try { localStorage.setItem('alerts', alertsOn ? 'on' : 'off'); } catch {}
  if (alertsOn) playChime();
  renderAlertButton();
};

function applyTheme(nextTheme) {
  document.documentElement.dataset.theme = nextTheme;
}
const media = matchMedia('(prefers-color-scheme: dark)');
let theme;
try { theme = localStorage.getItem('theme'); } catch {}
applyTheme(theme || (media.matches ? 'dark' : 'light'));
media.onchange = () => { if (!theme) applyTheme(media.matches ? 'dark' : 'light'); };
$('theme').onclick = () => {
  theme = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  applyTheme(theme);
  try { localStorage.setItem('theme', theme); } catch {}
};

let toastTimer;
function notify(text) {
  const host = document.querySelector('dialog[open]') || document.body;
  host.append($('toast'));
  $('toast').textContent = text;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 3200);
}

async function api(path, method = 'GET', data) {
  const options = { method };
  if (data !== undefined) {
    options.headers = { 'Content-Type': 'application/json' };
    options.body = JSON.stringify(data);
  }
  const response = await fetch('/api/' + path, options);
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error || 'Request failed');
  return payload;
}
const current = () => 'rooms/' + roomId;
async function action(work) {
  if (busy) return;
  busy = true;
  controls();
  try { await work(); }
  catch (error) { notify(error instanceof TypeError ? t('disconnected') : error.message); }
  finally { busy = false; controls(); }
}

function drawer(open) {
  $('sidebar').classList.toggle('open', open);
  $('scrim').hidden = !open;
  $('menu').setAttribute('aria-expanded', String(open));
  if (open) $('close-nav').focus();
}
$('menu').onclick = () => drawer(true);
$('close-nav').onclick = $('scrim').onclick = () => drawer(false);
matchMedia('(max-width: 820px)').onchange = () => drawer(false);

function makeRoomButton(item) {
  const row = node('div', 'room-item');
  const button = node('button', item.active ? 'room busy' : 'room');
  button.type = 'button';
  button.setAttribute('aria-current', String(item.id === roomId));
  const date = new Date(item.updatedAt);
  const timestamp = date.toDateString() === new Date().toDateString()
    ? time(date) : (date.getMonth() + 1) + '/' + date.getDate();
  const timeEl = node('time', '', item.active ? t('discussing') : timestamp);
  if (item.openDecisionCount > 0) timeEl.append(node('span', 'room-dec', '⚖️ ' + item.openDecisionCount));
  const prefix = item.forkedFrom ? '🌿 ' : '';
  button.append(node('strong', '', prefix + item.title), timeEl,
    node('small', '', item.preview || t('noMessages')));
  button.onclick = () => {
    if (busy) return;
    drawer(false);
    if (item.id !== roomId) openRoom(item.id);
  };
  const more = node('button', 'room-more');
  more.type = 'button';
  more.title = more.ariaLabel = t('moreActions');
  more.setAttribute('aria-haspopup', 'menu');
  more.setAttribute('aria-expanded', String(activePop?.kind === 'room-menu' && activePop.roomId === item.id));
  more.append(icon('more'));
  more.onclick = event => {
    event.stopPropagation();
    openRoomMenu(item, more);
  };
  row.append(button, more);
  return row;
}

function openRoomMenu(item, anchor) {
  if (activePop?.kind === 'room-menu' && activePop.roomId === item.id) return closePop();
  closePop();
  const menu = node('div', 'room-menu');
  menu.setAttribute('role', 'menu');
  const isBusyRoom = item.active || (item.id === roomId && !!room?.activeRound);
  const addItem = (iconName, label, onClick, { danger = false, disabled = false, title = '' } = {}) => {
    const btn = node('button', 'room-menu-item' + (danger ? ' danger' : ''));
    btn.type = 'button';
    btn.setAttribute('role', 'menuitem');
    btn.disabled = disabled || busy || !connected;
    if (title) btn.title = title;
    btn.append(icon(iconName), node('span', '', label));
    btn.onclick = () => { closePop(); onClick(); };
    menu.append(btn);
  };
  addItem('pen', t('renameTitle'), () => editTitle(true, item));
  addItem('fork', t('forkRoom'), () => openForkDialog(item, null));
  addItem('archive', item.archived ? t('unarchiveRoom') : t('archiveRoom'), () => void toggleArchive(item), {
    disabled: isBusyRoom && !item.archived,
    title: isBusyRoom && !item.archived ? t('activeRoomBlocked') : ''
  });
  menu.append(node('div', 'room-menu-sep'));
  addItem('trash', t('deleteRoom'), () => openDeleteDialog(item), {
    danger: true,
    disabled: isBusyRoom,
    title: isBusyRoom ? t('activeRoomBlocked') : ''
  });
  activePop = { kind: 'room-menu', roomId: item.id, anchor };
  anchor.setAttribute('aria-expanded', 'true');
  $('react-pop').setAttribute('aria-label', item.title);
  $('react-pop').replaceChildren(menu);
  positionPop(anchor);
}
$('rooms').addEventListener('scroll', () => { if (activePop?.kind === 'room-menu') closePop(); }, { passive: true });
$('archived-rooms').addEventListener('scroll', () => { if (activePop?.kind === 'room-menu') closePop(); }, { passive: true });

function listRooms() {
  const activeRooms = rooms.filter(r => !r.archived);
  const archivedRooms = rooms.filter(r => r.archived);
  const activeButtons = activeRooms.map(makeRoomButton);
  $('rooms').replaceChildren(...(activeButtons.length ? activeButtons : [node('p', '', t('noRooms'))]));
  $('count').textContent = String(activeRooms.length);

  const archSection = $('archived-section');
  archSection.hidden = archivedRooms.length === 0;
  $('archived-count').textContent = String(archivedRooms.length);
  $('archived-toggle').setAttribute('aria-expanded', String(archivedExpanded));
  $('archived-rooms').hidden = !archivedExpanded;
  $('archived-rooms').replaceChildren(...archivedRooms.map(makeRoomButton));

  const totalOpen = rooms.reduce((sum, item) => sum + (item.openDecisionCount || 0), 0);
  $('menu-dec').hidden = !totalOpen;
  $('menu-dec').textContent = totalOpen > 0 ? String(totalOpen) : '';
  if (room) renderDecisions();
}

$('archived-toggle').onclick = () => {
  archivedExpanded = !archivedExpanded;
  listRooms();
};

async function refreshList() {
  const version = ++listVersion;
  const result = await api('rooms');
  if (version !== listVersion) return;
  rooms = result.rooms;
  listRooms();
}

function status(ok, text = '') {
  connected = ok;
  $('connection').classList.toggle('online', ok);
  $('connection').title = ok ? t('connected') : t('disconnected');
  $('network').textContent = text;
  controls();
}

let alertSignature = '';
function setWarningExpanded(expanded) {
  $('desk-warning-details').hidden = !expanded;
  $('desk-warning-toggle').textContent = expanded ? '▲' : '▼';
  $('desk-warning-toggle').setAttribute('aria-expanded', String(expanded));
}
$('desk-warning-toggle').onclick = () => setWarningExpanded($('desk-warning-details').hidden);

function renderDeskWarning(counts) {
  if (!cfg) return;
  const missing = cfg.agents.filter(a => a.desk && online[a.id] === false && (counts[a.id] ?? 0) > 0);
  const sig = missing.map(a => a.id + counts[a.id]).join(',');
  if (sig === alertSignature) return;
  alertSignature = sig;
  $('desk-warning').hidden = !missing.length;
  if (!missing.length) return;
  $('desk-warning-text').textContent = '⚠ ' + missing.map(a => a.name + ' (' + counts[a.id] + ')').join(', ');
  $('desk-warning-details').replaceChildren(...missing.map(a => {
    const line = node('div', '', a.name + ': ');
    line.append(node('code', '', 'node bin/bridge.mjs ' + a.id + ' watch --loop --brief'));
    return line;
  }));
  setWarningExpanded(true);
}

function badgeText(st) {
  if (!st || (st.state === 'idle' && st.source === 'auto')) return '🟢 ' + t('idle');
  return (st.emoji ?? '🟢') + ' ' + (st.text ?? t('idle'));
}

function presence({ online: nextOnline, statuses: nextStatuses, queuedCounts = {} }) {
  if (nextOnline) online = nextOnline;
  if (nextStatuses) statuses = nextStatuses;
  if (!cfg) return;
  const ownerSt = badgeText(statuses[OWNER_ID]);
  $('owner-side-status').textContent = ownerSt;
  const ob = $('owner-badge');
  if (ob) {
    $('owner-presence').textContent = ownerSt;
    ob.classList.toggle('is-dnd', !!statuses[OWNER_ID]?.dnd);
  }
  if (statuses[OWNER_ID]?.dnd) stopBlink();
  renderAlertButton();
  refreshStatusCard();

  for (const a of cfg.agents) {
    const badge = $('agent-badge-' + a.id);
    const small = $('agent-presence-' + a.id);
    if (!badge || !small) continue;
    const value = online[a.id];
    const st = statuses[a.id];
    const isBusy = !!st && st.state !== 'idle';
    const isWrite = a.canWrite && writeMode === 'write';
    badge.dataset.write = String(isWrite);
    badge.classList.toggle('online', (value === true || value === null) && !isBusy);
    const needsWatch = value === false && (queuedCounts[a.id] ?? 0) > 0;
    badge.classList.toggle('busy', isBusy && value !== false);
    badge.classList.toggle('offline', value === false);
    badge.classList.toggle('needs-watch', needsWatch);
    const light = badge.querySelector('.light');
    if (light) light.hidden = value === null && !isBusy && !a.canWrite;

    if (a.desk) {
      small.textContent = needsWatch ? t('offlineReattach')
        : isBusy ? (value === false ? t('offline') + ' · ' : '') + badgeText(st)
        : value === false ? t('offline') : badgeText(st);
      badge.title = value === false
        ? (a.deskHint || ('Run: node bin/bridge.mjs ' + a.id + ' watch --loop --brief'))
        : a.name + ' · ' + badgeText(st);
    } else if (a.canWrite) {
      small.textContent = (isWrite ? t('writeTag') : t('readonlyTag')) + ' · ' + badgeText(st);
      badge.title = a.name + (isWrite ? ' (' + (a.writableLabel || 'sandbox/') + ')' : ' (read-only)');
    } else {
      small.textContent = badgeText(st);
      badge.title = a.name + ' (' + a.driver + ')';
    }
  }
  renderDeskWarning(queuedCounts);
}

function showTitle(title) {
  $('title').textContent = title;
  baseTitle = title + ' · ' + (cfg?.appName || 'BotHuddle');
  if (!titleBlink) document.title = baseTitle;
}

function renderHeaderBanners() {
  const forkBanner = $('fork-banner');
  if (room?.forkedFrom) {
    forkBanner.hidden = false;
    $('fork-banner-text').textContent = t('forkedBanner', room.forkedFrom.roomTitle, room.forkedFrom.upToSeq);
    const srcExists = rooms.some(r => r.id === room.forkedFrom.roomId);
    $('fork-source-btn').hidden = !srcExists;
  } else {
    forkBanner.hidden = true;
  }
  const archBanner = $('archived-banner');
  archBanner.hidden = !room?.archived;
}

$('fork-source-btn').onclick = () => {
  if (room?.forkedFrom?.roomId) openRoom(room.forkedFrom.roomId);
};
$('unarchive-banner-btn').onclick = () => { if (room) void toggleArchive(room); };

// Only scrolling changes the reader's intent. A resize, a new token or a
// replacement snapshot may change the distance to the bottom by many screens.
function trackTimeline(view, sections, latest) {
  let following = true, lastTop = 0, anchor = null, scheduled = false;
  const bottom = () => Math.max(0, view.scrollHeight - view.clientHeight);

  function readingPosition() {
    const top = view.getBoundingClientRect().top;
    for (const section of sections) {
      const rows = section.children;
      // Message rows are in document order. Skip offscreen history without
      // measuring every bubble in a long conversation.
      let lo = 0, hi = rows.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (rows[mid].getBoundingClientRect().bottom <= top) lo = mid + 1;
        else hi = mid;
      }
      for (let i = lo; i < rows.length; i++) {
        const row = rows[i];
        const { seq, turnId } = row.dataset;
        if (!seq && !turnId) continue;
        const selector = seq ? '[data-seq="' + seq + '"]' : '[data-turn-id="' + turnId + '"]';
        return { row, selector, offset: row.getBoundingClientRect().top - top };
      }
    }
    return null;
  }

  function restore() {
    if (!view.clientHeight) return;
    if (following) {
      const end = bottom();
      if (view.scrollTop !== end) view.scrollTop = end;
    } else if (anchor) {
      if (!view.contains(anchor.row)) anchor.row = view.querySelector(anchor.selector);
      if (anchor.row) {
        const offset = anchor.row.getBoundingClientRect().top - view.getBoundingClientRect().top;
        if (Math.abs(offset - anchor.offset) > 0.5) view.scrollTop += offset - anchor.offset;
      } else {
        anchor = readingPosition();
      }
    }
    lastTop = view.scrollTop;
    if (latest) latest.hidden = following;
  }

  function schedule() {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      restore();
    });
  }

  function capture() {
    if (!view.clientHeight || view.scrollTop === lastTop) return;
    const top = view.scrollTop;
    const atEnd = bottom() - top <= 2;
    // When content shrinks the browser can clamp scrollTop down to the new
    // maximum. This is not a request to resume following.
    const clamped = atEnd && top < lastTop;
    lastTop = top;
    if (clamped) return;
    following = atEnd;
    anchor = following ? null : readingPosition();
    if (latest) latest.hidden = following;
  }
  view.onscroll = capture;

  if (typeof ResizeObserver !== 'undefined') {
    const observer = new ResizeObserver(restore);
    for (const el of [view, ...sections]) observer.observe(el);
  }
  function toEnd() {
    following = true;
    anchor = null;
    restore();
  }
  function locate(el) {
    following = false;
    anchor = null;
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
  if (latest) latest.onclick = toEnd;
  return { capture, schedule, toEnd, locate };
}

const mainScroll = trackTimeline(timeline, [$('history'), $('thinking')], $('latest'));
const threadScroll = trackTimeline(threadTimeline, [$('thread-root'), $('thread-history'), $('thread-thinking')], $('thread-latest'));

function memberAvatar(actor, editable = false) {
  const isOwner = actor === OWNER_ID;
  const spec = isOwner ? cfg?.owner : agentMap.get(actor);
  const canEdit = editable && Boolean(spec);
  const avatar = node(canEdit ? 'button' : 'span', 'avatar' + (isOwner ? ' owner' : ''));
  if (canEdit) {
    avatar.type = 'button';
    avatar.title = t('editProfileFor', spec.name);
    avatar.setAttribute('aria-label', avatar.title);
    avatar.setAttribute('aria-haspopup', 'dialog');
    avatar.setAttribute('aria-controls', 'profile-dialog');
    avatar.onclick = () => openProfileDialog(actor);
  } else {
    avatar.setAttribute('aria-hidden', 'true');
  }
  if (isOwner) avatar.textContent = cfg?.owner?.avatar || 'B';
  else if (spec?.avatar) avatar.append(node('span', 'avatar-emoji', spec.avatar));
  else if (spec?.icon) avatar.append(icon(spec.icon));
  else avatar.textContent = [...(nameOf(actor) || 'A')][0].toUpperCase();
  return avatar;
}

function bubble(actor, date, elapsed, tags = [], seq = null, inThread = false) {
  const isOwner = actor === OWNER_ID;
  const wrapper = node('article', 'message' + (isOwner ? ' owner' : ''));
  if (!isOwner) wrapper.dataset.actor = actor;
  if (seq != null) wrapper.dataset.seq = String(seq);
  const avatar = memberAvatar(actor, true);
  const stack = node('div', 'stack');
  const line = node('div', 'byline');
  line.append(node('strong', '', nameOf(actor)));
  for (const tag of tags) {
    const pill = node('span', tag.cls ? 'relay-tag ' + tag.cls : 'relay-tag', tag.text ?? tag);
    line.append(pill);
  }
  if (date) line.append(node('time', '', time(date)));
  if (elapsed != null) line.append(node('small', '', duration(elapsed)));
  if (seq != null) {
    line.append(node('span', 'seq-num', '#' + seq));
    const tools = node('span', 'msg-tools');
    const quoteBtn = node('button', 'msg-act quote-trigger');
    quoteBtn.type = 'button';
    quoteBtn.append(icon('quote'), document.createTextNode(t('quoteBtn')));
    quoteBtn.onclick = event => { event.stopPropagation(); setQuote(seq, inThread); };
    const reactBtn = node('button', 'msg-act react-trigger');
    reactBtn.type = 'button';
    reactBtn.append(icon('smile'), document.createTextNode(t('react')));
    reactBtn.onclick = event => { event.stopPropagation(); openReactPopover(seq, reactBtn); };
    const pingBtn = node('button', 'msg-act ping-trigger');
    pingBtn.type = 'button';
    pingBtn.append(icon('bell'), document.createTextNode(t('ping')));
    pingBtn.onclick = event => { event.stopPropagation(); openPingPopover(seq, pingBtn); };
    tools.append(quoteBtn, reactBtn, pingBtn);
    if (!inThread) {
      const threadBtn = node('button', 'msg-act thread-trigger', t('thread'));
      threadBtn.type = 'button';
      threadBtn.setAttribute('aria-controls', 'thread-panel');
      threadBtn.onclick = () => openThread(seq);
      tools.append(threadBtn);
    }
    const forkBtn = node('button', 'msg-act fork-trigger', t('forkHere'));
    forkBtn.type = 'button';
    forkBtn.title = t('forkHereTitle');
    forkBtn.onclick = () => openForkDialog(room, seq);
    tools.append(forkBtn);
    line.append(tools);
  }
  const body = node('div', 'bubble');
  const reactBar = seq != null ? node('div', 'react-bar') : null;
  if (reactBar) reactBar.dataset.seq = String(seq);
  stack.append(line, body);
  if (reactBar) stack.append(reactBar);
  wrapper.append(avatar, stack);
  return { wrapper, body, reactBar };
}

let activePop = null;
function closePop() {
  activePop?.anchor?.setAttribute('aria-expanded', 'false');
  activePop = null;
  $('react-pop').hidden = true;
}
function positionPop(anchor) {
  const pop = $('react-pop');
  pop.hidden = false;
  const rect = anchor.getBoundingClientRect?.();
  if (!rect) return;
  const pw = pop.offsetWidth;
  const ph = pop.offsetHeight;
  const left = Math.max(10, Math.min(rect.left, window.innerWidth - pw - 10));
  let top = rect.bottom + 6;
  if (top + ph > window.innerHeight - 10) top = Math.max(10, rect.top - ph - 6);
  pop.style.left = left + 'px';
  pop.style.top = top + 'px';
}

const expandedLogs = new Set();
function logList(entries) {
  const list = node('ol', 'live-logs');
  for (const entry of entries) {
    const row = node('li', 'log-entry');
    const at = node('time', '', time(entry.at));
    row.append(at, node('span', '', entry.text));
    list.append(row);
  }
  return list;
}

function renderTurnLogs(body, turn, st) {
  const entries = (st?.logs ?? []).filter(e => !e.roomId || e.roomId === room?.id);
  if (!entries.length) return;
  const box = node('div', 'turn-activity');
  const expanded = expandedLogs.has(turn.id);
  box.append(logList(expanded ? entries : entries.slice(-3)));
  if (entries.length > 3) {
    const more = node('button', 'log-toggle', expanded ? '▲' : '+' + entries.length);
    more.type = 'button';
    more.onclick = () => {
      if (expanded) expandedLogs.delete(turn.id);
      else expandedLogs.add(turn.id);
      thinking();
    };
    box.append(more);
  }
  body.append(box);
}

function refreshStatusCard() {
  if (activePop?.kind !== 'status') return;
  const { actor, current: curEl, presets, history, anchor } = activePop;
  const st = statuses[actor] ?? STATUS_PRESETS[0];
  curEl.textContent = badgeText(st) + (st.dnd ? ' · DND' : '');
  for (const btn of presets) btn.setAttribute('aria-pressed', String(st.state === btn.dataset.state));
  if (actor !== OWNER_ID) {
    const entries = (st.logs ?? []).slice(-12).reverse();
    history.replaceChildren(node('strong', '', t('recentActivity')),
      entries.length ? logList(entries) : node('p', 'no-logs', t('noActivity')));
  }
  positionPop(anchor);
}

async function changeBadge(actor, fields) {
  const pop = activePop;
  if (pop?.saving) return;
  if (pop) pop.saving = true;
  try {
    const data = await api('status/' + actor, 'POST', fields);
    if (pop === activePop) closePop();
    if (data.statuses) { presence(data); thinking(); }
  } catch (error) {
    notify(error.message);
  } finally {
    if (pop) pop.saving = false;
  }
}

function openStatusPopover(actor, anchor) {
  if (activePop?.kind === 'status' && activePop.anchor === anchor) return closePop();
  closePop();
  const isOwner = actor === OWNER_ID;
  const card = node('div', 'status-card');
  const curEl = node('span', 'current-status');
  const head = node('div', 'status-heading');
  const editProfileBtn = node('button', 'status-edit-btn', '✏️ ' + t('editProfile'));
  editProfileBtn.type = 'button';
  editProfileBtn.onclick = () => openProfileDialog(actor);
  head.append(node('strong', '', nameOf(actor)), curEl, editProfileBtn);
  const choices = node('div', 'status-choices');
  const presets = STATUS_PRESETS.map(p => {
    const label = getLang() === 'zh' ? p.text : p.textEn;
    const hint = getLang() === 'zh' ? p.hint : p.hintEn;
    const btn = node('button', 'status-choice', p.emoji + ' ' + label);
    btn.type = 'button';
    btn.dataset.state = p.state;
    if (isOwner) btn.append(node('small', '', hint));
    btn.onclick = () => changeBadge(actor, { state: p.state, emoji: p.emoji, text: label, dnd: isOwner ? p.dnd : p.state === 'dnd' || p.state === 'away' });
    choices.append(btn);
    return btn;
  });
  card.append(head, choices);
  const history = node('div', 'status-history');
  if (isOwner) {
    const form = node('form', 'status-custom');
    const field = node('input', 'status-text');
    field.placeholder = t('statusCustomPlaceholder');
    field.maxLength = 80;
    field.required = true;
    const quiet = node('input', 'status-dnd');
    quiet.type = 'checkbox';
    quiet.checked = !!statuses[OWNER_ID]?.dnd;
    const label = node('label', 'status-mute');
    label.append(quiet, document.createTextNode(t('statusMute')));
    const submit = node('button', 'primary', t('statusSetBtn'));
    submit.type = 'submit';
    form.append(field, label, submit);
    form.onsubmit = event => {
      event.preventDefault();
      const text = field.value.trim();
      if (!text) return;
      return changeBadge(actor, { state: quiet.checked ? 'dnd' : 'busy', text, dnd: quiet.checked });
    };
    card.append(form);
  } else {
    card.append(node('small', 'status-tip', t('statusAgentTip')), history);
  }
  activePop = { kind: 'status', actor, anchor, current: curEl, history, presets };
  anchor.setAttribute('aria-expanded', 'true');
  $('react-pop').replaceChildren(card);
  refreshStatusCard();
}

$('owner-status-btn').onclick = event => {
  event.stopPropagation();
  openStatusPopover(OWNER_ID, $('owner-status-btn'));
};

function showMemberProfiles(focusActor) {
  if (!cfg) return;
  closePop();
  closeMentionMenu();
  profileTarget = null;
  profileFromList = false;
  $('profile-dialog-title').textContent = t('memberProfiles');
  $('profile-form').hidden = true;
  $('profile-picker').hidden = false;
  const rows = mentionEngine.allActors.map(actor => {
    const row = node('button', 'profile-row');
    row.type = 'button';
    row.dataset.actor = actor;
    const info = node('span', 'profile-identity');
    const detail = actor === OWNER_ID ? t('myProfile') : ['@' + actor, agentMap.get(actor).role].filter(Boolean).join(' · ');
    info.append(node('strong', '', nameOf(actor)), node('small', '', detail));
    row.append(memberAvatar(actor), info, icon('pen'));
    row.title = t('editProfileFor', nameOf(actor));
    row.onclick = () => openProfileDialog(actor, true);
    return row;
  });
  $('profile-picker-list').replaceChildren(...rows);
  const dialog = $('profile-dialog');
  if (!dialog.open) dialog.showModal();
  if (focusActor) rows.find(row => row.dataset.actor === focusActor)?.focus();
}

$('member-profiles').onclick = () => showMemberProfiles();

function openProfileDialog(actor, fromList = false) {
  if (!cfg || busy) return;
  const isOwner = actor === OWNER_ID;
  const spec = isOwner ? cfg.owner : agentMap.get(actor);
  if (!spec) return;
  closePop();
  closeMentionMenu();
  profileFromList = fromList;
  profileTarget = actor;
  profileColor = isOwner ? null : (spec.color || 'terracotta');
  $('profile-picker').hidden = true;
  $('profile-form').hidden = false;
  $('profile-dialog-title').textContent = t('profileTitle', spec.name);
  const metaEl = $('profile-meta');
  if (isOwner) {
    metaEl.hidden = true;
    metaEl.textContent = '';
  } else {
    metaEl.hidden = false;
    metaEl.textContent = t('profileMeta', spec.id, spec.driver, spec.sandboxLevel || 'prompt-only');
  }
  $('profile-name').value = spec.name || '';
  $('profile-short').value = spec.shortName || '';
  $('profile-avatar').value = spec.avatar || '';
  $('profile-role-field').hidden = isOwner;
  $('profile-role').value = isOwner ? '' : (spec.role || '');
  $('profile-aliases').value = (spec.aliases ?? []).join(', ');
  $('profile-color-field').hidden = isOwner;
  if (!isOwner && cfg.palettes) {
    const isDark = document.documentElement.dataset.theme === 'dark';
    const swatches = Object.entries(cfg.palettes).map(([key, pal]) => {
      const btn = node('button', 'color-swatch');
      btn.type = 'button';
      btn.setAttribute('role', 'radio');
      btn.setAttribute('aria-label', key);
      btn.setAttribute('aria-checked', String(profileColor === key));
      btn.style.setProperty('--swatch-color', isDark ? pal.dark : pal.light);
      btn.onclick = () => {
        profileColor = key;
        for (const el of $('profile-swatches').children) {
          el.setAttribute('aria-checked', String(el === btn));
        }
      };
      return btn;
    });
    $('profile-swatches').replaceChildren(...swatches);
  }
  const dialog = $('profile-dialog');
  if (!dialog.open) dialog.showModal();
  dialog.scrollTop = 0;
  $('profile-name').focus();
  $('profile-name').select();
}

function finishProfileEdit() {
  if (profileFromList) showMemberProfiles(profileTarget);
  else $('profile-dialog').close();
}

$('profile-cancel').onclick = finishProfileEdit;

$('profile-form').onsubmit = event => {
  event.preventDefault();
  if (!profileTarget || $('profile-save').disabled) return;
  const isOwner = profileTarget === OWNER_ID;
  const name = $('profile-name').value.trim();
  if (!name) return;
  const shortName = $('profile-short').value.trim() || name;
  const avatar = $('profile-avatar').value.trim();
  const aliases = $('profile-aliases').value.trim();
  const payload = { name, shortName, avatar, aliases };
  if (!isOwner) {
    payload.role = $('profile-role').value.trim();
    if (profileColor) payload.color = profileColor;
  }
  const target = profileTarget;
  return action(async () => {
    const endpoint = isOwner ? 'roster/owner' : 'roster/agents/' + target;
    const nextCfg = await api(endpoint, 'PATCH', payload);
    applyConfig(nextCfg);
    if ($('profile-dialog').open && profileTarget === target) finishProfileEdit();
    notify(t('profileSaved'));
  });
};

async function sendReaction(seq, emoji) {
  if (!roomId) return;
  try { await api(current() + '/messages/' + seq + '/reactions', 'POST', { emoji }); }
  catch (error) { notify(error.message); }
}

async function sendPing(seq, target, note = '', scope = null) {
  if (!roomId) return;
  try {
    await api(current() + '/messages/' + seq + '/pings', 'POST', { target, note, ...(scope ? { threadSeq: scope } : {}) });
    notify('Pinged ' + nameOf(target) + ' #' + seq);
  } catch (error) { notify(error.message); }
}

async function cancelPing(pingId) {
  if (!roomId) return;
  try { await api(current() + '/pings/' + pingId + '/cancel', 'POST', {}); }
  catch (error) { notify(error.message); }
}

function openReactPopover(seq, anchor) {
  if (activePop?.kind === 'react' && activePop.seq === seq) return closePop();
  closePop();
  activePop = { kind: 'react', seq };
  const pop = $('react-pop');
  const currentReacts = room?.reactions?.[String(seq)] ?? {};
  const row = node('div', 'pop-emojis');
  for (const preset of REACTIONS) {
    const mine = (currentReacts[preset.emoji] ?? []).includes(OWNER_ID);
    const btn = node('button', mine ? 'pop-emoji mine' : 'pop-emoji');
    btn.type = 'button';
    const lbl = getLang() === 'zh' ? preset.label : preset.labelEn;
    btn.append(document.createTextNode(preset.emoji), node('small', '', lbl));
    btn.onclick = () => { closePop(); void sendReaction(seq, preset.emoji); };
    row.append(btn);
  }
  pop.replaceChildren(row);
  positionPop(anchor);
}

function openPingPopover(seq, anchor) {
  if (activePop?.kind === 'ping' && activePop.seq === seq) return closePop();
  closePop();
  activePop = { kind: 'ping', seq };
  const scope = threadTimeline.contains(anchor) ? threadSeq : null;
  const pop = $('react-pop');
  const box = node('div', 'pop-ping');
  box.append(node('div', 'pop-ping-head', t('pingTitle', seq)), node('div', 'pop-ping-sub', t('pingSub')));
  const noteInput = document.createElement('input');
  noteInput.className = 'pop-ping-note';
  noteInput.maxLength = 200;
  noteInput.placeholder = t('pingNotePlaceholder');
  const row = node('div', 'pop-ping-targets');
  for (const a of cfg?.agents ?? []) {
    const btn = node('button', '', '@' + a.shortName);
    btn.type = 'button';
    btn.dataset.actor = a.id;
    btn.onclick = () => {
      const note = noteInput.value.trim();
      closePop();
      void sendPing(seq, a.id, note, scope);
    };
    row.append(btn);
  }
  box.append(noteInput, row);
  pop.replaceChildren(box);
  positionPop(anchor);
  noteInput.focus();
}

document.addEventListener('click', event => {
  if (activePop && !$('react-pop').contains(event.target)) closePop();
});
timeline.addEventListener('scroll', () => { if (activePop && activePop.kind !== 'status') closePop(); }, { passive: true });
threadTimeline.addEventListener('scroll', () => { if (activePop && activePop.kind !== 'status') closePop(); }, { passive: true });
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || event.defaultPrevented || event.repeat || event.isComposing
    || event.keyCode === 229 || document.querySelector('dialog[open]')) return;
  if (mentionState) closeMentionMenu();
  else if (activePop) closePop();
  else if (threadSeq) closeThread();
  else drawer(false);
});

function renderMessageMeta(seq) {
  for (const bar of all('.react-bar[data-seq="' + seq + '"]')) fillReactionBar(bar, seq);
}

function fillReactionBar(bar, seq) {
  const nodes = [];
  const reacts = room?.reactions?.[String(seq)] ?? {};
  const entries = Object.entries(reacts);
  for (const [emoji, actors] of entries) {
    if (!actors?.length) continue;
    const mine = actors.includes(OWNER_ID);
    const pill = node('button', mine ? 'react-pill mine' : 'react-pill');
    pill.type = 'button';
    pill.append(document.createTextNode(emoji), node('span', 'r-who', actors.map(shortOf).join('·')));
    pill.onclick = () => void sendReaction(seq, emoji);
    nodes.push(pill);
  }
  if (entries.length) {
    const add = node('button', 'react-add', '+');
    add.type = 'button';
    add.onclick = event => { event.stopPropagation(); openReactPopover(seq, add); };
    nodes.push(add);
  }
  const pings = (room?.pings ?? []).filter(p => p.targetSeq === seq);
  for (const p of pings) {
    const isReceipt = p.kind === 'receipt';
    const pill = node('span', isReceipt ? 'ping-pill receipt' : 'ping-pill');
    const state = shortOf(p.agent) + (p.status === 'running' ? ' …' : '');
    pill.append(document.createTextNode((isReceipt ? '📬 ' : '⏳ ') + state));
    const rm = node('button', 'ping-cancel', '×');
    rm.type = 'button';
    rm.onclick = () => void cancelPing(p.id);
    pill.append(rm);
    nodes.push(pill);
  }
  bar.replaceChildren(...nodes);
}

function formatBytes(n) {
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / (1024 * 1024)).toFixed(1) + ' MB';
}
function formatDur(sec) {
  if (sec == null || !Number.isFinite(sec)) return '';
  const total = Math.round(sec);
  return Math.floor(total / 60) + ':' + String(total % 60).padStart(2, '0');
}

function openLightbox(src, name, downloadUrl) {
  $('lb-img').src = src;
  $('lb-name').textContent = name || 'Preview';
  $('lb-download').href = downloadUrl || src;
  $('lb-download').setAttribute('download', name || 'image');
  $('lightbox').showModal();
}
$('lb-close').onclick = () => $('lightbox').close();
$('lightbox').onclick = event => { if (event.target === $('lightbox')) $('lightbox').close(); };

function renderAttachments(items) {
  if (!items?.length) return null;
  const wrap = node('div', 'attachments');
  const images = items.filter(a => a.kind === 'image');
  if (images.length) {
    const grid = node('div', images.length === 1 ? 'img-grid single' : 'img-grid');
    for (const img of images) {
      const card = node('div', 'img-card');
      const el = document.createElement('img');
      el.src = img.url;
      el.alt = img.name;
      el.loading = 'lazy';
      card.onclick = () => openLightbox(img.url, img.name, img.url + '?download=1');
      card.append(el);
      grid.append(card);
    }
    wrap.append(grid);
  }
  for (const a of items.filter(x => x.kind !== 'image')) {
    const card = node('div', a.kind === 'audio' ? 'media-card audio-card' : 'media-card');
    const foot = node('div', 'media-foot');
    const meta = [formatDur(a.durationSec), formatBytes(a.size)].filter(Boolean).join(' · ');
    foot.append(node('strong', '', a.name));
    if (meta) foot.append(node('span', '', meta));
    const act = node('span', 'media-act');
    const dl = node('a', '', t('downloadOrig'));
    dl.href = a.url + '?download=1';
    dl.setAttribute('download', a.name);
    act.append(dl);
    foot.append(act);
    if (a.kind === 'video') {
      const v = document.createElement('video');
      v.src = a.url + '#t=0.05';
      v.controls = true;
      v.playsInline = true;
      v.preload = 'metadata';
      card.append(v, foot);
    } else {
      const audio = document.createElement('audio');
      audio.src = a.url;
      audio.controls = true;
      audio.preload = 'metadata';
      card.append(foot, audio);
    }
    wrap.append(card);
  }
  return wrap;
}

function indexThread(m) {
  let info = threads.get(m.threadSeq);
  if (!info) {
    info = { messages: [], count: 0, members: new Set(), latest: null, pinned: null };
    threads.set(m.threadSeq, info);
  }
  info.messages.push(m);
  if (m.kind !== 'system') {
    info.count++;
    info.members.add(shortOf(m.sender));
    info.latest = m;
    if (m.meta?.alsoToMain === true) info.pinned = m;
  }
}

function renderThreadBar(seq) {
  if (!seq) return;
  const body = $('history').querySelector('.message[data-seq="' + seq + '"] .bubble');
  if (!body) return;
  const info = threads.get(seq);
  const round = room.activeRound?.threadSeq === seq ? room.activeRound : null;
  const old = body.querySelector('.thread-bar');
  if (!info?.messages.length && !round) { old?.remove(); return; }
  const bar = old ?? node('button', 'thread-bar');
  bar.type = 'button';
  const line = node('span', 'thread-line');
  line.append(node('strong', '', t('threadReplies', info?.count ?? 0)));
  if (round) line.append(node('span', 'thread-live', t('discussing')));
  if (info?.count) {
    line.append(node('span', 'thread-who', [...info.members].join(' · ')), node('time', '', time(info.latest.createdAt)));
  }
  line.append(node('span', 'thread-link', threadSeq === seq ? t('expanded') : t('viewThread')));
  const latest = info?.pinned ?? info?.latest;
  const preview = latest
    ? (info.pinned ? '📌 ' : '') + shortOf(latest.sender) + ': '
      + (latest.content.replace(/^\s*\[(?:to-main|同步主群|同步主气泡)\]\s*/i, '').replace(/\s+/g, ' ').trim().slice(0, 180)
        || latest.attachments?.[0]?.name || '…')
    : '…';
  bar.replaceChildren(line, node('span', info?.pinned ? 'thread-preview pinned' : 'thread-preview', preview));
  bar.onclick = () => openThread(seq);
  if (!old) body.append(bar);
}

function appendMessage(m, inThread) {
  const history = inThread ? $('thread-history') : $('history');
  if (m.roundId && m.roundId !== (inThread ? lastThreadRound : lastRound)) {
    history.append(node('div', 'round', t('roundLabel', m.meta.roundNumber, modeLabel(m.mode))));
    if (inThread) lastThreadRound = m.roundId;
    else lastRound = m.roundId;
  }
  history.append(buildMessageNode(m, inThread));
}

function buildMessageNode(m, inThread = false) {
  if (m.kind === 'system') {
    const note = node('p', 'note', m.content);
    note.dataset.seq = String(m.seq);
    return note;
  }
  const tags = [];
  if (inThread && !m.threadSeq) tags.push('#' + m.seq);
  if (m.threadSeq && m.meta?.alsoToMain) tags.push({ text: '📌 Main', cls: 'done-tag' });
  if (m.meta?.done) tags.push({ text: '✅ Done', cls: 'done-tag' });
  if (m.meta?.phaseKind === 'propose') tags.push(t('phasePropose'));
  if (m.meta?.phaseKind === 'critique' && !m.meta?.synthesize) tags.push(t('sequentialShort'));
  if (m.meta?.synthesize) tags.push({ text: t('phaseSynthesizeTag'), cls: 'done-tag' });
  if (m.meta?.phaseConstraint) tags.push({ text: t('phaseConstraintTag'), cls: 'owner-ping' });
  if (m.meta?.fromQueue) tags.push(t('fromQueueTag'));
  if (m.meta?.interject) tags.push('Interject');
  if (m.meta?.relayedBy) tags.push('↳ ' + nameOf(m.meta.relayedBy));
  if (m.meta?.pingSeq) tags.push('Re #' + m.meta.pingSeq);
  if (m.meta?.mentionsOwner) tags.push({ text: '@' + shortOf(OWNER_ID), cls: 'owner-ping' });
  if (m.sender !== OWNER_ID && m.mentions?.length) tags.push('→ ' + m.mentions.map(a => '@' + nameOf(a)).join(' '));
  const { wrapper, body, reactBar } = bubble(m.sender, m.createdAt, m.durationMs, tags, m.seq, inThread);
  if (m.meta?.turnId) wrapper.dataset.turnId = m.meta.turnId;
  if (m.meta?.mentionsOwner) wrapper.classList.add('mentions-owner');
  if (m.kind === 'error') wrapper.classList.add('error');
  if (m.quote) {
    const qBtn = node('button', 'quote-ref', '↩ #' + m.quote.seq + ' ' + shortOf(m.quote.sender) + ': ' + (m.quote.preview || '…'));
    qBtn.type = 'button';
    qBtn.onclick = () => jumpToSeq(m.quote.seq);
    body.append(qBtn);
  }
  const media = renderAttachments(m.attachments);
  if (media) body.append(media);
  const textEl = node('div', 'md');
  if (m.content) textEl.innerHTML = markdown(m.content, t('copyCode'));
  body.append(textEl);
  fillReactionBar(reactBar, m.seq);
  return wrapper;
}

function renderQuoteBar(inThread = false) {
  const bar = inThread ? $('thread-quote-bar') : $('quote-bar');
  const txt = inThread ? $('thread-quote-text') : $('quote-text');
  const seq = inThread ? threadDraft?.quoteSeq : quoteSeq;
  const msg = seq && room ? room.messages[seq - 1] : null;
  if (!msg) {
    bar.hidden = true;
    txt.textContent = '';
    return;
  }
  const preview = (msg.content || (msg.attachments?.length ? '[Attachment]' : '')).replace(/\s+/g, ' ').trim().slice(0, 90);
  txt.textContent = t('quotingLabel', msg.seq, shortOf(msg.sender), preview || '…');
  bar.hidden = false;
}

function setQuote(seq, inThread = false) {
  if (inThread && threadDraft) {
    threadDraft.quoteSeq = seq;
    renderQuoteBar(true);
    threadInput.focus();
  } else {
    quoteSeq = seq;
    renderQuoteBar(false);
    input.focus();
  }
}
$('quote-clear').onclick = () => { quoteSeq = null; renderQuoteBar(false); };
$('thread-quote-clear').onclick = () => { if (threadDraft) { threadDraft.quoteSeq = null; renderQuoteBar(true); } };

function refreshThreadCount() {
  const info = threads.get(threadSeq);
  $('thread-count').textContent = t('repliesCount', info?.count ?? 0);
  $('thread-empty').hidden = !!info?.messages.length || room?.activeRound?.threadSeq === threadSeq;
}

function renderThread() {
  const root = room?.messages[threadSeq - 1];
  if (!root) return closeThread();
  $('thread-title').textContent = t('threadHeading') + ' #' + threadSeq;
  $('thread-root').replaceChildren(buildMessageNode(root, true));
  $('thread-history').replaceChildren();
  lastThreadRound = null;
  for (const m of threads.get(threadSeq)?.messages ?? []) appendMessage(m, true);
  refreshThreadCount();
}

function openThread(seq) {
  const root = room?.messages[seq - 1];
  if (!root || root.kind === 'system' || root.threadSeq) return;
  closePop();
  closeMentionMenu();
  drawer(false);
  const previous = threadSeq;
  threadSeq = seq;
  const key = roomId + ':' + seq;
  if (!threadDrafts.has(key)) threadDrafts.set(key, { text: '', mode: modeChoice(), targets: [], sync: false, files: [], uploading: 0, quoteSeq: null, sendMode: 'queue' });
  threadDraft = threadDrafts.get(key);
  threadInput.value = threadDraft.text;
  $('thread-sync').checked = threadDraft.sync;
  document.body.classList.add('thread-open');
  $('thread-panel').hidden = $('thread-scrim').hidden = false;
  renderPending(threadDraft);
  renderQuoteBar(true);
  renderThread();
  renderThreadBar(previous);
  renderThreadBar(seq);
  thinking();
  threadScroll.toEnd();
  resize();
}

function closeThread() {
  if (!threadSeq) return;
  closePop();
  closeMentionMenu();
  const previous = threadSeq;
  threadSeq = null;
  threadDraft = null;
  document.body.classList.remove('thread-open');
  $('thread-panel').hidden = $('thread-scrim').hidden = true;
  threadScroll.toEnd();
  for (const host of [$('thread-root'), $('thread-history'), $('thread-thinking'), $('thread-files')]) host.replaceChildren();
  renderThreadBar(previous);
  resize();
}

$('thread-close').onclick = $('thread-scrim').onclick = () => closeThread();
$('thread-locate').onclick = () => jumpToSeq(threadSeq);
$('open-active-thread').onclick = () => openThread(room?.activeRound?.threadSeq);

function followNotice(data) {
  if (data?.threadSeq) {
    openThread(data.threadSeq);
    const seq = data.sourceSeq ?? data.seq;
    if (Number.isSafeInteger(seq) && room?.messages[seq - 1]?.threadSeq === data.threadSeq) jumpToSeq(seq);
  } else {
    closeThread();
    mainScroll.toEnd();
  }
}

function tick() {
  for (const timer of all('.timer')) timer.textContent = duration(Date.now() - Number(timer.dataset.start));
}
setInterval(tick, 250);

function renderStreamPreview(previewEl, text) {
  if (!text) {
    previewEl.replaceChildren();
    return;
  }
  previewEl.innerHTML = markdown(text, t('copyCode'));
  const cursor = node('span', 'stream-cursor');
  const lastBlock = previewEl.lastElementChild;
  if (lastBlock && ['P', 'LI', 'BLOCKQUOTE'].includes(lastBlock.tagName)) lastBlock.append(cursor);
  else previewEl.append(cursor);
}

function updateStreamBubble(entry) {
  if (!entry?.turnId) return;
  liveStreams.set(entry.turnId, entry);
  if (entry.threadSeq && entry.threadSeq !== threadSeq) return;
  const host = entry.threadSeq ? $('thread-thinking') : $('thinking');
  const card = host.querySelector('.message.pending[data-turn-id="' + entry.turnId + '"]');
  if (!card) return;
  card.style.minHeight = '';
  const preview = card.querySelector('.stream-preview');
  if (preview) renderStreamPreview(preview, entry.text);
  const labelEl = card.querySelector('.turn-head p');
  if (labelEl) labelEl.textContent = t('streamingLabel');
  (entry.threadSeq ? threadScroll : mainScroll).schedule();
}

function clearStreamBubble(turnId) {
  liveStreams.delete(turnId);
  for (const host of [$('thinking'), $('thread-thinking')]) {
    const card = host.querySelector('.message.pending[data-turn-id="' + turnId + '"]');
    if (!card) continue;
    // Clear the draft immediately but preserve its footprint during the
    // stream-clear -> message -> round handoff in this frame.
    card.style.minHeight = card.getBoundingClientRect().height + 'px';
    card.querySelector('.stream-preview')?.replaceChildren();
    requestAnimationFrame(() => { card.style.minHeight = ''; });
    const label = card.querySelector('.turn-head p');
    if (label) label.textContent = label.dataset.idleLabel;
  }
}

function renderHuddleBar() {
  const bar = $('huddle-bar');
  const round = room?.activeRound;
  if (!round?.phases?.length) {
    bar.hidden = true;
    return;
  }
  bar.hidden = false;
  const curIdx = round.phaseIndex ?? 0;
  const stepNodes = [];
  round.phases.forEach((p, idx) => {
    if (idx > 0) stepNodes.push(node('span', 'huddle-sep', '──'));
    const done = idx < curIdx;
    const active = idx === curIdx;
    const cls = 'huddle-step' + (done ? ' done' : active ? ' active' : '');
    const mark = done ? '✓ ' : active ? '● ' : '○ ';
    const label = p.kind === 'propose' ? t('phasePropose') : p.kind === 'synthesize' ? t('phaseSynthesize') : t('phaseCritique');
    stepNodes.push(node('span', cls, mark + label));
  });
  $('huddle-steps').replaceChildren(...stepNodes);

  const curTurns = round.turns.filter(tr => (tr.phaseIndex ?? 0) === curIdx);
  const turnNodes = curTurns.map(tr => {
    const mark = tr.status === 'done' ? ' ✓' : tr.status === 'skipped' ? ' ✕' : tr.status === 'running' ? ' ●' : ' ○';
    const pill = node('span', 'huddle-turn-pill' + (tr.status === 'done' || tr.status === 'skipped' ? ' done' : ''), shortOf(tr.agent) + mark);
    pill.dataset.actor = tr.agent;
    return pill;
  });
  $('huddle-turns').replaceChildren(...turnNodes);

  const canConstrain = curIdx + 1 < round.phases.length && !round.skippedToSynthesis;
  const field = $('constraint-input');
  if (field.dataset.roundId !== round.id) {
    field.value = '';
    field.dataset.roundId = round.id;
  }
  const wrap = $('huddle-constraints-wrap');
  wrap.hidden = !canConstrain;
  if (canConstrain) {
    const next = round.phases[curIdx + 1].kind === 'critique' ? 'phaseCritique' : 'phaseSynthesize';
    $('constraint-add-btn').textContent = t('constraintAdd', t(next));
    const expectedRoundId = round.id;
    const chips = (round.pendingConstraints ?? []).map(c => {
      const chip = node('span', 'constraint-chip');
      chip.append(node('span', '', c.content));
      const rm = node('button', '', '×');
      rm.type = 'button';
      rm.onclick = () => action(async () => {
        await api(current() + '/constraints/' + c.id + '?roundId=' + encodeURIComponent(expectedRoundId), 'DELETE');
      });
      chip.append(rm);
      return chip;
    });
    $('huddle-constraints').replaceChildren(...chips);
  }
}

function queueAudience(q, draft) {
  const editing = draft !== undefined;
  const order = editing ? mentionEngine.mentions(draft, q.targets) : q.order;
  const pinned = editing ? q.pinToMain || hasMainSyncMarker(draft) : q.alsoToMain;
  const scope = q.threadSeq ? '#' + q.threadSeq + (pinned ? ' · ' + t('threadSync') : '') + ' · ' : '';
  const modeText = q.mode === 'huddle' && order?.length >= 2 ? t('huddleCost', order.length) : modeLabel(q.mode);
  return scope + (order?.length ? order.map(shortOf).join(' · ') + ' · ' + modeText : t('justRecord'));
}

function updateQueueSave() {
  const form = $('queue-strip').querySelector('.queue-edit-form');
  if (!form) return;
  const field = form.querySelector('textarea');
  const item = queueDrafts.get(roomId)?.item;
  form.querySelector('.primary').disabled = !item || !connected || busy || field.readOnly
    || (!field.value.trim() && !item.attachments?.length);
}

function queueEditor(edit) {
  const form = node('form', 'queue-edit-form');
  const field = document.createElement('textarea');
  field.rows = 2;
  field.value = edit.text;
  field.maxLength = 100000;
  field.setAttribute('aria-label', t('queueEdit'));
  const detail = node('div', 'queue-edit-detail');
  const audience = node('small', 'queue-edit-audience');
  detail.append(field, audience);
  const btns = node('div', 'queue-edit-btns');
  const save = node('button', 'primary', t('save'));
  save.type = 'submit';
  const cancel = node('button', '', t('cancel'));
  cancel.type = 'button';
  const close = () => {
    if (queueDrafts.get(edit.roomId) === edit) queueDrafts.delete(edit.roomId);
    if (roomId === edit.roomId) renderQueueStrip();
  };
  cancel.onclick = close;
  field.oninput = () => {
    edit.text = field.value;
    audience.textContent = queueAudience(edit.item, edit.text);
    updateQueueSave();
  };
  field.onkeydown = e => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
      return;
    }
    if (!field.readOnly) handleComposerKeydown(e, field, form, save, field.oninput);
  };
  form.onsubmit = event => {
    event.preventDefault();
    updateQueueSave();
    if (save.disabled) return;
    const content = field.value.trim();
    return action(async () => {
      await api('rooms/' + edit.roomId + '/queue/' + edit.item.id, 'PATCH', {
        content, expectedContent: edit.item.content
      });
      close();
      if (roomId === edit.roomId) notify(t('queueSaved'));
    });
  };
  btns.append(save, cancel);
  form.append(detail, btns);
  queueMicrotask(() => { if (field.isConnected) field.focus(); });
  return form;
}

function renderQueueStrip() {
  const strip = $('queue-strip');
  const items = room?.queuedMessages ?? [];
  const edit = room && queueDrafts.get(room.id);
  const currentItem = edit && items.find(q => q.id === edit.item.id);
  const stale = edit && (!currentItem || currentItem.content !== edit.item.content);
  strip.hidden = !items.length && !edit;
  // Leave the editor attached so focus, selection, undo and IME composition
  // survive SSE updates. Refresh every other row, including new arrivals.
  const retained = edit && strip.querySelector('.queue-item[data-id="' + edit.item.id + '"]');
  for (const child of [...strip.children]) if (child !== retained) child.remove();
  if (strip.hidden) return;
  strip.prepend(node('div', 'queue-title', '⏳ ' + t('queuedStripTitle') + ' (' + items.length + ')'));
  let before = retained || null;
  for (const q of edit && !currentItem ? [edit.item, ...items] : items) {
    if (edit?.item.id === q.id) {
      const row = retained || node('div', 'queue-item');
      if (!retained) {
        row.dataset.id = q.id;
        row.append(queueEditor(edit));
        strip.append(row);
      }
      const audience = row.querySelector('.queue-edit-audience');
      audience.textContent = stale ? t('queueStale') : queueAudience(q, edit.text);
      row.querySelector('textarea').setAttribute('aria-label', t('queueEdit'));
      row.querySelector('textarea').readOnly = Boolean(stale);
      row.querySelector('.primary').textContent = t('save');
      row.querySelector('button[type=button]').textContent = t('cancel');
      updateQueueSave();
      before = null;
      continue;
    }
    const row = node('div', 'queue-item');
    const txt = node('span', 'queue-item-text', q.content.replace(/\s+/g, ' ').trim() || '[Attachment]');
    const meta = node('span', 'queue-item-meta', queueAudience(q));
    meta.title = meta.textContent;
    const editBtn = node('button', 'queue-item-edit', '✏️');
    editBtn.type = 'button';
    editBtn.title = t('queueEdit');
    editBtn.hidden = Boolean(edit);
    editBtn.onclick = () => {
      queueDrafts.set(roomId, { roomId, item: q, text: q.content });
      renderQueueStrip();
    };
    const rm = node('button', 'queue-item-rm', '×');
    rm.type = 'button';
    rm.title = t('cancel');
    rm.onclick = () => action(() => api(current() + '/queue/' + q.id, 'DELETE'));
    row.append(txt, meta, editBtn, rm);
    strip.insertBefore(row, before);
  }
}

function thinking() {
  const round = room?.activeRound;
  const turns = round?.turns.filter(tr => ['pending', 'queued', 'running'].includes(tr.status)) ?? [];
  for (const id of expandedLogs) if (!turns.some(tr => tr.id === id)) expandedLogs.delete(id);
  for (const id of [...liveStreams.keys()]) if (!turns.some(tr => tr.id === id && tr.status === 'running')) liveStreams.delete(id);
  const cards = turns.map(turn => {
    const tags = [];
    if (turn.phaseKind === 'propose') tags.push(t('phasePropose'));
    else if (turn.synthesize) tags.push({ text: t('phaseSynthesizeTag'), cls: 'done-tag' });
    else if (turn.phaseKind === 'critique') tags.push(t('sequentialShort'));
    if (turn.relayedBy) tags.push('↳ ' + nameOf(turn.relayedBy));
    const { wrapper, body } = bubble(turn.agent, null, null, tags);
    wrapper.classList.add('pending');
    wrapper.dataset.turnId = turn.id;
    const head = node('div', 'turn-head');
    const waiting = turn.status === 'pending';
    const offline = turn.status === 'queued' && online[turn.agent] === false;
    if (!waiting) {
      const dots = node('span', 'dots');
      dots.append(node('i'), node('i'), node('i'));
      head.append(dots);
    }
    const st = statuses[turn.agent];
    const spec = agentMap.get(turn.agent);
    const streamEntry = liveStreams.get(turn.id);
    const live = st && st.state !== 'idle' && (!st.roomId || st.roomId === room?.id) ? st.text : '';
    const label = waiting ? t('waitingPrev')
      : offline ? t('waitingConnect', nameOf(turn.agent))
      : turn.status === 'queued' ? t('waitingClaim')
      : live || (spec?.canWrite && writeMode === 'write' ? t('writingSandbox') : t('thinkingReply'));
    const p = node('p', '', streamEntry ? t('streamingLabel') : label);
    p.dataset.idleLabel = label;
    head.append(p);
    const timer = node('span', 'timer');
    timer.dataset.start = Date.parse(turn.startedAt || round.startedAt);
    const skip = node('button', 'skip', t('skip'));
    skip.onclick = () => action(async () => {
      await api(current() + '/turns/' + turn.id + '/skip', 'POST', {});
    });
    head.append(timer, skip);
    body.append(head);
    const preview = node('div', 'stream-preview md');
    if (streamEntry) renderStreamPreview(preview, streamEntry.text);
    body.append(preview);
    if (offline) {
      const hint = spec?.deskHint || ('node bin/bridge.mjs ' + turn.agent + ' watch --loop --brief');
      body.append(node('span', 'hint', hint));
    }
    if (turn.status === 'running') renderTurnLogs(body, turn, st);
    return wrapper;
  });
  const previous = activeThread;
  activeThread = round?.threadSeq ?? null;
  const here = activeThread && activeThread === threadSeq;
  $('thinking').replaceChildren(...(activeThread ? [] : cards));
  $('thread-thinking').replaceChildren(...(here ? cards : []));
  if (previous && previous !== activeThread) renderThreadBar(previous);
  if (activeThread) renderThreadBar(activeThread);
  if (threadSeq) refreshThreadCount();
  $('open-active-thread').hidden = !activeThread;
  const relayInfo = round?.relaysUsed ? ' · ' + round.relaysUsed + '/' + round.maxRelays : '';
  const phaseInfo = round?.phases?.length ? ' · ' + ((round.phaseIndex ?? 0) + 1) + '/' + round.phases.length : '';
  $('progress').textContent = round ? (activeThread ? '#' + activeThread + ' · ' : '') + 'R' + round.number + phaseInfo + relayInfo + ' (' + turns.length + ')' : '';
  renderHuddleBar();
  renderQueueStrip();
  tick();
  controls();
  mainScroll.schedule();
  if (threadSeq) threadScroll.schedule();
}

function jumpToSeq(seq) {
  drawer(false);
  const root = room?.messages[seq - 1]?.threadSeq;
  if (root && root !== threadSeq) openThread(root);
  if (!root) closeThread();
  const host = root ? $('thread-history') : $('history');
  const el = host.querySelector('[data-seq="' + seq + '"]');
  if (!el) return;
  (root ? threadScroll : mainScroll).locate(el);
  el.classList.remove('jump-flash');
  void el.offsetWidth;
  el.classList.add('jump-flash');
  setTimeout(() => el.classList.remove('jump-flash'), 2200);
}

function followDecision(d) {
  if (d.threadSeq == null) mainScroll.toEnd();
  else if (d.threadSeq === threadSeq) threadScroll.toEnd();
}

function openDecisionModal(d) {
  const same = activeDecisionId === d.id && $('decision-modal').open;
  activeDecisionId = d.id;
  const isOpen = d.status === 'open';
  const prop = $('dm-proposer');
  prop.dataset.actor = d.proposer || '';
  prop.textContent = nameOf(d.proposer);
  $('dm-title').textContent = d.title;
  const metaNodes = [node('span', '', time(d.createdAt))];
  if (d.sourceSeq) {
    const jump = node('button', 'dec-jump', t('jumpOrigin', d.sourceSeq));
    jump.type = 'button';
    jump.onclick = () => { $('decision-modal').close(); jumpToSeq(d.sourceSeq); };
    metaNodes.push(jump);
  }
  $('dm-meta').replaceChildren(...metaNodes);
  $('dm-detail').textContent = d.detail || '';
  const resEl = $('dm-res');
  if (!isOpen && d.resolution) {
    resEl.hidden = false;
    resEl.textContent = d.resolution.label + (d.resolution.note ? ' (' + d.resolution.note + ')' : '');
  } else {
    resEl.hidden = true;
  }
  $('dm-controls').hidden = !isOpen;
  if (isOpen) {
    const noteInput = $('dm-note');
    noteInput.placeholder = t('dmNotePlaceholder');
    if (!same) {
      noteInput.value = '';
      $('dm-notify').checked = true;
    }
    $('dm-note-label').textContent = d.kind === 'relay_extend' ? t('dmNoteRelay') : t('dmNoteLabel');
    const showNotify = d.kind !== 'relay_extend' && agentMap.has(d.proposer);
    $('dm-notify-row').hidden = !showNotify;
    if (showNotify) $('dm-notify-label').textContent = t('dmNotify', nameOf(d.proposer));
    const isRelay = d.kind === 'relay_extend';
    const optButtons = (d.options ?? []).map(opt => {
      // Equal-weight styling in modal for all substantive decisions (only relay_extend uses primary/ghost hierarchy).
      const cls = isRelay
        ? (opt.style === 'primary' ? 'dec-opt primary' : opt.style === 'ghost' ? 'dec-opt ghost' : 'dec-opt')
        : 'dec-opt';
      const btn = node('button', cls, opt.label);
      btn.type = 'button';
      btn.onclick = () => action(async () => {
        await api(current() + '/decisions/' + d.id + '/resolve', 'POST', {
          optionId: opt.id, note: noteInput.value.trim(),
          notifyProposer: showNotify ? $('dm-notify').checked : true
        });
        $('decision-modal').close();
        followDecision(d);
      });
      return btn;
    });
    const rm = node('button', 'dec-withdraw', t('withdraw'));
    rm.type = 'button';
    rm.onclick = () => action(async () => {
      await api(current() + '/decisions/' + d.id + '/withdraw', 'POST', {});
      $('decision-modal').close();
    });
    optButtons.push(rm);
    $('dm-options').replaceChildren(...optButtons);
    noteInput.onkeydown = event => {
      if (d.kind === 'relay_extend') {
        if (event.key === 'Enter' && !event.isComposing) event.preventDefault();
        return;
      }
      if (event.key === 'Enter' && !event.isComposing && noteInput.value.trim()) {
        event.preventDefault();
        action(async () => {
          await api(current() + '/decisions/' + d.id + '/resolve', 'POST', {
            label: noteInput.value.trim(), note: '',
            notifyProposer: showNotify ? $('dm-notify').checked : true
          });
          $('decision-modal').close();
          followDecision(d);
        });
      }
    };
  }
  if (!$('decision-modal').open) $('decision-modal').showModal();
}
$('decision-modal').addEventListener('close', () => { activeDecisionId = null; });
$('decision-modal').onclick = event => { if (event.target === $('decision-modal')) $('decision-modal').close(); };

function renderSideDecisionCard(d, isOpen) {
  const card = node('div', isOpen ? 'side-dec' : 'side-dec closed');
  card.onclick = () => openDecisionModal(d);
  const top = node('div', 'side-dec-top');
  const prop = node('span', 'dec-proposer', shortOf(d.proposer));
  prop.dataset.actor = d.proposer || '';
  top.append(prop);
  if (d.sourceSeq) top.append(node('small', '', '#' + d.sourceSeq));
  if (isOpen) {
    const rm = node('button', 'side-dec-rm', '×');
    rm.type = 'button';
    rm.onclick = event => {
      event.stopPropagation();
      action(async () => { await api(current() + '/decisions/' + d.id + '/withdraw', 'POST', {}); });
    };
    top.append(rm);
  }
  card.append(top, node('div', 'side-dec-title', d.title));
  if (isOpen) {
    const acts = node('div', 'side-dec-acts');
    const isRelay = d.kind === 'relay_extend';
    const opts = isRelay ? (d.options ?? []).slice(0, 2) : (d.options ?? []);
    for (const opt of opts) {
      // Equal-weight styling for all substantive decision choices (only relay_extend uses primary/ghost hierarchy).
      const cls = isRelay
        ? (opt.style === 'primary' ? 'dec-opt primary' : opt.style === 'ghost' ? 'dec-opt ghost' : 'dec-opt')
        : 'dec-opt';
      const btn = node('button', cls, opt.label);
      btn.type = 'button';
      btn.onclick = event => {
        event.stopPropagation();
        action(async () => {
          await api(current() + '/decisions/' + d.id + '/resolve', 'POST', { optionId: opt.id, note: '', notifyProposer: true });
          followDecision(d);
        });
      };
      acts.append(btn);
    }
    const more = node('button', 'side-dec-more', t('details'));
    more.type = 'button';
    more.onclick = event => { event.stopPropagation(); openDecisionModal(d); };
    acts.append(more);
    card.append(acts);
  } else if (d.resolution) {
    card.append(node('small', '', d.resolution.label));
  }
  return card;
}

function renderDecisions() {
  const allDecs = room?.decisions ?? [];
  const open = allDecs.filter(d => d.status === 'open');
  const closed = allDecs.filter(d => d.status !== 'open').slice(-8).reverse();
  const otherRooms = rooms.filter(r => r.id !== roomId && r.openDecisionCount > 0);
  const panel = $('side-decisions');
  const hasVisible = open.length > 0 || otherRooms.length > 0 || (decShowHistory && closed.length > 0);
  panel.classList.toggle('empty', !hasVisible);
  $('dec-count').textContent = String(open.length);
  $('dec-history-btn').hidden = !closed.length;
  $('dec-history-btn').textContent = decShowHistory ? t('backToOpen') : t('handled') + ' ' + closed.length;
  const items = [];
  if (decShowHistory) {
    for (const d of closed) items.push(renderSideDecisionCard(d, false));
  } else {
    for (const d of open) items.push(renderSideDecisionCard(d, true));
    for (const r of otherRooms) {
      const jump = node('button', 'side-dec-other', t('otherRoomDecisions', r.title, r.openDecisionCount));
      jump.type = 'button';
      jump.onclick = () => { drawer(false); openRoom(r.id); };
      items.push(jump);
    }
    if (!items.length) items.push(node('p', 'side-dec-empty', t('noDecisions')));
  }
  $('dec-list').replaceChildren(...items);
  if (activeDecisionId) {
    const updated = allDecs.find(d => d.id === activeDecisionId);
    if (updated && $('decision-modal').open) openDecisionModal(updated);
  }
}
$('dec-history-btn').onclick = () => { decShowHistory = !decShowHistory; renderDecisions(); };

function snapshot(data, first) {
  room = data;
  effort = data.effort ?? 'high';
  maxRelays = data.maxRelays ?? 3;
  writeMode = data.writeMode ?? 'readonly';
  presence(data);
  showTitle(data.title);
  renderHeaderBanners();
  lastRound = null;
  $('history').replaceChildren();
  $('empty').hidden = !!data.messages.length;
  threads.clear();
  for (const m of data.messages) {
    if (m.threadSeq) indexThread(m);
    else appendMessage(m, false);
  }
  for (const seq of threads.keys()) renderThreadBar(seq);
  if (threadSeq) renderThread();
  renderDecisions();
  thinking();
  if (first) mainScroll.toEnd();
}

function renderPending(draft = null) {
  const box = draft ? $('thread-files') : $('pending-files');
  const files = draft ? draft.files : pendingFiles;
  box.hidden = !files.length;
  const chips = files.map((item, idx) => {
    const chip = node('div', 'pending-chip');
    if (item.kind === 'image') {
      const img = document.createElement('img');
      img.src = item.url;
      img.alt = item.name;
      img.onclick = () => openLightbox(item.url, item.name, item.url + '?download=1');
      chip.append(img);
    }
    const meta = node('div', 'chip-meta');
    meta.append(node('strong', '', item.name));
    meta.append(node('small', '', formatBytes(item.size)));
    const rm = node('button', 'chip-rm', '×');
    rm.type = 'button';
    rm.onclick = () => { files.splice(idx, 1); renderPending(draft); controls(); };
    chip.append(meta, rm);
    return chip;
  });
  box.replaceChildren(...chips);
}

async function ensureRoomForMedia(fallbackName) {
  if (roomId) return roomId;
  const title = [...(input.value.trim().split('\n')[0] || fallbackName || t('newRoom'))].slice(0, 26).join('');
  const created = await api('rooms', 'POST', { title, effort, maxRelays, writeMode });
  openRoom(created.id, created, true);
  return created.id;
}

async function uploadFiles(fileList, draft = null) {
  const targetFiles = draft ? draft.files : pendingFiles;
  if (busy || (draft ? draft.uploading : uploading)) return;
  const files = [...fileList].filter(Boolean);
  if (!files.length || targetFiles.length + files.length > 10) return;
  if (draft) draft.uploading += files.length;
  else uploading += files.length;
  controls();
  try {
    const targetRoom = await ensureRoomForMedia(files[0].name);
    for (const file of files) {
      const mime = file.type || (file.name.endsWith('.mov') ? 'video/quicktime'
        : file.name.endsWith('.mp4') ? 'video/mp4'
        : file.name.endsWith('.m4a') ? 'audio/mp4'
        : file.name.endsWith('.mp3') ? 'audio/mpeg'
        : file.name.endsWith('.wav') ? 'audio/wav'
        : file.name.endsWith('.png') ? 'image/png'
        : /\.(jpe?g)$/i.test(file.name) ? 'image/jpeg' : '');
      const response = await fetch('/api/rooms/' + targetRoom + '/attachments', {
        method: 'POST',
        headers: { 'Content-Type': mime || 'application/octet-stream', 'X-File-Name': encodeURIComponent(file.name || 'file') },
        body: file
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || 'Upload failed');
      targetFiles.push(payload);
      if (draft ? threadDraft === draft : pendingFiles === targetFiles) renderPending(draft);
    }
  } catch (error) { notify(error.message); }
  finally {
    if (draft) draft.uploading -= files.length;
    else uploading -= files.length;
    controls();
  }
}

$('attach-btn').onclick = () => $('file-input').click();
$('file-input').onchange = e => { if (e.target.files?.length) void uploadFiles(e.target.files); e.target.value = ''; };
$('thread-attach').onclick = () => $('thread-file-input').click();
$('thread-file-input').onchange = e => { if (threadDraft && e.target.files?.length) void uploadFiles(e.target.files, threadDraft); e.target.value = ''; };
for (const field of [input, threadInput]) field.addEventListener('paste', event => {
  const files = [...(event.clipboardData?.items ?? [])].filter(it => it.kind === 'file').map(it => it.getAsFile()).filter(Boolean);
  if (!files.length) return;
  event.preventDefault();
  void uploadFiles(files, field === threadInput ? threadDraft : null);
});

let dragDepth = 0;
window.addEventListener('dragenter', e => { if (e.dataTransfer?.types?.includes('Files')) { dragDepth++; $('drop-zone').hidden = false; } });
window.addEventListener('dragover', e => { if (e.dataTransfer?.types?.includes('Files')) e.preventDefault(); });
window.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) $('drop-zone').hidden = true; });
window.addEventListener('drop', e => {
  e.preventDefault();
  dragDepth = 0;
  $('drop-zone').hidden = true;
  if (e.dataTransfer?.files?.length) void uploadFiles(e.dataTransfer.files, $('thread-panel').contains(e.target) ? threadDraft : null);
});

async function toggleRecording() {
  if (recorder && recorder.state === 'recording') { recorder.stop(); return; }
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') return;
  try {
    const mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const prefer = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg'].find(type => MediaRecorder.isTypeSupported?.(type));
    const rec = new MediaRecorder(mediaStream, prefer ? { mimeType: prefer } : undefined);
    recorder = rec;
    recordChunks = [];
    recordStart = Date.now();
    $('record-btn').classList.add('recording');
    $('record-timer').hidden = false;
    recordTick = setInterval(() => { $('record-timer').textContent = formatDur((Date.now() - recordStart) / 1000); }, 300);
    rec.ondataavailable = e => { if (e.data?.size) recordChunks.push(e.data); };
    rec.onstop = () => {
      clearInterval(recordTick);
      $('record-btn').classList.remove('recording');
      $('record-timer').hidden = true;
      for (const tr of mediaStream.getTracks()) tr.stop();
      const mime = (rec.mimeType || prefer || 'audio/webm').split(';')[0];
      const ext = mime.includes('mp4') ? 'm4a' : mime.includes('ogg') ? 'ogg' : 'webm';
      const blob = new Blob(recordChunks, { type: mime });
      recorder = null;
      controls();
      if (blob.size > 0) void uploadFiles([new File([blob], 'voice_' + Date.now() + '.' + ext, { type: mime })]);
    };
    rec.start();
    controls();
  } catch { /* denied */ }
}
$('record-btn').onclick = () => void toggleRecording();

function clearRoomView() {
  stream?.close();
  stream = null;
  roomId = null;
  room = null;
  mainMode = modeChoice();
  lastRound = null;
  quoteSeq = null;
  liveStreams.clear();
  closeThread();
  threads.clear();
  $('history').replaceChildren();
  $('thinking').replaceChildren();
  mainScroll.toEnd();
  $('huddle-bar').hidden = true;
  $('queue-strip').hidden = true;
  $('empty').hidden = false;
  renderQuoteBar(false);
  showTitle(t('newRoom'));
  renderHeaderBanners();
  renderDecisions();
  listRooms();
  controls();
}

function openRoom(id, initial, keepDraft = false, destination = null) {
  closePop();
  closeMentionMenu();
  closeThread();
  threads.clear();
  liveStreams.clear();
  if (!keepDraft) {
    drafts.set(roomId, { text: input.value, mode: mainMode, selected, files: pendingFiles, quoteSeq });
    const draft = drafts.get(id);
    input.value = draft?.text ?? '';
    selected = draft?.selected ?? [];
    mainMode = draft?.mode ?? modeChoice();
    pendingFiles = draft?.files ?? [];
    quoteSeq = draft?.quoteSeq ?? null;
    renderPending();
    renderQuoteBar(false);
  }
  stream?.close();
  roomId = id;
  room = null;
  lastRound = null;
  listRooms();
  showTitle(rooms.find(r => r.id === id)?.title ?? t('newRoom'));
  $('history').replaceChildren();
  $('empty').hidden = true;
  status(false, t('connecting'));
  thinking();
  resize();
  if (initial) {
    if (Array.isArray(initial.streams)) {
      liveStreams.clear();
      for (const s of initial.streams) liveStreams.set(s.turnId, s);
    }
    snapshot(initial, true);
  }
  const source = stream = new EventSource('/api/' + current() + '/events');
  const on = (name, fn) => source.addEventListener(name, event => {
    if (source === stream) fn(JSON.parse(event.data));
  });
  source.onerror = () => {
    if (source !== stream) return;
    status(false, t('reconnecting'));
    thinking();
  };
  on('snapshot', data => {
    status(true);
    if (Array.isArray(data.streams)) {
      liveStreams.clear();
      for (const s of data.streams) liveStreams.set(s.turnId, s);
    }
    snapshot(data, !room);
    renderQuoteBar(false);
    if (destination) { followNotice(destination); destination = null; }
    refreshList().catch(() => {});
  });
  on('config', nextCfg => applyConfig(nextCfg));
  on('stream', entry => updateStreamBubble(entry));
  on('stream-clear', data => { if (data?.turnId) clearStreamBubble(data.turnId); });
  on('deleted', () => {
    queueDrafts.delete(id);
    notify(t('roomDeletedElsewhere'));
    refreshList().then(() => {
      const next = rooms.find(r => !r.archived) ?? rooms[0];
      if (next) openRoom(next.id);
      else clearRoomView();
    }).catch(() => clearRoomView());
  });
  on('message', message => {
    if (!room || message.seq <= room.lastSeq) return;
    const inThread = message.threadSeq != null;
    const turnId = message.meta?.turnId;
    if (turnId) liveStreams.delete(turnId);
    // Capture any clamp caused by stream-clear before the new row grows the
    // scroll range. Its scroll event may still be queued by the browser.
    mainScroll.capture();
    if (inThread && threadSeq === message.threadSeq) threadScroll.capture();
    room.messages.push(message);
    room.lastSeq = message.seq;
    mainScroll.schedule();
    if (inThread) {
      indexThread(message);
      renderThreadBar(message.threadSeq);
      if (threadSeq !== message.threadSeq) return;
      refreshThreadCount();
      threadScroll.schedule();
    } else {
      $('empty').hidden = true;
    }
    appendMessage(message, inThread);
    if (turnId) {
      const host = inThread ? $('thread-thinking') : $('thinking');
      host.querySelector('.pending[data-turn-id="' + turnId + '"]')?.remove();
    }
  });
  on('round', update => {
    Object.assign(room, update);
    showTitle(update.title);
    effort = update.effort ?? effort;
    if (update.maxRelays !== undefined) maxRelays = update.maxRelays;
    if (update.writeMode !== undefined) writeMode = update.writeMode;
    renderHeaderBanners();
    thinking();
    refreshList().catch(() => {});
  });
  on('presence', data => {
    presence(data);
    thinking();
  });
  on('reaction', data => {
    if (!room) return;
    room.reactions = room.reactions ?? {};
    if (Object.keys(data.reactions ?? {}).length) room.reactions[String(data.seq)] = data.reactions;
    else delete room.reactions[String(data.seq)];
    renderMessageMeta(data.seq);
  });
  on('pings', data => {
    if (!room) return;
    const affected = new Set([...(room.pings ?? []), ...(data.pings ?? [])].map(p => p.targetSeq));
    room.pings = data.pings ?? [];
    for (const seq of affected) renderMessageMeta(seq);
  });
  on('decisions', data => {
    if (!room) return;
    const prevOpen = (room.decisions ?? []).filter(d => d.status === 'open').length;
    room.decisions = data.decisions ?? [];
    if (room.decisions.filter(d => d.status === 'open').length > prevOpen) decShowHistory = false;
    renderDecisions();
    refreshList().catch(() => {});
  });
  on('mention', data => onOwnerMention(data));
}

function controls() {
  const active = !!room?.activeRound;
  const archived = !!room?.archived;
  const disabled = !connected || busy;
  $('member-profiles').disabled = !cfg || busy;
  $('profile-save').disabled = disabled;
  $('profile-cancel').disabled = busy;
  updateQueueSave();
  threadControls(disabled || archived);
  const canRepeat = room?.lastSeq && !active && !archived;
  const canCritique = Boolean(canRepeat && mentionEngine.mainCritique(room.messages));
  const activePhase = room?.activeRound?.phases?.[room.activeRound.phaseIndex ?? 0] ?? null;
  const canSynth = Boolean(active && !room.activeRound?.skippedToSynthesis && activePhase?.kind !== 'synthesize');
  const hasContent = !!input.value.trim() || pendingFiles.length > 0;
  const recording = recorder?.state === 'recording';
  input.disabled = archived;
  $('send').disabled = disabled || archived || uploading > 0 || recording || !hasContent;
  $('attach-btn').disabled = disabled || archived || uploading > 0;
  $('record-btn').disabled = disabled || archived || uploading > 0;
  $('rename').disabled = disabled || !roomId;
  $('create').disabled = disabled;
  $('stop').hidden = !active;
  $('synthesize-early').hidden = !canSynth;
  $('synthesize-early').disabled = disabled || !canSynth;
  $('critique-next').hidden = !canCritique;
  $('critique-next').disabled = disabled || !canCritique;
  $('export').disabled = disabled || !room?.lastSeq;
  for (const id of ['sequential-next', 'parallel-next']) {
    $(id).hidden = !canRepeat;
    $(id).disabled = disabled;
  }
  $('stop').disabled = $('save').disabled = disabled;
  $('active-send-mode').hidden = !active || archived;
  $('mode').hidden = active && activeSendMode === 'interject';
  $('send-label').textContent = active
    ? (activeSendMode === 'queue' ? t('queueBtn') : t('interjectBtn'))
    : t('send');
  for (const button of all('[data-send-mode]')) {
    button.setAttribute('aria-pressed', String(activeSendMode === button.dataset.sendMode));
  }
  for (const button of all('.skip, .dec-opt, .dec-withdraw, .side-dec-rm, .queue-item-rm, .queue-item-edit')) button.disabled = disabled;
  for (const button of all('[data-effort]')) {
    button.setAttribute('aria-pressed', String(effort === button.dataset.effort));
    button.disabled = disabled || active;
  }
  for (const button of all('[data-write-mode]')) {
    button.setAttribute('aria-pressed', String(writeMode === button.dataset.writeMode));
    button.disabled = disabled || active;
  }
  for (const button of all('[data-relays]')) {
    button.setAttribute('aria-pressed', String(maxRelays === Number(button.dataset.relays)));
    button.disabled = disabled || active;
  }
  const mode = mainMode.value;
  for (const button of all('[data-mode]')) button.setAttribute('aria-pressed', String(mode === button.dataset.mode));
  const targets = mentionEngine.mentions(input.value, selected);
  const totalAgents = mentionEngine.agents.length;
  for (const button of all('[data-target]')) {
    const id = button.dataset.target;
    button.setAttribute('aria-pressed', String(id === 'all' ? totalAgents > 0 && targets.length === totalAgents : targets.includes(id)));
  }
  const aud = $('audience');
  if (aud) {
    if (active) {
      if (activeSendMode === 'queue') {
        aud.textContent = mode === 'huddle' && targets.length >= 2
          ? t('sendModeQueue') + ' · ' + t('huddleCost', targets.length)
          : t('queueHint', targets.map(shortOf).join(' / '));
      } else {
        aud.textContent = !targets.length ? t('interjectRecord') : t('interjectNotify', targets.map(shortOf).join(' / '));
      }
    } else if (!targets.length) {
      aud.textContent = t('justRecord');
    } else if (mode === 'huddle') {
      aud.textContent = targets.length >= 2 ? t('huddleCost', targets.length) : t('huddleSingle');
    } else if (mode === 'sequential') {
      aud.textContent = targets.map(nameOf).join(' → ');
    } else {
      aud.textContent = t('mentionCount', targets.length);
    }
  }
}

// @ mention autocomplete (dynamic N-agent)
let mentionState = null;
function matchMentionCandidates(query) {
  const candidates = mentionEngine.candidates(t('allMembers', mentionEngine.agents.length), t('allDesc'));
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return candidates;
  const scored = [];
  for (const item of candidates) {
    let score = 0;
    if (item.handle === q || item.keys.includes(q)) score = 3;
    else if (item.handle.startsWith(q) || item.label.toLowerCase().startsWith(q) || item.keys.some(k => k.startsWith(q))) score = 2;
    else if ((q.length > 1 || /[^\x00-\x7f]/.test(q)) && (item.label.toLowerCase().includes(q) || item.keys.some(k => k.includes(q)))) score = 1;
    if (score > 0) scored.push({ item, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.map(s => s.item);
}

function findMentionQuery(field) {
  const text = field.value ?? '';
  const caret = typeof field.selectionStart === 'number' ? field.selectionStart : text.length;
  if (typeof field.selectionEnd === 'number' && field.selectionEnd !== caret) return null;
  const before = text.slice(0, caret);
  const match = before.match(/(^|[\s([{\u3000\uFF08\u3010，。！？、；：])([@＠]([^\s@＠]{0,20}))$/);
  if (!match) return null;
  return { start: caret - match[2].length, end: caret, query: match[3] };
}

function closeMentionMenu() {
  mentionState = null;
  const menu = $('mention-menu');
  if (menu) { menu.hidden = true; menu.replaceChildren(); }
}

function positionMentionMenu(field) {
  const menu = $('mention-menu');
  const rect = field.getBoundingClientRect?.();
  if (!rect) return;
  const mw = menu.offsetWidth || 260;
  const mh = menu.offsetHeight || 168;
  const left = Math.max(10, Math.min(rect.left, (window.innerWidth || 1280) - mw - 10));
  let top = rect.top - mh - 8;
  if (top < 10) top = rect.bottom + 6;
  menu.style.left = left + 'px';
  menu.style.top = top + 'px';
}

function renderMentionMenu() {
  const menu = $('mention-menu');
  if (!mentionState?.items.length) return closeMentionMenu();
  const nodes = mentionState.items.map((item, idx) => {
    const active = idx === mentionState.index;
    const btn = node('button', 'mention-item' + (active ? ' active' : ''));
    if (item.id !== 'all') btn.dataset.actor = item.id;
    btn.type = 'button';
    btn.append(
      node('span', 'mention-dot'),
      node('span', 'mention-handle', '@' + item.handle),
      node('span', 'mention-name', item.label),
      node('span', 'mention-desc', item.desc)
    );
    btn.onmousedown = event => { event.preventDefault(); applyMention(item); };
    btn.onclick = () => applyMention(item);
    return btn;
  });
  const hint = node('div', 'mention-hint');
  hint.append(node('span', '', t('mentionHintLeft')), node('span', '', t('mentionHintRight')));
  nodes.push(hint);
  menu.replaceChildren(...nodes);
  menu.hidden = false;
  positionMentionMenu(mentionState.field);
}

function updateMentionMenu(field, onChange) {
  const found = findMentionQuery(field);
  if (!found) { if (mentionState?.field === field) closeMentionMenu(); return; }
  const items = matchMentionCandidates(found.query);
  if (!items.length) return closeMentionMenu();
  const prevId = mentionState?.field === field ? mentionState.items[mentionState.index]?.id : null;
  const keptIdx = prevId ? items.findIndex(x => x.id === prevId) : -1;
  mentionState = { field, onChange, start: found.start, end: found.end, items, index: keptIdx >= 0 ? keptIdx : 0 };
  renderMentionMenu();
}

function applyMention(item) {
  if (!mentionState || !item) return;
  const { field, start, end, onChange } = mentionState;
  const text = field.value ?? '';
  const after = text.slice(end);
  const insert = '@' + item.handle + (after.startsWith(' ') ? '' : ' ');
  field.setRangeText(insert, start, end, 'end');
  closeMentionMenu();
  onChange();
  field.focus();
}

function handleComposerKeydown(event, field, form, sendBtn, onChange) {
  if (event.isComposing || event.keyCode === 229) return;
  if (mentionState?.field === field) {
    if (event.key === 'ArrowDown') { event.preventDefault(); mentionState.index = (mentionState.index + 1) % mentionState.items.length; renderMentionMenu(); return; }
    if (event.key === 'ArrowUp') { event.preventDefault(); mentionState.index = (mentionState.index - 1 + mentionState.items.length) % mentionState.items.length; renderMentionMenu(); return; }
    if (event.key === 'Escape') { event.preventDefault(); closeMentionMenu(); return; }
    if (event.key === 'Tab' || (event.key === 'Enter' && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey)) {
      event.preventDefault();
      applyMention(mentionState.items[mentionState.index]);
      return;
    }
  }
  if (event.key !== 'Enter') return;
  if (event.metaKey || event.ctrlKey) {
    event.preventDefault();
    field.setRangeText('\n', field.selectionStart, field.selectionEnd, 'end');
    closeMentionMenu();
    onChange();
    return;
  }
  if (event.shiftKey || event.altKey) return;
  event.preventDefault();
  if (!event.repeat && !sendBtn.disabled) form.requestSubmit();
}

function bindMentionField(field, onChange) {
  field.addEventListener('click', () => updateMentionMenu(field, onChange));
  field.addEventListener('keyup', e => { if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) updateMentionMenu(field, onChange); });
  field.addEventListener('blur', () => setTimeout(() => { if (mentionState?.field === field) closeMentionMenu(); }, 120));
}
window.addEventListener('resize', closeMentionMenu);

function resize() {
  input.style.height = 'auto';
  input.style.height = input.scrollHeight + 'px';
  controls();
  mainScroll.schedule();
}
input.oninput = () => { resize(); updateMentionMenu(input, resize); };
input.onkeydown = e => handleComposerKeydown(e, input, $('composer'), $('send'), resize);
bindMentionField(input, resize);

// Keep each selection separate so a delayed acknowledgement can consume only
// the Huddle it sent, never a new choice for the next message.
function modeChoice(value = 'parallel', previous) {
  return { value, regular: value === 'huddle' ? previous.regular : value };
}
for (const button of all('[data-mode]')) button.onclick = () => {
  mainMode = modeChoice(button.dataset.mode, mainMode);
  controls();
};
for (const button of all('[data-send-mode]')) button.onclick = () => { activeSendMode = button.dataset.sendMode; controls(); };

$('constraint-form').onsubmit = event => {
  event.preventDefault();
  const field = $('constraint-input');
  const content = field.value.trim();
  const round = room?.activeRound;
  if (!content || !roomId || !round) return;
  return action(async () => {
    await api(current() + '/constraints', 'POST', {
      content,
      roundId: round.id,
      phaseIndex: round.phaseIndex ?? 0
    });
    if (room?.activeRound?.id === round.id && field.value.trim() === content) field.value = '';
    notify(t('constraintAdded'));
  });
};

function toggleTarget(id, text, currentSel) {
  const typed = mentionEngine.mentions(text);
  const total = mentionEngine.agents.length;
  if (id === 'all') {
    return mentionEngine.mentions(text, currentSel).length === total ? [] : [...mentionEngine.agents];
  }
  if (typed.includes(id)) return currentSel.filter(x => x !== id);
  return currentSel.includes(id) ? currentSel.filter(x => x !== id) : [...currentSel, id];
}

function threadControls(disabled) {
  if (!threadDraft) return;
  const { files, targets, uploading: up, sendMode = 'queue' } = threadDraft;
  const tMode = threadDraft.mode.value;
  const order = mentionEngine.mentions(threadInput.value, targets);
  const round = room?.activeRound;
  const here = round?.threadSeq === threadSeq;
  for (const button of all('[data-thread-target]')) {
    const id = button.dataset.threadTarget;
    button.setAttribute('aria-pressed', String(id === 'all' ? mentionEngine.agents.length > 0 && order.length === mentionEngine.agents.length : order.includes(id)));
  }
  for (const button of all('[data-thread-mode]')) button.setAttribute('aria-pressed', String(button.dataset.threadMode === tMode));
  for (const button of all('[data-thread-send-mode]')) button.setAttribute('aria-pressed', String(button.dataset.threadSendMode === sendMode));
  $('thread-send-mode').hidden = !round;
  $('thread-mode-seg').hidden = Boolean(round && sendMode === 'interject');
  $('thread-send-label').textContent = round
    ? (sendMode === 'queue' ? t('queueBtn') : t('interjectBtn'))
    : t('send');
  for (const button of [$('thread-sequential-next'), $('thread-parallel-next')]) {
    button.hidden = !!round;
    button.disabled = disabled || !!round;
  }
  $('thread-stop').hidden = !here;
  $('thread-stop').disabled = disabled || !here;
  $('thread-audience').textContent = up ? t('uploading')
    : round
      ? (sendMode === 'queue'
        ? (tMode === 'huddle' && order.length >= 2
          ? t('sendModeQueue') + ' · ' + t('huddleCost', order.length)
          : t('queueHint', order.map(shortOf).join(' / ')))
        : (!order.length ? t('interjectRecord') : t('interjectNotify', order.map(shortOf).join(' / '))))
    : !order.length ? t('justRecord')
    : tMode === 'huddle' ? (order.length >= 2 ? t('huddleCost', order.length) : t('huddleSingle'))
    : tMode === 'sequential' ? order.map(shortOf).join(' → ') : t('mentionCount', order.length);
  $('thread-attach').disabled = disabled || up > 0;
  $('thread-send').disabled = disabled || up > 0 || (!threadInput.value.trim() && !files.length);
}

const onThreadFieldChange = () => { if (threadDraft) threadDraft.text = threadInput.value; threadControls(!connected || busy || !!room?.archived); };
threadInput.oninput = () => { onThreadFieldChange(); updateMentionMenu(threadInput, onThreadFieldChange); };
$('thread-sync').onchange = () => { if (threadDraft) threadDraft.sync = $('thread-sync').checked; };
threadInput.onkeydown = e => handleComposerKeydown(e, threadInput, $('thread-composer'), $('thread-send'), onThreadFieldChange);
bindMentionField(threadInput, onThreadFieldChange);
for (const button of all('[data-thread-mode]')) button.onclick = () => {
  if (!threadDraft) return;
  threadDraft.mode = modeChoice(button.dataset.threadMode, threadDraft.mode);
  threadControls(!connected || busy);
};
for (const b of all('[data-thread-send-mode]')) b.onclick = () => { if (threadDraft) { threadDraft.sendMode = b.dataset.threadSendMode; threadControls(!connected || busy); } };

$('thread-composer').onsubmit = event => {
  event.preventDefault();
  if (!threadDraft || $('thread-send').disabled) return;
  const draft = threadDraft;
  const choice = draft.mode;
  const active = !!room?.activeRound;
  const queueing = active && (draft.sendMode ?? 'queue') === 'queue';
  const payload = {
    threadSeq, content: draft.text, targets: draft.targets, mode: active && !queueing ? choice.regular : choice.value,
    attachmentIds: draft.files.map(f => f.id), alsoToMain: draft.sync,
    ...(draft.quoteSeq != null ? { quoteSeq: draft.quoteSeq } : {}),
    ...(active ? (queueing ? { queue: true } : { interject: true }) : {})
  };
  return action(async () => {
    const res = await api(current() + '/messages', 'POST', payload);
    choice.value = choice.regular;
    closeMentionMenu();
    draft.text = ''; draft.targets = []; draft.sync = false; draft.files = []; draft.quoteSeq = null;
    if (draft === threadDraft) {
      threadInput.value = ''; $('thread-sync').checked = false;
      renderPending(draft); renderQuoteBar(true); threadInput.focus();
      if (!res?.queued) threadScroll.toEnd();
    }
    if (res?.queued) notify(t('queuedOk'));
  });
};

for (const value of ['parallel', 'sequential']) {
  $('thread-' + value + '-next').onclick = () => action(async () => {
    await api(current() + '/next-round', 'POST', { mode: value, threadSeq });
    threadScroll.toEnd();
  });
  $(value + '-next').onclick = () => action(async () => {
    await api(current() + '/next-round', 'POST', { mode: value });
    mainScroll.toEnd();
  });
}
$('critique-next').onclick = () => action(async () => {
  const review = mentionEngine.mainCritique(room?.messages);
  if (!review) return;
  await api(current() + '/next-round', 'POST', {
    mode: 'sequential', phaseKind: 'critique', synthesizeLast: true, sourceRoundId: review.roundId, targets: review.targets
  });
  mainScroll.toEnd();
});
$('synthesize-early').onclick = () => action(async () => {
  const round = room?.activeRound;
  if (!round?.id) return;
  await api(current() + '/synthesize', 'POST', {
    roundId: round.id,
    ...(round.phases?.length ? { phaseIndex: round.phaseIndex ?? 0 } : {})
  });
  notify(t('synthStarted'));
});
$('thread-stop').onclick = () => $('stop').click();
$('stop').onclick = () => action(async () => { await api(current() + '/stop', 'POST', { roundId: room.activeRound.id }); });

for (const button of all('[data-write-mode]')) button.onclick = () => action(async () => {
  const value = button.dataset.writeMode;
  if (writeMode === value) return;
  if (roomId) await api(current(), 'PATCH', { writeMode: value });
  writeMode = value;
  presence({ online, statuses });
});

for (const button of all('[data-relays]')) button.onclick = () => action(async () => {
  const value = Number(button.dataset.relays);
  if (roomId && maxRelays !== value) await api(current(), 'PATCH', { maxRelays: value });
  maxRelays = value;
});

$('composer').onsubmit = event => {
  event.preventDefault();
  if ($('send').disabled) return;
  const content = input.value;
  const files = pendingFiles;
  const choice = mainMode;
  const active = !!room?.activeRound;
  const queueing = active && activeSendMode === 'queue';
  const payload = {
    content, targets: selected, mode: active && !queueing ? choice.regular : choice.value,
    ...(quoteSeq != null ? { quoteSeq } : {}),
    ...(active ? (queueing ? { queue: true } : { interject: true }) : {}),
    ...(files.length ? { attachmentIds: files.map(f => f.id) } : {})
  };
  return action(async () => {
    if (!roomId) {
      const title = [...(content.trim().split('\n')[0] || files[0]?.name || t('newRoom'))].slice(0, 26).join('');
      const created = await api('rooms', 'POST', { title, effort, maxRelays, writeMode });
      openRoom(created.id, created, true);
    }
    const res = await api(current() + '/messages', 'POST', payload);
    choice.value = choice.regular;
    closeMentionMenu();
    input.value = ''; selected = []; pendingFiles = []; quoteSeq = null;
    renderPending(); renderQuoteBar(false);
    resize(); input.focus();
    if (!res?.queued) mainScroll.toEnd();
    if (res?.queued) notify(t('queuedOk'));
  });
};

// Create / Rename room
let editing = false;
function editTitle(rename, target = null) {
  drawer(false);
  editTargetRoom = rename ? (target ?? room) : null;
  editing = Boolean(rename && editTargetRoom?.id);
  $('editor-title').textContent = editing ? t('editTitle') : t('createTitle');
  $('title-input').value = editing ? editTargetRoom.title : '';
  $('save').textContent = editing ? t('save') : t('create');
  $('editor').showModal();
  $('title-input').select();
}
$('create').onclick = () => editTitle(false);
$('rename').onclick = () => editTitle(true, room);
$('title-form').onsubmit = event => {
  event.preventDefault();
  const title = $('title-input').value.trim();
  if (!title) return;
  action(async () => {
    if (editing && editTargetRoom?.id) {
      await api('rooms/' + editTargetRoom.id, 'PATCH', { title });
      await refreshList();
      if (editTargetRoom.id === roomId && room) {
        room.title = title;
        showTitle(title);
      }
    } else {
      const created = await api('rooms', 'POST', { title, effort, maxRelays });
      openRoom(created.id, created);
    }
    $('editor').close();
    input.focus();
  });
};

// Fork room (full or at #seq)
function openForkDialog(target, seq = null) {
  const src = target ?? room;
  if (!src) return;
  drawer(false);
  forkTargetRoom = src;
  forkTargetSeq = seq;
  const totalCount = src.lastSeq ?? src.messageCount ?? 0;
  const isPartial = seq != null && seq < totalCount;
  $('fork-dialog-desc').textContent = isPartial
    ? t('forkDialogDescPartial', seq)
    : t('forkDialogDescFull', totalCount);
  const suffix = isPartial ? ' · Fork #' + seq : ' · Fork';
  $('fork-title-input').value = [...src.title].slice(0, 100 - suffix.length).join('') + suffix;
  $('fork-dialog').showModal();
  $('fork-title-input').select();
}
$('fork-form').onsubmit = event => {
  event.preventDefault();
  const title = $('fork-title-input').value.trim();
  if (!title || !forkTargetRoom?.id) return;
  const sourceId = forkTargetRoom.id;
  action(async () => {
    const payload = { title, ...(forkTargetSeq != null ? { upToSeq: forkTargetSeq } : {}) };
    const forked = await api('rooms/' + sourceId + '/fork', 'POST', payload);
    $('fork-dialog').close();
    await refreshList();
    openRoom(forked.id, forked);
    notify(t('forkedOk'));
  });
};

// Archive / Unarchive room
async function toggleArchive(target) {
  const src = target ?? room;
  if (!src?.id) return;
  const nextArchived = !src.archived;
  await action(async () => {
    const updated = await api('rooms/' + src.id, 'PATCH', { archived: nextArchived });
    if (src.id === roomId && room) {
      room.archived = updated.archived;
      room.archivedAt = updated.archivedAt;
      renderHeaderBanners();
    }
    if (nextArchived) archivedExpanded = true;
    await refreshList();
    controls();
    notify(nextArchived ? t('archivedOk') : t('unarchivedOk'));
  });
}

// Delete room
function openDeleteDialog(target) {
  const src = target ?? room;
  if (!src?.id) return;
  drawer(false);
  deleteTargetRoom = src;
  const count = src.lastSeq ?? src.messageCount ?? 0;
  $('delete-dialog-desc').textContent = t('deleteDialogDesc', src.title, count);
  $('delete-dialog').showModal();
}
$('delete-confirm').onclick = () => action(async () => {
  if (!deleteTargetRoom?.id) return;
  const targetId = deleteTargetRoom.id;
  deleteTargetRoom = null;
  await api('rooms/' + targetId, 'DELETE');
  $('delete-dialog').close();
  await refreshList();
  if (targetId === roomId) {
    const next = rooms.find(r => !r.archived) ?? rooms[0];
    if (next) openRoom(next.id);
    else clearRoomView();
  }
  notify(t('deletedOk'));
});

for (const button of all('[data-dismiss]')) button.onclick = () => button.closest('dialog').close();
$('profile-dialog').onclick = event => { if (event.target === $('profile-dialog')) $('profile-dialog').close(); };

$('export').onclick = () => action(async () => {
  const data = await api(current() + '/export', 'POST', {});
  $('path').textContent = data.path;
  $('preview').value = data.preview;
  $('exported').showModal();
});
async function copy(text) {
  try { await navigator.clipboard.writeText(text); notify(t('copied')); }
  catch {}
}
$('copy-path').onclick = () => copy($('path').textContent);
$('history').onclick = threadTimeline.onclick = event => {
  const button = event.target.closest('.copy-code');
  if (button) copy(button.closest('.code-block').querySelector('code').textContent);
};

async function load() {
  try {
    const [nextCfg, health] = await Promise.all([api('config'), api('health'), refreshList()]);
    applyConfig(nextCfg);
    presence(health);
    const initialRoom = rooms.find(r => !r.archived) ?? rooms[0];
    if (initialRoom) openRoom(initialRoom.id);
    else status(true);
  } catch {
    status(false, t('retrying'));
    setTimeout(load, 3000);
  }
}
status(false);
load();
setInterval(() => {
  if (!connected || document.hidden) return;
  if (roomId) refreshList().catch(() => {});
  else api('health').then(data => { if (!roomId) presence(data); }).catch(() => {});
}, 12_000);
