/*
 * 审批取消：Tools.call 的 signal 必须能让等待中的审批结束，且审批后/执行前不能再写入。
 * 这里测试 core 的硬闸；浏览器模态的 signal 关闭由 agent loader/agent 停止 smoke 验证。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CORE = path.resolve(__dirname, '..', 'src', 'app', 'core');

function loadCore() {
  const DT = {};
  const sandbox = { DT, console, TextEncoder, TextDecoder, Buffer, structuredClone, setTimeout, clearTimeout };
  vm.createContext(sandbox);
  for (const f of ['util.js', 'approval.js', 'tools.js']) {
    vm.runInContext(fs.readFileSync(path.join(CORE, f), 'utf8'), sandbox, { filename: 'core/' + f });
  }
  return DT;
}

const J = (v) => JSON.parse(JSON.stringify(v));

test('审批前 signal 已中止：不调用审批 handler、不执行工具、EABORT', async () => {
  const DT = loadCore();
  const audit = [];
  const ac = new AbortController();
  ac.abort();
  let handlerCalled = 0;
  let ran = false;
  const approval = new DT.Approval({ handler: async () => { handlerCalled++; return { approved: true, approval: 'approved', policy: 'confirm' }; } });
  const tools = new DT.Tools({ approval, audit: (r) => audit.push(J(r)) });
  tools.register({ id: 'w', title: 'w', risk: 'write', run: async () => { ran = true; return { ok: true }; } });
  await assert.rejects(tools.call('w', {}, { actor: 'agent', origin: 'agent', signal: ac.signal }), (e) => e.code === 'EABORT');
  assert.equal(handlerCalled, 0);
  assert.equal(ran, false);
  const rec = audit[audit.length - 1];
  assert.equal(rec.ok, false);
  assert.equal(rec.decision, 'denied');
  assert.equal(rec.approval, 'aborted');
});

test('等待审批时中止，审批处理器要求 signal；即使之后返回批准也不执行', async () => {
  const DT = loadCore();
  let release;
  let seenSignal = null;
  let ran = false;
  const ac = new AbortController();
  const approval = new DT.Approval({ handler: (req) => new Promise((resolve) => {
    seenSignal = req.signal || null;
    release = () => resolve({ approved: true, reason: 'user-approved', approval: 'approved', policy: 'confirm' });
  }) });
  const tools = new DT.Tools({ approval });
  tools.register({ id: 'w', title: 'w', risk: 'write', run: async () => { ran = true; return { ok: true }; } });
  const p = tools.call('w', {}, { actor: 'agent', origin: 'agent', signal: ac.signal });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(seenSignal, ac.signal);
  ac.abort();
  release();
  let err = null;
  try { await p; } catch (e) { err = e; }
  assert.equal(err && err.code, 'EABORT');
  assert.equal(err.tool, 'w');
  assert.equal(err.approved, undefined);
  assert.equal(ran, false);
});

test('审批处理器返回 aborted：保留 approval/policy，不执行', async () => {
  const DT = loadCore();
  let ran = false;
  const approval = new DT.Approval({ handler: async () => ({ approved: false, reason: '运行已取消，审批中止', approval: 'aborted', policy: 'confirm' }) });
  const tools = new DT.Tools({ approval });
  tools.register({ id: 'w', title: 'w', risk: 'write', run: async () => { ran = true; return { ok: true }; } });
  let err = null;
  try { await tools.call('w', {}, { actor: 'agent', origin: 'agent' }); } catch (e) { err = e; }
  assert.equal(err && err.code, 'EAPPROVAL');
  assert.equal(err.approval, 'aborted');
  assert.equal(err.policy, 'confirm');
  assert.equal(ran, false);
});
