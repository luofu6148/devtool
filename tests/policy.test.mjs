/*
 * 审批策略（policy.js）+ 审批结果透传（approval.js/tools.js）测试。
 * 运行：node --test tests/policy.test.mjs
 *
 * 覆盖：Policy 常量/归一化/get/label/description；resolve 三策略 × 风险矩阵；
 *       normalizeResult 保留 approval/policy 且旧形状兼容；tools 把策略结果透传到
 *       runCtx 与审计（policy:auto / policy:readonly / approved+confirm / not-required）。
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
const FILES = ['util.js', 'approval.js', 'policy.js', 'tools.js'];

function loadPolicyCore() {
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
  for (const f of FILES) {
    const code = fs.readFileSync(path.join(CORE_DIR, f), 'utf8');
    vm.runInContext(code, sandbox, { filename: `core/${f}` });
  }
  return sandbox.DT;
}

const J = (v) => JSON.parse(JSON.stringify(v));

async function expectCode(promise, code) {
  let err;
  let rejected = false;
  try {
    await promise;
  } catch (e) {
    rejected = true;
    err = e;
  }
  assert.equal(rejected, true, `期望以 ${code} 拒绝，实际成功`);
  assert.equal(err && err.code, code, `期望错误码 ${code}，实际 ${err && err.code}（${err && err.message}）`);
  return err;
}

test('policy: 常量/归一化/get/label/description', () => {
  const { Policy } = loadPolicyCore();
  assert.equal(Policy.DEFAULT, 'confirm');
  assert.equal(Policy.TIMEOUT_MS, 120000);
  assert.deepEqual(J(Policy.POLICIES), ['auto', 'confirm', 'readonly']);

  // normalize：大小写/空白容忍；未知/缺省按默认 confirm
  assert.equal(Policy.normalize('auto'), 'auto');
  assert.equal(Policy.normalize('confirm'), 'confirm');
  assert.equal(Policy.normalize('  READONLY '), 'readonly');
  assert.equal(Policy.normalize('Confirm'), 'confirm');
  assert.equal(Policy.normalize(''), 'confirm');
  assert.equal(Policy.normalize(null), 'confirm');
  assert.equal(Policy.normalize(undefined), 'confirm');
  assert.equal(Policy.normalize(5), 'confirm');
  assert.equal(Policy.normalize('weird'), 'confirm');
  assert.equal(Policy.normalize('read-only'), 'confirm');

  // get(settings)
  assert.equal(Policy.get(undefined), 'confirm');
  assert.equal(Policy.get(null), 'confirm');
  assert.equal(Policy.get(''), 'confirm');
  assert.equal(Policy.get({}), 'confirm');
  assert.equal(Policy.get({ approvalPolicy: 'confirm' }), 'confirm');
  assert.equal(Policy.get({ approvalPolicy: 'readonly' }), 'readonly');
  assert.equal(Policy.get({ approvalPolicy: 'AUTO' }), 'auto');
  assert.equal(Policy.get({ approvalPolicy: 'bogus' }), 'confirm');
  assert.equal(Policy.get('readonly'), 'readonly');
  assert.equal(Policy.get('bogus'), 'confirm');

  // label/description：三种策略各有文案；未知按默认 confirm
  for (const p of ['auto', 'confirm', 'readonly']) {
    assert.equal(typeof Policy.label(p), 'string');
    assert.ok(Policy.label(p).length > 0);
    assert.equal(typeof Policy.description(p), 'string');
    assert.ok(Policy.description(p).length > 10);
  }
  assert.equal(Policy.label('auto'), '自动放行');
  assert.equal(Policy.label('confirm'), '写与危险需确认');
  assert.equal(Policy.label('readonly'), '只读（拒绝写）');
  assert.equal(Policy.label('weird'), Policy.label('confirm'));
  assert.equal(Policy.description('weird'), Policy.description('confirm'));
});

test('policy: resolve 语义矩阵（auto/confirm/readonly × read/write/danger/advanced/未知/缺省）', () => {
  const { Policy } = loadPolicyCore();
  const keys = ['action', 'policy', 'reason'];
  const call = (risk, policy) => {
    const r = Policy.resolve({ risk, policy, actor: 'agent-1', toolId: 'workspace.write' });
    assert.deepEqual(J(Object.keys(r).sort()), J(keys.slice().sort()));
    assert.equal(typeof r.reason, 'string');
    assert.ok(r.reason.length > 0);
    return r;
  };

  // auto：全放行
  for (const risk of ['read', 'write', 'danger', 'advanced', 'weird', undefined]) {
    const r = call(risk, 'auto');
    assert.equal(r.action, 'allow', 'auto/' + risk);
    assert.equal(r.policy, 'auto');
  }
  // confirm：read 放行；write/danger/advanced 需确认；未知/缺省按 write -> ask（fail-safe）
  assert.equal(call('read', 'confirm').action, 'allow');
  for (const risk of ['write', 'danger', 'advanced', 'weird', undefined]) {
    const r = call(risk, 'confirm');
    assert.equal(r.action, 'ask', 'confirm/' + risk);
    assert.equal(r.policy, 'confirm');
  }
  // readonly：read 放行；其余直接拒绝
  assert.equal(call('read', 'readonly').action, 'allow');
  for (const risk of ['write', 'danger', 'advanced', 'weird', undefined]) {
    const r = call(risk, 'readonly');
    assert.equal(r.action, 'deny', 'readonly/' + risk);
    assert.equal(r.policy, 'readonly');
  }
  // 缺省/未知/非字符串策略 -> 按默认 confirm 处理，写操作需确认（fail-safe）
  for (const bad of [undefined, null, '', 'weird', 5]) {
    const r = Policy.resolve({ risk: 'write', policy: bad });
    assert.equal(r.action, 'ask');
    assert.equal(r.policy, 'confirm');
  }
  // 非法入参不崩：resolve()/resolve(null)/resolve('weird') 按默认 confirm 需确认
  assert.equal(Policy.resolve().action, 'ask');
  assert.equal(Policy.resolve(null).action, 'ask');
  assert.equal(Policy.resolve('weird').action, 'ask');
  // 只读只认 risk==='read'（大小写/未知风险不冒充只读）
  assert.equal(call('READ', 'confirm').action, 'ask');
  assert.equal(call('read', 'confirm').action, 'allow');
  // 缺省风险按 write：confirm 需确认、readonly 拒绝
  assert.equal(Policy.resolve({ policy: 'confirm' }).action, 'ask');
  assert.equal(Policy.resolve({ policy: 'readonly' }).action, 'deny');
});

test('approval: normalizeResult 保留 approval/policy，旧返回形状不变', async () => {
  const { Approval } = loadPolicyCore();
  const ap = new Approval();
  const req = () => ap.request({ toolId: 't', title: 'T', risk: 'write', args: {} });

  // 旧形状：boolean / 仅 approved+reason 不额外加字段（保持现有精确断言兼容）
  ap.setHandler(() => false);
  assert.deepEqual(J(await req()), { approved: false, reason: '用户拒绝' });
  ap.setHandler(() => true);
  assert.deepEqual(J(await req()), { approved: true, reason: '' });
  ap.setHandler(() => ({ approved: false, reason: '太危险' }));
  assert.deepEqual(J(await req()), { approved: false, reason: '太危险' });

  // 带 approval/policy：保留
  ap.setHandler(() => ({ approved: true, reason: 'auto', approval: 'policy:auto', policy: 'auto' }));
  assert.deepEqual(J(await req()), { approved: true, reason: 'auto', approval: 'policy:auto', policy: 'auto' });
  ap.setHandler(() => ({ approved: false, reason: '只读', approval: 'policy:readonly', policy: 'readonly' }));
  assert.deepEqual(J(await req()), { approved: false, reason: '只读', approval: 'policy:readonly', policy: 'readonly' });
  ap.setHandler(() => ({ approved: true, reason: 'user-approved', approval: 'approved', policy: 'confirm' }));
  assert.deepEqual(J(await req()), { approved: true, reason: 'user-approved', approval: 'approved', policy: 'confirm' });

  // 只带其一时只保留存在的字段；非字符串忽略
  ap.setHandler(() => ({ approved: true, approval: 'policy:auto', policy: 5 }));
  let r = await req();
  assert.equal(r.approval, 'policy:auto');
  assert.equal('policy' in r, false);
  ap.setHandler(() => ({ approved: true, policy: 'auto', approval: '' }));
  r = await req();
  assert.equal(r.policy, 'auto');
  assert.equal('approval' in r, false);

  // 没有 handler / 抛错仍 fail-closed，且不抛异常
  ap.setHandler(null);
  let out = await req();
  assert.equal(out.approved, false);
  assert.equal('approval' in out, false);
  ap.setHandler(() => { throw new Error('ui boom'); });
  out = await req();
  assert.equal(out.approved, false);
  assert.match(out.reason, /审批处理出错/);
});

test('tools+approval: 策略放行/只读拒绝/人工确认的 approval 与 policy 透传到 runCtx 与审计', async () => {
  const { Tools, Approval, Policy } = loadPolicyCore();
  const ap = new Approval();
  const audits = [];
  const tools = new Tools({ approval: ap, audit: (rec) => { audits.push(rec); } });
  let ran = 0;
  tools.register({ id: 'w', title: '写', risk: 'write', run: (args, ctx) => { ran++; return { approval: ctx.approval, policy: ctx.policy }; } });
  tools.register({ id: 'r', title: '读', risk: 'read', run: (args, ctx) => ({ approval: ctx.approval }) });

  // 模拟 app.js handler：Policy.resolve -> allow / deny / ask(人工批准)
  let mode = 'auto';
  ap.setHandler(async (req) => {
    const decision = Policy.resolve({ risk: req.risk, policy: mode, actor: req.actor, toolId: req.toolId });
    if (decision.action === 'allow') return { approved: true, reason: decision.reason, approval: 'policy:' + decision.policy, policy: decision.policy };
    if (decision.action === 'deny') return { approved: false, reason: decision.reason, approval: 'policy:' + decision.policy, policy: decision.policy };
    return { approved: true, reason: 'user-approved', approval: 'approved', policy: decision.policy };
  });

  // auto：写工具自动放行，审计 approval=policy:auto、policy=auto
  mode = 'auto';
  let res = await tools.call('w', {});
  assert.equal(res.approval, 'policy:auto');
  assert.equal(res.policy, 'auto');
  assert.equal(ran, 1);
  let a = audits[audits.length - 1];
  assert.equal(a.tool, 'w');
  assert.equal(a.approval, 'policy:auto');
  assert.equal(a.policy, 'auto');
  assert.equal(a.decision, 'allowed');
  assert.equal(a.ok, true);

  // readonly：写工具直接拒绝（run 不执行），审计 approval=policy:readonly、error=EAPPROVAL
  mode = 'readonly';
  const err = await expectCode(tools.call('w', {}), 'EAPPROVAL');
  assert.equal(err.approval, 'policy:readonly');
  assert.equal(err.policy, 'readonly');
  assert.match(err.message, /readonly/);
  assert.equal(ran, 1, '被拒绝时不应执行 run');
  a = audits[audits.length - 1];
  assert.equal(a.approval, 'policy:readonly');
  assert.equal(a.policy, 'readonly');
  assert.equal(a.decision, 'denied');
  assert.equal(a.ok, false);
  assert.equal(a.error, 'EAPPROVAL');
  assert.match(a.reason, /readonly/);

  // readonly：read 工具不受影响，不进入审批门（approval=not-required，审计不带 policy）
  res = await tools.call('r', {});
  assert.equal(res.approval, 'not-required');
  a = audits[audits.length - 1];
  assert.equal(a.approval, 'not-required');
  assert.equal('policy' in a, false);

  // confirm：写工具走人工确认，批准后 approval=approved、policy=confirm
  mode = 'confirm';
  res = await tools.call('w', {});
  assert.equal(res.approval, 'approved');
  assert.equal(res.policy, 'confirm');
  a = audits[audits.length - 1];
  assert.equal(a.approval, 'approved');
  assert.equal(a.policy, 'confirm');
  assert.equal(a.decision, 'allowed');
  assert.equal(a.ok, true);

  // confirm：写工具被拒绝（用户拒绝）-> approval=rejected、policy=confirm
  ap.setHandler(async () => ({ approved: false, reason: 'user-denied', approval: 'rejected', policy: 'confirm' }));
  const denied = await expectCode(tools.call('w', {}), 'EAPPROVAL');
  assert.equal(denied.approval, 'rejected');
  assert.equal(denied.policy, 'confirm');
  a = audits[audits.length - 1];
  assert.equal(a.approval, 'rejected');
  assert.equal(a.policy, 'confirm');
  assert.equal(a.decision, 'denied');
});
