/*
 * 未进入 devtool Tools 的拒绝审计（安全 P2-1 的 agent 侧最小适配）测试。
 * 运行：node --test tests/denied-audit.test.mjs
 *
 * 覆盖：host.recordDenied 只转发定位字段/错误码/ctx（不带参数内容）；
 *       registry 在 prepare 拒绝、子代理禁用等未进入 devtool 的点补 denied 审计；
 *       auditDenied 缺失/抛错不影响工具结果；成功调用不重复记 denied。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadAgent } from './_load-agent.mjs';

const J = (v) => JSON.parse(JSON.stringify(v));
const FILES = ['util.js', 'host.js', 'tools/registry.js', 'tools/catalog.js'];

function setup(overrides = {}) {
  const { AG } = loadAgent(FILES);
  const denied = [];
  const calls = [];
  const logs = [];
  const api = {
    callTool: async (id, args, ctx) => {
      calls.push({ id, args: J(args), ctx: J(ctx || {}) });
      if (overrides.callTool) return overrides.callTool(id, args, ctx);
      return { ok: true };
    },
    getServices: () => null,
    getWorkspace: () => ({ activeWorkspaceId: 'default', workspaces: [] })
  };
  if (!overrides.noAuditDenied) {
    api.auditDenied = (req) => {
      denied.push(J(req));
      if (overrides.auditDenied) return overrides.auditDenied(req);
      return Promise.resolve(true);
    };
  }
  const host = AG.createHost({ api });
  if (overrides.hostPatch) overrides.hostPatch(host);
  const registry = AG.createToolRegistry({
    host: host,
    defs: AG.AGENT_TOOL_DEFS,
    resolveWorkspaceId: () => 'default'
  });
  // 运行日志可选挂到真实 host（不参与本测试重点，但用于确认失败不影响）。
  const rec = { AG, host, registry, api, denied, calls, logs };
  return rec;
}

test('host.recordDenied: 只转发定位字段/错误码/ctx，不带参数内容；失败静默', () => {
  const env = setup();
  const ok = env.host.recordDenied({
    toolId: 'workspace.list',
    risk: 'read',
    args: { ws: 'logs', path: '/', content: 'SECRET_ARG_BODY', query: 'SECRET_QUERY' },
    ctx: { sessionId: 'sess-A', agentId: 'agent_1', actor: 'agent', origin: 'agent', depth: 0, requestId: 'req-9' },
    error: { code: 'EROOT', message: '只能操作会话工作区（default）', reason: 'workspace_not_current' }
  });
  assert.equal(ok, true);
  assert.equal(env.denied.length, 1);
  const p = env.denied[0];
  assert.equal(p.tool, 'workspace.list');
  assert.equal(p.risk, 'read');
  assert.equal(p.actor, 'agent');
  assert.equal(p.origin, 'agent');
  assert.equal(p.sessionId, 'sess-A');
  assert.equal(p.agentId, 'agent_1');
  assert.equal(p.requestId, 'req-9');
  assert.equal(p.error, 'EROOT');
  assert.equal(p.reason, 'workspace_not_current');
  assert.equal(p.approval, 'precheck');
  assert.deepEqual(p.target, { ws: 'logs', path: '/' });
  assert.equal('args' in p, false);
  assert.equal('summary' in p, false);
  const all = JSON.stringify(p);
  assert.ok(!all.includes('SECRET_ARG_BODY'));
  assert.ok(!all.includes('SECRET_QUERY'));

  // api 没有 auditDenied / 调用抛错：都返回 false，不抛出。
  const env2 = setup({ noAuditDenied: true });
  assert.equal(env2.host.recordDenied({ toolId: 'x', args: {}, ctx: {}, error: { code: 'EROOT' } }), false);
  const env3 = setup({ auditDenied() { throw new Error('audit down'); } });
  assert.equal(env3.host.recordDenied({ toolId: 'x', args: { ws: 'logs' }, ctx: {}, error: { code: 'EROOT' } }), false);
});

test('registry: prepare 阶段 EROOT 拒绝补 denied 审计（含 session/target/error，无写入内容）', async () => {
  const env = setup();
  const ctx = { sessionId: 'sess-A', agentId: 'agent_1', actor: 'agent', origin: 'agent', depth: 0, requestId: 'req-1' };

  // ws=project（未授权）：catalog prepare 的 guardWorkspace 在 host.callTool 之前拒绝。
  let res = await env.registry.call('workspace_read', { ws: 'project', path: '/secret.txt' }, ctx);
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'EROOT');
  assert.equal(env.calls.length, 0, 'prepare 拒绝时不应进入 devtool');
  assert.equal(env.denied.length, 1);
  let p = env.denied[0];
  assert.equal(p.tool, 'workspace.read');
  assert.equal(p.risk, 'read');
  assert.equal(p.error, 'EROOT');
  assert.equal(p.reason, 'workspace_not_current');
  assert.equal(p.sessionId, 'sess-A');
  assert.equal(p.agentId, 'agent_1');
  assert.equal(p.requestId, 'req-1');
  assert.deepEqual(p.target, { ws: 'project', path: '/secret.txt' });

  // agent-files 写入：EROOT + 写入内容不进 denied 审计。
  res = await env.registry.call('workspace_write', { ws: 'agent-files', path: '/x.txt', content: 'SECRET_AGENT_FILES_WRITE' }, ctx);
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'EROOT');
  assert.equal(env.calls.length, 0);
  assert.equal(env.denied.length, 2);
  p = env.denied[1];
  assert.equal(p.tool, 'workspace.write');
  assert.equal(p.error, 'EROOT');
  assert.equal(p.reason, 'agent_files_readonly');
  assert.deepEqual(p.target, { ws: 'agent-files', path: '/x.txt' });
  assert.ok(!JSON.stringify(p).includes('SECRET_AGENT_FILES_WRITE'));

  // 子代理禁用工具：未进入 devtool，也补 denied 审计。
  res = await env.registry.call('ask_user', { questions: [{ question: 'q' }] }, { sessionId: 'sub-1', agentId: 'sub', origin: 'subagent', depth: 1 });
  assert.equal(res.ok, false);
  assert.equal(env.denied.length, 3);
  p = env.denied[2];
  assert.equal(p.tool, 'ask_user');
  assert.equal(p.reason, 'subagent_forbidden');
  assert.equal(p.sessionId, 'sub-1');
  assert.equal(p.origin, 'subagent');
});

test('registry: 审计失败不影响工具结果；成功调用不重复记 denied', async () => {
  const env = setup({ auditDenied() { throw new Error('audit down'); } });
  const ctx = { sessionId: 'sess-A', actor: 'agent', origin: 'agent' };

  // prepare 拒绝：auditDenied 抛错，但工具结果仍是规范 EROOT。
  const deniedRes = await env.registry.call('workspace_read', { ws: 'project', path: '/x' }, ctx);
  assert.equal(deniedRes.ok, false);
  assert.equal(deniedRes.error.code, 'EROOT');
  assert.equal(env.calls.length, 0);

  // 成功调用：不调 auditDenied（由 devtool Tools 统一审计）；denied 仍只有上面那 1 条。
  const okRes = await env.registry.call('workspace_read', { ws: 'default', path: '/a.txt' }, ctx);
  assert.equal(okRes.ok, true);
  assert.equal(env.calls.length, 1);
  assert.equal(env.denied.length, 1);
});

test('registry: denied 审计失败不影响运行日志与结果结构', async () => {
  const entries = [];
  const env = setup({
    auditDenied() { throw new Error('audit down'); },
    hostPatch(host) { host.log = (kind, entry) => { entries.push({ kind, entry }); }; }
  });
  const res = await env.registry.call('workspace_read', { ws: 'project', path: '/x' }, { sessionId: 'sess-A', actor: 'agent', origin: 'agent' });
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'EROOT');
  assert.equal(env.calls.length, 0);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].kind, 'agent');
  assert.equal(entries[0].entry.tool, 'workspace.read');
  assert.equal(entries[0].entry.ok, false);
  assert.equal(entries[0].entry.errorCode, 'EROOT');
  assert.equal(entries[0].entry.decision, 'error');
});
