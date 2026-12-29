/*
 * 拒绝审计（P2-1）+ 删除不自动快照 测试。
 * 运行：node --test tests/audit-snapshot.test.mjs
 *
 * 覆盖：
 *  - EROOT/策略拒绝写 decision:"denied"、outcome:"denied"、ws/path、caller/session；ENOENT/ENOTEMPTY 仍为 allowed+ok:false（outcome:"failed"）；
 *  - 审计 summary 脱敏（写入 content/oldText/newText 等不落审计）；
 *  - auto/confirm 策略 workspace.delete 都直接删除，不自动创建快照、不返回 autoSnapshot；
 *  - 快照故障不阻止删除（不再 fail-closed）；失败/根删除不留快照；审计失败不影响删除结果。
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
const CORE_FILES = ['util.js', 'db.js', 'workspace.js', 'approval.js', 'tools.js'];

const J = (v) => JSON.parse(JSON.stringify(v));

async function expectCode(promise, code) {
  let err;
  let rejected = false;
  try { await promise; } catch (e) { rejected = true; err = e; }
  assert.equal(rejected, true, `期望以 ${code} 拒绝，实际成功`);
  assert.equal(err && err.code, code, `期望错误码 ${code}，实际 ${err && err.code}（${err && err.message}）`);
  return err;
}

function loadCore() {
  const DT = {};
  const sandbox = { DT, console, TextEncoder, TextDecoder, Buffer, structuredClone, setTimeout, clearTimeout };
  vm.createContext(sandbox);
  for (const f of CORE_FILES) {
    vm.runInContext(fs.readFileSync(path.join(CORE_DIR, f), 'utf8'), sandbox, { filename: 'core/' + f });
  }
  return { DT, sandbox };
}

async function makeEnv(opts = {}) {
  const { DT, sandbox } = loadCore();
  const db = DT.createMemoryDB();
  const ws = new DT.Workspace({ db });
  await ws.init();
  await ws.ensureWorkspace('default', '默认空间');
  const audits = [];
  let mode = opts.mode || 'auto';
  const approval = new DT.Approval();
  approval.setHandler(async () => {
    if (mode === 'auto') return { approved: true, reason: '策略 auto：自动放行（仅记审计）', approval: 'policy:auto', policy: 'auto' };
    if (mode === 'confirm') return { approved: true, reason: 'user-approved', approval: 'approved', policy: 'confirm' };
    return { approved: false, reason: '策略 readonly：只读模式，拒绝写操作', approval: 'policy:readonly', policy: 'readonly' };
  });
  const audit = opts.audit || (async (rec) => { audits.push(J(rec)); });
  const tools = new DT.Tools({ approval, audit });
  DT.registerWorkspaceTools(tools, { workspace: ws });
  return {
    DT, db, ws, tools, audits,
    setMode(v) { mode = v; }
  };
}

const AGENT_CTX = { actor: 'agent', origin: 'agent', sessionId: 'sess-A' };

test('audit: EROOT/策略拒绝写 denied + ws/path/session，写入内容不进审计', async () => {
  const env = await makeEnv();
  const { tools, ws, audits } = env;
  await ws.write('default', '/ok.txt', 'keep', {});

  // 1) 审批 auto 放行后，run 阶段 EROOT（删除工作区根）-> denied（不是 allowed）。
  await expectCode(tools.call('workspace.delete', { ws: 'default', path: '/', recursive: true }, AGENT_CTX), 'EROOT');
  let a = audits[audits.length - 1];
  assert.equal(a.tool, 'workspace.delete');
  assert.equal(a.risk, 'danger');
  assert.equal(a.decision, 'denied');
  assert.equal(a.ok, false);
  assert.equal(a.outcome, 'denied');
  assert.equal(a.error, 'EROOT');
  assert.equal(a.ws, 'default');
  assert.equal(a.path, '/');
  assert.equal(a.actor, 'agent');
  assert.equal(a.origin, 'agent');
  assert.equal(a.sessionId, 'sess-A');
  assert.equal(a.approval, 'policy:auto');
  assert.equal(a.policy, 'auto');
  assert.ok(a.argsSummary.includes('/'), '摘要保留目标路径');

  // 2) read 工具 run 阶段路径越根 EROOT -> denied。
  await expectCode(tools.call('workspace.tree', { ws: 'default', path: '../escape' }, AGENT_CTX), 'EROOT');
  a = audits[audits.length - 1];
  assert.equal(a.tool, 'workspace.tree');
  assert.equal(a.decision, 'denied');
  assert.equal(a.outcome, 'denied');
  assert.equal(a.error, 'EROOT');
  assert.equal(a.ws, 'default');
  assert.equal(a.path, '../escape');
  assert.equal(a.sessionId, 'sess-A');

  // 3) readonly 策略拒绝写：denied + policy/approval，敏感 content 不进审计。
  env.setMode('deny');
  const secret = 'SECRET_WRITE_BODY_9f3a';
  await expectCode(tools.call('workspace.write', { ws: 'default', path: '/secret.txt', content: secret }, AGENT_CTX), 'EAPPROVAL');
  a = audits[audits.length - 1];
  assert.equal(a.tool, 'workspace.write');
  assert.equal(a.decision, 'denied');
  assert.equal(a.ok, false);
  assert.equal(a.outcome, 'denied');
  assert.equal(a.error, 'EAPPROVAL');
  assert.equal(a.approval, 'policy:readonly');
  assert.equal(a.policy, 'readonly');
  assert.equal(a.ws, 'default');
  assert.equal(a.path, '/secret.txt');
  assert.equal(a.sessionId, 'sess-A');
  assert.ok(!JSON.stringify(a).includes(secret), '拒绝审计不得包含写入内容');

  // 4) auto 允许的写入：审计仍不包含 content/oldText/newText 等写入片段。
  env.setMode('auto');
  const secret2 = 'SECRET_ALLOWED_BODY_41b2';
  await tools.call('workspace.write', { ws: 'default', path: '/written.txt', content: secret2 }, AGENT_CTX);
  a = audits[audits.length - 1];
  assert.equal(a.tool, 'workspace.write');
  assert.equal(a.decision, 'allowed');
  assert.equal(a.ok, true);
  assert.equal(a.outcome, 'ok');
  assert.equal(a.ws, 'default');
  assert.equal(a.path, '/written.txt');
  assert.ok(!JSON.stringify(a).includes(secret2), '允许审计不得包含写入内容');
  assert.ok(a.argsSummary.includes('已省略'), '摘要对 content 用占位');

  // patch 的 oldText/newText 也不进审计。
  await tools.call('workspace.patch', { ws: 'default', path: '/written.txt', oldText: 'SECRET_ALLOWED_BODY', newText: 'SECRET_NEW_BODY_77' }, AGENT_CTX);
  a = audits[audits.length - 1];
  assert.ok(!JSON.stringify(a).includes('SECRET_ALLOWED_BODY'));
  assert.ok(!JSON.stringify(a).includes('SECRET_NEW_BODY_77'));

  // 5) ENOENT 行为不回归：仍是 allowed + ok:false（不是 denied）。
  await expectCode(tools.call('workspace.read', { ws: 'default', path: '/missing.txt' }, AGENT_CTX), 'ENOENT');
  a = audits[audits.length - 1];
  assert.equal(a.tool, 'workspace.read');
  assert.equal(a.decision, 'allowed');
  assert.equal(a.ok, false);
  assert.equal(a.outcome, 'failed');
  assert.equal(a.error, 'ENOENT');
  assert.equal(a.ws, 'default');
  assert.equal(a.path, '/missing.txt');

  // 6) ENOTEMPTY 行为不回归：仍是 allowed + ok:false。
  await ws.mkdir('default', '/dir');
  await ws.write('default', '/dir/a.txt', 'x', {});
  await expectCode(tools.call('workspace.delete', { ws: 'default', path: '/dir' }, AGENT_CTX), 'ENOTEMPTY');
  a = audits[audits.length - 1];
  assert.equal(a.decision, 'allowed');
  assert.equal(a.ok, false);
  assert.equal(a.outcome, 'failed');
  assert.equal(a.error, 'ENOTEMPTY');
});

test('snapshot: auto 删除目录直接删除，不自动创建快照；审计仍 allowed+ok', async () => {
  const env = await makeEnv();
  const { tools, ws, db } = env;
  await ws.mkdir('default', '/docs');
  await ws.write('default', '/docs/a.txt', 'A', {});
  await ws.mkdir('default', '/docs/sub');
  await ws.write('default', '/docs/sub/b.txt', 'B', {});
  await ws.write('default', '/keep.txt', 'KEEP', {});

  const del = await tools.call('workspace.delete', { ws: 'default', path: '/docs', recursive: true }, AGENT_CTX);
  assert.equal(del.deleted, 4);
  assert.equal(del.deletedEntries, 4, 'deletedEntries 含目录节点总数');
  assert.equal(del.deletedFiles, 2);
  assert.equal(del.deletedDirs, 2);
  assert.equal('autoSnapshot' in del, false, '不再返回 autoSnapshot');
  assert.equal('autoSnapshotNote' in del, false, '不再返回 autoSnapshotNote');

  // 删除已生效，且无关文件未受影响。
  await expectCode(ws.stat('default', '/docs'), 'ENOENT');
  assert.equal((await ws.read('default', '/keep.txt')).content, 'KEEP');

  // 不自动创建快照。
  assert.equal((await ws.listSnapshots('default')).length, 0);
  assert.equal((await db.getAll('snapshots')).length, 0);

  // 普通删除审计仍为 allowed+ok，且不写入已移除的 autoSnapshotId。
  const delAudit = env.audits.find((a) => a.tool === 'workspace.delete' && a.ok === true);
  assert.ok(delAudit);
  assert.equal(delAudit.decision, 'allowed');
  assert.equal(delAudit.outcome, 'ok');
  assert.equal(delAudit.ws, 'default');
  assert.equal(delAudit.path, '/docs');
  assert.equal(delAudit.approval, 'policy:auto');
  assert.equal(delAudit.policy, 'auto');
  assert.equal(delAudit.autoSnapshotId, undefined);
  assert.ok(!JSON.stringify(delAudit).includes('snap_'), '审计不含快照 id');
});

test('snapshot: 快照故障不阻止删除（删除不再依赖自动快照）', async () => {
  const env = await makeEnv();
  const { DT, tools, ws } = env;
  await ws.mkdir('default', '/docs');
  await ws.write('default', '/docs/a.txt', 'A', {});
  ws.snapshot = async function () { throw DT.makeError('ELIMIT', '快照空间不足'); };

  const res = await tools.call('workspace.delete', { ws: 'default', path: '/docs', recursive: true }, AGENT_CTX);
  assert.equal(res.deleted, 2);
  assert.equal('autoSnapshot' in res, false);
  await expectCode(ws.stat('default', '/docs'), 'ENOENT');

  const a = env.audits[env.audits.length - 1];
  assert.equal(a.tool, 'workspace.delete');
  assert.equal(a.decision, 'allowed');
  assert.equal(a.ok, true);
  assert.equal(a.outcome, 'ok');
  assert.equal((await ws.listSnapshots('default')).length, 0);
});

test('snapshot: confirm/auto 都不自动快照；失败/根删除不留快照；单文件删除只删目标', async () => {
  const env = await makeEnv();
  const { tools, ws } = env;

  // confirm：仍按人工确认，不自动快照。
  await ws.mkdir('default', '/c');
  await ws.write('default', '/c/a.txt', 'A', {});
  env.setMode('confirm');
  const delConfirm = await tools.call('workspace.delete', { ws: 'default', path: '/c', recursive: true }, AGENT_CTX);
  assert.equal(delConfirm.deleted, 2);
  assert.equal(delConfirm.deletedEntries, 2);
  assert.equal(delConfirm.deletedFiles, 1);
  assert.equal(delConfirm.deletedDirs, 1);
  assert.equal('autoSnapshot' in delConfirm, false);
  assert.equal((await ws.listSnapshots('default')).length, 0);
  const confirmAudit = env.audits[env.audits.length - 1];
  assert.equal(confirmAudit.approval, 'approved');
  assert.equal(confirmAudit.policy, 'confirm');

  // auto 下：删除不存在目标 / 非空目录未 recursive / 根目录，失败也不留快照。
  env.setMode('auto');
  await ws.mkdir('default', '/d');
  await ws.write('default', '/d/a.txt', 'A', {});
  await expectCode(tools.call('workspace.delete', { ws: 'default', path: '/nope' }, AGENT_CTX), 'ENOENT');
  await expectCode(tools.call('workspace.delete', { ws: 'default', path: '/d' }, AGENT_CTX), 'ENOTEMPTY');
  await expectCode(tools.call('workspace.delete', { ws: 'default', path: '/' }, AGENT_CTX), 'EROOT');
  assert.equal((await ws.listSnapshots('default')).length, 0);

  // auto 单文件删除：直接删除，不创建任何快照，同目录其他文件不受影响。
  await ws.write('default', '/d/b.txt', 'B', {});
  const delFile = await tools.call('workspace.delete', { ws: 'default', path: '/d/b.txt' }, AGENT_CTX);
  assert.equal(delFile.deleted, 1);
  assert.equal(delFile.deletedEntries, 1);
  assert.equal(delFile.deletedFiles, 1);
  assert.equal(delFile.deletedDirs, 0);
  assert.equal('autoSnapshot' in delFile, false);
  assert.equal((await ws.listSnapshots('default')).length, 0);
  assert.equal((await ws.read('default', '/d/a.txt')).content, 'A');
});

test('snapshot: 审计写入失败不影响删除结果', async () => {
  const env = await makeEnv({
    async audit() { throw new Error('audit down'); }
  });
  const { tools, ws } = env;
  await ws.write('default', '/x.txt', 'X', {});
  const res = await tools.call('workspace.delete', { ws: 'default', path: '/x.txt' }, AGENT_CTX);
  assert.equal(res.deleted, 1);
  assert.equal('autoSnapshot' in res, false);
  assert.equal((await ws.listSnapshots('default')).length, 0);
  await expectCode(ws.stat('default', '/x.txt'), 'ENOENT');
});

test('audit: buildDeniedAudit/auditMeta 只保留目标定位字段，不接受参数内容/调用方摘要', () => {
  const { DT } = loadCore();
  const meta = DT.auditMeta;
  assert.equal(typeof meta.buildDeniedAudit, 'function');

  // 参数摘要：写入/编辑类字段一律占位。
  const summary = meta.summarizeArgs({
    ws: 'default', path: '/a.txt',
    content: 'SECRET_CONTENT',
    oldText: 'SECRET_OLD', newText: 'SECRET_NEW',
    edits: [{ oldText: 'SECRET_EDIT_OLD', newText: 'SECRET_EDIT_NEW' }],
    data: 'SECRET_IMPORT_DATA', code: 'SECRET_CODE'
  });
  for (const s of ['SECRET_CONTENT', 'SECRET_OLD', 'SECRET_NEW', 'SECRET_EDIT_OLD', 'SECRET_EDIT_NEW', 'SECRET_IMPORT_DATA', 'SECRET_CODE']) {
    assert.ok(!summary.includes(s), '摘要不得包含: ' + s);
  }
  assert.ok(summary.includes('/a.txt'));
  assert.ok(summary.includes('已省略'));
  const t = meta.extractTarget({ ws: 'logs', path: '/x', from: '/a', to: '/b', dir: '/d', content: 'SECRET' });
  assert.deepEqual(J(t), { ws: 'logs', path: '/x', from: '/a', to: '/b', dir: '/d' });

  // prepare 阶段拒绝（未进入 Tools.call）：denied + 目标 + 错误码，不含参数内容/调用方摘要。
  const rec = meta.buildDeniedAudit({
    tool: 'workspace.list', risk: 'read', actor: 'agent', origin: 'agent',
    sessionId: 'sess-A', agentId: 'agent_1', depth: 0, requestId: 'req-1',
    args: { ws: 'logs', path: '/', content: 'SECRET_PREPARE_BODY' },
    summary: 'CALLER_SUPPLIED_SUMMARY_SECRET',
    error: 'EROOT', errorMessage: '只能操作会话工作区（default）', reason: 'workspace_not_current'
  });
  assert.equal(rec.decision, 'denied');
  assert.equal(rec.ok, false);
  assert.equal(rec.outcome, 'denied');
  assert.equal(rec.tool, 'workspace.list');
  assert.equal(rec.risk, 'read');
  assert.equal(rec.actor, 'agent');
  assert.equal(rec.origin, 'agent');
  assert.equal(rec.sessionId, 'sess-A');
  assert.equal(rec.agentId, 'agent_1');
  assert.equal(rec.requestId, 'req-1');
  assert.equal(rec.error, 'EROOT');
  assert.equal(rec.reason, 'workspace_not_current');
  assert.equal(rec.ws, 'logs');
  assert.equal(rec.path, '/');
  assert.equal(rec.summary, 'ws=logs path=/');
  assert.equal(rec.argsSummary, 'ws=logs path=/');
  assert.equal(rec.approval, 'precheck');
  const all = JSON.stringify(rec);
  for (const secret of ['SECRET_PREPARE_BODY', 'CALLER_SUPPLIED_SUMMARY_SECRET']) {
    assert.ok(!all.includes(secret), 'denied 审计不得包含: ' + secret);
  }

  // 显式 target 优先，且同样只取定位字段。
  const rec2 = meta.buildDeniedAudit({
    tool: 'workspace.delete', risk: 'danger', target: { ws: 'default', path: '/x', from: '/a', to: '/b' },
    args: { ws: 'ignored', path: '/ignored', content: 'SECRET_2' }, error: 'EROOT'
  });
  assert.equal(rec2.ws, 'default');
  assert.equal(rec2.path, '/x');
  assert.equal(rec2.from, '/a');
  assert.equal(rec2.to, '/b');
  assert.equal(rec2.summary, 'ws=default path=/x from=/a to=/b');
  assert.ok(!JSON.stringify(rec2).includes('SECRET_2'));

  // 无目标字段：summary 为空，不携带任何参数内容。
  const rec3 = meta.buildDeniedAudit({ tool: 'x', args: { query: 'SECRET_QUERY' }, error: 'EINVAL' });
  assert.equal(rec3.summary, '');
  assert.ok(!JSON.stringify(rec3).includes('SECRET_QUERY'));
});
