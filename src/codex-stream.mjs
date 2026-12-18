import { join } from 'node:path';
import { AgentError } from './process.mjs';

// One stdio process per turn. Its lifetime, write lock, timeouts and abort
// handling are all owned by runProcess, just like the exec transport.
export async function streamCodex(execute, command, {
  previous, checkSession, model, contextWindow, effort, images, onDelta, onActivity
}) {
  const { cwd, writeRoot, input: prompt } = command;
  const writableRoots = writeRoot ? [writeRoot, join(writeRoot, '.git')] : [];
  const sandboxPolicy = writeRoot
    ? { type: 'workspaceWrite', writableRoots, networkAccess: true, excludeTmpdirEnvVar: true, excludeSlashTmp: true }
    : { type: 'readOnly', networkAccess: false };
  const threadParams = {
    cwd, ...(model ? { model } : {}),
    sandbox: writeRoot ? 'workspace-write' : 'read-only',
    approvalPolicy: 'on-request',
    config: {
      model_context_window: contextWindow,
      ...(writeRoot ? { sandbox_workspace_write: {
        writable_roots: writableRoots, network_access: true, exclude_tmpdir_env_var: true, exclude_slash_tmp: true
      } } : {})
    },
    ...(previous ? { threadId: previous, excludeTurns: true } : {})
  };
  let stdin, threadId, turnId, activeItem, finalText;
  let nextResponse = 1;
  let completed = false;
  const send = message => stdin.write(JSON.stringify(message) + '\n');
  const request = (id, method, params) => send({ id, method, params });

  function response({ id, result, error }) {
    if (id !== nextResponse || !result || error) throw new AgentError('Codex App Server 请求失败，请检查 CLI 版本、登录和会话配置');
    nextResponse++;
    if (id === 1) {
      send({ method: 'initialized', params: {} });
      request(2, previous ? 'thread/resume' : 'thread/start', threadParams);
    } else if (id === 2) {
      threadId = checkSession(result.thread?.id);
      if (previous && threadId !== previous) throw new AgentError('返回的会话与本群不一致');
      const policy = result.sandbox;
      if (result.cwd !== cwd || policy?.type !== sandboxPolicy.type
        || (writeRoot && policy.writableRoots?.some(root => !writableRoots.includes(root)))) {
        throw new AgentError('Codex 返回的工作目录或沙箱与本群配置不一致，已停止发言');
      }
      request(3, 'turn/start', {
        threadId, cwd, effort, sandboxPolicy,
        input: [{ type: 'text', text: prompt, text_elements: [] }, ...images.map(path => ({ type: 'localImage', path }))]
      });
    } else if (id === 3) {
      turnId = result.turn?.id;
      if (!turnId) throw new AgentError('Codex 未返回有效的发言标识');
    }
  }

  function decline({ id, method }) {
    // Noninteractive: never approve a tool, file change or permission request.
    if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
      send({ id, result: { decision: 'decline' } });
    } else if (method === 'item/permissions/requestApproval') {
      send({ id, result: { permissions: {}, scope: 'turn' } });
    } else {
      send({ id, error: { code: -32601, message: 'Unsupported client request' } });
    }
  }

  function onLine(line) {
    if (completed || !line.trim()) return;
    let event;
    try { event = JSON.parse(line); }
    catch { throw new AgentError('Codex App Server 返回了无效的 JSON'); }
    const { id, method, params: p } = event;
    if (id != null) return method ? decline(event) : response(event);
    if (!turnId || p?.threadId !== threadId) return;
    if (method === 'turn/completed') {
      if (p.turn?.id !== turnId) return;
      if (p.turn.status !== 'completed' || activeItem || !finalText?.trim()) {
        throw new AgentError('Codex 未正常完成最终回复');
      }
      completed = true;
      stdin.end();
      return;
    }
    if (p.turnId !== turnId) return;
    if (method === 'item/agentMessage/delta') {
      if (activeItem && activeItem.id === p.itemId && typeof p.delta === 'string' && p.delta) {
        activeItem.text += p.delta;
        onDelta(p.delta, activeItem.text);
      }
      return;
    }
    if (method !== 'item/started' && method !== 'item/completed') return;
    const item = p.item;
    if (item?.type !== 'agentMessage') return onActivity(item);
    const isAnswer = !item.moderation?.moderated && (!item.phase || item.phase === 'final_answer');
    if (method === 'item/started') {
      if (isAnswer || (item.phase === 'partial_answer' && !item.moderation?.moderated)) {
        activeItem = { id: item.id, text: '' };
        finalText = undefined;
      }
      return;
    }
    if (activeItem && activeItem.id !== item.id) return;
    if (isAnswer) {
      // Commit only the authoritative completed item, never accumulated deltas.
      finalText = typeof item.text === 'string' ? item.text : '';
      if (finalText !== activeItem?.text) onDelta('', finalText);
    } else {
      if (activeItem?.text) onDelta('', '');
      if (item.phase === 'commentary' && !item.moderation?.moderated) onActivity(item);
    }
    activeItem = null;
  }

  await execute({
    ...command, args: ['app-server', '--stdio'], onLine,
    input(pipe) {
      stdin = pipe;
      request(1, 'initialize', {
        clientInfo: { name: 'bothuddle', title: 'BotHuddle', version: '0.2.0' }, capabilities: {}
      });
    }
  });
  if (!completed) throw new AgentError('Codex App Server 流式响应中断，未收到发言完成事件');
  return { content: finalText.trim(), sessionId: threadId };
}
