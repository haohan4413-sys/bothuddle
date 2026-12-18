#!/usr/bin/env node
// Unified zero-dependency CLI for any bridge-mode AI agent:
//   node bin/bridge.mjs <agent> watch [--once | --loop] [--brief | --full]
//   node bin/bridge.mjs <agent> reply <roomId> <turnId> [--react <emoji> | --dismiss | --hold <dur> | --done] [--main] [--seq <n>]
//   node bin/bridge.mjs <agent> say <roomId> [--done [notifyActor]] [--notify <actor>] [--thread <seq>] [--main] [files...]
//   node bin/bridge.mjs <agent> dispatch <roomId> <target1[,target2]> [--parallel|--sequential|--huddle] [--queue] [--thread <seq> | --no-thread] [--main] [files...]
//   node bin/bridge.mjs <agent> stream <roomId> <turnId> [--append]
//   node bin/bridge.mjs <agent> react <roomId> <seq> <emoji> [--remove] [--keep-open]
//   node bin/bridge.mjs <agent> ping <roomId> <seq> <target> [note] [--thread <seq>]
//   node bin/bridge.mjs <agent> decide add <roomId> --title "..." [--detail "..."] [--options "A|B"] [--seq <n>] [--thread <n>]
//   node bin/bridge.mjs <agent> decide withdraw <roomId> <decisionId> [reason]
//   node bin/bridge.mjs <agent> status [idle|busy|dnd|away|log] [text]

import { readFile } from 'node:fs/promises';
import { basename, extname, resolve } from 'node:path';
import { once as waitFor } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { HOST, port } from '../src/config.mjs';
import { seqField } from '../src/validation.mjs';

const MEDIA_TYPES = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg'
};

function apiBase(env = process.env) {
  return 'http://' + HOST + ':' + port(env) + '/api';
}

async function readStdin(stdin = process.stdin) {
  stdin.setEncoding?.('utf8');
  let content = '';
  for await (const chunk of stdin) content += chunk;
  return content;
}

// Forward piped UTF-8 as the producer writes it. The first chunk replaces any
// prior preview unless --append was requested. Await each POST to keep order.
async function readBridgeText({ agent, roomId, turnId, stdin, request, env, append = false, previewOnly = false }) {
  const url = apiBase(env) + '/bridge/' + agent + '/stream';
  let preview = previewOnly || !stdin.isTTY;
  let content = '', length = 0;
  stdin.setEncoding?.('utf8');
  for await (const chunk of stdin) {
    if (!chunk.length) continue;
    content += chunk;
    if (content.length > 500_000) throw new Error('回复过长');
    if (!preview) continue;
    const payload = append ? { roomId, turnId, delta: chunk } : { roomId, turnId, text: chunk };
    const { response, data } = await postJson(url, payload, { request });
    if (!response.ok) {
      // A retry of an already committed reply must still reach the idempotent
      // reply endpoint. Older servers may also lack the preview endpoint.
      if (!previewOnly && [404, 409].includes(response.status)) {
        preview = false;
        continue;
      }
      throw new Error(data.error || '推送流式预览失败（HTTP ' + response.status + '）');
    }
    append = true;
    length = data.length;
  }
  return { content, length };
}

async function postJson(url, payload, { request = fetch, timeoutMs = 15_000 } = {}) {
  const response = await request(url, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await response.json().catch(() => ({}));
  return { response, data };
}

async function uploadAttachments(roomId, files, { request = fetch, env = process.env } = {}) {
  const ids = [];
  for (const file of files) {
    const type = MEDIA_TYPES[extname(file).toLowerCase()];
    if (!type) throw new Error('不支持上传该文件类型：' + basename(file));
    const response = await request(apiBase(env) + '/rooms/' + roomId + '/attachments', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(60_000),
      headers: { 'Content-Type': type, 'X-File-Name': encodeURIComponent(basename(file)) },
      body: await readFile(file)
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error('附件上传失败（HTTP ' + response.status + '）：' + (data.error || ''));
    ids.push(data.id);
  }
  return ids;
}

export async function watch({ agent, once = false, request = fetch, env = process.env } = {}) {
  const url = apiBase(env) + '/bridge/' + agent + '/wait?timeout=' + (once ? 0 : 25);
  while (true) {
    try {
      const response = await request(url, { redirect: 'error', signal: AbortSignal.timeout(35_000) });
      if (!response.ok) throw new Error('服务暂不可用');
      const result = await response.json();
      if (result.status === 'task') return result.task;
      if (once) return { status: 'idle' };
    } catch {
      if (once) throw new Error('无法连接本机群聊服务，请检查启动状态和端口');
      await delay(2000);
    }
  }
}

export function formatWatchOutput(task, { full = false, brief = false } = {}) {
  if (!task || task.status === 'idle' || full) return task;
  if (brief) {
    const targetMsg = task.messages?.find(m => m.seq === task.targetSeq) ?? task.messages?.at(-1);
    const from = task.pingFrom ?? task.relayedBy ?? targetMsg?.sender ?? 'owner';
    const preview = String(targetMsg?.content ?? '').replace(/\s+/g, ' ').trim().slice(0, 140);
    return {
      kind: task.kind,
      roomId: task.roomId,
      turnId: task.turnId,
      targetSeq: task.targetSeq,
      ...(task.threadSeq != null ? { threadSeq: task.threadSeq } : {}),
      from,
      ...(task.pingNote ? { pingNote: task.pingNote } : {}),
      ...(task.redelivered ? { redelivered: task.redelivered } : {}),
      ...(task.attachments?.length ? { attachments: task.attachments.length } : {}),
      preview
    };
  }
  const { messages: _m, unreadMessages: _u, ...slim } = task;
  return slim;
}

export function parseHoldDuration(raw) {
  if (raw === undefined || raw === null || raw === '' || raw === true) return 30 * 60_000;
  const s = String(raw).trim().toLowerCase();
  const match = s.match(/^(\d+)(s|m|h)?$/);
  if (!match) throw new Error('续租时长格式无效（支持如 30m / 1h / 180s）');
  const n = Number(match[1]);
  const unit = match[2] ?? 'm';
  const mult = unit === 'h' ? 3_600_000 : unit === 's' ? 1000 : 60_000;
  const ms = n * mult;
  if (!Number.isSafeInteger(ms) || ms < 1000 || ms > 7_200_000) {
    throw new Error('续租时长须在 1 秒到 120 分钟之间');
  }
  return ms;
}

export function parseReplyArgs(argv) {
  const pos = [];
  let react, seq, holdMs, dismiss = false, done = false, alsoToMain = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dismiss') dismiss = true;
    else if (arg === '--done') done = true;
    else if (arg === '--main' || arg === '--to-main') alsoToMain = true;
    else if (arg === '--hold') {
      const next = argv[i + 1];
      if (next && !next.startsWith('-') && /^\d+[smh]?$/i.test(next)) holdMs = parseHoldDuration(argv[++i]);
      else holdMs = parseHoldDuration(true);
    } else if (arg.startsWith('--hold=')) holdMs = parseHoldDuration(arg.slice(7));
    else if (arg === '--react' || arg === '-r') react = argv[++i];
    else if (arg.startsWith('--react=')) react = arg.slice(8);
    else if (arg === '--seq' || arg === '-s') seq = Number(argv[++i]);
    else if (arg.startsWith('--seq=')) seq = Number(arg.slice(6));
    else pos.push(arg);
  }
  if (holdMs !== undefined && (dismiss || react !== undefined || done || alsoToMain)) {
    throw new Error('--hold 不能与 --react / --dismiss / --done / --main 同时使用');
  }
  if ((done || alsoToMain) && (dismiss || react !== undefined)) throw new Error('--done / --main 只用于正文交卷');
  return {
    roomId: pos[0], turnId: pos[1], react, seq, dismiss,
    ...(holdMs !== undefined ? { holdMs } : {}),
    ...(done ? { done } : {}),
    ...(alsoToMain ? { alsoToMain } : {})
  };
}

export async function reply(roomId, turnId, { agent, stdin = process.stdin, request = fetch, env = process.env, react, seq, holdMs, dismiss = false, done, alsoToMain } = {}) {
  if (!roomId || !turnId) {
    throw new Error('用法：node bin/bridge.mjs ' + agent + ' reply <roomId> <turnId> [--react 👌 | --dismiss | --hold 30m | --done] [--main] [--seq <n>]');
  }
  const payload = { roomId, turnId, ok: true, error: null };
  if (holdMs !== undefined) {
    payload.holdMs = holdMs;
  } else if (dismiss) {
    payload.dismiss = true;
  } else if (react !== undefined) {
    payload.react = seq !== undefined ? { emoji: react, seq } : { emoji: react };
  } else {
    const { content } = await readBridgeText({ agent, roomId, turnId, stdin, request, env });
    if (!content.trim()) throw new Error('回复不能为空');
    payload.content = content;
    if (done) payload.done = true;
    if (alsoToMain) payload.alsoToMain = true;
  }
  const { response, data } = await postJson(apiBase(env) + '/bridge/' + agent + '/reply', payload, { request });
  if (!response.ok) {
    if (response.status === 409) throw new Error('任务已结束或被跳过（409）');
    throw new Error(data.error ? '交卷失败：' + data.error : '交卷失败（HTTP ' + response.status + '）');
  }
  if (data.held) return '已续租至 ' + new Date(data.leaseUntil).toLocaleTimeString('zh-CN', { hour12: false }) + '（零新增气泡）';
  if (data.dismissed) return '已静默签收（零新增气泡）';
  if (data.reaction) return '已贴表态 ' + data.reaction.emoji + ' 到第 ' + data.reaction.seq + ' 条（零新增气泡）';
  return '回复已保存 · 第 ' + data.message.seq + ' 条消息';
}

export async function say(argv, { agent, stdin = process.stdin, request = fetch, env = process.env } = {}) {
  const pos = [];
  let done = false, notify = null, threadSeq, alsoToMain = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--done') {
      done = true;
      if (argv[i + 1] && !argv[i + 1].startsWith('-') && /^[a-z][a-z0-9_-]*$/i.test(argv[i + 1]) && pos.length >= 1) {
        notify = argv[++i].toLowerCase();
      }
    } else if (a.startsWith('--done=')) {
      done = true;
      notify = a.slice(7).toLowerCase() || null;
    } else if (a === '--notify') {
      notify = (argv[++i] || '').toLowerCase() || null;
    } else if (a.startsWith('--notify=')) {
      notify = a.slice(9).toLowerCase() || null;
    } else if (a === '--thread' || a === '-t') {
      threadSeq = seqField(argv[++i], '话题根消息序号');
    } else if (a.startsWith('--thread=')) {
      threadSeq = seqField(a.slice(9), '话题根消息序号');
    } else if (a === '--main' || a === '--to-main') {
      alsoToMain = true;
    } else {
      pos.push(a);
    }
  }
  const [roomId, ...files] = pos;
  if (!roomId) throw new Error('用法：node bin/bridge.mjs ' + agent + ' say <roomId> [--done [actor]] [--notify <actor>] [--thread <seq>] [--main] [files...]');
  const content = await readStdin(stdin);
  const attachmentIds = await uploadAttachments(roomId, files, { request, env });
  const { response, data } = await postJson(apiBase(env) + '/bridge/' + agent + '/say', {
    roomId, content, attachmentIds,
    ...(done ? { done: true } : {}),
    ...(notify ? { notify } : {}),
    ...(threadSeq !== undefined ? { threadSeq } : {}),
    ...(alsoToMain ? { alsoToMain: true } : {})
  }, { request });
  if (!response.ok) throw new Error('汇报失败（HTTP ' + response.status + '）：' + (data.error || ''));
  return '已发到' + (data.message.threadSeq ? '话题 #' + data.message.threadSeq : '群里')
    + ' · 第 ' + data.message.seq + ' 条消息' + (done ? '（✅ 完活）' : '');
}

export function parseDispatchArgs(argv) {
  let mode = 'sequential', threadSeq, alsoToMain = false, noThread = false, queue = false;
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--parallel' || arg === '-p') mode = 'parallel';
    else if (arg === '--sequential' || arg === '-s') mode = 'sequential';
    else if (arg === '--huddle') mode = 'huddle';
    else if (arg === '--mode') mode = argv[++i];
    else if (arg.startsWith('--mode=')) mode = arg.slice(7);
    else if (arg === '--thread' || arg === '-t') threadSeq = seqField(argv[++i], '话题根消息序号');
    else if (arg.startsWith('--thread=')) threadSeq = seqField(arg.slice(9), '话题根消息序号');
    else if (arg === '--no-thread') noThread = true;
    else if (arg === '--main' || arg === '--to-main') alsoToMain = true;
    else if (arg === '--queue' || arg === '-q') queue = true;
    else pos.push(arg);
  }
  const [roomId, targetSpec, ...files] = pos;
  const targets = targetSpec
    ? [...new Set(targetSpec.split(',').map(s => s.replace(/^[@＠]+/, '').trim().toLowerCase()).filter(Boolean))]
    : [];
  return {
    roomId, targets, mode, files,
    ...(threadSeq !== undefined ? { threadSeq } : {}),
    ...(noThread ? { noThread } : {}),
    ...(alsoToMain ? { alsoToMain } : {}),
    ...(queue ? { queue } : {})
  };
}

export async function dispatch(argv, { agent, stdin = process.stdin, request = fetch, env = process.env } = {}) {
  const { roomId, targets, mode, files, threadSeq, noThread, alsoToMain, queue } = parseDispatchArgs(argv);
  if (!roomId || !targets.length) {
    throw new Error('用法：node bin/bridge.mjs ' + agent + ' dispatch <roomId> <target[,...]> [--parallel] [--queue] [--thread <seq> | --no-thread] [--main] [files...]');
  }
  const content = await readStdin(stdin);
  if (!content.trim() && !files.length) throw new Error('派活正文和附件不能同时为空');
  const attachmentIds = await uploadAttachments(roomId, files, { request, env });
  const { response, data } = await postJson(apiBase(env) + '/bridge/' + agent + '/dispatch', {
    roomId, targets, mode, content, attachmentIds,
    ...(threadSeq !== undefined ? { threadSeq } : {}),
    ...(noThread ? { noThread: true } : {}),
    ...(alsoToMain ? { alsoToMain: true } : {}),
    ...(queue ? { queue: true } : {})
  }, { request, timeoutMs: 60_000 });
  if (!response.ok) throw new Error('派活失败（HTTP ' + response.status + '）：' + (data.error || ''));
  if (data.queued) {
    return '当前轮次尚未收尾，已排入下轮队列（第 ' + data.position + ' 位，队列 ID ' + data.queueId + '）';
  }
  return '已发到' + (data.message.threadSeq ? '话题 #' + data.message.threadSeq : '群里')
    + '（第 ' + data.message.seq + ' 条）并开启第 ' + data.activeRound.number + ' 轮，正式派活给 ' + targets.join(' → ');
}

export async function react(argv, { agent, request = fetch, env = process.env } = {}) {
  const remove = argv.includes('--remove');
  const keepOpen = argv.includes('--keep-open');
  const pos = argv.filter(a => a !== '--remove' && a !== '--keep-open');
  const [roomId, seq, emoji] = pos;
  if (!roomId || !seq || !emoji) {
    throw new Error('用法：node bin/bridge.mjs ' + agent + ' react <roomId> <seq> <emoji> [--remove] [--keep-open]');
  }
  const { response, data } = await postJson(apiBase(env) + '/bridge/' + agent + '/react', {
    roomId, seq: Number(seq), emoji, action: remove ? 'remove' : 'add', ...(keepOpen ? { keepOpen: true } : {})
  }, { request });
  if (!response.ok) throw new Error(data.error || '表态失败（HTTP ' + response.status + '）');
  const base = (data.added ? '已给第 ' : '已撤销第 ') + data.seq + ' 条表态 ' + data.emoji;
  if (data.closedTurnId) return base + '（已同步结束当前发言位并推进下一位）';
  if (data.openTurnId) return base + '（提示：发言位仍在进行中，完成后请用 reply 交卷）';
  return base;
}

export async function ping(argv, { agent, request = fetch, env = process.env } = {}) {
  let threadSeq;
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--thread' || a === '-t') threadSeq = seqField(argv[++i], '话题根消息序号');
    else if (a.startsWith('--thread=')) threadSeq = seqField(a.slice(9), '话题根消息序号');
    else pos.push(a);
  }
  const [roomId, seq, target, ...rest] = pos;
  if (!roomId || !seq || !target) {
    throw new Error('用法：node bin/bridge.mjs ' + agent + ' ping <roomId> <seq> <target> [短口信] [--thread <seq>]');
  }
  const note = rest.join(' ');
  const { response, data } = await postJson(apiBase(env) + '/bridge/' + agent + '/ping', {
    roomId, seq: Number(seq), target: target.replace(/^[@＠]+/, '').toLowerCase(),
    ...(note ? { note } : {}),
    ...(threadSeq !== undefined ? { threadSeq } : {})
  }, { request });
  if (!response.ok) throw new Error(data.error || '敲人失败（HTTP ' + response.status + '）');
  return '已敲 ' + target + ' 确认第 ' + seq + ' 条消息';
}

export function parseDecideArgs(argv) {
  const cmd = argv[0];
  const rest = argv.slice(1);
  if (cmd === 'withdraw') {
    return { action: 'withdraw', roomId: rest[0], decisionId: rest[1], reason: rest.slice(2).join(' ') };
  }
  const pos = [];
  const out = { action: 'add' };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--title' || a === '-t') out.title = rest[++i];
    else if (a === '--detail' || a === '-d') out.detail = rest[++i];
    else if (a === '--options' || a === '-o') out.options = rest[++i].split('|').map(s => s.trim()).filter(Boolean);
    else if (a === '--seq' || a === '-s') out.sourceSeq = seqField(rest[++i]);
    else if (a === '--thread') out.threadSeq = seqField(rest[++i], '话题根消息序号');
    else if (a.startsWith('--thread=')) out.threadSeq = seqField(a.slice(9), '话题根消息序号');
    else if (a === '--relay') { out.kind = 'relay_extend'; out.extraRelays = Number(rest[++i]); }
    else if (a === '--targets') out.targets = rest[++i].split(',').map(s => s.trim()).filter(Boolean);
    else pos.push(a);
  }
  out.roomId = pos[0];
  if (out.kind === 'relay_extend') {
    out.relay = { extraRelays: out.extraRelays, targets: out.targets ?? [] };
    delete out.extraRelays;
    delete out.targets;
  }
  return out;
}

export async function decide(argv, { agent, request = fetch, env = process.env } = {}) {
  const params = parseDecideArgs(argv);
  const { action, roomId } = params;
  if (!roomId || (action === 'withdraw' && !params.decisionId) || (action === 'add' && !params.title && params.kind !== 'relay_extend')) {
    throw new Error(
      '用法：\n' +
      '  提交决策：node bin/bridge.mjs ' + agent + ' decide add <roomId> --title "标题" [--detail "说明"] [--options "选项A|选项B"] [--seq 49] [--thread 12]\n' +
      '  撤回决策：node bin/bridge.mjs ' + agent + ' decide withdraw <roomId> <decisionId> [原因]'
    );
  }
  const { response, data } = await postJson(apiBase(env) + '/bridge/' + agent + '/decide', params, { request });
  if (!response.ok) throw new Error(data.error || '提交决策失败（HTTP ' + response.status + '）');
  if (action === 'withdraw') return '已撤回待决策项：' + data.decision.title + '（' + data.decision.id + '）';
  return '已加入待拍板栏：' + data.decision.title + '（id: ' + data.decision.id + '）';
}

export async function status(argv, { agent, request = fetch, env = process.env } = {}) {
  const text = argv.join(' ').trim();
  if (!text) {
    const [statusRes, cfgRes] = await Promise.all([
      request(apiBase(env) + '/status', { redirect: 'error', signal: AbortSignal.timeout(10_000) }),
      request(apiBase(env) + '/config', { redirect: 'error', signal: AbortSignal.timeout(10_000) })
    ]);
    const data = await statusRes.json().catch(() => ({}));
    const cfg = await cfgRes.json().catch(() => ({}));
    if (!statusRes.ok) throw new Error(data.error || '查询状态失败');
    const names = { [cfg.owner?.id ?? 'owner']: cfg.owner?.name ?? 'Owner' };
    for (const a of cfg.agents ?? []) names[a.id] = a.name;
    return Object.entries(data.statuses ?? {}).map(([id, s]) => {
      const online = data.online?.[id];
      const tag = id === 'owner' ? 'Owner' : online === null ? 'CLI/API' : online ? 'Online' : 'Offline';
      return (s.emoji ?? '🟢') + ' ' + (names[id] ?? id) + ' (' + tag + ') ' + s.text + (s.dnd ? ' · DND' : '');
    }).join('\n');
  }
  const cmd = text.match(/^(idle|busy|dnd|away|log)(?:\s+([\s\S]*))?$/i);
  const verb = cmd?.[1].toLowerCase();
  const isLog = verb === 'log';
  const detail = cmd ? (cmd[2] ?? '').trim() : text;
  if (isLog && !detail) throw new Error('请提供短日志正文');
  const body = isLog ? { text: detail }
    : /^(空闲|空闲中|clear|done)$/i.test(text) ? { state: 'idle' }
    : { state: verb ?? 'busy', ...(detail ? { text: detail } : {}) };
  const { response, data } = await postJson(apiBase(env) + '/bridge/' + agent + (isLog ? '/log' : '/status'), body, { request, timeoutMs: 10_000 });
  if (!response.ok) throw new Error(data.error || '更新状态失败');
  if (isLog) return agent + (data.deduped ? ' 已忽略重复短日志' : ' 已记录短日志 · ' + detail);
  const mine = data.statuses?.[agent];
  return agent + ' 状态已更新 · ' + (mine?.emoji ?? '') + ' ' + (mine?.text ?? '');
}

export async function stream(argv, { agent, stdin = process.stdin, request = fetch, env = process.env } = {}) {
  const append = argv.includes('--append');
  const pos = argv.filter(a => a !== '--append');
  const [roomId, turnId] = pos;
  if (!roomId || !turnId) {
    throw new Error('用法：node bin/bridge.mjs ' + agent + ' stream <roomId> <turnId> [--append]');
  }
  const { content, length } = await readBridgeText({ agent, roomId, turnId, stdin, request, env, append, previewOnly: true });
  if (!content) throw new Error('流式内容不能为空');
  return '流式预览已推送（' + length + ' 字符）';
}

export async function runCli(argv = process.argv.slice(2), deps = {}) {
  const [agent, command, ...rest] = argv;
  if (!agent || !command || agent === '--help' || agent === '-h') {
    throw new Error(
      '用法：node bin/bridge.mjs <agentId> <command> [args...]\n' +
      'Commands: watch | reply | stream | say | dispatch | react | ping | decide | status'
    );
  }
  if (command === 'watch') {
    const once = rest.includes('--once');
    const loop = rest.includes('--loop');
    const full = rest.includes('--full');
    const brief = rest.includes('--brief');
    if (once && loop) throw new Error('--loop 与 --once 不能同时使用');
    if (brief && full) throw new Error('--brief 与 --full 不能同时使用');
    do {
      const task = await watch({ agent, once, ...deps });
      const json = JSON.stringify(formatWatchOutput(task, { full, brief }), null, loop ? 0 : 2);
      if (!process.stdout.write(json + '\n')) await waitFor(process.stdout, 'drain');
    } while (loop);
    return '';
  }
  if (command === 'reply') {
    const { roomId, turnId, ...opts } = parseReplyArgs(rest);
    return reply(roomId, turnId, { agent, ...opts, ...deps });
  }
  if (command === 'stream') return stream(rest, { agent, ...deps });
  if (command === 'say') return say(rest, { agent, ...deps });
  if (command === 'dispatch') return dispatch(rest, { agent, ...deps });
  if (command === 'react') return react(rest, { agent, ...deps });
  if (command === 'ping') return ping(rest, { agent, ...deps });
  if (command === 'decide') return decide(rest, { agent, ...deps });
  if (command === 'status') return status(rest, { agent, ...deps });
  throw new Error('未知命令：' + command + '（支持 watch / reply / stream / say / dispatch / react / ping / decide / status）');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const out = await runCli(process.argv.slice(2));
    if (out) console.log(out);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
