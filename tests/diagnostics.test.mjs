/*
 * data.diagnostics 隔离（P1-2）+ 用户侧数据诊断不回归测试。
 * 运行：node --test tests/diagnostics.test.mjs
 *
 * 覆盖：Agent 调用只返回当前会话审计（无会话则空）、不返回旧审计 summary/写入片段；
 *       localStorage 只返回 devtool/本系统前缀键 + 聚合计数；IDB 只返回 devtool 库 + 聚合计数；
 *       用户侧 collect() 仍保留完整只读诊断（面板不坏）。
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
const DATA_JS = path.join(ROOT, 'src', 'app', 'ui', 'data.js');
const CORE_FILES = ['util.js', 'db.js', 'workspace.js', 'approval.js', 'tools.js'];

const J = (v) => JSON.parse(JSON.stringify(v));

function loadCore() {
  const DT = {};
  const sandbox = { DT, console, TextEncoder, TextDecoder, Buffer, structuredClone, setTimeout, clearTimeout };
  vm.createContext(sandbox);
  for (const f of CORE_FILES) {
    vm.runInContext(fs.readFileSync(path.join(CORE_DIR, f), 'utf8'), sandbox, { filename: 'core/' + f });
  }
  return { DT, sandbox };
}

function makeLocalStorage(obj) {
  const keys = Object.keys(obj);
  return {
    length: keys.length,
    key(i) { return i >= 0 && i < keys.length ? keys[i] : null; },
    getItem(k) { return Object.prototype.hasOwnProperty.call(obj, k) ? obj[k] : null; }
  };
}

async function makeEnv() {
  const { DT, sandbox } = loadCore();
  const db = DT.createMemoryDB();
  const ws = new DT.Workspace({ db });
  await ws.init();
  await ws.ensureWorkspace('default', '默认空间');
  await ws.ensureWorkspace('agent-files', '聊天附件');
  await ws.ensureWorkspace('logs', '运行日志');
  await ws.ensureWorkspace('private', '私有空间');
  await ws.write('default', '/a.txt', 'DEFAULT_BODY');
  await ws.write('private', '/secret.txt', 'PRIVATE_WORKSPACE_SECRET');
  await ws.write('logs', '/run.log', 'LOG_BODY');
  await ws.write('agent-files', '/uploads/pic.txt', 'ATTACH_BODY');
  await ws.write('_self', '/src/app.js', 'SELF_BODY');
  const audits = [];
  let auditSeq = 0;
  const audit = async (rec) => {
    const id = rec && rec.id ? rec.id : ('audit_' + (++auditSeq));
    const record = Object.assign({ id }, rec || {});
    await db.put('audit', id, record);
    audits.push(record);
  };
  const approval = new DT.Approval();
  approval.setHandler(async () => ({ approved: true, approval: 'policy:auto', policy: 'auto' }));
  const tools = new DT.Tools({ approval, audit });
  DT.registerWorkspaceTools(tools, { workspace: ws });
  DT.workspace = ws;
  DT.tools = tools;
  DT.services = { db, workspace: ws, tools, approval, audit };

  // 用户侧 data.js 的最小 uiShared 桩（只测试 collect/tool，不渲染 DOM）。
  DT.uiShared = {
    h() { return { appendChild() {}, addEventListener() {}, setAttribute() {}, classList: { toggle() {} }, textContent: '' }; },
    toast() {},
    confirm: async () => false,
    errMsg(e) { return (e && e.code ? '[' + e.code + '] ' : '') + (e && e.message ? e.message : String(e)); },
    fmtSize() { return '0 B'; },
    byteLen(s) { return Buffer.byteLength(String(s), 'utf8'); },
    downloadText() { return false; },
    copyText: async () => false,
    readFileText: async () => '',
    dbAll(store) { return db.getAll(store); },
    downloadState: { used: false }
  };
  DT.UI = { registerPanel() {} };

  // 宿主 localStorage：devtool/本系统键 + 其他应用键（值带标记，绝不应被 Agent 返回）。
  const ls = {
    'devtool.v2.theme': 'dark',
    'devtool.v2.payload': 'PAYLOAD_VALUE_SHOULD_NOT_LEAK',
    'devtool-agent.ui.activeSession': 'sessA',
    'ft_devtool_revive_enabled': 'false',
    'ft_revive_enabled': 'false',
    'ft_gateway_data': 'SECRET_FT_GATEWAY',
    'ft_bak_loader_last': 'SECRET_FT_BAK_LOADER',
    'ft_state_editor_recent': 'SECRET_FT_STATE_EDITOR',
    'ft_ag_full_trust': 'SECRET_FT_FULL_TRUST',
    'otherAppA.save': 'SECRET_OTHERA',
    'other-app-b.characters': 'SECRET_OTHERB',
    'otherAppC_uid': 'SECRET_OTHERC',
    'other-app-d.state': 'SECRET_OTHERD',
    'other.app': 'SECRET_OTHER'
  };
  sandbox.localStorage = makeLocalStorage(ls);
  const idbs = [
    { name: 'devtool-v2', version: 1 },
    { name: 'devtool-agent', version: 1 },
    { name: 'devtool-agent-settings', version: 1 },
    { name: 'otherAppADB', version: 3 },
    { name: 'otherAppBDB', version: 2 },
    { name: 'otherAppCDB', version: 1 },
    { name: 'otherAppDDB', version: 1 }
  ];
  sandbox.indexedDB = { databases: async () => idbs };

  vm.runInContext(fs.readFileSync(DATA_JS, 'utf8'), sandbox, { filename: 'ui/data.js' });
  // data.js 在下一 tick 注册 data.diagnostics；等待注册完成。
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(tools.has('data.diagnostics'), 'data.diagnostics 应已注册进 Tools');

  return { DT, db, ws, tools, audits, ls, idbs };
}

async function seedAudits(db) {
  await db.put('audit', 'a-old-sessA', {
    id: 'a-old-sessA', at: '2026-12-26T01:00:00.000Z', actor: 'agent', origin: 'agent',
    tool: 'workspace.write', risk: 'write', decision: 'allowed', ok: true, sessionId: 'sessA',
    argsSummary: '{"ws":"default","path":"/a.txt","content":"SECRET_OLD_WRITE"}',
    summary: '{"ws":"default","path":"/a.txt","content":"SECRET_OLD_WRITE"}'
  });
  await db.put('audit', 'a-deny-sessA', {
    id: 'a-deny-sessA', at: '2026-12-26T02:00:00.000Z', actor: 'agent', origin: 'agent',
    tool: 'workspace.list', risk: 'read', decision: 'denied', ok: false, error: 'EROOT',
    reason: 'workspace_not_current', sessionId: 'sessA', ws: 'logs', path: '/',
    summary: 'IGNORE_THIS_STORED_SUMMARY', argsSummary: '{"ws":"logs"}'
  });
  await db.put('audit', 'a-fail-sessA', {
    id: 'a-fail-sessA', at: '2026-12-26T02:30:00.000Z', actor: 'agent', origin: 'agent',
    tool: 'workspace.delete', risk: 'danger', decision: 'allowed', ok: false, outcome: 'failed',
    error: 'ENOENT', sessionId: 'sessA', ws: 'default', path: '/missing.txt'
  });
  await db.put('audit', 'a-other-sessB', {
    id: 'a-other-sessB', at: '2026-12-26T03:00:00.000Z', actor: 'agent', origin: 'agent',
    tool: 'workspace.read', risk: 'read', decision: 'allowed', ok: true, sessionId: 'sessB',
    summary: '{"ws":"default","path":"/secret-b.txt","content":"SECRET_OTHER_SESSION"}'
  });
  await db.put('audit', 'a-nosession', {
    id: 'a-nosession', at: '2026-12-26T04:00:00.000Z', actor: 'human', origin: 'ui',
    tool: 'workspace.write', risk: 'write', decision: 'allowed', ok: true,
    summary: '{"ws":"default","path":"/x.txt","content":"SECRET_NO_SESSION"}'
  });
}

test('diagnostics: Agent 调用只返回当前会话审计，且不带写入片段/旧 summary', async () => {
  const env = await makeEnv();
  await seedAudits(env.db);
  const res = await env.tools.call('data.diagnostics', {}, { actor: 'agent', origin: 'agent', sessionId: 'sessA' });
  const r = J(res);

  assert.equal(r.scope, 'agent');
  assert.equal(r.auditScope.scope, 'session');
  assert.equal(r.auditScope.sessionIdProvided, true);
  assert.equal(r.counts.audit, 3, '只统计当前会话审计');
  assert.equal(r.recentAudit.length, 3);
  assert.ok(r.recentAudit.every((a) => a.sessionId === 'sessA'));
  assert.ok(!r.recentAudit.some((a) => a.sessionId === 'sessB'));

  // 旧审计 summary/argsSummary 含写入片段：Agent 返回不得带出。
  const all = JSON.stringify(r);
  for (const secret of ['SECRET_OLD_WRITE', 'SECRET_OTHER_SESSION', 'SECRET_NO_SESSION', 'IGNORE_THIS_STORED_SUMMARY']) {
    assert.ok(!all.includes(secret), 'Agent 诊断不得包含: ' + secret);
  }
  for (const a of r.recentAudit) {
    assert.equal('argsSummary' in a, false, 'Agent 审计不返回 argsSummary');
    assert.equal('errorMessage' in a, false, 'Agent 审计不返回 errorMessage');
  }

  // 新格式拒绝记录：结构化字段保留，summary 只由 ws/path 等目标拼出。
  const deny = r.recentAudit.find((a) => a.id === 'a-deny-sessA');
  assert.ok(deny);
  assert.equal(deny.decision, 'denied');
  assert.equal(deny.outcome, 'denied');
  assert.equal(deny.error, 'EROOT');
  assert.equal(deny.ws, 'logs');
  assert.equal(deny.path, '/');
  assert.equal(deny.summary, 'ws=logs path=/');

  // 成功记录（旧格式无结构化目标）：summary 为空，不沿用旧内容。
  const old = r.recentAudit.find((a) => a.id === 'a-old-sessA');
  assert.ok(old);
  assert.equal(old.summary, '');
  assert.equal(old.outcome, 'ok');

  // handler 层执行失败：策略放行（decision=allowed）+ outcome=failed，与 denied 区分。
  const fail = r.recentAudit.find((a) => a.id === 'a-fail-sessA');
  assert.ok(fail);
  assert.equal(fail.decision, 'allowed');
  assert.equal(fail.ok, false);
  assert.equal(fail.outcome, 'failed');
  assert.equal(fail.error, 'ENOENT');
});

test('diagnostics: 无 sessionId 时不返回任何审计（含无 sessionId 的历史记录）', async () => {
  const env = await makeEnv();
  await seedAudits(env.db);
  const res = await env.tools.call('data.diagnostics', {}, { actor: 'agent', origin: 'agent' });
  const r = J(res);
  assert.equal(r.auditScope.scope, 'session');
  assert.equal(r.auditScope.sessionIdProvided, false);
  assert.equal(r.counts.audit, 0);
  assert.equal(r.recentAudit.length, 0);
  assert.ok(r.notes.some((n) => n.includes('未提供会话上下文')));
  const all = JSON.stringify(r);
  for (const secret of ['SECRET_OLD_WRITE', 'SECRET_OTHER_SESSION', 'SECRET_NO_SESSION', 'IGNORE_THIS_STORED_SUMMARY']) {
    assert.ok(!all.includes(secret));
  }
});

test('diagnostics: Agent 返回的 localStorage/IDB 只含 devtool 白名单键与聚合计数', async () => {
  const env = await makeEnv();
  const res = await env.tools.call('data.diagnostics', {}, { actor: 'agent', origin: 'agent', sessionId: 'sessA' });
  const r = J(res);

  const lsKeys = r.localStorageKeys.map((k) => k.key).sort();
  assert.deepEqual(lsKeys, [
    'devtool-agent.ui.activeSession',
    'devtool.v2.payload',
    'devtool.v2.theme'
  ]);
  assert.equal(r.localStorageTotal, 14);
  assert.equal(r.localStorageDevtoolCount, 3);
  assert.equal(r.localStorageOtherCount, 11);
  assert.equal(r.localStorageFiltered, true);
  assert.deepEqual(Array.from(r.localStorageWhitelist), [
    'devtool.v2.payload',
    'devtool.v2.theme',
    'devtool-agent.ui.activeSession'
  ]);
  // 只返回键名/长度，不返回值。
  for (const k of r.localStorageKeys) {
    assert.equal('value' in k, false);
    assert.equal(typeof k.chars, 'number');
    assert.equal(typeof k.bytes, 'number');
  }

  assert.deepEqual(r.idbDatabases.map((d) => d.name).sort(), [
    'devtool-agent',
    'devtool-agent-settings',
    'devtool-v2'
  ]);
  assert.equal(r.idbTotal, 7);
  assert.equal(r.idbDevtoolCount, 3);
  assert.equal(r.idbOtherCount, 4);
  assert.equal(r.idbFiltered, true);

  const all = JSON.stringify(r);
  for (const hidden of ['otherAppA', 'other-app-b', 'otherAppC', 'other-app-d', 'other.app', 'ft_', 'SECRET_', 'PAYLOAD_VALUE_SHOULD_NOT_LEAK']) {
    assert.ok(!all.includes(hidden), 'Agent 诊断不得包含其他应用/值: ' + hidden);
  }
});

test('diagnostics: Agent 的 workspaces 只含当前绑定工作区与只读共享空间的最小元数据', async () => {
  const env = await makeEnv();
  const res = await env.tools.call('data.diagnostics', {}, {
    actor: 'agent', origin: 'agent', sessionId: 'sessA',
    spaceId: 'default', workspaceRoot: '/'
  });
  const r = J(res);
  const byId = Object.fromEntries(r.workspaces.map((w) => [w.id, w]));
  assert.deepEqual(Object.keys(byId).sort(), ['_self', 'agent-files', 'default', 'logs']);
  assert.ok(!r.workspaces.some((w) => w.id === 'private'), '不得暴露其他用户工作区');
  assert.equal(byId.default.current, true);
  assert.equal(byId.default.readOnly, false);
  assert.equal(byId.default.rootPath, '/');
  assert.equal(byId.default.files, 1);
  // 当前工作区也只给最小元数据：不回 createdAt/updatedAt/bytes/lastActivity。
  for (const hidden of ['createdAt', 'updatedAt', 'bytes', 'lastActivity', 'snaps']) {
    assert.equal(hidden in byId.default, false, '当前工作区最小字段不含 ' + hidden);
  }
  // 共享只读空间只回 files/dirs 聚合计数：不含名称/bytes/lastActivity/时间。
  for (const id of ['agent-files', 'logs', '_self']) {
    const w = byId[id];
    assert.equal(w.readOnly, true);
    assert.equal(typeof w.files, 'number');
    assert.equal(typeof w.dirs, 'number');
    assert.ok(w.files >= 1, id + ' 聚合计数应包含文件');
    for (const hidden of ['name', 'bytes', 'lastActivity', 'createdAt', 'updatedAt', 'snaps']) {
      assert.equal(hidden in w, false, id + ' 最小字段不含 ' + hidden);
    }
  }
  // 顶层字节只算当前绑定工作区，不含共享空间或私有工作区。
  assert.equal(r.bytes, Buffer.byteLength('DEFAULT_BODY', 'utf8'));
  const all = JSON.stringify(r);
  for (const hidden of ['PRIVATE_WORKSPACE_SECRET', 'LOG_BODY', 'ATTACH_BODY', 'SELF_BODY']) {
    assert.ok(!all.includes(hidden), 'Agent 诊断不得返回文件内容: ' + hidden);
  }
  // 未提供绑定上下文时不会猜测其他用户工作区。
  const res2 = await env.tools.call('data.diagnostics', {}, { actor: 'agent', origin: 'agent', sessionId: 'sessA' });
  const r2 = J(res2);
  assert.ok(!r2.workspaces.some((w) => w.id === 'default' || w.id === 'private'));
  assert.ok(r2.workspaces.every((w) => w.readOnly === true));
});

test('diagnostics: 用户侧 collect() 仍返回完整只读诊断（面板不回归）', async () => {
  const env = await makeEnv();
  await seedAudits(env.db);
  assert.equal(typeof env.DT.dataDiagnostics.collect, 'function');
  const d = J(await env.DT.dataDiagnostics.collect());
  assert.equal(d.auditScope.scope, 'all');
  assert.equal(d.audits.length, 5);
  assert.ok(d.audits.some((a) => a.summary.includes('SECRET_OLD_WRITE')), '用户侧数据页保留完整审计摘要');
  const userFail = d.audits.find((a) => a.id === 'a-fail-sessA');
  assert.ok(userFail);
  assert.equal(userFail.decision, 'allowed');
  assert.equal(userFail.outcome, 'failed');
  assert.equal(d.localStorage.length, 14, '用户侧保留完整 localStorage 键名列表');
  assert.ok(d.localStorage.some((k) => k.key === 'otherAppA.save'));
  assert.ok(d.localStorage.some((k) => k.key === 'ft_state_editor_recent'), '旧 FT 迁移键在用户侧诊断保留');
  assert.equal(d.idbDatabases.length, 7, '用户侧保留完整 IDB 库名列表');
  assert.ok(d.idbDatabases.some((x) => x.name === 'otherAppADB'));
  // 值仍不可读：localStorage 项只有 key/chars/bytes/kind。
  for (const k of d.localStorage) assert.equal('value' in k, false);
  // Agent 包装也保留同一过滤规则。
  const a = J(await env.DT.dataDiagnostics.collectForAgent('sessA', { spaceId: 'default', workspaceRoot: '/' }));
  assert.equal(a.audits.length, 3);
  const agentFail = a.audits.find((x) => x.id === 'a-fail-sessA');
  assert.ok(agentFail);
  assert.equal(agentFail.outcome, 'failed');
  assert.equal(a.localStorage.length, 3);
  assert.equal(a.idbDatabases.length, 3);
  assert.ok(a.workspaces.some((w) => w.id === 'default' && w.current === true));
  assert.ok(!a.workspaces.some((w) => w.id === 'private'));
});
