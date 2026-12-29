/*
 * 全局 window.__DEVTOOL_V2__.callTool 的审批加固：
 * 外部 ctx 不能携带 approved:true 绕过 DT.Tools.call 的审批门；
 * devtool 内部 DT.Tools.call 的预审批语义保持不变。
 * 运行：node --test tests/app-calltool.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CORE_DIR = path.join(ROOT, 'src', 'app', 'core');

function loadApp() {
  const DT = {};
  const sandbox = {
    DT,
    console,
    TextEncoder,
    TextDecoder,
    Buffer,
    structuredClone,
    setTimeout,
    clearTimeout
  };
  vm.createContext(sandbox);
  for (const f of ['util.js', 'approval.js', 'tools.js']) {
    vm.runInContext(fs.readFileSync(path.join(CORE_DIR, f), 'utf8'), sandbox, { filename: 'core/' + f });
  }
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'src', 'app', 'app.js'), 'utf8'), sandbox, { filename: 'app.js' });
  return DT;
}

function makeTools(DT, approvalResult) {
  const approvalRequests = [];
  let ran = 0;
  const approval = new DT.Approval({
    handler: async (req) => {
      approvalRequests.push(req);
      return approvalResult;
    }
  });
  const tools = new DT.Tools({ approval, audit: () => {} });
  tools.register({
    id: 'workspace.write',
    title: '写入文件',
    risk: 'write',
    run: async () => { ran++; return { ok: true }; }
  });
  return { tools, approvalRequests, ran: () => ran };
}

test('全局 API callTool: 外部 approved:true 被剥离，写工具仍进入审批并被拒绝', async () => {
  const DT = loadApp();
  const env = makeTools(DT, { approved: false, reason: 'denied-for-test', approval: 'rejected', policy: 'confirm' });
  env.tools.setApproval(env.tools.approval);
  const callTool = DT.app.createExternalCallTool(env.tools);

  let err = null;
  try {
    await callTool('workspace.write', { path: '/x' }, { approved: true, sessionId: 's1' });
  } catch (e) { err = e; }
  assert.equal(err && err.code, 'EAPPROVAL');
  assert.equal(env.approvalRequests.length, 1, '外部 approved 不能跳过审批');
  assert.equal(env.approvalRequests[0].toolId, 'workspace.write');
  assert.equal(env.approvalRequests[0].sessionId, 's1');
  assert.equal(env.ran(), 0, '被拒绝的写工具不能执行');
});

test('全局 API callTool: 即使审批放行，也不能由外部 approved 直接预批准', async () => {
  const DT = loadApp();
  const env = makeTools(DT, { approved: true, reason: 'user-approved', approval: 'approved', policy: 'confirm' });
  const callTool = DT.app.createExternalCallTool(env.tools);
  const res = await callTool('workspace.write', { path: '/x' }, { approved: true });
  assert.equal(res.ok, true);
  assert.equal(env.approvalRequests.length, 1, '放行也必须经过审批 handler');
  assert.equal(env.ran(), 1);
});

test('全局 API callTool: 剥离 approved 之外默认 ctx 语义与保留字段不变', async () => {
  const DT = loadApp();
  const seen = [];
  const tools = { call: async (id, args, ctx) => { seen.push({ id, args, ctx }); return { ok: true }; } };
  const callTool = DT.app.createExternalCallTool(tools);
  await callTool('demo', null, { approved: true, sessionId: 's9', actor: 'ui', origin: 'commands' });
  const call = seen[0];
  assert.equal(call.id, 'demo');
  assert.deepEqual(JSON.parse(JSON.stringify(call.args)), {});
  assert.equal(Object.prototype.hasOwnProperty.call(call.ctx, 'approved'), false);
  assert.equal(call.ctx.sessionId, 's9');
  assert.equal(call.ctx.actor, 'ui');
  assert.equal(call.ctx.origin, 'commands');

  await callTool('demo', { a: 1 }, null);
  assert.equal(seen[1].ctx.actor, 'agent');
  assert.equal(seen[1].ctx.origin, 'agent');
});

test('内部 DT.Tools.call 预审批语义保持不变（approved:true 不经过审批 handler）', async () => {
  const DT = loadApp();
  const env = makeTools(DT, { approved: false, reason: 'should-not-be-asked' });
  const res = await env.tools.call('workspace.write', { path: '/x' }, { approved: true });
  assert.equal(res.ok, true);
  assert.equal(env.approvalRequests.length, 0);
  assert.equal(env.ran(), 1);
});
