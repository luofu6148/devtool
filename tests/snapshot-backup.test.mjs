/*
 * 简化快照备份区测试：单文件/文件夹快照、全局配额、稳定 ws id、不自动创建/清理、
 * 文件级恢复 restoreFile、读取/反查、导入全局配额、工具审批与 alwaysConfirm 硬门槛。
 * 运行：node --test tests/snapshot-backup.test.mjs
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
const CORE_FILES = ['util.js', 'db.js', 'workspace.js', 'approval.js', 'policy.js', 'tools.js'];

const J = (v) => JSON.parse(JSON.stringify(v));

async function expectCode(promise, code) {
  let err;
  let rejected = false;
  try { await promise; } catch (e) { rejected = true; err = e; }
  assert.equal(rejected, true, `期望以 ${code} 拒绝，实际成功`);
  assert.equal(err && err.code, code, `期望错误码 ${code}，实际 ${err && err.code}（${err && err.message}）`);
  return err;
}

function loadCore(withApp = false) {
  const DT = {};
  const sandbox = { DT, console, TextEncoder, TextDecoder, Buffer, structuredClone, setTimeout, clearTimeout };
  vm.createContext(sandbox);
  const files = withApp ? CORE_FILES.concat(['app.js']) : CORE_FILES;
  for (const f of files) {
    const rel = f === 'app.js' ? path.join(ROOT, 'src', 'app', 'app.js') : path.join(CORE_DIR, f);
    vm.runInContext(fs.readFileSync(rel, 'utf8'), sandbox, { filename: f });
  }
  return { DT, sandbox };
}

async function makeCore(opts = {}) {
  const { DT } = loadCore();
  const db = DT.createMemoryDB();
  const ws = new DT.Workspace({ db, ...opts });
  await ws.init();
  await ws.ensureWorkspace('default', '默认空间');
  return { DT, db, ws };
}

async function makeToolEnv(opts = {}) {
  const { DT } = loadCore(true);
  const db = DT.createMemoryDB();
  const ws = new DT.Workspace({ db, ...opts });
  await ws.init();
  await ws.ensureWorkspace('default', '默认空间');
  DT.appState.settings = { approvalPolicy: 'auto' };
  const approvals = [];
  const audits = [];
  let modalAsks = 0;
  const approval = new DT.Approval();
  approval.setHandler(async (req) => {
    approvals.push(J(req));
    const d = DT.app.decideApproval(req);
    if (d.action === 'allow') return { approved: true, reason: d.reason, approval: 'policy:' + d.policy, policy: d.policy };
    if (d.action === 'deny') return { approved: false, reason: d.reason, approval: 'policy:' + d.policy, policy: d.policy };
    modalAsks++;
    return { approved: true, reason: 'user-approved', approval: 'approved', policy: d.policy };
  });
  const tools = new DT.Tools({ approval, audit: (rec) => { audits.push(J(rec)); } });
  DT.registerWorkspaceTools(tools, { workspace: ws });
  return {
    DT, db, ws, tools, approvals, audits,
    modalAsks: () => modalAsks,
    setPolicy(p) { DT.appState.settings.approvalPolicy = p; }
  };
}

test('snapshot: 单文件只含该文件（fileCount=1）；元数据 bytes/来源；稳定 ws id 不受改名影响；path 反查', async () => {
  const { ws } = await makeCore();
  const created = await ws.createWorkspace({ name: '项目' });
  const wsId = created.id;
  await ws.write(wsId, '/a.txt', 'hello');
  await ws.write(wsId, '/dir/b.txt', 'world');

  const snap = await ws.snapshot(wsId, 'only-a', { paths: ['/a.txt'], createdBy: 'agent', createdBySessionId: 'sess-1' });
  assert.equal(snap.fileCount, 1);
  assert.deepEqual(J(snap.files.map((f) => f.path)), ['/a.txt'], '单文件快照只含该文件，不含父目录/其他文件');
  assert.equal(snap.bytes, 5);
  assert.equal(snap.createdBy, 'agent');
  assert.equal(snap.createdBySessionId, 'sess-1');
  assert.equal(snap.ws, wsId);

  const list = await ws.listSnapshots(wsId);
  assert.equal(list.length, 1);
  assert.equal(list[0].fileCount, 1);
  assert.equal(list[0].bytes, 5);
  assert.equal(list[0].source, 'agent');
  assert.equal(list[0].auto, false);
  assert.equal('files' in list[0], false);

  // 工作区改名不影响快照（快照按稳定 ws id 归属，不按名称做 key）
  await ws.renameWorkspace(wsId, '改了名字');
  const afterName = await ws.listSnapshots(wsId);
  assert.equal(afterName.length, 1);
  assert.equal(afterName[0].ws, wsId);
  assert.equal((await ws.getSnapshot(wsId, snap.id)).ws, wsId);

  // path 反查：包含该路径的版本
  const hit = await ws.listSnapshots(wsId, { path: '/a.txt' });
  assert.equal(hit.length, 1);
  assert.equal(hit[0].id, snap.id);
  assert.ok(hit[0].matches.includes('/a.txt'));
  assert.equal((await ws.listSnapshots(wsId, { path: '/dir/b.txt' })).length, 0);

  // 读取：文件内容 / 隐式根目录列表
  const file = await ws.readSnapshot(wsId, snap.id, '/a.txt');
  assert.equal(file.type, 'file');
  assert.equal(file.content, 'hello');
  assert.equal(file.encoding, 'utf8');
  const dir = await ws.readSnapshot(wsId, snap.id, '/');
  assert.equal(dir.type, 'dir');
  assert.deepEqual(J(dir.entries.map((e) => e.path)), ['/a.txt']);

  // 其他工作区不能读/取/删该快照
  const other = await ws.createWorkspace({ name: 'other' });
  await expectCode(ws.getSnapshot(other.id, snap.id), 'EINVAL');
  await expectCode(ws.readSnapshot(other.id, snap.id, '/a.txt'), 'EINVAL');
  await expectCode(ws.deleteSnapshot(other.id, snap.id), 'EINVAL');
  await expectCode(ws.restoreSnapshotFile(other.id, snap.id, '/a.txt'), 'EINVAL');
});

test('snapshot 计数：fileCount 仅 type=file；dirCount/entryCount；旧快照按 files 重算；根目录读取仍含目录条目', async () => {
  const { ws, db } = await makeCore();
  const w = await ws.createWorkspace({ name: '计数' });
  await ws.write(w.id, '/docs/readme.md', 'one');
  await ws.write(w.id, '/docs/guide.md', 'two');
  await ws.write(w.id, '/root.txt', 'r');

  // 只快照 /docs 子树：files = /docs(dir) + 两个文件；不再把目录算进 fileCount
  const docsSnap = await ws.snapshot(w.id, 'docs', { paths: ['/docs'] });
  assert.equal(docsSnap.fileCount, 2);
  assert.equal(docsSnap.dirCount, 1);
  assert.equal(docsSnap.entryCount, 3);
  assert.equal(docsSnap.files.length, 3);
  assert.ok(docsSnap.files.some((f) => f.path === '/docs' && f.type === 'dir'), 'files 保留目录条目');

  const listed = await ws.listSnapshots(w.id);
  assert.equal(listed[0].fileCount, 2);
  assert.equal(listed[0].dirCount, 1);
  assert.equal(listed[0].entryCount, 3);

  // 根目录读取语义不变：仍返回直接子目录 /docs（不会被计数逻辑删掉）
  const rootRead = await ws.readSnapshot(w.id, docsSnap.id, '/');
  assert.equal(rootRead.type, 'dir');
  assert.deepEqual(J(rootRead.entries.map((e) => e.path)), ['/docs']);
  assert.equal(rootRead.entries[0].type, 'dir');
  assert.equal(rootRead.snapshot.fileCount, 2);
  assert.equal(rootRead.snapshot.dirCount, 1);
  assert.equal(rootRead.snapshot.entryCount, 3);

  // 整空间快照：根目录 / 本身也是 dir 条目，fileCount 仍只数文件
  const wholeSnap = await ws.snapshot(w.id, 'all');
  assert.equal(wholeSnap.fileCount, 3);
  assert.equal(wholeSnap.dirCount, 2); // / 与 /docs
  assert.equal(wholeSnap.entryCount, 5);

  // 模拟旧快照：库里 fileCount 被写成 files.length（含目录），且没有 dirCount/entryCount
  const raw = await db.get('snapshots', docsSnap.id);
  raw.fileCount = raw.files.length;
  delete raw.dirCount;
  delete raw.entryCount;
  await db.put('snapshots', docsSnap.id, raw);

  const legacyList = await ws.listSnapshots(w.id);
  const legacyMeta = legacyList.find((s) => s.id === docsSnap.id);
  assert.equal(legacyMeta.fileCount, 2, '旧 fileCount 按 files 重算');
  assert.equal(legacyMeta.dirCount, 1);
  assert.equal(legacyMeta.entryCount, 3);
  const legacyGet = await ws.getSnapshot(w.id, docsSnap.id);
  assert.equal(legacyGet.fileCount, 2);
  assert.equal(legacyGet.dirCount, 1);
  assert.equal(legacyGet.entryCount, 3);
  const legacyGetAny = await ws.getSnapshotById(docsSnap.id);
  assert.equal(legacyGetAny.fileCount, 2);
  const legacyRead = await ws.readSnapshotAny(docsSnap.id, '/');
  assert.equal(legacyRead.snapshot.fileCount, 2);
  assert.equal(legacyRead.snapshot.dirCount, 1);
  assert.equal(legacyRead.snapshot.entryCount, 3);
  const legacyFile = await ws.readSnapshotAny(docsSnap.id, '/docs/readme.md');
  assert.equal(legacyFile.snapshot.fileCount, 2);

  // 删除返回值也按同一口径（不再返回 files.length）
  const deleted = await ws.deleteSnapshotById(docsSnap.id);
  assert.equal(deleted.fileCount, 2);
  assert.equal(deleted.dirCount, 1);
  assert.equal(deleted.entryCount, 3);

  // 导入旧快照时同样按 files 重算，不信任导出数据里的旧 fileCount
  const rawWhole = await db.get('snapshots', wholeSnap.id);
  rawWhole.fileCount = rawWhole.files.length;
  await db.put('snapshots', wholeSnap.id, rawWhole);
  const exp = await ws.exportWorkspace(w.id, { includeSnapshots: true });
  assert.equal(exp.snapshots[0].fileCount, 3, '导出旧快照也归一化计数');
  assert.equal(exp.snapshots[0].dirCount, 2);
  assert.equal(exp.snapshots[0].entryCount, 5);
  exp.snapshots[0].fileCount = exp.snapshots[0].files.length;
  const imported = await ws.importWorkspace(exp);
  const importedMeta = (await ws.listSnapshots(imported.id))[0];
  assert.equal(importedMeta.fileCount, 3);
  assert.equal(importedMeta.dirCount, 2);
  assert.equal(importedMeta.entryCount, 5);
});

test('snapshot: 全局备份区数量/字节配额跨工作区生效，删除快照释放配额；特殊空间拒绝新快照', async () => {
  const { ws } = await makeCore({ maxSnapshots: 3, maxSnapshotTotalBytes: 1024 * 1024 });
  const a = await ws.createWorkspace({ name: 'A' });
  const b = await ws.createWorkspace({ name: 'B' });
  await ws.write(a.id, '/a.txt', 'a');
  await ws.write(b.id, '/b.txt', 'b');
  await ws.snapshot(a.id, 'a1');
  const s2 = await ws.snapshot(b.id, 'b1');
  const s3 = await ws.snapshot(a.id, 'a2');
  const err = await expectCode(ws.snapshot(b.id, 'b2'), 'ELIMIT');
  assert.equal(err.reason, 'snapshot_quota_count');
  await ws.deleteSnapshot(a.id, s3.id);
  const s4 = await ws.snapshot(b.id, 'b2');
  assert.ok(s4.id.startsWith('snap_'));
  assert.equal(await ws.deleteSnapshot(b.id, s4.id).then(() => true), true);
  assert.ok(s2.id);

  // 空工作区也可仅通过 maxSnapshotTotalBytes 命中全局字节配额
  const env2 = await makeCore({ maxSnapshots: 50, maxSnapshotTotalBytes: 10 });
  const c = await env2.ws.createWorkspace({ name: 'C' });
  const d = await env2.ws.createWorkspace({ name: 'D' });
  await env2.ws.write(c.id, '/c.txt', '123456');
  await env2.ws.write(d.id, '/d.txt', '12345');
  const cSnap = await env2.ws.snapshot(c.id, 'c1');
  const bytesErr = await expectCode(env2.ws.snapshot(d.id, 'd1'), 'ELIMIT');
  assert.equal(bytesErr.reason, 'snapshot_quota_bytes');
  await env2.ws.deleteSnapshot(c.id, cSnap.id);
  const dSnap = await env2.ws.snapshot(d.id, 'd1');
  assert.equal(dSnap.bytes, 5);

  // 特殊空间默认不允许新快照（含显式）
  for (const id of ['_self', 'logs', 'agent-files']) {
    await ws.ensureWorkspace(id, id);
    await ws.write(id, '/x.txt', 'x');
    const e = await expectCode(ws.snapshot(id, 'special-' + id, { paths: ['/x.txt'] }), 'EINVAL');
    assert.equal(e.reason, 'special_space_snapshot_disabled');
  }
});

test('snapshot: 不再自动创建/清理快照；历史 auto 快照保留可读并计入配额', async () => {
  const { ws, db } = await makeCore();
  await ws.write('default', '/a.txt', 'a');

  // 模拟升级前已有的 auto 快照记录（历史数据直接写入库）。
  const legacy = await ws.snapshot('default', 'legacy-auto');
  const raw = await db.get('snapshots', legacy.id);
  raw.auto = true;
  raw.autoReason = 'delete';
  raw.target = '/a.txt';
  await db.put('snapshots', legacy.id, raw);
  assert.equal((await ws.listSnapshots('default'))[0].source, 'auto');

  // 新快照即使旧调用方传 auto:true 也不再标记 auto，也不会清理旧 auto。
  const ids = [];
  for (let i = 0; i < 7; i++) {
    const s = await ws.snapshot('default', 'auto-' + i, i % 2 ? { auto: true, reason: 'test' } : undefined);
    ids.push(s.id);
    const stored = await db.get('snapshots', s.id);
    assert.notEqual(stored.auto, true, '不再自动标记 auto');
  }
  const list = await ws.listSnapshots('default');
  assert.equal(list.length, 8, '全部保留，不自动淘汰');
  assert.ok(list.some((s) => s.id === legacy.id), '旧 auto 快照不被自动删除');
  assert.ok(ids.every((id) => list.some((s) => s.id === id)));
  assert.equal(list.filter((s) => s.auto === true).length, 1, '只有历史 auto 仍带 auto 标记');
  assert.equal(list.find((s) => s.id === legacy.id).source, 'auto');
  assert.ok(ids.every((id) => list.find((s) => s.id === id).source !== 'auto'));

  // 旧 auto 快照仍可读、可恢复。
  const read = await ws.readSnapshot('default', legacy.id, '/a.txt');
  assert.equal(read.type, 'file');
  assert.equal(read.content, 'a');
  const restored = await ws.restoreSnapshotFile('default', legacy.id, '/a.txt');
  assert.equal(restored.restored, true);

  // 历史 auto 快照仍计入全局配额。
  const q = await makeCore({ maxSnapshots: 2 });
  await q.ws.write('default', '/a.txt', 'a');
  const qLegacy = await q.ws.snapshot('default', 'legacy-auto');
  const qRaw = await q.db.get('snapshots', qLegacy.id);
  qRaw.auto = true;
  await q.db.put('snapshots', qLegacy.id, qRaw);
  await q.ws.snapshot('default', 'manual');
  const err = await expectCode(q.ws.snapshot('default', 'over-quota'), 'ELIMIT');
  assert.equal(err.reason, 'snapshot_quota_count');
});

test('workspace restoreSnapshotFile: 只恢复单个文件（默认原路径/target）；不改其他文件；二进制保留', async () => {
  const { ws } = await makeCore();
  await ws.write('default', '/a.txt', 'v1');
  await ws.write('default', '/dir/b.txt', 'b1');
  const snap = await ws.snapshot('default', 'full');
  await ws.write('default', '/a.txt', 'changed');
  await ws.write('default', '/dir/b.txt', 'changedB');

  let r = await ws.restoreSnapshotFile('default', snap.id, '/a.txt');
  assert.equal(r.restored, true);
  assert.equal(r.path, '/a.txt');
  assert.equal(r.target, '/a.txt');
  assert.equal(r.version, 1);
  assert.equal(r.sourceVersion, 1);
  assert.equal(r.snapshotVersion, 1);
  assert.equal((await ws.read('default', '/a.txt')).content, 'v1');
  assert.equal((await ws.read('default', '/a.txt')).version, 1, '恢复内容与快照版本一起回到 v1，不递增');
  assert.equal((await ws.read('default', '/dir/b.txt')).content, 'changedB', '其他文件不被恢复流程改动');

  r = await ws.restoreSnapshotFile('default', snap.id, '/dir/b.txt', '/copy/b.txt');
  assert.equal(r.target, '/copy/b.txt');
  assert.equal((await ws.read('default', '/copy/b.txt')).content, 'b1');
  assert.equal((await ws.read('default', '/dir/b.txt')).content, 'changedB', 'default target 未指定时原文件不被改名/改动');

  await expectCode(ws.restoreSnapshotFile('default', snap.id, '/dir'), 'EISDIR');
  await expectCode(ws.restoreSnapshotFile('default', snap.id, '/missing.txt'), 'ENOENT');
  await expectCode(ws.restoreSnapshotFile('default', snap.id, '/a.txt', '/'), 'EISDIR');
  await expectCode(ws.restoreSnapshotFile('default', 'snap_missing', '/a.txt'), 'ENOENT');

  // 二进制 dataurl 文件也可按文件恢复
  const dataUrl = 'data:image/png;base64,AAAA';
  await ws.write('default', '/img.png', dataUrl, { encoding: 'dataurl' });
  const imgSnap = await ws.snapshot('default', 'img', { paths: ['/img.png'] });
  await ws.write('default', '/img.png', 'text');
  await ws.restoreSnapshotFile('default', imgSnap.id, '/img.png');
  const img = await ws.read('default', '/img.png');
  assert.equal(img.content, dataUrl);
  assert.equal(img.encoding, 'dataurl');
  assert.equal(img.version, 1, '二进制文件同样恢复快照版本');
});

test('restore 保留快照源版本：目标已存在/新目标/跨工作区/源已删；expectedVersion 用恢复后的版本；事件与审计', async () => {
  const env = await makeToolEnv();
  const { ws, tools, audits } = env;
  const a = await ws.createWorkspace({ name: 'A' });
  const b = await ws.createWorkspace({ name: 'B' });

  // 源工作区的 /doc.txt 在快照时是 v2
  await ws.write(a.id, '/doc.txt', 'first');
  await ws.write(a.id, '/doc.txt', 'second');
  const snap = await ws.snapshot(a.id, 'doc-v2');
  assert.equal((await ws.getSnapshot(a.id, snap.id)).files.find((f) => f.path === '/doc.txt').version, 2);

  // 目标 B 已有 /copy.txt v5；恢复后内容回 v2，版本也回到快照 v2（不递增/不保留 5）
  for (let i = 1; i <= 5; i++) await ws.write(b.id, '/copy.txt', 'b' + i);
  assert.equal((await ws.read(b.id, '/copy.txt')).version, 5);
  const events = [];
  const unsub = ws.onChange((ev) => events.push(J(ev)));
  const cross = await tools.call('workspace.snapshot.restoreFile', {
    ws: b.id, id: snap.id, path: '/doc.txt', targetPath: '/copy.txt'
  }, { actor: 'agent', origin: 'agent' });
  unsub();
  assert.equal(cross.restored, true);
  assert.equal(cross.version, 2);
  assert.equal(cross.sourceVersion, 2);
  assert.equal(cross.snapshotVersion, 2);
  assert.equal((await ws.read(b.id, '/copy.txt')).content, 'second');
  assert.equal((await ws.read(b.id, '/copy.txt')).version, 2);
  assert.ok(events.some((ev) => ev.type === 'changed' && ev.ws === b.id && ev.path === '/copy.txt' && ev.op === 'restore'),
    '恢复触发 changed/restore 事件');
  assert.ok(!events.some((ev) => ev.type === 'changed' && ev.ws === b.id && ev.path === '/copy.txt' && ev.op === 'write'),
    '恢复不冒充普通 write 事件');
  assert.ok(audits.some((rec) => rec.tool === 'workspace.snapshot.restoreFile' && rec.ok === true && rec.decision === 'allowed'),
    '恢复工具调用仍写入审计');

  // 后续编辑的 expectedVersion 必须使用恢复后的版本：旧 v5 失败，v2 成功并升为 v3
  await expectCode(ws.write(b.id, '/copy.txt', 'stale', { expectedVersion: 5 }), 'STALE_VERSION');
  const edited = await ws.write(b.id, '/copy.txt', 'third', { expectedVersion: 2 });
  assert.equal(edited.version, 3);

  // 新目标（不存在）同样写入快照版本 v2，而不是 1
  const fresh = await tools.call('workspace.snapshot.restoreFile', {
    ws: b.id, id: snap.id, path: '/doc.txt', targetPath: '/fresh.txt'
  }, { actor: 'agent', origin: 'agent' });
  assert.equal(fresh.version, 2);
  assert.equal(fresh.sourceVersion, 2);
  assert.equal((await ws.read(b.id, '/fresh.txt')).version, 2);

  // 源工作区删除后仍可恢复到现有目标工作区，版本仍为快照 v2
  await ws.deleteWorkspace(a.id);
  const afterDelete = await ws.restoreSnapshotFileTo(snap.id, '/doc.txt', b.id, '/deleted-src.txt');
  assert.equal(afterDelete.restored, true);
  assert.equal(afterDelete.sourceWs, a.id);
  assert.equal(afterDelete.version, 2);
  assert.equal(afterDelete.sourceVersion, 2);
  assert.equal((await ws.read(b.id, '/deleted-src.txt')).content, 'second');
  assert.equal((await ws.read(b.id, '/deleted-src.txt')).version, 2);
});

test('snapshot: 路径只是创建时来源；文件 move/改名、工作区改名不自动追踪；restoreFile 默认旧路径/targetPath 显式恢复当前文件', async () => {
  const { ws } = await makeCore();
  const w = await ws.createWorkspace({ name: '原名' });
  await ws.write(w.id, '/old.txt', 'v1');
  const snap = await ws.snapshot(w.id, 'single', { paths: ['/old.txt'] });
  assert.equal(snap.fileCount, 1);

  // 文件改名/移动 + 工作区改名：快照内容仍在旧路径，不自动跟随
  await ws.move(w.id, '/old.txt', '/new.txt');
  await ws.write(w.id, '/new.txt', 'v2');
  await ws.renameWorkspace(w.id, '新名字');

  // 默认恢复旧路径（不存在则创建），不触碰当前新文件
  const r1 = await ws.restoreSnapshotFile(w.id, snap.id, '/old.txt');
  assert.equal(r1.target, '/old.txt');
  assert.equal(r1.sourcePath, '/old.txt');
  assert.equal((await ws.read(w.id, '/old.txt')).content, 'v1');
  assert.equal((await ws.read(w.id, '/new.txt')).content, 'v2', '不自动重映射到新路径');
  assert.match(r1.note, /targetPath/);

  // 显式 targetPath（第 4 个参数）才恢复到当前文件
  const r2 = await ws.restoreSnapshotFile(w.id, snap.id, '/old.txt', '/new.txt');
  assert.equal(r2.path, '/old.txt');
  assert.equal(r2.target, '/new.txt');
  assert.equal(r2.targetPath, '/new.txt');
  assert.equal((await ws.read(w.id, '/new.txt')).content, 'v1');

  // 反查仍按快照旧路径：旧路径命中，新路径不命中
  assert.equal((await ws.listSnapshots(w.id, { path: '/old.txt' })).length, 1);
  assert.equal((await ws.listSnapshots(w.id, { path: '/new.txt' })).length, 0);
});

test('snapshot import: 导入快照计入全局配额，失败不遗留工作区；成功后来源/bytes 保留', async () => {
  const src = await makeCore();
  await src.ws.write('default', '/s1.txt', 'a');
  await src.ws.snapshot('default', 's1');
  await src.ws.write('default', '/s2.txt', 'b');
  await src.ws.snapshot('default', 's2');
  const exp = await src.ws.exportWorkspace('default', { includeSnapshots: true });
  assert.equal(exp.snapshots.length, 2);

  const dst = await makeCore({ maxSnapshots: 2, maxSnapshotTotalBytes: 1024 * 1024 });
  const before = (await dst.ws.listAllWorkspaces()).length;
  const first = await dst.ws.importWorkspace(exp);
  assert.equal((await dst.ws.listSnapshots(first.id)).length, 2);
  const err = await expectCode(dst.ws.importWorkspace(exp), 'ELIMIT');
  assert.equal(err.reason, 'snapshot_quota_count');
  assert.equal((await dst.ws.listAllWorkspaces()).length, before + 1, '导入超配额不得留下工作区');

  const dst2 = await makeCore({ maxSnapshots: 50, maxSnapshotTotalBytes: 5 });
  const dst2Before = (await dst2.ws.listAllWorkspaces()).length;
  await dst2.ws.write('default', '/x.txt', '12345');
  await dst2.ws.snapshot('default', 'x');
  const bytesErr = await expectCode(dst2.ws.importWorkspace(exp), 'ELIMIT');
  assert.equal(bytesErr.reason, 'snapshot_quota_bytes');
  assert.equal((await dst2.ws.listAllWorkspaces()).length, dst2Before);

  // 释放配额后可导入；导入后的快照仍按稳定 ws id 与 bytes 列出
  const dst3 = await makeCore({ maxSnapshots: 2, maxSnapshotTotalBytes: 1024 * 1024 });
  const imp = await dst3.ws.importWorkspace(exp);
  const list = await dst3.ws.listSnapshots(imp.id);
  assert.equal(list.length, 2);
  assert.ok(list.every((s) => typeof s.bytes === 'number' && s.bytes > 0));
  assert.ok(list.every((s) => s.ws === imp.id));
  await expectCode(dst3.ws.importWorkspace(exp), 'ELIMIT');
});

test('app/approval: 普通工具默认策略不变；alwaysConfirm（恢复/删除快照）auto 也人工确认，readonly 拒绝，子代理拒绝', async () => {
  const { DT } = loadCore(true);
  DT.appState.settings = { approvalPolicy: 'auto' };
  const normal = { risk: 'write', toolId: 'workspace.write', origin: 'agent', actor: 'agent' };
  const forced = { risk: 'danger', toolId: 'workspace.snapshot.restoreFile', origin: 'agent', actor: 'agent', alwaysConfirm: true };
  DT.appState.settings.approvalPolicy = 'auto';
  assert.equal(DT.app.decideApproval(normal).action, 'allow');
  assert.equal(DT.app.decideApproval(forced).action, 'ask', 'auto 下强制人工确认');
  DT.appState.settings.approvalPolicy = 'confirm';
  assert.equal(DT.app.decideApproval(normal).action, 'ask');
  assert.equal(DT.app.decideApproval(forced).action, 'ask');
  DT.appState.settings.approvalPolicy = 'readonly';
  assert.equal(DT.app.decideApproval(normal).action, 'deny');
  assert.equal(DT.app.decideApproval(forced).action, 'deny');
  DT.appState.settings.approvalPolicy = 'auto';
  assert.equal(DT.app.decideApproval({ ...forced, origin: 'subagent', depth: 1 }).action, 'deny', 'auto 下子代理也不能批准强制确认操作');
  assert.equal(DT.app.decideApproval({ ...forced, origin: 'agent', depth: 1 }).action, 'deny');
  // 普通工具子代理语义保持：auto 放行；confirm 需确认 -> 子代理自动拒绝
  assert.equal(DT.app.decideApproval({ ...normal, origin: 'subagent', depth: 1 }).action, 'allow');
  DT.appState.settings.approvalPolicy = 'confirm';
  assert.equal(DT.app.decideApproval({ ...normal, origin: 'subagent', depth: 1 }).action, 'deny');
});

test('tools snapshot: 显式 create/list/read；单文件快照；restoreFile/delete 硬确认；子代理/readonly/approved 不能绕过', async () => {
  const env = await makeToolEnv();
  const { DT, ws, tools, approvals } = env;
  await ws.write('default', '/a.txt', 'v1');
  await ws.write('default', '/b.txt', 'b');

  const created = await tools.call('workspace.snapshot.create', { ws: 'default', paths: ['/a.txt'], label: 'only-a' }, { actor: 'agent', origin: 'agent', sessionId: 'sess-1' });
  assert.equal(created.fileCount, 1);
  assert.equal(created.dirCount, 0);
  assert.equal(created.entryCount, 1);
  assert.equal(created.bytes, 2);
  assert.equal(created.source, 'agent');
  assert.equal(created.createdBy, 'agent');
  assert.equal(created.createdBySessionId, 'sess-1');
  assert.equal(created.auto, false);
  const stored = await env.db.get('snapshots', created.id);
  assert.deepEqual(J(stored.files.map((f) => f.path)), ['/a.txt'], '单文件快照记录只含该文件');
  assert.match(tools.get('workspace.snapshot').description, /fileCount 只统计 type=file/);
  assert.match(tools.get('workspace.snapshot.restoreFile').description, /sourceVersion/);
  assert.match(tools.get('workspace.snapshot.restoreFile').description, /expectedVersion/);
  assert.equal(env.modalAsks(), 0, 'create 按普通 write 策略 auto 放行');
  assert.ok(approvals.some((r) => r.toolId === 'workspace.snapshot.create' && r.risk === 'write'));

  const listed = await tools.call('workspace.snapshot.list', { ws: 'default', path: '/a.txt' });
  assert.equal(listed.count, 1);
  assert.equal(listed.path, '/a.txt');
  assert.deepEqual(J(listed.snapshots[0].matches), ['/a.txt']);
  assert.equal((await tools.call('workspace.snapshot.list', { ws: 'default', path: '/b.txt' })).count, 0);

  const file = await tools.call('workspace.snapshot.read', { ws: 'default', id: created.id, path: '/a.txt' });
  assert.equal(file.type, 'file');
  assert.equal(file.content, 'v1');
  const dir = await tools.call('workspace.snapshot.read', { ws: 'default', id: created.id });
  assert.equal(dir.type, 'dir');
  assert.equal(dir.count, 1);

  // 恢复单文件：auto 下也必须弹人工确认
  await ws.write('default', '/a.txt', 'v2');
  const restored = await tools.call('workspace.snapshot.restoreFile', { ws: 'default', id: created.id, path: '/a.txt' }, { actor: 'agent', origin: 'agent' });
  assert.equal(restored.restored, true);
  assert.equal((await ws.read('default', '/a.txt')).content, 'v1');
  assert.equal(env.modalAsks(), 1, 'restoreFile 在 auto 下强制 ask');
  const restoreReq = approvals.filter((r) => r.toolId === 'workspace.snapshot.restoreFile').pop();
  assert.equal(restoreReq.alwaysConfirm, true);

  // 子代理不能恢复/删除（即使 auto，不弹窗、不执行）
  await ws.write('default', '/a.txt', 'v3');
  const subCtx = { actor: 'agent', origin: 'subagent', depth: 1, sessionId: 'sub' };
  const subErr = await expectCode(tools.call('workspace.snapshot.restoreFile', { ws: 'default', id: created.id, path: '/a.txt' }, subCtx), 'EAPPROVAL');
  assert.equal(subErr.policy, 'auto');
  assert.equal(env.modalAsks(), 1, '子代理触发强制确认操作不应弹用户审批');
  assert.equal((await ws.read('default', '/a.txt')).content, 'v3');
  await expectCode(tools.call('workspace.snapshot.delete', { ws: 'default', id: created.id }, subCtx), 'EAPPROVAL');
  assert.equal(env.modalAsks(), 1);
  assert.ok(await ws.getSnapshot('default', created.id), '子代理删除未生效');

  // readonly 直接拒绝
  env.setPolicy('readonly');
  const roErr = await expectCode(tools.call('workspace.snapshot.delete', { ws: 'default', id: created.id }, { actor: 'agent', origin: 'agent' }), 'EAPPROVAL');
  assert.equal(roErr.policy, 'readonly');
  assert.equal(env.modalAsks(), 1);

  // 即使调用方带 approved:true，alwaysConfirm 也不能跳过用户确认
  env.setPolicy('auto');
  await ws.write('default', '/a.txt', 'v4');
  const pre = await tools.call('workspace.snapshot.restoreFile', { ws: 'default', id: created.id, path: '/a.txt' }, { approved: true, actor: 'human', origin: 'ui' });
  assert.equal(pre.restored, true);
  assert.equal(env.modalAsks(), 2, 'restoreFile 不可被 ctx.approved 预批准');
  assert.equal((await ws.read('default', '/a.txt')).content, 'v1');

  // 删除快照：auto 下强制确认并释放配额
  const del = await tools.call('workspace.snapshot.delete', { ws: 'default', id: created.id }, { actor: 'agent', origin: 'agent' });
  assert.equal(del.deleted, true);
  assert.equal(env.modalAsks(), 3);
  assert.equal((await tools.call('workspace.snapshot.list', { ws: 'default' })).count, 0);

  // 普通写工具默认行为不回归：auto 下不弹窗
  await tools.call('workspace.write', { ws: 'default', path: '/plain.txt', content: 'ok' }, { actor: 'agent', origin: 'agent' });
  assert.equal(env.modalAsks(), 3);
});

test('tools snapshot restoreFile: targetPath 为 target 的等价别名，只恢复到显式目标', async () => {
  const env = await makeToolEnv();
  const { ws, tools } = env;
  await ws.write('default', '/a.txt', 'v1');
  const snap = await ws.snapshot('default', 'a', { paths: ['/a.txt'] });
  await ws.write('default', '/a.txt', 'v2');
  const res = await tools.call('workspace.snapshot.restoreFile', {
    ws: 'default', id: snap.id, path: '/a.txt', targetPath: '/restored/a.txt'
  }, { actor: 'agent', origin: 'agent' });
  assert.equal(res.restored, true);
  assert.equal(res.targetPath, '/restored/a.txt');
  assert.equal((await ws.read('default', '/restored/a.txt')).content, 'v1');
  assert.equal((await ws.read('default', '/a.txt')).content, 'v2', '默认原文件不被迁移/覆盖');
  assert.equal(env.modalAsks(), 1, '恢复文件即使 auto 也强制人工确认');
});

test('snapshot deleteSnapshots: 去重/上限/归属原子校验/全局跨 ws/配额释放/删除失败回滚', async () => {
  const { DT, db, ws } = await makeCore({ maxSnapshots: 2, maxSnapshotTotalBytes: 1024 * 1024 });
  const a = await ws.createWorkspace({ name: 'A' });
  const b = await ws.createWorkspace({ name: 'B' });
  await ws.write(a.id, '/a.txt', 'aaa');
  await ws.write(b.id, '/b.txt', 'bbbb');
  const sA1 = await ws.snapshot(a.id, 'a1');
  const sB1 = await ws.snapshot(b.id, 'b1');

  // 全局配额已满
  await expectCode(ws.snapshot(a.id, 'a2'), 'ELIMIT');

  // 参数校验
  await expectCode(ws.deleteSnapshots([], a.id), 'EINVAL');
  await expectCode(ws.deleteSnapshots('snap_x', a.id), 'EINVAL');
  await expectCode(ws.deleteSnapshots([123], a.id), 'EINVAL');
  await expectCode(ws.deleteSnapshots([''], a.id), 'EINVAL');
  await expectCode(ws.deleteSnapshots([sA1.id], ''), 'EINVAL');
  const many = [];
  for (let i = 0; i < DT.MAX_SNAPSHOT_DELETE_BATCH + 1; i++) many.push('snap_many_' + i);
  const limErr = await expectCode(ws.deleteSnapshots(many, a.id), 'ELIMIT');
  assert.equal(limErr.limit, 100);
  assert.equal((await ws.listSnapshots(a.id)).length, 1);
  assert.equal((await ws.listSnapshots(b.id)).length, 1);

  // 包含不存在 id：整批失败，不删任何
  await expectCode(ws.deleteSnapshots([sA1.id, 'snap_missing'], a.id), 'ENOENT');
  assert.ok(await ws.getSnapshot(a.id, sA1.id), '不存在 id 时不删已存在快照');

  // 包含其他工作区的快照：整批失败，不删任何
  const foreignErr = await expectCode(ws.deleteSnapshots([sA1.id, sB1.id], a.id), 'EINVAL');
  assert.equal(foreignErr.reason, 'snapshot_workspace_mismatch');
  assert.ok(await ws.getSnapshot(a.id, sA1.id));
  assert.ok(await ws.getSnapshot(b.id, sB1.id));

  // 删除失败中途回滚：第一条已删、第二条失败，两条都恢复
  const originalDel = db.del.bind(db);
  let delCalls = 0;
  db.del = function (store, key) {
    if (store === 'snapshots') {
      delCalls++;
      if (delCalls === 2) {
        return Promise.reject(Object.assign(new Error('del boom'), { code: 'EIO' }));
      }
    }
    return originalDel(store, key);
  };
  await expectCode(ws.deleteSnapshots([sA1.id, sB1.id]), 'EIO');
  db.del = originalDel;
  assert.ok(await ws.getSnapshot(a.id, sA1.id), '删除失败后回滚第一条');
  assert.ok(await ws.getSnapshot(b.id, sB1.id), '删除失败后另一条仍在');

  // 指定 ws 批量删除（含重复 id 去重）释放配额
  const delA = await ws.deleteSnapshots([sA1.id, sA1.id], a.id);
  assert.equal(delA.deleted, 1);
  assert.deepEqual(J(delA.deletedIds), [sA1.id]);
  assert.equal(delA.bytesFreed, sA1.bytes);
  assert.equal((await ws.listSnapshots(a.id)).length, 0);
  assert.equal((await ws.listSnapshots(b.id)).length, 1, '不误删其他工作区');

  const sA2 = await ws.snapshot(a.id, 'a2');
  assert.ok(sA2.id.startsWith('snap_'), '删除后释放全局配额，可再创建快照');

  // ws 省略：全局备份区跨工作区批量删除
  const global = await ws.deleteSnapshots([sA2.id, sB1.id]);
  assert.equal(global.deleted, 2);
  assert.deepEqual(J(global.deletedIds.slice().sort()), [sA2.id, sB1.id].sort());
  assert.equal(global.bytesFreed, sA2.bytes + sB1.bytes);
  assert.equal((await ws.listSnapshots(a.id)).length, 0);
  assert.equal((await ws.listSnapshots(b.id)).length, 0);

  // 保留单删 API
  const single = await ws.snapshot(a.id, 'single');
  const singleRes = await ws.deleteSnapshot(a.id, single.id);
  assert.equal(singleRes.deleted, true);
});

test('tools snapshot.deleteMany: 全局按 id 跨 ws 删除一次审批；Agent 可全局删除；readonly/子代理拒绝；alwaysConfirm 不可绕过', async () => {
  const env = await makeToolEnv();
  const { ws, tools, approvals } = env;
  await ws.write('default', '/d.txt', 'default');
  const a = await ws.createWorkspace({ name: 'A' });
  const b = await ws.createWorkspace({ name: 'B' });
  await ws.write(a.id, '/a.txt', 'a');
  await ws.write(b.id, '/b.txt', 'b');
  const d1 = await ws.snapshot('default', 'd1');
  const a1 = await ws.snapshot(a.id, 'a1');
  const b1 = await ws.snapshot(b.id, 'b1');

  // 用户从全局备份区删除（ws 省略）可跨工作区；一次调用只弹一次审批
  let before = env.modalAsks();
  const userDel = await tools.call('workspace.snapshot.deleteMany', {
    ids: [d1.id, a1.id, b1.id]
  }, { actor: 'human', origin: 'workspace.snapshots' });
  assert.equal(userDel.deleted, 3);
  assert.equal(env.modalAsks(), before + 1, '批量删除只触发一次审批');
  assert.equal((await ws.listSnapshots('default')).length, 0);
  assert.equal((await ws.listSnapshots(a.id)).length, 0);
  assert.equal((await ws.listSnapshots(b.id)).length, 0);
  assert.equal(approvals.filter((r) => r.toolId === 'workspace.snapshot.deleteMany').pop().alwaysConfirm, true);

  const d2 = await ws.snapshot('default', 'd2');
  const a2 = await ws.snapshot(a.id, 'a2');

  // Agent 按 id 全局删除：不传 ws 也可跨来源工作区删除，一次人工确认
  before = env.modalAsks();
  const agentGlobal = await tools.call('workspace.snapshot.deleteMany', {
    ids: [d2.id]
  }, { actor: 'agent', origin: 'agent', spaceId: 'default' });
  assert.equal(agentGlobal.deleted, 1);
  assert.equal(env.modalAsks(), before + 1);
  assert.equal((await ws.listSnapshots('default')).length, 0);
  assert.ok(await ws.getSnapshot(a.id, a2.id), '不误删其他来源工作区的快照');
  before = env.modalAsks();

  // readonly 直接拒绝
  env.setPolicy('readonly');
  const roErr = await expectCode(tools.call('workspace.snapshot.deleteMany', {
    ids: [a2.id]
  }, { actor: 'agent', origin: 'agent', spaceId: 'default' }), 'EAPPROVAL');
  assert.equal(roErr.policy, 'readonly');
  assert.equal(env.modalAsks(), before);
  assert.ok(await ws.getSnapshot(a.id, a2.id));

  // 子代理拒绝且不弹窗
  env.setPolicy('auto');
  const subErr = await expectCode(tools.call('workspace.snapshot.deleteMany', {
    ids: [a2.id]
  }, { actor: 'agent', origin: 'subagent', depth: 1, spaceId: 'default' }), 'EAPPROVAL');
  assert.equal(env.modalAsks(), before);
  assert.ok(await ws.getSnapshot(a.id, a2.id));

  // 即使 ctx.approved:true，alwaysConfirm 也不能跳过用户审批
  const pre = await tools.call('workspace.snapshot.deleteMany', {
    ids: [a2.id]
  }, { approved: true, actor: 'agent', origin: 'agent', spaceId: 'default' });
  assert.equal(pre.deleted, 1);
  assert.equal(env.modalAsks(), before + 1);

  // Agent 传 ws 时可限定来源工作区；一次审批，批量删除
  const d3 = await ws.snapshot('default', 'd3');
  before = env.modalAsks();
  const agentDel = await tools.call('workspace.snapshot.deleteMany', {
    ids: [d3.id], ws: 'default'
  }, { actor: 'agent', origin: 'agent', spaceId: 'default' });
  assert.equal(agentDel.deleted, 1);
  assert.equal(env.modalAsks(), before + 1);

  // 混合其他工作区快照时整批失败、不删任何
  const d4 = await ws.snapshot('default', 'd4');
  const a3 = await ws.snapshot(a.id, 'a3');
  const afterFail = env.modalAsks();
  const mixedErr = await expectCode(tools.call('workspace.snapshot.deleteMany', {
    ids: [d4.id, a3.id], ws: 'default'
  }, { actor: 'agent', origin: 'agent', spaceId: 'default' }), 'EINVAL');
  assert.equal(mixedErr.reason, 'snapshot_workspace_mismatch');
  assert.equal(env.modalAsks(), afterFail + 1, '归属校验在审批后由 core 原子执行');
  assert.ok(await ws.getSnapshot('default', d4.id));
  assert.ok(await ws.getSnapshot(a.id, a3.id));

  // confirm 策略同样只触发一次确认
  env.setPolicy('confirm');
  const d5 = await ws.snapshot('default', 'd5');
  const d6 = await ws.snapshot('default', 'd6');
  before = env.modalAsks();
  const confirmDel = await tools.call('workspace.snapshot.deleteMany', {
    ids: [d5.id, d6.id], ws: 'default'
  }, { actor: 'human', origin: 'workspace.snapshots' });
  assert.equal(confirmDel.deleted, 2);
  assert.equal(env.modalAsks(), before + 1, 'confirm 下批量删除也只弹一次');
});

test('snapshot: deleteWorkspace 保留全局快照；listAllSnapshots/getSnapshotById/readSnapshotAny 源 ws 已删仍可读；deleteSnapshotById 全局释放配额', async () => {
  const { ws } = await makeCore({ maxSnapshots: 1, maxSnapshotTotalBytes: 1024 * 1024 });
  const w = await ws.createWorkspace({ name: 'W' });
  await ws.write(w.id, '/a.txt', 'hi');
  const snap = await ws.snapshot(w.id, 's');

  const del = await ws.deleteWorkspace(w.id);
  assert.equal(del.snapshots, 0, 'deleteWorkspace 不删快照');
  assert.equal(del.snapshotsKept, 1);
  // 旧 scoped API 仍要求来源 ws 存在（保留兼容行为）
  await expectCode(ws.listSnapshots(w.id), 'ENOENT');
  await expectCode(ws.getSnapshot(w.id, snap.id), 'ENOENT');

  // 全局 API 不要求来源 ws 存在；ws 只作元数据
  const all = await ws.listAllSnapshots();
  assert.equal(all.length, 1);
  assert.equal(all[0].ws, w.id);
  assert.equal('files' in all[0], false);
  const hit = await ws.listAllSnapshots({ path: '/a.txt' });
  assert.equal(hit.length, 1);
  assert.ok(hit[0].matches.includes('/a.txt'));
  assert.equal((await ws.getSnapshotById(snap.id)).ws, w.id);
  const file = await ws.readSnapshotAny(snap.id, '/a.txt');
  assert.equal(file.type, 'file');
  assert.equal(file.content, 'hi');
  assert.equal(file.snapshot.ws, w.id);
  assert.equal((await ws.readSnapshotAny(snap.id, '/')).type, 'dir');
  // listSnapshots 省略 ws = 全局
  assert.equal((await ws.listSnapshots()).length, 1);

  // 保留的快照仍计入全局配额
  const w2 = await ws.createWorkspace({ name: 'W2' });
  const quotaErr = await expectCode(ws.snapshot(w2.id, 'over'), 'ELIMIT');
  assert.equal(quotaErr.reason, 'snapshot_quota_count');

  // 全局按 id 删除并释放配额
  const rm = await ws.deleteSnapshotById(snap.id);
  assert.equal(rm.deleted, true);
  assert.equal(rm.ws, w.id);
  assert.equal(rm.bytes, 2);
  await expectCode(ws.getSnapshotById(snap.id), 'ENOENT');
  const after = await ws.snapshot(w2.id, 'after');
  assert.ok(after.id.startsWith('snap_'));
});

test('restoreSnapshotFileTo: 源 ws 已删/跨 ws 目标现有，只恢复单文件，不删快照；目标缺失/越界拒绝', async () => {
  const { ws } = await makeCore();
  const a = await ws.createWorkspace({ name: 'A' });
  await ws.write(a.id, '/dir/a.txt', 'v1');
  await ws.write(a.id, '/b.txt', 'b1');
  const snap = await ws.snapshot(a.id, 's');
  const b = await ws.createWorkspace({ name: 'B' });
  await ws.deleteWorkspace(a.id);

  // 源工作区已删除，目标现有工作区：指定 targetPath 只恢复单文件
  const r = await ws.restoreSnapshotFileTo(snap.id, '/dir/a.txt', b.id, '/copy/a.txt');
  assert.equal(r.restored, true);
  assert.equal(r.ws, b.id);
  assert.equal(r.sourceWs, a.id);
  assert.equal(r.path, '/dir/a.txt');
  assert.equal(r.target, '/copy/a.txt');
  assert.equal(r.targetPath, '/copy/a.txt');
  assert.equal(r.snapshotDeleted, false);
  assert.equal(r.version, 1);
  assert.equal(r.sourceVersion, 1);
  assert.equal(r.snapshotVersion, 1);
  assert.equal((await ws.read(b.id, '/copy/a.txt')).content, 'v1');
  assert.equal((await ws.read(b.id, '/copy/a.txt')).version, 1);
  await expectCode(ws.read(b.id, '/b.txt'), 'ENOENT');

  // targetPath 省略默认快照旧路径（目标工作区确保存在）
  const r2 = await ws.restoreSnapshotFileTo(snap.id, '/dir/a.txt', b.id);
  assert.equal(r2.target, '/dir/a.txt');
  assert.equal((await ws.read(b.id, '/dir/a.txt')).content, 'v1');
  assert.equal((await ws.read(b.id, '/dir/a.txt')).version, 1);

  // 不删除快照，快照仍可全局读取
  assert.ok(await ws.getSnapshotById(snap.id));
  assert.equal((await ws.listAllSnapshots()).length, 1);
  assert.equal((await ws.readSnapshotAny(snap.id, '/dir/a.txt')).content, 'v1');

  // 目标工作区必须显式指定且存在
  await expectCode(ws.restoreSnapshotFileTo(snap.id, '/dir/a.txt', '', '/x.txt'), 'EINVAL');
  await expectCode(ws.restoreSnapshotFileTo(snap.id, '/dir/a.txt', 'nope', '/x.txt'), 'ENOENT');
  await expectCode(ws.restoreSnapshotFileTo(snap.id, '/dir/a.txt', b.id, '/'), 'EISDIR');
  await expectCode(ws.restoreSnapshotFileTo(snap.id, '/dir', b.id, '/x.txt'), 'EISDIR');
  await expectCode(ws.restoreSnapshotFileTo(snap.id, '/missing.txt', b.id, '/x.txt'), 'ENOENT');
  await expectCode(ws.restoreSnapshotFileTo('snap_missing', '/dir/a.txt', b.id, '/x.txt'), 'ENOENT');
});

test('tools snapshot: 全局 list/read/delete 源 ws 删除后可用；restoreFile 跨/源已删目标现有且不删快照', async () => {
  const env = await makeToolEnv();
  const { ws, tools } = env;
  const w = await ws.createWorkspace({ name: 'W' });
  await ws.write(w.id, '/a.txt', 'v1');
  const snap = await ws.snapshot(w.id, 's');
  await ws.deleteWorkspace(w.id);

  const listed = await tools.call('workspace.snapshot.list', {});
  assert.equal(listed.scope, 'global');
  assert.equal(listed.count, 1);
  assert.equal(listed.snapshots[0].ws, w.id);
  const filtered = await tools.call('workspace.snapshot.list', { ws: w.id });
  assert.equal(filtered.scope, 'workspace');
  assert.equal(filtered.count, 1);
  const read = await tools.call('workspace.snapshot.read', { id: snap.id, path: '/a.txt' });
  assert.equal(read.type, 'file');
  assert.equal(read.content, 'v1');
  assert.equal(read.snapshot.ws, w.id);

  const before = env.modalAsks();
  await ws.write('default', '/a.txt', 'current');
  const restored = await tools.call('workspace.snapshot.restoreFile', {
    ws: 'default', id: snap.id, path: '/a.txt', targetPath: '/restored/a.txt'
  }, { actor: 'agent', origin: 'agent' });
  assert.equal(restored.restored, true);
  assert.equal(restored.sourceWs, w.id);
  assert.equal(restored.ws, 'default');
  assert.equal(env.modalAsks(), before + 1, 'restoreFile 即使 auto 也强制人工确认');
  assert.equal((await ws.read('default', '/restored/a.txt')).content, 'v1');
  assert.equal((await ws.read('default', '/a.txt')).content, 'current');
  assert.ok(await ws.getSnapshotById(snap.id), '恢复不删除快照');

  // 按 id 全局删除单条（不传 ws），释放配额
  const del = await tools.call('workspace.snapshot.delete', { id: snap.id }, { actor: 'agent', origin: 'agent' });
  assert.equal(del.deleted, true);
  assert.equal(del.ws, w.id);
  assert.equal(env.modalAsks(), before + 2);
  await expectCode(ws.getSnapshotById(snap.id), 'ENOENT');
});
