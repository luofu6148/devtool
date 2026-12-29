/*
 * Interaction / ask_user 工具测试（Node，无 DOM）。
 * 覆盖：问题规范化、串行队列、无 handler、abort、通过 Tools.call 的审计与上下文、
 *      子代理拒绝、动态 answers 校验。
 * 浏览器模态 UI 由 smoke 验证，不在这里假装 DOM 测试。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CORE = path.join(ROOT, 'src', 'app', 'core');
const FILES = ['util.js', 'approval.js', 'interaction.js', 'tools.js'];

function loadCore() {
  const DT = {};
  const sandbox = {
    DT, console, TextEncoder, TextDecoder, Buffer, structuredClone, setTimeout, clearTimeout
  };
  vm.createContext(sandbox);
  for (const f of FILES) {
    const code = fs.readFileSync(path.join(CORE, f), 'utf8');
    vm.runInContext(code, sandbox, { filename: `core/${f}` });
  }
  return DT;
}

const J = (v) => JSON.parse(JSON.stringify(v));

async function expectCode(promise, code) {
  let err;
  let rejected = false;
  try { await promise; } catch (e) { rejected = true; err = e; }
  assert.equal(rejected, true, `期望以 ${code} 拒绝，实际成功`);
  assert.equal(err && err.code, code, `期望错误码 ${code}，实际 ${err && err.code}（${err && err.message}）`);
  return err;
}

function makeEnv(handler) {
  const DT = loadCore();
  const interaction = new DT.Interaction();
  if (handler) interaction.setHandler(handler);
  const approvalCalls = [];
  const approval = new DT.Approval({ handler: async (req) => {
    approvalCalls.push(req);
    return { approved: true, approval: 'policy:auto', policy: 'auto' };
  } });
  const audit = [];
  const tools = new DT.Tools({ approval, audit: (rec) => { audit.push(J(rec)); } });
  DT.registerAskTool(tools, { interaction });
  return { DT, interaction, tools, approvalCalls, audit };
}

test('interactionCore: 问题规范化、id 生成、重复/非法输入被拒绝', () => {
  const DT = loadCore();
  const C = DT.interactionCore;
  const qs = C.normalizeQuestions([
    { question: '  选哪个？ ', options: [{ label: ' A ', description: ' 第一个 ' }, { label: 'B' }] },
    { id: 'custom', question: '还有什么？', allowCustom: false, options: [{ label: 'X' }] }
  ]);
  assert.equal(qs[0].id, 'q1');
  assert.equal(qs[0].question, '选哪个？');
  assert.equal(qs[0].options[0].label, 'A');
  assert.equal(qs[0].allowCustom, true);
  assert.equal(qs[1].id, 'custom');
  assert.equal(qs[1].allowCustom, false);

  assert.throws(() => C.normalizeQuestions([]), (e) => e.code === 'EINVAL');
  assert.throws(() => C.normalizeQuestions([{ question: '' }]), (e) => e.code === 'EINVAL');
  assert.throws(() => C.normalizeQuestions([{ question: 'a', options: [{ label: 'x' }, { label: 'x' }] }]), (e) => e.code === 'EINVAL');
  assert.throws(() => C.normalizeQuestions([{ question: 'a', allowCustom: false }]), (e) => e.code === 'EINVAL');
  assert.throws(() => C.normalizeQuestions(Array.from({ length: 7 }, (_, i) => ({ question: 'q' + i }))), (e) => e.code === 'EINVAL');
});

test('Interaction: 串行、无 handler 不悬挂、回答校验', async () => {
  const { DT, interaction } = makeEnv();
  let res = await interaction.request({ questions: [{ question: '在吗？' }] });
  assert.equal(res.answered, false);
  assert.equal(res.reason, 'unavailable');

  // 队列串行：第一个先等待，第二个 handler 不能被同时调用
  const order = [];
  let releaseFirst;
  interaction.setHandler(async (req) => {
    order.push(req.questions[0].id);
    if (req.questions[0].id === 'a') {
      await new Promise((resolve) => { releaseFirst = resolve; });
    }
    return { answered: true, answers: [{ id: req.questions[0].id, question: req.questions[0].question, selected: [], custom: 'ok' }] };
  });
  const p1 = interaction.request({ questions: [{ id: 'a', question: '第一' }] });
  const p2 = interaction.request({ questions: [{ id: 'b', question: '第二' }] });
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(order, ['a']);
  assert.equal(interaction.pending(), 2);
  releaseFirst();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.deepEqual(order, ['a', 'b']);
  assert.equal(r1.answered, true);
  assert.equal(r1.answers[0].custom, 'ok');
  assert.equal(r2.answered, true);
  assert.equal(interaction.pending(), 0);

  interaction.setHandler(async () => ({ answered: true, answers: [] }));
  res = await interaction.request({ questions: [{ id: 'a', question: '第一' }] });
  assert.equal(res.answered, false);
  assert.equal(res.reason, 'invalid-answer');
});

test('Interaction: abort 信号结束排队请求', async () => {
  const { interaction } = makeEnv(async (req) => {
    await new Promise((r) => setTimeout(r, 30));
    return { answered: true, answers: [{ id: req.questions[0].id, question: 'x', selected: [], custom: 'y' }] };
  });
  const ac = new AbortController();
  const p1 = interaction.request({ questions: [{ id: 'a', question: '第一' }] });
  const p2 = interaction.request({ questions: [{ id: 'b', question: '第二' }], signal: ac.signal });
  ac.abort();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.answered, true);
  assert.equal(r2.answered, false);
  assert.equal(r2.reason, 'aborted');
});

test('ask_user: 通过 Tools.call 注册、读风险不走审批、带会话审计', async () => {
  const { tools, audit, approvalCalls } = makeEnv(async (req) => {
    assert.equal(req.title, '确认一下');
    assert.equal(req.sourceLabel, '会话 sess_abc · 代理 agent_1');
    return {
      answered: true,
      answers: [{ id: 'q1', question: '选哪个？', selected: ['A'], custom: '补充' }]
    };
  });
  assert.equal(tools.has('ask_user'), true);
  const res = await tools.call('ask_user', {
    title: '确认一下',
    questions: [{ question: '选哪个？', options: [{ label: 'A' }, { label: 'B' }] }]
  }, { actor: 'agent', origin: 'agent', sessionId: 'sess_abc', agentId: 'agent_1', depth: 0 });
  assert.equal(res.answered, true);
  assert.equal(res.answers[0].selected[0], 'A');
  assert.equal(J(res.answers[0].custom), '补充');
  assert.equal(approvalCalls.length, 0);
  const rec = audit.find((a) => a.tool === 'ask_user');
  assert.ok(rec);
  assert.equal(rec.actor, 'agent');
  assert.equal(rec.sessionId, 'sess_abc');
  assert.equal(rec.agentId, 'agent_1');
  assert.equal(rec.depth, 0);
  assert.equal(rec.ok, true);
  assert.equal(rec.risk, 'read');
});

test('ask_user: 子代理直接拒绝、不弹窗、不调用 interaction', async () => {
  let called = false;
  const { tools, audit } = makeEnv(async () => {
    called = true;
    return { answered: true, answers: [{ id: 'q1', question: 'x', selected: ['A'], custom: '' }] };
  });
  const err = await expectCode(tools.call('ask_user', {
    questions: [{ id: 'q1', question: 'x', options: [{ label: 'A' }] }]
  }, { actor: 'agent', origin: 'subagent', sessionId: 'child', agentId: 'a2', depth: 1 }), 'EINTERACTION');
  assert.equal(err.reason, 'subagent');
  assert.equal(called, false);
  const rec = audit.find((a) => a.tool === 'ask_user');
  assert.equal(rec.ok, false);
  assert.equal(rec.depth, 1);
});

test('ask_user: 参数非法时拒绝，且审计仍记录失败', async () => {
  let called = false;
  const { tools, audit } = makeEnv(async () => { called = true; return { answered: false, reason: 'x' }; });
  await expectCode(tools.call('ask_user', { questions: [] }, { actor: 'agent', origin: 'agent' }), 'EINVAL');
  assert.equal(called, false);
  assert.equal(audit.filter((a) => a.tool === 'ask_user' && a.ok === false).length, 1);
});
