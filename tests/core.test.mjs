/*
 * devtool 核心层测试（Node 24，无 DOM，无 fake-indexeddb）。
 * 运行：node --test tests/core.test.mjs
 *
 * 覆盖：util / MemoryDB 接口 / 路径 / 读写与版本 / 自动父目录 / 冲突 /
 *       move / delete / patch / search / 快照 / 导出导入 / 并发写 /
 *       _self 保护 / dataurl / 大小上限 / 审批 / 工具协议 / 工作区工具。
 * IDB（真实 IndexedDB）在 Node 中没有实现，只验证无 IndexedDB 时 fail-closed 报 EIO；
 * 真实 IDB 由浏览器 smoke / lead 集成验证。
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
const FILES = ['util.js', 'db.js', 'workspace.js', 'approval.js', 'tools.js'];

function loadCore() {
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

/* 跨 realm 的 plain 对象/数组用 JSON 往返后做 deepEqual，避免原型差异 */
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

function expectThrow(fn, code) {
  let err;
  let thrown = false;
  try {
    fn();
  } catch (e) {
    thrown = true;
    err = e;
  }
  assert.equal(thrown, true, `期望同步抛出 ${code}，实际未抛出`);
  assert.equal(err && err.code, code, `期望错误码 ${code}，实际 ${err && err.code}（${err && err.message}）`);
  return err;
}

async function makeEnv(opts = {}) {
  const DT = loadCore();
  const db = DT.createMemoryDB();
  const ws = new DT.Workspace({ db, ...opts });
  await ws.init();
  return { DT, db, ws };
}

const PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=';

/* ================================================================== *
 * 1. util
 * ================================================================== */

test('util: 错误工厂、错误码与最小工具', () => {
  const DT = loadCore();
  const e = DT.makeError('ENOENT', '不存在', { path: '/x' });
  assert.equal(DT.isDevError(e), true);
  assert.equal(e.name, 'DevError');
  assert.equal(e.code, 'ENOENT');
  assert.equal(e.message, '不存在');
  assert.equal(e.path, '/x');
  assert.equal(DT.isDevError(new Error('x')), false);
  assert.equal(DT.isDevError(null), false);
  for (const c of ['ENOENT', 'EEXIST', 'ENOTDIR', 'EISDIR', 'EINVAL', 'EROOT', 'STALE_VERSION', 'EAPPROVAL', 'EIO', 'ELIMIT']) {
    assert.equal(DT.ERR[c], c);
  }
  assert.equal(DT.ERR.ENOTEMPTY, 'ENOTEMPTY');

  assert.equal(DT.safeJson('{"a":1}').a, 1);
  assert.equal(DT.safeJson('not json', 'fb'), 'fb');
  assert.equal(DT.safeJson('null', 'fb'), null);
  assert.equal(DT.safeJsonStringify({ a: 1 }), '{"a":1}');
  assert.equal(DT.clamp(5, 1, 3), 3);
  assert.equal(DT.clamp(-2, 0, 10), 0);
  assert.equal(DT.clamp(2, 0, 10), 2);
  assert.equal(DT.formatBytes(0), '0 B');
  assert.equal(DT.formatBytes(1024), '1.00 KB');
  assert.equal(DT.formatBytes(5 * 1024 * 1024), '5.00 MB');
  assert.equal(DT.byteLength('abc'), 3);
  assert.equal(DT.byteLength('你好'), 6);
  const u1 = DT.uid('x');
  const u2 = DT.uid('x');
  assert.ok(u1 !== u2);
  assert.ok(u1.startsWith('x_'));
  assert.ok(DT.util && typeof DT.util.formatBytes === 'function');
  assert.equal(DT.util.ERR, DT.ERR);
});

/* ================================================================== *
 * 2. DB
 * ================================================================== */

test('db: MemoryDB 同接口、克隆隔离、排序与关闭', async () => {
  const DT = loadCore();
  const db = DT.createMemoryDB();
  assert.equal(typeof db.get, 'function');
  assert.equal(typeof db.put, 'function');
  assert.equal(typeof db.del, 'function');
  assert.equal(typeof db.getAll, 'function');
  assert.equal(typeof db.clear, 'function');
  assert.equal(typeof db.close, 'function');

  // 写入/读出克隆隔离
  const val = { a: 1, nested: { b: [1, 2] } };
  await db.put('meta', 'obj', val);
  val.a = 99;
  val.nested.b.push(3);
  const got = await db.get('meta', 'obj');
  assert.equal(got.a, 1);
  assert.deepEqual(J(got.nested.b), [1, 2]);
  got.a = 123;
  got.nested.b.push(4);
  assert.equal((await db.get('meta', 'obj')).a, 1);
  assert.deepEqual(J((await db.get('meta', 'obj')).nested.b), [1, 2]);
  assert.equal(await db.get('meta', 'missing'), undefined);

  // getAll 按 key 字符串序返回值数组（模拟 IDB）
  await db.del('meta', 'obj');
  await db.put('meta', 'b', { v: 'b' });
  await db.put('meta', 'a', { v: 'a' });
  assert.deepEqual(J((await db.getAll('meta')).map((x) => x.v)), ['a', 'b']);
  await db.del('meta', 'a');
  assert.equal(await db.get('meta', 'a'), undefined);
  await db.clear('meta');
  assert.equal((await db.getAll('meta')).length, 0);

  // 空 store 也合法；未知 store / 非法 key / undefined 值报 EINVAL
  assert.deepEqual(J(await db.getAll('modules')), []);
  await expectCode(db.get('nope', 'x'), 'EINVAL');
  await expectCode(db.put('meta', null, { a: 1 }), 'EINVAL');
  await expectCode(db.put('meta', 'k', undefined), 'EINVAL');

  // close 后操作报 EIO；再次 open 恢复
  await db.put('workspaces', 'w1', { id: 'w1' });
  await db.close();
  await expectCode(db.get('workspaces', 'w1'), 'EIO');
  await db.open();
  assert.equal((await db.get('workspaces', 'w1')).id, 'w1');

  // 多 store 隔离
  await db.put('audit', 'a1', { id: 'a1' });
  assert.equal(await db.get('workspaces', 'a1'), undefined);
  assert.equal((await db.getAll('audit')).length, 1);
});

test('db: IDB 在无 IndexedDB 环境 fail-closed 报 EIO（不依赖 DOM）', async () => {
  const DT = loadCore();
  assert.equal(DT.DB_NAME, 'devtool-v2');
  assert.deepEqual(J(DT.DB_STORES), ['meta', 'workspaces', 'entries', 'snapshots', 'audit', 'modules']);
  const idb = new DT.IDB();
  await expectCode(idb.open(), 'EIO');
  await expectCode(idb.get('meta', 'x'), 'EIO');
  await expectCode(idb.getAll('entries'), 'EIO');
  await idb.close(); // 关闭不应抛
});

/* ================================================================== *
 * 3. 路径
 * ================================================================== */

test('workspace: 路径规范化、越根 EROOT、辅助函数', () => {
  const DT = loadCore();
  const N = DT.normalizePath;
  assert.equal(N('/a/b/'), '/a/b');
  assert.equal(N('a//b/./c/../d'), '/a/b/d');
  assert.equal(N('a/b', '/base'), '/base/a/b');
  assert.equal(N('../x', '/base/dir'), '/base/x');
  assert.equal(N('/'), '/');
  assert.equal(N('./'), '/');
  assert.equal(N('目录/中文 文件.txt'), '/目录/中文 文件.txt');
  assert.equal(N('a/..'), '/');

  expectThrow(() => N('../x'), 'EROOT');
  expectThrow(() => N('a/../../x'), 'EROOT');
  expectThrow(() => N('/../x'), 'EROOT');
  expectThrow(() => N('a/../../../b'), 'EROOT');
  expectThrow(() => N(''), 'EINVAL');
  expectThrow(() => N('a\u0000b'), 'EINVAL');
  expectThrow(() => N(123), 'EINVAL');
  expectThrow(() => N(null), 'EINVAL');

  assert.equal(DT.parentPath('/a/b'), '/a');
  assert.equal(DT.parentPath('/a'), '/');
  assert.equal(DT.parentPath('/'), null);
  assert.equal(DT.baseName('/a/b.txt'), 'b.txt');
  assert.equal(DT.baseName('/'), '/');
  assert.equal(DT.Workspace.normalizePath('a'), '/a');
  assert.equal(DT.Workspace.parentPath('/a/b'), '/a');
  assert.equal(DT.Workspace.baseName('/a/b'), 'b');
});

/* ================================================================== *
 * 4. 工作区管理 + _self 保护
 * ================================================================== */

test('workspace: init/工作区管理/_self 保护', async () => {
  const DT = loadCore();
  const db = DT.createMemoryDB();
  const ws = new DT.Workspace({ db });
  assert.equal(ws.db, db);
  assert.equal(ws._db, db);

  await ws.init();
  assert.equal((await ws.ensureWorkspace('default')).id, 'default'); // 幂等

  let list = await ws.listWorkspaces();
  assert.deepEqual(J(list.map((w) => w.id)), ['default']);
  assert.equal(list[0].name, '默认空间');

  const all = await ws.listWorkspaces({ includeSelf: true });
  assert.deepEqual(J(all.map((w) => w.id)), ['default', '_self']);
  assert.equal((await ws.listAllWorkspaces()).length, 2);
  assert.equal((await ws.getWorkspace('_self')).name, '内核源码');
  assert.equal(await ws.getWorkspace('nope'), null);

  // _self / default 保护
  await expectCode(ws.deleteWorkspace('_self'), 'EINVAL');
  await expectCode(ws.deleteWorkspace('default'), 'EINVAL');
  await expectCode(ws.renameWorkspace('_self', 'x'), 'EINVAL');
  // _self 内文件仍可读写（自改进用）
  const selfW = await ws.write('_self', 'manifest.json', '{"name":"devtool"}');
  assert.equal(selfW.path, '/manifest.json');
  assert.equal((await ws.read('_self', 'manifest.json')).content, '{"name":"devtool"}');
  assert.equal((await ws.listWorkspaces()).some((w) => w.id === '_self'), false);
  assert.equal((await ws.listAllWorkspaces()).some((w) => w.id === '_self'), true);

  // 新建/重命名/查询
  const created = await ws.createWorkspace({ name: '项目 A' });
  assert.ok(created.id.startsWith('ws_'));
  assert.equal(created.name, '项目 A');
  await expectCode(ws.createWorkspace({ id: created.id, name: 'dup' }), 'EEXIST');
  await expectCode(ws.renameWorkspace(created.id, '   '), 'EINVAL');
  const renamed = await ws.renameWorkspace(created.id, '项目 B');
  assert.equal(renamed.name, '项目 B');
  assert.equal(renamed.id, created.id);
  list = await ws.listWorkspaces();
  assert.deepEqual(J(list.map((w) => w.id)), ['default', created.id]);
  // ensure 已存在不覆盖名称
  const ensured = await ws.ensureWorkspace(created.id, '忽略');
  assert.equal(ensured.name, '项目 B');
  // 新建即带根节点，tree/stat 可用
  assert.equal((await ws.stat(created.id, '/')).type, 'dir');
  assert.equal((await ws.tree(created.id, '/')).path, '/');
  assert.equal((await ws.list(created.id, '/')).length, 0);

  // 删除普通空间：连带 entries / workspaces 记录；快照属于全局备份区，保留且仍可全局读取
  await ws.write(created.id, 'a.txt', 'hi');
  const snap = await ws.snapshot(created.id, 's1');
  const del = await ws.deleteWorkspace(created.id);
  assert.equal(del.id, created.id);
  assert.equal(del.entries, 2); // root + a.txt
  assert.equal(del.snapshots, 0);
  assert.equal(del.snapshotsKept, 1);
  assert.equal(await ws.getWorkspace(created.id), null);
  assert.ok(await db.get('snapshots', snap.id), '删除工作区不删除快照');
  assert.equal((await db.getAll('entries')).some((e) => e.ws === created.id), false);
  const allSnaps = await ws.listAllSnapshots();
  assert.equal(allSnaps.length, 1);
  assert.equal(allSnaps[0].ws, created.id, 'source ws id 只作元数据');
  assert.equal((await ws.getSnapshotById(snap.id)).ws, created.id);
  assert.equal((await ws.readSnapshotAny(snap.id, '/a.txt')).content, 'hi');
  await expectCode(ws.deleteWorkspace(created.id), 'ENOENT');
  await expectCode(ws.write(created.id, 'x.txt', 'x'), 'ENOENT');

  // default 可重命名但 id 不变；仍不可删
  const d = await ws.renameWorkspace('default', '我的默认');
  assert.equal(d.name, '我的默认');
  assert.equal(d.id, 'default');
  await expectCode(ws.deleteWorkspace('default'), 'EINVAL');

  // 非法 id
  await expectCode(ws.createWorkspace({ id: 'bad\u0000id', name: 'x' }), 'EINVAL');
});

test('workspace: agent-files 聊天附件库受保护，不可删除', async () => {
  const DT = loadCore();
  const db = DT.createMemoryDB();
  const ws = new DT.Workspace({ db });
  await ws.init();
  await ws.ensureWorkspace('agent-files', '聊天附件（只读快照）');
  await ws.write('agent-files', '/a.txt', 'attachment');
  await expectCode(ws.deleteWorkspace('agent-files'), 'EINVAL');
  assert.equal((await ws.read('agent-files', '/a.txt')).content, 'attachment');
});

/* ================================================================== *
 * 5. 读写 / 版本 / 自动父目录 / 目录冲突
 * ================================================================== */

test('workspace: 读写/自动父目录/版本 expectedVersion/目录冲突', async () => {
  const { ws } = await makeEnv();

  const w = await ws.write('default', 'src/a.txt', 'hello');
  assert.equal(w.type, 'file');
  assert.equal(w.path, '/src/a.txt');
  assert.equal(w.name, 'a.txt');
  assert.equal(w.parent, '/src');
  assert.equal(w.version, 1);
  assert.equal(w.size, 5);
  assert.equal(w.mime, 'text/plain');
  assert.equal(w.encoding, 'utf8');
  assert.equal('content' in w, false, 'node 不应包含 content');
  assert.equal((await ws.stat('default', '/src')).type, 'dir');

  const rd = await ws.read('default', 'src/a.txt');
  assert.equal(rd.content, 'hello');
  assert.equal(rd.version, 1);
  assert.equal(rd.size, 5);
  assert.equal(rd.encoding, 'utf8');
  assert.equal(rd.mime, 'text/plain');

  // 版本递增与 expectedVersion
  const w2 = await ws.write('default', 'src/a.txt', 'hello2');
  assert.equal(w2.version, 2);
  await expectCode(ws.write('default', 'src/a.txt', 'stale', { expectedVersion: 1 }), 'STALE_VERSION');
  assert.equal((await ws.read('default', 'src/a.txt')).content, 'hello2');
  const w3 = await ws.write('default', 'src/a.txt', 'hello3', { expectedVersion: 2 });
  assert.equal(w3.version, 3);

  // 不存在时 expectedVersion=0 可乐观创建；其余值 STALE
  const w4 = await ws.write('default', 'src/new.txt', 'n', { expectedVersion: 0 });
  assert.equal(w4.version, 1);
  await expectCode(ws.write('default', 'src/new2.txt', 'n', { expectedVersion: 1 }), 'STALE_VERSION');
  await expectCode(ws.write('default', 'src/new3.txt', 'n', { expectedVersion: -1 }), 'EINVAL');
  await expectCode(ws.write('default', 'src/new4.txt', 'n', { expectedVersion: '1' }), 'EINVAL');

  // 目录冲突
  await expectCode(ws.write('default', 'src', 'x'), 'EISDIR');
  await expectCode(ws.write('default', '/', 'x'), 'EISDIR');
  await expectCode(ws.write('default', 'src/a.txt/child.txt', 'x'), 'ENOTDIR');

  // 自动 mkdir -p
  const deep = await ws.write('default', 'deep/er/file.txt', 'z');
  assert.equal(deep.parent, '/deep/er');
  assert.equal((await ws.stat('default', '/deep')).type, 'dir');
  assert.equal((await ws.stat('default', '/deep/er')).type, 'dir');
  assert.equal((await ws.read('default', '/deep/er/file.txt')).content, 'z');

  // 参数校验
  await expectCode(ws.write('default', 'bad.txt', 123), 'EINVAL');
  await expectCode(ws.write('default', 'bad.txt', 'x', { encoding: 'base64' }), 'EINVAL');
  await expectCode(ws.write('default', 'bad.png', 'not-a-data-url', { encoding: 'dataurl' }), 'EINVAL');
  await expectCode(ws.write('nope', 'a.txt', 'x'), 'ENOENT');

  // 读错误
  await expectCode(ws.read('default', '/src'), 'EISDIR');
  await expectCode(ws.read('default', '/missing.txt'), 'ENOENT');
  await expectCode(ws.read('nope', '/a.txt'), 'ENOENT');
  await expectCode(ws.stat('default', '/missing'), 'ENOENT');
  await expectCode(ws.stat('nope', '/'), 'ENOENT');

  // MIME 推断
  await ws.write('default', 'web/index.html', '<h1>x</h1>');
  await ws.write('default', 'web/app.js', 'let a = 1;');
  await ws.write('default', 'web/style.css', 'body{}');
  await ws.write('default', 'web/data.json', '{}');
  await ws.write('default', 'web/icon.svg', '<svg></svg>');
  assert.equal((await ws.stat('default', 'web/index.html')).mime, 'text/html');
  assert.equal((await ws.stat('default', 'web/app.js')).mime, 'text/javascript');
  assert.equal((await ws.stat('default', 'web/style.css')).mime, 'text/css');
  assert.equal((await ws.stat('default', 'web/data.json')).mime, 'application/json');
  assert.equal((await ws.stat('default', 'web/icon.svg')).mime, 'image/svg+xml');

  // 显式 mime 覆盖
  await ws.write('default', 'custom.dat', 'x', { mime: 'application/x-custom' });
  assert.equal((await ws.stat('default', 'custom.dat')).mime, 'application/x-custom');

  // tree/list 结构、目录优先、本地化数字排序、不含 content
  await ws.mkdir('default', '/sort/alpha');
  await ws.mkdir('default', '/sort/beta');
  await ws.mkdir('default', '/sort/gamma');
  await ws.write('default', '/sort/2.txt', '2');
  await ws.write('default', '/sort/10.txt', '10');
  await ws.write('default', '/sort/a.txt', 'a');
  await ws.write('default', '/sort/中文.txt', 'zh');
  const kids = await ws.list('default', '/sort');
  assert.equal('content' in kids[0], false);
  const dirs = kids.filter((n) => n.type === 'dir').map((n) => n.name);
  const files = kids.filter((n) => n.type === 'file').map((n) => n.name);
  assert.deepEqual(J(dirs), ['alpha', 'beta', 'gamma']);
  assert.ok(kids[0].type === 'dir' && kids[kids.length - 1].type === 'file', '目录应先于文件');
  assert.equal(kids.findIndex((n) => n.name === 'alpha') < kids.findIndex((n) => n.name === '2.txt'), true);
  assert.deepEqual(J(files.filter((n) => /^\d/.test(n))), ['2.txt', '10.txt'], 'numeric 排序：2 在 10 前');
  assert.equal(files.length, 4);

  const treeRoot = await ws.tree('default', '/');
  assert.equal(treeRoot.path, '/');
  assert.equal(treeRoot.type, 'dir');
  assert.equal(treeRoot.name, '/');
  assert.ok(Array.isArray(treeRoot.children));
  assert.ok(treeRoot.children.some((n) => n.path === '/sort' && n.type === 'dir'));
  assert.equal(treeRoot.children.some((n) => 'content' in n), false);
  // tree 子目录
  const sortTree = await ws.tree('default', '/sort');
  assert.equal(sortTree.path, '/sort');
  assert.equal(sortTree.name, 'sort');
  assert.deepEqual(J(sortTree.children.filter((n) => n.type === 'dir').map((n) => n.name)), ['alpha', 'beta', 'gamma']);
  // tree/list 错误
  await expectCode(ws.tree('default', '/sort/a.txt'), 'ENOTDIR');
  await expectCode(ws.list('default', '/sort/a.txt'), 'ENOTDIR');
  await expectCode(ws.tree('default', '/missing'), 'ENOENT');
  await expectCode(ws.list('default', '/missing'), 'ENOENT');
  await expectCode(ws.tree('nope', '/'), 'ENOENT');
  await expectCode(ws.tree('default', '../x'), 'EROOT');
});

/* ================================================================== *
 * 6. mkdir / delete / move
 * ================================================================== */

test('workspace: mkdir/删除/移动/覆盖/子树', async () => {
  const { ws } = await makeEnv();

  // mkdir
  const d = await ws.mkdir('default', 'docs');
  assert.equal(d.type, 'dir');
  assert.equal(d.path, '/docs');
  assert.equal(d.version, 1);
  assert.equal(d.mime, 'inode/directory');
  await expectCode(ws.mkdir('default', 'docs'), 'EEXIST');
  await expectCode(ws.mkdir('default', '/'), 'EEXIST');
  await ws.write('default', 'docs/a.txt', 'A');
  await expectCode(ws.mkdir('default', 'docs/a.txt'), 'EEXIST');
  // mkdir 自动创建父目录（像 write 一样 mkdir -p；已存在目标仍 EEXIST）
  const nestedDir = await ws.mkdir('default', 'nope/x');
  assert.equal(nestedDir.path, '/nope/x');
  assert.equal(nestedDir.parent, '/nope');
  assert.equal((await ws.stat('default', '/nope')).type, 'dir');
  await expectCode(ws.mkdir('default', 'nope/x'), 'EEXIST');
  // 父路径是文件仍 ENOTDIR
  await ws.write('default', 'f.txt', 'F');
  await expectCode(ws.mkdir('default', 'f.txt/x'), 'ENOTDIR');

  // delete
  const delFile = await ws.delete('default', 'docs/a.txt');
  assert.equal(delFile.deleted, 1);
  assert.equal(delFile.deletedEntries, 1);
  assert.equal(delFile.deletedFiles, 1);
  assert.equal(delFile.deletedDirs, 0);
  await expectCode(ws.stat('default', 'docs/a.txt'), 'ENOENT');
  await expectCode(ws.delete('default', 'docs/a.txt'), 'ENOENT');
  // 空目录可删
  await ws.mkdir('default', 'empty');
  const delEmpty = await ws.delete('default', 'empty');
  assert.equal(delEmpty.deleted, 1);
  assert.equal(delEmpty.deletedFiles, 0);
  assert.equal(delEmpty.deletedDirs, 1);
  await expectCode(ws.stat('default', 'empty'), 'ENOENT');
  // 非空目录需 recursive
  await ws.write('default', 'docs/b.txt', 'B');
  await ws.write('default', 'docs/sub/c.txt', 'C');
  await expectCode(ws.delete('default', 'docs'), 'ENOTEMPTY');
  assert.equal((await ws.stat('default', 'docs')).type, 'dir');
  const delDir = await ws.delete('default', 'docs', { recursive: true });
  assert.equal(delDir.deleted, 4); // docs, b.txt, sub, sub/c.txt
  assert.equal(delDir.deletedEntries, 4, 'deleted/deletedEntries 含目录节点');
  assert.equal(delDir.deletedFiles, 2);
  assert.equal(delDir.deletedDirs, 2);
  await expectCode(ws.stat('default', 'docs'), 'ENOENT');
  await expectCode(ws.stat('default', 'docs/sub/c.txt'), 'ENOENT');
  // 根不可删
  await expectCode(ws.delete('default', '/'), 'EROOT');
  await expectCode(ws.delete('nope', '/a.txt'), 'ENOENT');

  // 文件移动 / 重命名
  await ws.write('default', '/m/a.txt', 'hello');
  const mv = await ws.move('default', '/m/a.txt', '/m/b.txt');
  assert.equal(mv.path, '/m/b.txt');
  assert.equal(mv.name, 'b.txt');
  assert.equal(mv.parent, '/m');
  await expectCode(ws.stat('default', '/m/a.txt'), 'ENOENT');
  assert.equal((await ws.read('default', '/m/b.txt')).content, 'hello');

  // 覆盖
  await ws.write('default', '/m/c.txt', 'C');
  await expectCode(ws.move('default', '/m/b.txt', '/m/c.txt'), 'EEXIST');
  assert.equal((await ws.read('default', '/m/b.txt')).content, 'hello');
  const ov = await ws.move('default', '/m/b.txt', '/m/c.txt', { overwrite: true });
  assert.equal(ov.path, '/m/c.txt');
  await expectCode(ws.stat('default', '/m/b.txt'), 'ENOENT');
  assert.equal((await ws.read('default', '/m/c.txt')).content, 'hello');

  // 同路径移动 -> no-op
  const same = await ws.move('default', '/m/c.txt', '/m/c.txt');
  assert.equal(same.path, '/m/c.txt');
  assert.equal((await ws.read('default', '/m/c.txt')).content, 'hello');

  // 目录移动整棵子树
  await ws.write('default', '/dir/sub/x.txt', 'X');
  await ws.mkdir('default', '/dir/sub/deep');
  await ws.write('default', '/dir/sub/deep/y.txt', 'Y');
  const mvd = await ws.move('default', '/dir', '/moved');
  assert.equal(mvd.path, '/moved');
  assert.equal(mvd.type, 'dir');
  assert.equal(mvd.parent, '/');
  assert.equal((await ws.stat('default', '/moved/sub')).type, 'dir');
  assert.equal((await ws.stat('default', '/moved/sub/deep')).type, 'dir');
  assert.equal((await ws.read('default', '/moved/sub/x.txt')).content, 'X');
  assert.equal((await ws.read('default', '/moved/sub/deep/y.txt')).content, 'Y');
  assert.equal((await ws.stat('default', '/moved/sub/x.txt')).parent, '/moved/sub');
  assert.equal((await ws.stat('default', '/moved/sub/deep/y.txt')).parent, '/moved/sub/deep');
  await expectCode(ws.stat('default', '/dir/sub/x.txt'), 'ENOENT');
  await expectCode(ws.stat('default', '/dir'), 'ENOENT');
  assert.deepEqual(J((await ws.list('default', '/moved/sub')).map((n) => n.name)), ['deep', 'x.txt']);

  // 不能移入自身子树 / 根
  await expectCode(ws.move('default', '/moved', '/moved/sub/moved'), 'EINVAL');
  // from === to 为 no-op（返回当前节点）
  const selfMove = await ws.move('default', '/moved', '/moved');
  assert.equal(selfMove.path, '/moved');
  assert.equal(selfMove.type, 'dir');
  await expectCode(ws.move('default', '/', '/x'), 'EROOT');
  await expectCode(ws.move('default', '/m/c.txt', '/'), 'EROOT');
  await expectCode(ws.move('default', '/missing', '/x'), 'ENOENT');
  await expectCode(ws.move('default', '/m/c.txt', '/no-such-parent/x'), 'ENOENT');
  // 目标冲突：目录 vs 文件/目录，overwrite 也不允许
  await ws.mkdir('default', '/other');
  await expectCode(ws.move('default', '/m/c.txt', '/other'), 'EEXIST');
  await expectCode(ws.move('default', '/m/c.txt', '/other', { overwrite: true }), 'EEXIST');
  await ws.write('default', '/target.txt', 'T');
  await expectCode(ws.move('default', '/moved', '/target.txt', { overwrite: true }), 'EEXIST');
  await ws.mkdir('default', '/other2');
  await expectCode(ws.move('default', '/moved', '/other2'), 'EEXIST');
  await expectCode(ws.move('default', '/moved', '/other2', { overwrite: true }), 'EEXIST');
  // 移出到已有文件的父路径（父是文件）-> ENOTDIR
  await expectCode(ws.move('default', '/m/c.txt', '/target.txt/x'), 'ENOTDIR');
});

/* ================================================================== *
 * 7. patch
 * ================================================================== */

test('workspace: patch 替换/全量/版本/错误', async () => {
  const { ws } = await makeEnv();
  await ws.write('default', 'p.txt', 'one two one');

  const p1 = await ws.patch('default', 'p.txt', { oldText: 'one', newText: '1' });
  assert.equal(p1.version, 2);
  assert.equal((await ws.read('default', 'p.txt')).content, '1 two one');

  const p2 = await ws.patch('default', 'p.txt', { oldText: 'one', newText: 'ONE', all: true });
  assert.equal(p2.version, 3);
  assert.equal((await ws.read('default', 'p.txt')).content, '1 two ONE');

  const p3 = await ws.patch('default', 'p.txt', { oldText: '1', newText: 'one', expectedVersion: 3 });
  assert.equal(p3.version, 4);
  assert.equal((await ws.read('default', 'p.txt')).content, 'one two ONE');
  assert.equal(p3.size, 11);

  await expectCode(ws.patch('default', 'p.txt', { oldText: 'one', newText: 'X', expectedVersion: 1 }), 'STALE_VERSION');
  assert.equal((await ws.read('default', 'p.txt')).content, 'one two ONE');
  await expectCode(ws.patch('default', 'p.txt', { oldText: 'zzz', newText: 'X' }), 'EINVAL');
  await expectCode(ws.patch('default', 'p.txt', { oldText: '', newText: 'X' }), 'EINVAL');
  await expectCode(ws.patch('default', 'p.txt', { oldText: 'one', newText: 5 }), 'EINVAL');
  await expectCode(ws.patch('default', 'missing.txt', { oldText: 'a', newText: 'b' }), 'ENOENT');
  await expectCode(ws.patch('default', '/', { oldText: 'a', newText: 'b' }), 'EISDIR');
  await expectCode(ws.patch('default', 'p.txt', { oldText: 'one', newText: 'x', expectedVersion: 0 }), 'STALE_VERSION');

  // 删除文本（newText 为空串）
  const p4 = await ws.patch('default', 'p.txt', { oldText: ' two', newText: '' });
  assert.equal((await ws.read('default', 'p.txt')).content, 'one ONE');
  assert.equal(p4.version, 5);

  // 图片 dataurl 不支持文本 patch
  await ws.write('default', 'img.png', PNG_DATA_URL, { encoding: 'dataurl' });
  await expectCode(ws.patch('default', 'img.png', { oldText: 'AA', newText: 'BB' }), 'EINVAL');
});

/* ================================================================== *
 * 8. search
 * ================================================================== */

test('workspace: search 字面量/正则/范围/大小写/截断/跳过二进制与图片', async () => {
  const { ws } = await makeEnv();
  await ws.write('default', '/a/one.txt', 'alpha\nBeta alpha\nALPHA');
  await ws.write('default', '/a/two.js', 'const alpha = 1;\nconst beta = 2;');
  await ws.write('default', '/b/three.md', 'nothing here\nbeta');
  await ws.write('default', '/b/img.png', 'data:image/png;base64,QUJD', { encoding: 'dataurl' });
  await ws.write('default', '/b/bin.dat', 'abc\u0000def');

  // 字面量、大小写不敏感、全根
  let r = await ws.search('default', 'alpha');
  assert.equal(r.truncated, false);
  assert.deepEqual(J(r.matches.map((m) => [m.path, m.line])), [
    ['/a/one.txt', 1],
    ['/a/one.txt', 2],
    ['/a/one.txt', 3],
    ['/a/two.js', 1]
  ]);
  assert.equal(r.matches[1].column, 6);
  assert.equal(r.matches[1].text, 'Beta alpha');

  // 大小写敏感
  r = await ws.search('default', 'alpha', { caseSensitive: true });
  assert.deepEqual(J(r.matches.map((m) => [m.path, m.line, m.column])), [
    ['/a/one.txt', 1, 1],
    ['/a/one.txt', 2, 6],
    ['/a/two.js', 1, 7]
  ]);

  // 正则（逐行匹配，^ 锚定行首）
  r = await ws.search('default', '^const\\s+\\w+', { regex: true });
  assert.deepEqual(J(r.matches.map((m) => [m.path, m.line, m.text])), [
    ['/a/two.js', 1, 'const alpha = 1;'],
    ['/a/two.js', 2, 'const beta = 2;']
  ]);

  // 路径范围
  r = await ws.search('default', 'beta', { path: '/b' });
  assert.deepEqual(J(r.matches.map((m) => m.path)), ['/b/three.md']);
  // 单文件范围
  r = await ws.search('default', 'beta', { path: '/a/two.js' });
  assert.deepEqual(J(r.matches.map((m) => m.line)), [2]);

  // 截断
  r = await ws.search('default', 'alpha', { max: 2 });
  assert.equal(r.matches.length, 2);
  assert.equal(r.truncated, true);
  r = await ws.search('default', 'alpha', { max: 4 });
  assert.equal(r.matches.length, 4);
  assert.equal(r.truncated, false);

  // 跳过图片 dataurl 与 NUL 二进制
  r = await ws.search('default', 'QUJD');
  assert.equal(r.matches.length, 0);
  r = await ws.search('default', 'abc');
  assert.equal(r.matches.length, 0);
  assert.equal((await ws.search('default', 'abc', { path: '/b/bin.dat' })).matches.length, 0);

  // 空 query / 非法正则 / 路径不存在 / max 非法
  assert.equal((await ws.search('default', '')).matches.length, 0);
  await expectCode(ws.search('default', '[', { regex: true }), 'EINVAL');
  await expectCode(ws.search('default', 'x', { path: '/nope' }), 'ENOENT');
  await expectCode(ws.search('default', 'x', { max: 0 }), 'EINVAL');
  await expectCode(ws.search('default', 'x', { max: '2' }), 'EINVAL');
  await expectCode(ws.search('default', 123), 'EINVAL');
});

/* ================================================================== *
 * 9. 并发写队列 / 读等待写 / 变更事件
 * ================================================================== */

test('workspace: 写队列串行、并发 expectedVersion、读等待写、onChange', async () => {
  const { ws } = await makeEnv();

  // 同一 expectedVersion=0 并发：只能一个创建成功，另一个 STALE_VERSION
  const results = await Promise.allSettled([
    ws.write('default', 'race.txt', 'A', { expectedVersion: 0 }),
    ws.write('default', 'race.txt', 'B', { expectedVersion: 0 })
  ]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  const rejected = results.find((r) => r.status === 'rejected');
  assert.equal(rejected.reason.code, 'STALE_VERSION');
  assert.equal((await ws.read('default', 'race.txt')).version, 1);

  // 并发无 expectedVersion 写：按入队顺序串行，版本 1..N，最终内容确定
  const N = 8;
  const writes = [];
  for (let i = 1; i <= N; i++) writes.push(ws.write('default', 'counter.txt', 'v' + i));
  const nodes = await Promise.all(writes);
  assert.deepEqual(J(nodes.map((n) => n.version)), [1, 2, 3, 4, 5, 6, 7, 8]);
  const fin = await ws.read('default', 'counter.txt');
  assert.equal(fin.content, 'v8');
  assert.equal(fin.version, 8);

  // 写后立刻读（不等写完成）：读等待写链，看到新内容
  const pWrite = ws.write('default', 'sync.txt', 'new');
  const pRead = ws.read('default', 'sync.txt');
  const [wr, rd] = await Promise.all([pWrite, pRead]);
  assert.equal(wr.version, 1);
  assert.equal(rd.content, 'new');
  assert.equal(rd.version, 1);
  // 并发多读也能看到一致状态
  const [r1, r2, r3] = await Promise.all([
    ws.read('default', 'sync.txt'),
    ws.stat('default', 'sync.txt'),
    ws.tree('default', '/')
  ]);
  assert.equal(r1.content, 'new');
  assert.equal(r2.version, 1);
  assert.equal(r3.type, 'dir');

  // 变更事件
  const events = [];
  const off = ws.onChange((e) => events.push(e));
  await ws.write('default', 'ev.txt', 'x');
  await ws.mkdir('default', 'evdir');
  await ws.patch('default', 'ev.txt', { oldText: 'x', newText: 'y' });
  await ws.move('default', 'ev.txt', 'ev2.txt');
  await ws.delete('default', 'evdir');
  const evSnap = events.map((e) => ({ type: e.type, ws: e.ws, path: e.path, op: e.op, from: e.from }));
  off();

  assert.ok(evSnap.some((e) => e.type === 'changed' && e.ws === 'default' && e.path === '/ev.txt' && e.op === 'write'));
  assert.ok(evSnap.some((e) => e.path === '/evdir' && e.op === 'mkdir'));
  assert.ok(evSnap.some((e) => e.path === '/ev.txt' && e.op === 'patch'));
  assert.ok(evSnap.some((e) => e.path === '/ev2.txt' && e.op === 'move' && e.from === '/ev.txt'));
  assert.ok(evSnap.some((e) => e.path === '/evdir' && e.op === 'delete'));

  const count = events.length;
  await ws.write('default', 'after.txt', 'x');
  assert.equal(events.length, count, '取消订阅后不应再收到事件');

  // 监听器抛错不影响写入；异步监听器拒绝也不产生未捕获
  const off2 = ws.onChange(() => { throw new Error('listener boom'); });
  const off3 = ws.onChange(async () => { throw new Error('async listener boom'); });
  const ok = await ws.write('default', 'safe.txt', 'ok');
  assert.equal(ok.version, 1);
  off2();
  off3();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal((await ws.read('default', 'safe.txt')).content, 'ok');
});

/* ================================================================== *
 * 10. 图片 dataurl 与大小上限
 * ================================================================== */

test('workspace: 图片 dataurl、MIME 推断、4MiB 默认上限与 ELIMIT', async () => {
  const DT = loadCore();
  assert.equal(DT.MAX_FILE_BYTES, 4 * 1024 * 1024);
  assert.equal(DT.Workspace.MAX_FILE_BYTES, 4 * 1024 * 1024);

  // 小上限工作区便于测 ELIMIT（500 字节）
  const db = DT.createMemoryDB();
  const ws = new DT.Workspace({ db, maxFileBytes: 500 });
  await ws.init();

  const n = await ws.write('default', 'assets/logo.png', PNG_DATA_URL, { encoding: 'dataurl' });
  assert.equal(n.encoding, 'dataurl');
  assert.equal(n.mime, 'image/png');
  assert.equal(n.size, PNG_DATA_URL.length);
  const r = await ws.read('default', 'assets/logo.png');
  assert.equal(r.encoding, 'dataurl');
  assert.equal(r.content, PNG_DATA_URL);
  assert.equal(r.mime, 'image/png');
  assert.equal(r.size, PNG_DATA_URL.length);

  // dataurl 未指定 mime 时从 data: 推断
  const gif = 'data:image/gif;base64,R0lGODlhAQABAAAAACw=';
  const g = await ws.write('default', 'assets/x.bin', gif, { encoding: 'dataurl' });
  assert.equal(g.mime, 'image/gif');
  // 显式 mime 优先
  const ov = await ws.write('default', 'assets/y.png', gif, { encoding: 'dataurl', mime: 'image/x-custom' });
  assert.equal(ov.mime, 'image/x-custom');

  // svg 文本（utf8）
  const svg = await ws.write('default', 'assets/icon.svg', '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  assert.equal(svg.mime, 'image/svg+xml');
  assert.equal(svg.encoding, 'utf8');

  // 非法 dataurl
  await expectCode(ws.write('default', 'bad.png', 'not-a-data-url', { encoding: 'dataurl' }), 'EINVAL');
  await expectCode(ws.write('default', 'bad2.png', 'data:image/png', { encoding: 'dataurl' }), 'EINVAL');

  // 大小上限：等于上限允许，超过 ELIMIT；更新同样受限
  const exact = await ws.write('default', 'limit.txt', 'x'.repeat(500));
  assert.equal(exact.size, 500);
  await expectCode(ws.write('default', 'big.txt', 'x'.repeat(501)), 'ELIMIT');
  await expectCode(ws.stat('default', '/big.txt'), 'ENOENT');
  const exact2 = await ws.write('default', 'limit.txt', 'y'.repeat(500), { expectedVersion: 1 });
  assert.equal(exact2.version, 2);
  await expectCode(ws.write('default', 'limit.txt', 'z'.repeat(501), { expectedVersion: 2 }), 'ELIMIT');
  assert.equal((await ws.read('default', 'limit.txt')).content, 'y'.repeat(500));
  await expectCode(ws.patch('default', 'limit.txt', { oldText: 'y', newText: 'yy' }), 'ELIMIT');
  const afterLimit = await ws.read('default', 'limit.txt');
  assert.equal(afterLimit.version, 2);
  assert.equal(afterLimit.content, 'y'.repeat(500));
});

/* ================================================================== *
 * 11. 快照
 * ================================================================== */

test('workspace: snapshot/listSnapshots/restoreSnapshot（版本与新增保留）', async () => {
  const { ws } = await makeEnv();
  await ws.write('default', 'a.txt', 'v1');
  await ws.write('default', 'dir/b.txt', 'b1');

  const snap = await ws.snapshot('default', '初始');
  assert.ok(snap.id.startsWith('snap_'));
  assert.equal(snap.ws, 'default');
  assert.equal(snap.label, '初始');
  assert.equal(snap.fileCount, 2); // 仅 /a.txt、/dir/b.txt 两个文件
  assert.equal(snap.dirCount, 2); // 根目录 / 与 /dir
  assert.equal(snap.entryCount, 4); // files 长度：root、/a.txt、/dir、/dir/b.txt
  assert.equal(snap.files.length, 4);

  await ws.write('default', 'a.txt', 'v2');
  await ws.write('default', 'new.txt', 'n');
  await ws.write('default', 'dir/b.txt', 'b2');
  await ws.delete('default', 'dir', { recursive: true });

  const snaps = await ws.listSnapshots('default');
  assert.equal(snaps.length, 1);
  assert.equal(snaps[0].id, snap.id);
  assert.equal(snaps[0].label, '初始');
  assert.equal(snaps[0].fileCount, 2);
  assert.equal(snaps[0].dirCount, 2);
  assert.equal(snaps[0].entryCount, 4);
  assert.equal('files' in snaps[0], false, 'listSnapshots 不带文件内容');
  assert.equal(snaps[0].ws, 'default');

  // 恢复：a.txt 已存在 -> 内容回 v1 且版本回到快照的 v1（不递增）；dir 与 b.txt 重建；new.txt 保守保留
  const res = await ws.restoreSnapshot('default', snap.id);
  assert.equal(res.id, snap.id);
  assert.equal(res.ws, 'default');
  assert.equal(res.restored, 2);
  assert.equal(res.replaced, 1);
  assert.equal(res.created, 2);
  assert.equal(res.removed, 0);
  assert.equal((await ws.read('default', 'a.txt')).content, 'v1');
  assert.equal((await ws.read('default', 'a.txt')).version, 1);
  assert.equal((await ws.read('default', 'dir/b.txt')).content, 'b1');
  assert.equal((await ws.read('default', 'dir/b.txt')).version, 1);
  assert.equal((await ws.read('default', 'new.txt')).content, 'n');
  assert.equal((await ws.stat('default', '/dir')).type, 'dir');

  // 再次恢复：两个文件都已存在 -> replaced=2, created=0, 版本仍恢复为快照 v1（不递增）
  const res2 = await ws.restoreSnapshot('default', snap.id);
  assert.equal(res2.restored, 2);
  assert.equal(res2.created, 0);
  assert.equal(res2.replaced, 2);
  assert.equal((await ws.read('default', 'a.txt')).version, 1);
  assert.equal((await ws.read('default', 'dir/b.txt')).version, 1);
  assert.equal((await ws.read('default', 'new.txt')).content, 'n');

  // 跨空间 / 不存在 / 非法 id
  const other = await ws.createWorkspace({ name: 'other' });
  await expectCode(ws.restoreSnapshot(other.id, snap.id), 'EINVAL');
  await expectCode(ws.restoreSnapshot('default', 'snap_missing'), 'ENOENT');
  await expectCode(ws.restoreSnapshot('default', ''), 'EINVAL');
  await expectCode(ws.snapshot('nope', 'x'), 'ENOENT');
  await expectCode(ws.listSnapshots('nope'), 'ENOENT');
  await expectCode(ws.restoreSnapshot('nope', snap.id), 'ENOENT');

  // 默认 label 自动生成；列表按时间倒序
  const auto = await ws.snapshot('default');
  assert.ok(auto.label.startsWith('快照 '));
  const snaps2 = await ws.listSnapshots('default');
  assert.equal(snaps2.length, 2);
  assert.equal(snaps2[0].id, auto.id, '最新快照排最前');

  // 目录/文件类型冲突时恢复：快照里是文件，现为目录 -> 删目录写回文件
  const snap2 = await ws.snapshot('default', 'file-vs-dir');
  await ws.delete('default', 'a.txt');
  await ws.mkdir('default', 'a.txt');
  await ws.write('default', 'a.txt/added.txt', 'after');
  const res3 = await ws.restoreSnapshot('default', snap2.id);
  assert.equal(res3.removed, 2); // 目录 a.txt 与其新增子文件
  assert.equal((await ws.read('default', 'a.txt')).content, 'v1');
  assert.equal((await ws.stat('default', '/a.txt')).type, 'file');

  // 快照里是目录，现为文件 -> 删文件建目录
  await ws.delete('default', 'dir', { recursive: true });
  await ws.write('default', 'dir', 'now-a-file');
  const res4 = await ws.restoreSnapshot('default', snap2.id);
  assert.equal((await ws.stat('default', '/dir')).type, 'dir');
  assert.equal((await ws.read('default', 'dir/b.txt')).content, 'b1');
  assert.ok(res4.removed >= 1);
});

/* ================================================================== *
 * 12. 导出 / 导入 / usage
 * ================================================================== */

test('workspace: exportWorkspace/importWorkspace/usage', async () => {
  const { db, ws } = await makeEnv();
  await ws.write('default', '/src/a.js', 'let a = 1;');
  await ws.write('default', '/img/logo.png', PNG_DATA_URL, { encoding: 'dataurl' });
  await ws.mkdir('default', '/empty');
  const snap = await ws.snapshot('default', 's1');

  const exp = await ws.exportWorkspace('default');
  assert.equal(exp.schema, 'devtool-workspace/1');
  assert.equal(exp.workspace.id, 'default');
  assert.equal(exp.workspace.name, '默认空间');
  assert.equal('snapshots' in exp, false);
  assert.deepEqual(J(exp.entries.map((e) => e.path)), ['/', '/empty', '/img', '/img/logo.png', '/src', '/src/a.js']);
  assert.equal(exp.entries.find((e) => e.path === '/src/a.js').content, 'let a = 1;');
  assert.equal(exp.entries.find((e) => e.path === '/img/logo.png').encoding, 'dataurl');

  const expWith = await ws.exportWorkspace('default', { includeSnapshots: true });
  assert.equal(expWith.snapshots.length, 1);
  assert.equal(expWith.snapshots[0].label, 's1');
  assert.ok(Array.isArray(expWith.snapshots[0].files));

  // 导入为全新空间
  const imp = await ws.importWorkspace(exp, { name: '导入测试' });
  assert.ok(imp.id.startsWith('ws_'));
  assert.notEqual(imp.id, 'default');
  assert.equal(imp.name, '导入测试');
  assert.equal(imp.createdAt, imp.updatedAt);
  assert.equal((await ws.read(imp.id, 'src/a.js')).content, 'let a = 1;');
  const img = await ws.read(imp.id, 'img/logo.png');
  assert.equal(img.encoding, 'dataurl');
  assert.equal(img.mime, 'image/png');
  assert.equal((await ws.stat(imp.id, '/empty')).type, 'dir');
  assert.equal((await ws.read('default', 'src/a.js')).content, 'let a = 1;');
  const wsList = await ws.listWorkspaces();
  assert.ok(wsList.some((w) => w.id === imp.id));
  assert.equal(wsList.filter((w) => w.id === 'default').length, 1);

  // 导入 JSON 字符串 + 快照 + 默认名称
  const exp2 = await ws.exportWorkspace('default', { includeSnapshots: true });
  const imp2 = await ws.importWorkspace(JSON.stringify(exp2));
  assert.equal(imp2.name, '默认空间');
  const imp2snaps = await ws.listSnapshots(imp2.id);
  assert.equal(imp2snaps.length, 1);
  assert.equal(imp2snaps[0].label, 's1');
  // 快照恢复：导入后新增文件保守保留
  await ws.write(imp2.id, 'new.txt', 'x');
  const restored = await ws.restoreSnapshot(imp2.id, imp2snaps[0].id);
  assert.equal(restored.id, imp2snaps[0].id);
  assert.equal((await ws.read(imp2.id, 'new.txt')).content, 'x');
  assert.equal((await ws.read(imp2.id, 'src/a.js')).content, 'let a = 1;');

  // 非法导入
  await expectCode(ws.importWorkspace({ schema: 'nope', entries: [] }), 'EINVAL');
  await expectCode(ws.importWorkspace({ schema: 'devtool-workspace/1' }), 'EINVAL');
  await expectCode(ws.importWorkspace({ schema: 'devtool-workspace/1', entries: 'x' }), 'EINVAL');
  await expectCode(ws.importWorkspace('not json'), 'EINVAL');
  await expectCode(ws.importWorkspace(null), 'EINVAL');
  await expectCode(ws.importWorkspace({ schema: 'devtool-workspace/1', entries: [{ path: '/a', type: 'file', content: 'x' }, { path: '/a/b', type: 'file', content: 'y' }] }), 'EINVAL');
  await expectCode(ws.importWorkspace({ schema: 'devtool-workspace/1', entries: [{ path: '/x', type: 'file', content: 123 }] }), 'EINVAL');
  await expectCode(ws.importWorkspace({ schema: 'devtool-workspace/1', entries: [{ path: '../x', type: 'file', content: 'x' }] }), 'EINVAL');
  await expectCode(ws.importWorkspace({ schema: 'devtool-workspace/1', entries: [{ path: '/img.png', type: 'file', content: 'nope', encoding: 'dataurl' }] }), 'EINVAL');

  // 隐含父目录自动补齐
  const imp3 = await ws.importWorkspace({
    schema: 'devtool-workspace/1',
    workspace: { name: '隐式目录' },
    entries: [{ path: '/x/y.txt', type: 'file', content: 'z' }]
  });
  assert.equal(imp3.name, '隐式目录');
  assert.equal((await ws.stat(imp3.id, '/x')).type, 'dir');
  assert.equal((await ws.read(imp3.id, '/x/y.txt')).content, 'z');

  // 导入失败不留半截空间（超大文件在写入前被拒）
  const bigEnv = loadCore();
  const bigDB = bigEnv.createMemoryDB();
  const bigWS = new bigEnv.Workspace({ db: bigDB, maxFileBytes: 10 });
  await bigWS.init();
  await expectCode(bigWS.importWorkspace({ schema: 'devtool-workspace/1', entries: [{ path: '/big.txt', type: 'file', content: '12345678901' }] }), 'ELIMIT');
  assert.equal((await bigWS.listWorkspaces()).length, 1);

  // usage：按真实 entries 计算（含 _self 与根目录）
  const allEntries = await db.getAll('entries');
  const allWs = await db.getAll('workspaces');
  const u = await ws.usage();
  assert.equal(u.workspaces, allWs.length);
  assert.equal(u.files, allEntries.filter((e) => e.type === 'file').length);
  assert.equal(u.dirs, allEntries.filter((e) => e.type === 'dir').length);
  assert.equal(u.bytes, allEntries.filter((e) => e.type === 'file').reduce((s, e) => s + e.size, 0));
  assert.ok(u.files >= 4);
  assert.ok(u.dirs >= 4);
  assert.ok(u.bytes > 0);
});

/* ================================================================== *
 * 13. Approval
 * ================================================================== */

test('approval: 无 handler 拒绝、返回归一化、异常、串行队列', async () => {
  const DT = loadCore();
  const ap = new DT.Approval();
  assert.equal(ap.hasHandler(), false);

  // 无 handler：拒绝（fail-closed）
  let out = await ap.request({ toolId: 't', title: 'T', risk: 'write', args: {} });
  assert.equal(out.approved, false);
  assert.equal(typeof out.reason, 'string');
  assert.ok(out.reason.length > 0);

  // boolean / object 返回
  ap.setHandler(() => false);
  assert.deepEqual(J(await ap.request({ toolId: 't' })), { approved: false, reason: '用户拒绝' });
  ap.setHandler(() => true);
  out = await ap.request({ toolId: 't' });
  assert.equal(out.approved, true);
  assert.equal(out.reason, '');
  ap.setHandler(async () => ({ approved: true, reason: 'ok' }));
  out = await ap.request({ toolId: 't' });
  assert.equal(out.approved, true);
  assert.equal(out.reason, 'ok');
  ap.setHandler(() => ({ approved: false, reason: '太危险' }));
  out = await ap.request({ toolId: 't' });
  assert.equal(out.approved, false);
  assert.equal(out.reason, '太危险');
  ap.setHandler(() => ({ approved: false }));
  out = await ap.request({ toolId: 't' });
  assert.equal(out.approved, false);
  assert.ok(out.reason.length > 0);

  // 异常 / 无效返回 -> 拒绝，不抛出
  ap.setHandler(() => { throw new Error('ui boom'); });
  out = await ap.request({ toolId: 't' });
  assert.equal(out.approved, false);
  assert.match(out.reason, /审批处理出错/);
  ap.setHandler(async () => { throw new Error('async boom'); });
  out = await ap.request({ toolId: 't' });
  assert.equal(out.approved, false);
  assert.match(out.reason, /审批处理出错/);
  ap.setHandler(() => 'weird');
  out = await ap.request({ toolId: 't' });
  assert.equal(out.approved, false);

  // req 透传（浅拷贝，handler 改了不影响调用方）
  const req = { toolId: 'x', title: 'X', risk: 'write', args: { a: 1 }, actor: 'human', requestId: 'r1' };
  let seen = null;
  ap.setHandler(async (r) => { seen = r; r.toolId = 'mutated'; return { approved: true }; });
  out = await ap.request(req);
  assert.equal(out.approved, true);
  assert.equal(seen.requestId, 'r1');
  assert.equal(seen.risk, 'write');
  assert.equal(req.toolId, 'x');
  ap.setHandler(null);
  assert.equal((await ap.request({ toolId: 't' })).approved, false);

  // 串行队列：并发 request 只会同时跑一个 handler，且按顺序
  const order = [];
  let active = 0;
  let maxActive = 0;
  ap.setHandler(async (r) => {
    active++;
    maxActive = Math.max(maxActive, active);
    order.push('start:' + r.toolId);
    await new Promise((resolve) => setTimeout(resolve, 5));
    order.push('end:' + r.toolId);
    active--;
    return { approved: true };
  });
  const [r1, r2, r3] = await Promise.all([
    ap.request({ toolId: 'a' }),
    ap.request({ toolId: 'b' }),
    ap.request({ toolId: 'c' })
  ]);
  assert.equal(maxActive, 1);
  assert.deepEqual(J(order), ['start:a', 'end:a', 'start:b', 'end:b', 'start:c', 'end:c']);
  assert.deepEqual(J([r1.approved, r2.approved, r3.approved]), [true, true, true]);

  // 非法参数
  await expectCode(ap.request(null), 'EINVAL');
  await expectCode(ap.request('x'), 'EINVAL');
  expectThrow(() => ap.setHandler('nope'), 'EINVAL');
  assert.ok(DT.approval && DT.approval.Approval === DT.Approval);
});

/* ================================================================== *
 * 14. Tools 协议
 * ================================================================== */

test('tools: 注册/只读/写审批/审计/参数校验/错误码/ctx', async () => {
  const DT = loadCore();
  const ap = new DT.Approval();
  const audits = [];
  let approvals = 0;
  ap.setHandler(async (req) => {
    approvals++;
    return req.toolId === 'w' || req.toolId === 'deny2' ? { approved: true, reason: 'ok' } : { approved: false, reason: '不许' };
  });
  const tools = new DT.Tools({
    approval: ap,
    audit: async (rec) => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      audits.push(rec);
    }
  });

  tools.register({
    id: 'r', title: '读', group: 'g', risk: 'read', description: 'read tool',
    input: { x: { type: 'number', required: true } },
    run: async (args, ctx) => ({ x: args.x, actor: ctx.actor, origin: ctx.origin, requestId: ctx.requestId, approved: ctx.approved })
  });
  tools.register({
    id: 'w', title: '写', risk: 'write',
    input: { v: { type: 'string', required: true } },
    run: async (args, ctx) => ({ wrote: args.v, approval: ctx.approval, actor: ctx.actor })
  });
  tools.register({ id: 'bad', risk: 'read', run: () => { throw new Error('plain boom'); } });
  tools.register({ id: 'dev', risk: 'read', run: () => { throw DT.makeError('ELIMIT', '太大'); } });
  tools.register({ id: 'echo', risk: 'read', run: (args, ctx) => ctx });

  const listed = tools.list();
  assert.deepEqual(J(listed.map((t) => t.id)), ['r', 'w', 'bad', 'dev', 'echo']);
  assert.equal(listed[1].risk, 'write');
  assert.equal('run' in listed[0], false, 'list 不暴露 run 函数');

  // 只读：不触发审批，ctx 透传，写审计
  let out = await tools.call('r', { x: 42 }, { actor: 'agent-1', origin: 'agent', requestId: 'req-9' });
  assert.equal(out.x, 42);
  assert.equal(out.actor, 'agent-1');
  assert.equal(out.origin, 'agent');
  assert.equal(out.requestId, 'req-9');
  assert.equal(out.approved, false);
  assert.equal(approvals, 0);
  assert.equal(audits.length, 1);
  let a = audits[0];
  assert.equal(a.tool, 'r');
  assert.equal(a.risk, 'read');
  assert.equal(a.actor, 'agent-1');
  assert.equal(a.origin, 'agent');
  assert.equal(a.requestId, 'req-9');
  assert.equal(a.decision, 'allowed');
  assert.equal(a.ok, true);
  assert.equal(a.approval, 'not-required');
  assert.ok(typeof a.argsSummary === 'string' && a.argsSummary.includes('42'));
  assert.equal(a.summary, a.argsSummary);
  assert.ok(typeof a.at === 'string' && !isNaN(Date.parse(a.at)));

  // 写：审批通过 -> 执行 -> 审计 approved
  out = await tools.call('w', { v: 'hello' }, { actor: 'human', origin: 'command' });
  assert.equal(out.wrote, 'hello');
  assert.equal(out.approval, 'approved');
  assert.equal(approvals, 1);
  assert.equal(audits.length, 2);
  a = audits[1];
  assert.equal(a.tool, 'w');
  assert.equal(a.risk, 'write');
  assert.equal(a.decision, 'allowed');
  assert.equal(a.ok, true);
  assert.equal(a.approval, 'approved');
  assert.equal(a.actor, 'human');
  assert.equal(a.origin, 'command');

  // 写：审批拒绝 -> EAPPROVAL，run 不执行，审计 denied
  let ran = false;
  tools.register({ id: 'deny', risk: 'write', run: () => { ran = true; return 'x'; } });
  const denied = await expectCode(tools.call('deny', {}), 'EAPPROVAL');
  assert.equal(ran, false);
  assert.equal(denied.tool, 'deny');
  assert.equal(denied.risk, 'write');
  assert.match(denied.message, /不许/);
  a = audits[audits.length - 1];
  assert.equal(a.tool, 'deny');
  assert.equal(a.decision, 'denied');
  assert.equal(a.ok, false);
  assert.equal(a.error, 'EAPPROVAL');
  assert.equal(a.approval, 'rejected');
  assert.equal(a.actor, 'human');
  assert.equal(a.origin, 'ui');
  assert.equal(a.reason, '不许');

  // ctx.approved=true 跳过审批，审计 preapproved
  out = await tools.call('w', { v: 'pre' }, { approved: true, actor: 'agent' });
  assert.equal(out.wrote, 'pre');
  assert.equal(out.approval, 'preapproved');
  assert.equal(approvals, 2, '仅 deny 调用增加了审批次数，preapproved 不应调用 handler');
  a = audits[audits.length - 1];
  assert.equal(a.approval, 'preapproved');
  assert.equal(a.decision, 'allowed');
  assert.equal(a.actor, 'agent');

  // 参数校验：缺必填 / 类型错 -> EINVAL（在审批前失败，不弹审批），审计 denied
  const approvalsBefore = approvals;
  const e1 = await expectCode(tools.call('r', {}), 'EINVAL');
  assert.equal(e1.field, 'x');
  assert.equal(approvals, approvalsBefore);
  a = audits[audits.length - 1];
  assert.equal(a.tool, 'r');
  assert.equal(a.decision, 'denied');
  assert.equal(a.ok, false);
  assert.equal(a.error, 'EINVAL');
  await expectCode(tools.call('r', { x: 'not-number' }), 'EINVAL');
  a = audits[audits.length - 1];
  assert.equal(a.error, 'EINVAL');
  // 写工具参数校验失败也不弹审批
  const wApprovalsBefore = approvals;
  await expectCode(tools.call('w', {}), 'EINVAL');
  assert.equal(approvals, wApprovalsBefore, '写工具参数校验失败不应触发审批');
  a = audits[audits.length - 1];
  assert.equal(a.tool, 'w');
  assert.equal(a.decision, 'denied');
  assert.equal(a.error, 'EINVAL');

  // 未知工具
  await expectCode(tools.call('nope', {}), 'ENOENT');
  await expectCode(tools.call('', {}), 'EINVAL');
  await expectCode(tools.call('r', { x: 1 }, 'bad-ctx'), 'EINVAL');

  // 非 DevError -> 包成 EIO 并保留 cause 信息；DevError 保留原码
  const pe = await expectCode(tools.call('bad', {}), 'EIO');
  assert.match(pe.message, /plain boom/);
  a = audits[audits.length - 1];
  assert.equal(a.tool, 'bad');
  assert.equal(a.ok, false);
  assert.equal(a.error, 'EIO');
  await expectCode(tools.call('dev', {}), 'ELIMIT');
  a = audits[audits.length - 1];
  assert.equal(a.error, 'ELIMIT');
  assert.equal(a.decision, 'allowed');

  // run 返回非 JSON / 抛错不影响审计；审计回调异常被吞掉、不影响结果
  const tools2 = new DT.Tools({ approval: ap, audit: async () => { throw new Error('audit down'); } });
  tools2.register({ id: 'r', risk: 'read', run: () => 7 });
  assert.equal(await tools2.call('r', {}), 7);

  // 无 approval 服务 / 无 handler -> 写工具拒绝
  const tools3 = new DT.Tools({ audit: () => {} });
  tools3.register({ id: 'w', risk: 'write', run: () => 'nope' });
  await expectCode(tools3.call('w', {}), 'EAPPROVAL');
  const ap2 = new DT.Approval();
  const tools4 = new DT.Tools({ approval: ap2 });
  tools4.register({ id: 'w', risk: 'write', run: () => 'nope' });
  await expectCode(tools4.call('w', {}), 'EAPPROVAL');

  // 默认 risk=write（fail-safe）；非法注册报 EINVAL
  const nmeta = tools.register({ id: 'n', run: () => 'n' });
  assert.equal(nmeta.risk, 'write');
  expectThrow(() => tools.register({ id: '1bad', risk: 'read', run: () => {} }), 'EINVAL');
  expectThrow(() => tools.register({ id: 'x', risk: 'weird', run: () => {} }), 'EINVAL');
  expectThrow(() => tools.register({ id: 'x', risk: 'read' }), 'EINVAL');
  expectThrow(() => tools.register(null), 'EINVAL');

  // 重复注册覆盖；unregister/has/get
  tools.register({ id: 'r', risk: 'read', run: () => 99 });
  assert.equal(await tools.call('r', { x: 1 }), 99);
  assert.equal(tools.has('r'), true);
  assert.equal(tools.get('r').risk, 'read');
  assert.equal(tools.unregister('r'), true);
  assert.equal(tools.unregister('r'), false);
  await expectCode(tools.call('r', { x: 1 }), 'ENOENT');

  // 自动生成 requestId，并透传到审计 / ctx
  const auto = await tools.call('echo', {});
  assert.ok(auto.requestId.startsWith('req_'));
  a = audits[audits.length - 1];
  assert.equal(a.requestId, auto.requestId);
  assert.equal(a.tool, 'echo');
});

test('tools: runCtx 透传 topEvalAllowed（开发者模式顶层执行门）', async () => {
  const DT = loadCore();
  const ap = new DT.Approval();
  ap.setHandler(async () => ({ approved: true, reason: 'ok' }));
  const tools = new DT.Tools({ approval: ap, audit: () => {} });
  tools.register({
    id: 't', title: 'top', risk: 'advanced', input: {},
    run: (args, ctx) => ({ allowed: ctx.topEvalAllowed === true })
  });
  const yes = await tools.call('t', {}, { topEvalAllowed: true });
  assert.equal(yes.allowed, true);
  const no = await tools.call('t', {}, {});
  assert.equal(no.allowed, false);
  const no2 = await tools.call('t', {}, { topEvalAllowed: 'yes' });
  assert.equal(no2.allowed, false);
});

/* ================================================================== *
 * 15. registerWorkspaceTools
 * ================================================================== */

test('tools: registerWorkspaceTools 注册 24 个工具、风险/审批/审计/参数', async () => {
  const { DT, ws } = await makeEnv();
  const ap = new DT.Approval();
  const audits = [];
  const tools = new DT.Tools({ approval: ap, audit: (rec) => { audits.push(rec); } });

  // 未设 handler：只读工具可读，写工具被拒
  const ids = DT.registerWorkspaceTools(tools, { workspace: ws });
  assert.deepEqual(J(ids), [
    'workspace.tree', 'workspace.list', 'workspace.stat', 'workspace.read', 'workspace.write', 'workspace.patch',
    'workspace.mkdir', 'workspace.move', 'workspace.delete', 'workspace.search', 'workspace.snapshot',
    'workspace.snapshots', 'workspace.restore', 'workspace.snapshot.create', 'workspace.snapshot.list',
    'workspace.snapshot.read', 'workspace.snapshot.restoreFile', 'workspace.snapshot.delete',
    'workspace.snapshot.deleteMany', 'workspace.export', 'workspace.import',
    'workspace.glob', 'workspace.applyEdits', 'workspace.copy'
  ]);
  const meta = {};
  for (const t of tools.list()) meta[t.id] = t;
  for (const id of ['workspace.tree', 'workspace.list', 'workspace.stat', 'workspace.read', 'workspace.search', 'workspace.snapshot', 'workspace.snapshots', 'workspace.snapshot.list', 'workspace.snapshot.read', 'workspace.export', 'workspace.glob']) {
    assert.equal(meta[id].risk, 'read', id + ' 应为 read');
  }
  for (const id of ['workspace.write', 'workspace.patch', 'workspace.mkdir', 'workspace.move', 'workspace.restore', 'workspace.snapshot.create', 'workspace.import', 'workspace.applyEdits', 'workspace.copy']) {
    assert.equal(meta[id].risk, 'write', id + ' 应为 write');
  }
  assert.equal(meta['workspace.delete'].risk, 'danger');
  assert.equal(meta['workspace.snapshot.restoreFile'].risk, 'danger');
  assert.equal(meta['workspace.snapshot.delete'].risk, 'danger');
  assert.equal(meta['workspace.snapshot.deleteMany'].risk, 'danger');
  assert.equal(meta['workspace.write'].title, '写入文件');

  // 只读（无 handler 也可）
  const emptyTree = await tools.call('workspace.tree', { ws: 'default' });
  assert.equal(emptyTree.path, '/');
  assert.equal(emptyTree.type, 'dir');
  assert.equal(emptyTree.children.length, 0);

  // 写：无 handler -> EAPPROVAL，不落盘
  const deniedAuditIdx = audits.length;
  await expectCode(tools.call('workspace.write', { ws: 'default', path: 'a.txt', content: 'x' }), 'EAPPROVAL');
  assert.equal((await ws.tree('default')).children.length, 0);
  assert.equal(audits[deniedAuditIdx].tool, 'workspace.write');
  assert.equal(audits[deniedAuditIdx].decision, 'denied');
  assert.equal(audits[deniedAuditIdx].error, 'EAPPROVAL');

  // 接入审批：批准全部，记录请求
  const reqs = [];
  ap.setHandler(async (req) => { reqs.push(req); return { approved: true, reason: 'ok' }; });

  // write
  const wr = await tools.call('workspace.write', { ws: 'default', path: 'src/a.js', content: 'const a = 1;' }, { actor: 'agent-1', origin: 'agent', requestId: 'r-1' });
  assert.equal(wr.path, '/src/a.js');
  assert.equal(wr.version, 1);
  assert.equal(reqs.length, 1);
  assert.equal(reqs[0].toolId, 'workspace.write');
  assert.equal(reqs[0].title, '写入文件');
  assert.equal(reqs[0].risk, 'write');
  assert.equal(reqs[0].args.path, 'src/a.js');
  assert.equal(reqs[0].args.content, 'const a = 1;');
  assert.equal(reqs[0].actor, 'agent-1');
  assert.equal(reqs[0].origin, 'agent');
  assert.equal(reqs[0].requestId, 'r-1');
  assert.ok(reqs[0].summary.includes('src/a.js'));

  // read/stat/list
  const rd = await tools.call('workspace.read', { ws: 'default', path: 'src/a.js' });
  assert.equal(rd.content, 'const a = 1;');
  assert.equal((await tools.call('workspace.stat', { ws: 'default', path: 'src' })).type, 'dir');
  assert.deepEqual(J((await tools.call('workspace.list', { ws: 'default', path: '/src' })).map((n) => n.name)), ['a.js']);
  assert.ok(reqs.length === 1, '只读工具不应触发审批');

  // patch + expectedVersion（通过工具）
  const patched = await tools.call('workspace.patch', { ws: 'default', path: 'src/a.js', oldText: '1', newText: '2', expectedVersion: 1 });
  assert.equal(patched.version, 2);
  await expectCode(tools.call('workspace.patch', { ws: 'default', path: 'src/a.js', oldText: '2', newText: '3', expectedVersion: 1 }), 'STALE_VERSION');

  // mkdir / write / move（支持 from/to 与 path 别名）
  await tools.call('workspace.mkdir', { ws: 'default', path: 'src/lib' });
  await tools.call('workspace.write', { ws: 'default', path: 'src/lib/util.js', content: 'export const x = 1;' });
  const moved = await tools.call('workspace.move', { ws: 'default', from: 'src/lib/util.js', to: 'src/lib/helper.js' });
  assert.equal(moved.path, '/src/lib/helper.js');
  const moved2 = await tools.call('workspace.move', { ws: 'default', path: 'src/lib/helper.js', to: 'src/lib/h2.js' });
  assert.equal(moved2.path, '/src/lib/h2.js');
  assert.equal((await ws.stat('default', 'src/a.js')).version, 2);

  // delete：非空目录不递归 -> ENOTEMPTY；递归 + danger 审批
  await expectCode(tools.call('workspace.delete', { ws: 'default', path: 'src/lib' }), 'ENOTEMPTY');
  const del = await tools.call('workspace.delete', { ws: 'default', path: 'src/lib', recursive: true });
  assert.equal(del.deleted, 2);
  assert.equal(del.deletedEntries, 2);
  assert.equal(del.deletedFiles, 1);
  assert.equal(del.deletedDirs, 1);
  await expectCode(ws.stat('default', 'src/lib'), 'ENOENT');

  // search（只读）
  const sr = await tools.call('workspace.search', { ws: 'default', query: 'a = 2' });
  assert.equal(sr.matches.length, 1);
  assert.equal(sr.matches[0].path, '/src/a.js');

  // snapshot / snapshots（只读，不审批）
  const snap = await tools.call('workspace.snapshot', { ws: 'default', label: 'v1' });
  assert.ok(snap.id.startsWith('snap_'));
  const snaps = await tools.call('workspace.snapshots', { ws: 'default' });
  assert.equal(snaps.length, 1);
  assert.equal(snaps[0].label, 'v1');

  // 修改后 restore（write 风险，需审批）
  await tools.call('workspace.write', { ws: 'default', path: 'src/a.js', content: 'changed', expectedVersion: 2 });
  assert.equal((await ws.read('default', 'src/a.js')).content, 'changed');
  const restored = await tools.call('workspace.restore', { ws: 'default', id: snap.id });
  assert.equal(restored.id, snap.id);
  assert.equal((await ws.read('default', 'src/a.js')).content, 'const a = 2;');
  assert.equal((await ws.read('default', 'src/a.js')).version, 2, '全空间恢复也把版本恢复为快照内 v2，不递增');
  assert.ok(reqs.some((r) => r.toolId === 'workspace.restore' && r.risk === 'write'));

  // export（只读）
  const exp = await tools.call('workspace.export', { ws: 'default' });
  assert.equal(exp.schema, 'devtool-workspace/1');
  assert.ok(exp.entries.some((e) => e.path === '/src/a.js' && e.content === 'const a = 2;'));
  assert.equal('snapshots' in exp, false);
  const expS = await tools.call('workspace.export', { ws: 'default', includeSnapshots: true });
  assert.equal(expS.snapshots.length, 1);

  // import（write 风险，需审批）
  const imp = await tools.call('workspace.import', { data: exp, name: 'T' });
  assert.ok(imp.id.startsWith('ws_'));
  assert.notEqual(imp.id, 'default');
  assert.equal(imp.name, 'T');
  assert.ok(reqs.some((r) => r.toolId === 'workspace.import' && r.risk === 'write'));
  assert.equal((await tools.call('workspace.read', { ws: imp.id, path: '/src/a.js' })).content, 'const a = 2;');
  // JSON 字符串导入
  const imp2 = await tools.call('workspace.import', { data: JSON.stringify(exp) });
  assert.equal(imp2.name, '默认空间');

  // ctx.approved=true 跳过审批（审计 preapproved）
  const direct = await tools.call('workspace.write', { ws: 'default', path: 'direct.txt', content: 'd' }, { approved: true, actor: 'agent-x' });
  assert.equal(direct.version, 1);
  const directAudit = audits.filter((x) => x.tool === 'workspace.write' && x.approval === 'preapproved');
  assert.equal(directAudit.length, 1);
  assert.equal(directAudit[0].actor, 'agent-x');

  // 参数校验（缺字段 / 类型错）在审批前失败，不弹审批
  const reqCountBefore = reqs.length;
  await expectCode(tools.call('workspace.write', { ws: 'default', path: 'x.txt' }), 'EINVAL');
  await expectCode(tools.call('workspace.stat', { ws: 'default' }), 'EINVAL');
  await expectCode(tools.call('workspace.search', { ws: 'default' }), 'EINVAL');
  await expectCode(tools.call('workspace.move', { ws: 'default', to: 'x' }), 'EINVAL');
  await expectCode(tools.call('workspace.restore', { ws: 'default' }), 'EINVAL');
  await expectCode(tools.call('workspace.import', {}), 'EINVAL');
  await expectCode(tools.call('workspace.write', { ws: 'default', path: 'x.txt', content: 5 }), 'EINVAL');
  assert.equal(reqs.length, reqCountBefore, '参数校验失败不应触发审批');

  // 审计：读/写/危险/恢复/导入都在，带 actor/risk/decision/approval
  assert.ok(audits.some((x) => x.tool === 'workspace.tree' && x.risk === 'read' && x.decision === 'allowed' && x.ok === true));
  assert.ok(audits.some((x) => x.tool === 'workspace.write' && x.risk === 'write' && x.approval === 'approved' && x.decision === 'allowed' && x.ok === true));
  assert.ok(audits.some((x) => x.tool === 'workspace.delete' && x.risk === 'danger' && x.approval === 'approved' && x.ok === true));
  assert.ok(audits.some((x) => x.tool === 'workspace.restore' && x.risk === 'write' && x.ok === true));
  assert.ok(audits.some((x) => x.tool === 'workspace.import' && x.risk === 'write' && x.ok === true));
  assert.ok(audits.some((x) => x.tool === 'workspace.snapshot' && x.risk === 'read' && x.approval === 'not-required'));
  assert.ok(audits.some((x) => x.tool === 'workspace.patch' && x.error === 'STALE_VERSION' && x.ok === false && x.decision === 'allowed'));
  assert.ok(audits.some((x) => x.tool === 'workspace.delete' && x.error === 'ENOTEMPTY' && x.ok === false));

  // 重复注册幂等（24 个 id 不变）
  DT.registerWorkspaceTools(tools, { workspace: ws });
  assert.equal(tools.list().length, 24);

  // 通过 tools 访问另一空间失败错误码
  await expectCode(tools.call('workspace.read', { ws: 'nope', path: '/a.txt' }), 'ENOENT');
  await expectCode(tools.call('workspace.tree', { ws: 'nope' }), 'ENOENT');
});

/* ================================================================== *
 * 15b. workspace.write 工具层乐观锁（core 不改）+ 审批结果 policy 透传
 * ================================================================== */

test('tools: workspace.write 新建/无 version 覆写失败/overwrite/expectedVersion/策略字段透传', async () => {
  const { DT, ws } = await makeEnv();
  const ap = new DT.Approval();
  const audits = [];
  const reqs = [];
  const tools = new DT.Tools({ approval: ap, audit: (rec) => { audits.push(rec); } });
  DT.registerWorkspaceTools(tools, { workspace: ws });

  // 默认人工批准（不带 approval/policy 字段：旧 handler 兼容）
  ap.setHandler(async (req) => { reqs.push(req); return { approved: true, reason: 'ok' }; });

  // 新文件：不带 version 可直接写
  const n1 = await tools.call('workspace.write', { ws: 'default', path: '/new.txt', content: 'v1' });
  assert.equal(n1.path, '/new.txt');
  assert.equal(n1.version, 1);

  // 已存在 + 未传 expectedVersion + 未传 overwrite:true -> STALE_VERSION，不写入
  const stale = await expectCode(tools.call('workspace.write', { ws: 'default', path: '/new.txt', content: 'v2-unsafe' }), 'STALE_VERSION');
  assert.match(stale.message, /expectedVersion/);
  assert.match(stale.message, /overwrite/);
  let cur = await ws.read('default', '/new.txt');
  assert.equal(cur.content, 'v1');
  assert.equal(cur.version, 1);

  // 正确 expectedVersion 可覆写
  const n2 = await tools.call('workspace.write', { ws: 'default', path: '/new.txt', content: 'v2', expectedVersion: 1 });
  assert.equal(n2.version, 2);
  assert.equal((await ws.read('default', '/new.txt')).content, 'v2');
  // 错误 expectedVersion 仍由 core 抛 STALE_VERSION，内容不变
  await expectCode(tools.call('workspace.write', { ws: 'default', path: '/new.txt', content: 'v3-bad', expectedVersion: 1 }), 'STALE_VERSION');
  cur = await ws.read('default', '/new.txt');
  assert.equal(cur.content, 'v2');
  assert.equal(cur.version, 2);

  // overwrite:true 强制覆盖（即使不传 expectedVersion）
  const n3 = await tools.call('workspace.write', { ws: 'default', path: '/new.txt', content: 'v3-over', overwrite: true });
  assert.equal(n3.version, 3);
  assert.equal((await ws.read('default', '/new.txt')).content, 'v3-over');
  // overwrite:true + 错误 expectedVersion：expectedVersion 仍生效 -> STALE_VERSION
  await expectCode(tools.call('workspace.write', { ws: 'default', path: '/new.txt', content: 'x', overwrite: true, expectedVersion: 1 }), 'STALE_VERSION');
  assert.equal((await ws.read('default', '/new.txt')).content, 'v3-over');

  // overwrite 非布尔：参数校验在审批前失败，不弹审批
  const reqCount = reqs.length;
  await expectCode(tools.call('workspace.write', { ws: 'default', path: '/new.txt', content: 'x', overwrite: 'yes' }), 'EINVAL');
  assert.equal(reqs.length, reqCount, 'overwrite 类型错误不应触发审批');

  // 目标为目录 -> EISDIR（不被误报为 STALE_VERSION）；父路径是文件 -> ENOTDIR
  await tools.call('workspace.mkdir', { ws: 'default', path: '/dir1' });
  await expectCode(tools.call('workspace.write', { ws: 'default', path: '/dir1', content: 'x' }), 'EISDIR');
  await expectCode(tools.call('workspace.write', { ws: 'default', path: '/new.txt/child.txt', content: 'x' }), 'ENOTDIR');

  // core 层不强制：直接 workspace.write 不带 expectedVersion 仍可覆盖（保护在工具层）
  await ws.write('default', '/core-raw.txt', 'a');
  const coreOver = await ws.write('default', '/core-raw.txt', 'b');
  assert.equal(coreOver.version, 2);
  assert.equal((await ws.read('default', '/core-raw.txt')).content, 'b');

  // 审批结果透传：policy:auto 自动放行（不弹窗场景由 app handler 决定）
  ap.setHandler(async () => ({ approved: true, reason: 'auto ok', approval: 'policy:auto', policy: 'auto' }));
  const autoRes = await tools.call('workspace.write', { ws: 'default', path: '/auto.txt', content: 'auto' }, { actor: 'agent-1', origin: 'agent' });
  assert.equal(autoRes.version, 1);
  let a = audits[audits.length - 1];
  assert.equal(a.tool, 'workspace.write');
  assert.equal(a.approval, 'policy:auto');
  assert.equal(a.policy, 'auto');
  assert.equal(a.decision, 'allowed');
  assert.equal(a.ok, true);

  // 审批结果透传：policy:readonly 拒绝 -> EAPPROVAL，run 不执行，审计 approval/policy
  let ran = false;
  tools.register({ id: 'wtest', risk: 'write', run: () => { ran = true; return 'nope'; } });
  ap.setHandler(async () => ({ approved: false, reason: 'readonly 拒绝', approval: 'policy:readonly', policy: 'readonly' }));
  const denied = await expectCode(tools.call('wtest', {}), 'EAPPROVAL');
  assert.equal(ran, false);
  assert.equal(denied.approval, 'policy:readonly');
  assert.equal(denied.policy, 'readonly');
  assert.match(denied.message, /readonly 拒绝/);
  a = audits[audits.length - 1];
  assert.equal(a.tool, 'wtest');
  assert.equal(a.approval, 'policy:readonly');
  assert.equal(a.policy, 'readonly');
  assert.equal(a.decision, 'denied');
  assert.equal(a.error, 'EAPPROVAL');
  assert.equal(a.reason, 'readonly 拒绝');

  // 审批结果透传：confirm 策略下人工批准（approval='approved', policy='confirm'）
  ap.setHandler(async () => ({ approved: true, reason: 'user-approved', approval: 'approved', policy: 'confirm' }));
  await tools.call('workspace.write', { ws: 'default', path: '/confirmed.txt', content: 'ok' });
  a = audits[audits.length - 1];
  assert.equal(a.approval, 'approved');
  assert.equal(a.policy, 'confirm');
  assert.equal(a.decision, 'allowed');

  // 旧 handler（无 approval/policy 字段）：仍归一为 'approved'，审计不带 policy
  ap.setHandler(async () => ({ approved: true, reason: 'ok' }));
  await tools.call('workspace.write', { ws: 'default', path: '/legacy.txt', content: 'ok' });
  a = audits[audits.length - 1];
  assert.equal(a.approval, 'approved');
  assert.equal('policy' in a, false);
});

/* ================================================================== *
 * 16. glob
 * ================================================================== */

test('workspace: glob 模式/**/隐藏文件/排序/dir 作用域/越根/无匹配', async () => {
  const { ws } = await makeEnv();
  const files = [
    ['/README.md', '# readme'],
    ['/root.json', '{}'],
    ['/data/x.json', '{}'],
    ['/data/y.yml', 'a: 1'],
    ['/docs/guide.md', '# guide'],
    ['/docs/sub/z.md', '# z'],
    ['/src/a.js', 'a'],
    ['/src/a.test.js', 'atest'],
    ['/src/.hidden.js', 'hidden'],
    ['/src/b.ts', 'b'],
    ['/src/sub/c.js', 'c'],
    ['/src/sub/data.json', '{}'],
    ['/src/sub/deep/d.js', 'd'],
    ['/src/sub/e.md', 'e'],
    ['/src/img.png', PNG_DATA_URL]
  ];
  for (const [p, c] of files) {
    if (p.endsWith('.png')) await ws.write('default', p, c, { encoding: 'dataurl' });
    else await ws.write('default', p, c);
  }

  // src/**/*.js：** 可匹配 0 段（/src/a.js 直接命中），也可跨多段
  let paths = await ws.glob('default', 'src/**/*.js');
  assert.deepEqual(J(paths), ['/src/.hidden.js', '/src/a.js', '/src/a.test.js', '/src/sub/c.js', '/src/sub/deep/d.js']);

  // 以 / 开头按工作区根解析并忽略 dir
  paths = await ws.glob('default', '/src/*.js', { dir: '/docs' });
  assert.deepEqual(J(paths), ['/src/.hidden.js', '/src/a.js', '/src/a.test.js']);

  // ** 在开头：可 0 段（根层 json）也可多段
  paths = await ws.glob('default', '**/*.json');
  assert.deepEqual(J(paths), ['/data/x.json', '/root.json', '/src/sub/data.json']);
  paths = await ws.glob('default', '/**/*.md');
  assert.deepEqual(J(paths), ['/README.md', '/docs/guide.md', '/docs/sub/z.md', '/src/sub/e.md']);

  // *.md 只匹配 dir 当前层；**/*.md 递归
  paths = await ws.glob('default', '*.md');
  assert.deepEqual(J(paths), ['/README.md']);
  paths = await ws.glob('default', '*.md', { dir: '/docs' });
  assert.deepEqual(J(paths), ['/docs/guide.md']);
  paths = await ws.glob('default', '**/*.md', { dir: '/docs' });
  assert.deepEqual(J(paths), ['/docs/guide.md', '/docs/sub/z.md']);

  // ? 单字符；隐藏文件正常参与；dataurl 文件也是文件（不读内容）
  paths = await ws.glob('default', 'src/?.js');
  assert.deepEqual(J(paths), ['/src/a.js']);
  paths = await ws.glob('default', 'src/*.png');
  assert.deepEqual(J(paths), ['/src/img.png']);
  paths = await ws.glob('default', 'src/*.js');
  assert.ok(paths.includes('/src/.hidden.js'), '隐藏文件不应被排除');

  // 尾部 **：dir 下任意深度文件
  paths = await ws.glob('default', 'docs/**');
  assert.deepEqual(J(paths), ['/docs/guide.md', '/docs/sub/z.md']);

  // includeDirs：文件 + 目录；相对模式不返回基目录自身，也不返回根
  paths = await ws.glob('default', '**', { dir: '/src', includeDirs: true });
  assert.equal(paths.length, 11); // /src 下 9 文件 + 2 目录（sub / sub/deep）
  assert.ok(paths.includes('/src/sub'));
  assert.ok(paths.includes('/src/sub/deep'));
  assert.ok(paths.includes('/src/a.js'));
  assert.ok(paths.includes('/src/.hidden.js'));
  assert.ok(!paths.includes('/src'));
  assert.ok(!paths.includes('/'));
  assert.ok(!paths.includes('/README.md'));
  assert.deepEqual(J(paths), J([...paths].sort()), '应按纯字符串排序');
  const onlyFiles = await ws.glob('default', '**', { dir: '/src' });
  assert.equal(onlyFiles.length, 9);

  // 全库 **（只文件；不含 _self）
  paths = await ws.glob('default', '**');
  assert.equal(paths.length, files.length);
  assert.deepEqual(J(paths), J([...paths].sort()));
  assert.ok(!paths.includes('/self.js'));

  // .. 在通配符之前可按 dir 回退（不越根）；越根 EROOT
  paths = await ws.glob('default', '../data/*.json', { dir: '/src' });
  assert.deepEqual(J(paths), ['/data/x.json']);

  // 无匹配
  assert.deepEqual(J(await ws.glob('default', '**/*.tsx')), []);
  assert.deepEqual(J(await ws.glob('default', 'src/ts/**/*.js')), []);

  // _self 内文件按 ws 正常处理；不同 ws 隔离
  await ws.write('_self', 'self.js', 'self');
  paths = await ws.glob('_self', '**/*.js');
  assert.deepEqual(J(paths), ['/self.js']);
  assert.equal((await ws.glob('default', '**/*.js')).includes('/self.js'), false);
  assert.deepEqual(J(await ws.glob('_self', '*.js')), ['/self.js']);

  // 错误
  await expectCode(ws.glob('nope', '*'), 'ENOENT');
  await expectCode(ws.glob('default', ''), 'EINVAL');
  await expectCode(ws.glob('default', '/'), 'EINVAL');
  await expectCode(ws.glob('default', './'), 'EINVAL');
  await expectCode(ws.glob('default', 123), 'EINVAL');
  await expectCode(ws.glob('default', 'a\u0000b'), 'EINVAL');
  await expectCode(ws.glob('default', '**/../x'), 'EINVAL');
  await expectCode(ws.glob('default', '../*.js'), 'EROOT');
  await expectCode(ws.glob('default', '/../x/*.js'), 'EROOT');
  await expectCode(ws.glob('default', 'a/../../x'), 'EROOT');
  await expectCode(ws.glob('default', '*', { dir: '/nope' }), 'ENOENT');
  await expectCode(ws.glob('default', '*', { dir: '/src/a.js' }), 'ENOTDIR');
  await expectCode(ws.glob('default', '*', { dir: '../x' }), 'EROOT');
  await expectCode(ws.glob('default', '*', 'bad-opts'), 'EINVAL');
});

/* ================================================================== *
 * 17. applyEdits
 * ================================================================== */

test('workspace: applyEdits 多 hunk/顺序演化/replaceAll/原子失败/stale/限制', async () => {
  const { DT, ws } = await makeEnv();
  await ws.write('default', '/code/a.js', 'const a = 1;\nconst b = 2;\nconst c = a + b;\n');
  const events = [];
  const off = ws.onChange((e) => events.push({ type: e.type, path: e.path, op: e.op }));

  // 多 hunk：按数组顺序对演化中的文本逐个应用；最终只写一次、version 只 +1
  const n = await ws.applyEdits('default', '/code/a.js', [
    { oldText: 'const a = 1;', newText: 'const a = 10;' },
    { oldText: 'const b = 2;', newText: 'const b = 20;' },
    { oldText: 'a + b', newText: 'a + b + 1' }
  ]);
  off();
  assert.equal(n.type, 'file');
  assert.equal(n.path, '/code/a.js');
  assert.equal(n.name, 'a.js');
  assert.equal(n.version, 2);
  assert.equal('content' in n, false, '返回 node 不含 content');
  const ra = await ws.read('default', '/code/a.js');
  assert.equal(ra.content, 'const a = 10;\nconst b = 20;\nconst c = a + b + 1;\n');
  assert.equal(ra.version, 2);
  assert.equal(ra.size, DT.byteLength(ra.content));
  assert.equal((await ws.stat('default', '/code/a.js')).size, ra.size);
  assert.equal(events.filter((e) => e.type === 'changed' && e.path === '/code/a.js' && e.op === 'patch').length, 1, '多 hunk 只发一次 patch 事件');

  // 后续 edit 可匹配前面 edit 生成的新文本（演化文本）
  await ws.write('default', '/order.txt', 'hello');
  const no = await ws.applyEdits('default', '/order.txt', [
    { oldText: 'hello', newText: 'hello world' },
    { oldText: 'world', newText: 'there' }
  ]);
  assert.equal(no.version, 2);
  assert.equal((await ws.read('default', '/order.txt')).content, 'hello there');

  // replaceAll：替换所有并至少 1 处
  await ws.write('default', '/multi.txt', 'x x x');
  const nm = await ws.applyEdits('default', '/multi.txt', [{ oldText: 'x', newText: 'y', replaceAll: true }]);
  assert.equal(nm.version, 2);
  assert.equal((await ws.read('default', '/multi.txt')).content, 'y y y');

  // 非 replaceAll 且出现多处 -> EINVAL + editIndex；replaceAll 0 处 -> EINVAL + editIndex
  let err = await expectCode(ws.applyEdits('default', '/multi.txt', [{ oldText: 'y', newText: 'z' }]), 'EINVAL');
  assert.equal(err.editIndex, 0);
  assert.equal(err.occurrences, 3);
  err = await expectCode(ws.applyEdits('default', '/multi.txt', [{ oldText: 'nope', newText: 'z', replaceAll: true }]), 'EINVAL');
  assert.equal(err.editIndex, 0);
  assert.equal(err.occurrences, 0);
  const still = await ws.read('default', '/multi.txt');
  assert.equal(still.content, 'y y y');
  assert.equal(still.version, 2);

  // 原子性：第 1 个 edit 可成功、第 2 个失败 -> 文件完全不变（无部分写入）
  await ws.write('default', '/atomic.txt', 'one one two');
  err = await expectCode(ws.applyEdits('default', '/atomic.txt', [
    { oldText: 'two', newText: '2' },
    { oldText: 'one', newText: '1' }
  ]), 'EINVAL');
  assert.equal(err.editIndex, 1);
  assert.equal(err.occurrences, 2);
  let at = await ws.read('default', '/atomic.txt');
  assert.equal(at.content, 'one one two');
  assert.equal(at.version, 1);
  // 缺 oldText 失败也在第 0 个
  err = await expectCode(ws.applyEdits('default', '/atomic.txt', [{ oldText: 'zzz', newText: 'z' }]), 'EINVAL');
  assert.equal(err.editIndex, 0);
  at = await ws.read('default', '/atomic.txt');
  assert.equal(at.content, 'one one two');
  assert.equal(at.version, 1);

  // newText 可为空串（删除文本）
  await ws.write('default', '/del.txt', 'a-b-c');
  await ws.applyEdits('default', '/del.txt', [{ oldText: 'b-', newText: '' }]);
  assert.equal((await ws.read('default', '/del.txt')).content, 'a-c');

  // expectedVersion 语义：不匹配 STALE_VERSION（不写）；匹配成功；不传不校验
  await ws.write('default', '/stale.txt', 'v1');
  await expectCode(ws.applyEdits('default', '/stale.txt', [{ oldText: 'v1', newText: 'v2' }], { expectedVersion: 0 }), 'STALE_VERSION');
  assert.equal((await ws.read('default', '/stale.txt')).content, 'v1');
  assert.equal((await ws.read('default', '/stale.txt')).version, 1);
  const ns = await ws.applyEdits('default', '/stale.txt', [{ oldText: 'v1', newText: 'v2' }], { expectedVersion: 1 });
  assert.equal(ns.version, 2);
  assert.equal((await ws.read('default', '/stale.txt')).content, 'v2');
  await expectCode(ws.applyEdits('default', '/stale.txt', [{ oldText: 'v2', newText: 'v3' }], { expectedVersion: '1' }), 'EINVAL');
  await expectCode(ws.applyEdits('default', '/stale.txt', [{ oldText: 'v2', newText: 'v3' }], { expectedVersion: -1 }), 'EINVAL');

  // 目标错误：缺 ENOENT、目录/根 EISDIR、图片 dataurl EINVAL
  await expectCode(ws.applyEdits('default', '/missing.txt', [{ oldText: 'a', newText: 'b' }]), 'ENOENT');
  await ws.mkdir('default', '/adir');
  await expectCode(ws.applyEdits('default', '/adir', [{ oldText: 'a', newText: 'b' }]), 'EISDIR');
  await expectCode(ws.applyEdits('default', '/', [{ oldText: 'a', newText: 'b' }]), 'EISDIR');
  await ws.write('default', '/img.png', PNG_DATA_URL, { encoding: 'dataurl' });
  await expectCode(ws.applyEdits('default', '/img.png', [{ oldText: 'AA', newText: 'BB' }]), 'EINVAL');
  await expectCode(ws.applyEdits('nope', '/a.txt', [{ oldText: 'a', newText: 'b' }]), 'ENOENT');

  // edits 非法
  await expectCode(ws.applyEdits('default', '/stale.txt', []), 'EINVAL');
  await expectCode(ws.applyEdits('default', '/stale.txt', null), 'EINVAL');
  await expectCode(ws.applyEdits('default', '/stale.txt', 'x'), 'EINVAL');
  await expectCode(ws.applyEdits('default', '/stale.txt', [null]), 'EINVAL');
  await expectCode(ws.applyEdits('default', '/stale.txt', [{ oldText: '', newText: 'x' }]), 'EINVAL');
  await expectCode(ws.applyEdits('default', '/stale.txt', [{ oldText: 'v2', newText: 5 }]), 'EINVAL');
  await expectCode(ws.applyEdits('default', '/stale.txt', [{ oldText: 'v2', newText: 'x', replaceAll: 'yes' }]), 'EINVAL');

  // ELIMIT：编辑后超限 -> 不写（原子）
  const db2 = DT.createMemoryDB();
  const small = new DT.Workspace({ db: db2, maxFileBytes: 16 });
  await small.init();
  await small.write('default', '/f.txt', '12345678');
  await expectCode(small.applyEdits('default', '/f.txt', [{ oldText: '1234', newText: '12345678901234' }]), 'ELIMIT');
  const sf = await small.read('default', '/f.txt');
  assert.equal(sf.content, '12345678');
  assert.equal(sf.version, 1);
});

/* ================================================================== *
 * 18. copy
 * ================================================================== */

test('workspace: copy 文件/目录/冲突/覆盖/自身/越根/事件', async () => {
  const { ws } = await makeEnv();
  const events = [];
  const off = ws.onChange((e) => events.push({ path: e.path, from: e.from, op: e.op, type: e.type }));

  await ws.write('default', '/a.txt', 'A');
  const cp = await ws.copy('default', '/a.txt', '/b.txt');
  assert.equal(cp.type, 'file');
  assert.equal(cp.path, '/b.txt');
  assert.equal(cp.name, 'b.txt');
  assert.equal(cp.parent, '/');
  assert.equal(cp.version, 1);
  assert.equal('content' in cp, false);
  assert.ok(cp.createdAt && cp.updatedAt);
  // 源保留，内容/版本不变
  assert.equal((await ws.read('default', '/a.txt')).content, 'A');
  assert.equal((await ws.read('default', '/a.txt')).version, 1);
  const rb = await ws.read('default', '/b.txt');
  assert.equal(rb.content, 'A');
  assert.equal(rb.version, 1);
  assert.equal(rb.mime, 'text/plain');
  assert.ok(events.some((e) => e.path === '/b.txt' && e.from === '/a.txt' && e.op === 'copy'));

  // 目标已存在 !overwrite -> EEXIST；源/目标内容不变
  await ws.write('default', '/a.txt', 'A2'); // 源 v2
  await ws.write('default', '/b.txt', 'B-old');
  await expectCode(ws.copy('default', '/a.txt', '/b.txt'), 'EEXIST');
  assert.equal((await ws.read('default', '/b.txt')).content, 'B-old');
  // overwrite=true 仅文件覆盖文件；新节点 version=1、内容取源；源保留
  const ov = await ws.copy('default', '/a.txt', '/b.txt', { overwrite: true });
  assert.equal(ov.path, '/b.txt');
  assert.equal(ov.version, 1);
  assert.equal(ov.size, 2);
  const ro = await ws.read('default', '/b.txt');
  assert.equal(ro.content, 'A2');
  assert.equal(ro.version, 1);
  assert.equal((await ws.read('default', '/a.txt')).content, 'A2');
  assert.equal((await ws.read('default', '/a.txt')).version, 2);

  // 复制到缺失父目录 -> ENOENT；父是文件 -> ENOTDIR；目标路径在源文件下 -> EINVAL
  await expectCode(ws.copy('default', '/a.txt', '/no-such-parent/x.txt'), 'ENOENT');
  await ws.write('default', '/f.txt', 'F');
  await expectCode(ws.copy('default', '/a.txt', '/f.txt/child.txt'), 'ENOTDIR');
  await expectCode(ws.copy('default', '/a.txt', '/a.txt/child.txt'), 'EINVAL');
  await expectCode(ws.stat('default', '/no-such-parent/x.txt'), 'ENOENT');

  // 目录复制（整棵子树、源保留、新节点 version=1）
  await ws.write('default', '/dir/sub/x.txt', 'X1');
  await ws.write('default', '/dir/sub/x.txt', 'X2'); // 源 v2
  await ws.mkdir('default', '/dir/sub/deep');
  await ws.write('default', '/dir/sub/deep/y.txt', 'Y');
  await ws.mkdir('default', '/dir/empty');
  events.length = 0;
  const cpd = await ws.copy('default', '/dir', '/dir-copy');
  assert.equal(cpd.type, 'dir');
  assert.equal(cpd.path, '/dir-copy');
  assert.equal(cpd.version, 1);
  assert.equal(cpd.parent, '/');
  assert.equal('content' in cpd, false);
  // 源保留
  const sx = await ws.read('default', '/dir/sub/x.txt');
  assert.equal(sx.content, 'X2');
  assert.equal(sx.version, 2);
  // 新树
  assert.equal((await ws.stat('default', '/dir-copy/sub')).type, 'dir');
  assert.equal((await ws.stat('default', '/dir-copy/sub/deep')).type, 'dir');
  assert.equal((await ws.stat('default', '/dir-copy/empty')).type, 'dir');
  const cx = await ws.read('default', '/dir-copy/sub/x.txt');
  assert.equal(cx.content, 'X2');
  assert.equal(cx.version, 1);
  assert.equal(cx.size, 2);
  const cy = await ws.read('default', '/dir-copy/sub/deep/y.txt');
  assert.equal(cy.content, 'Y');
  assert.equal(cy.version, 1);
  assert.equal((await ws.stat('default', '/dir-copy/sub/x.txt')).parent, '/dir-copy/sub');
  assert.equal((await ws.stat('default', '/dir-copy/sub/deep/y.txt')).parent, '/dir-copy/sub/deep');
  // 事件：逐节点 op=copy，带 from（源路径）
  assert.equal(events.filter((e) => e.op === 'copy').length, 6, '6 个源条目各发一次 copy 事件');
  assert.ok(events.some((e) => e.path === '/dir-copy' && e.from === '/dir' && e.op === 'copy'));
  assert.ok(events.some((e) => e.path === '/dir-copy/sub/x.txt' && e.from === '/dir/sub/x.txt' && e.op === 'copy'));
  assert.ok(events.some((e) => e.path === '/dir-copy/sub/deep/y.txt' && e.from === '/dir/sub/deep/y.txt' && e.op === 'copy'));

  // 目标已存在：目录/文件冲突 EEXIST（overwrite 也不行）；失败不留半截
  await ws.mkdir('default', '/exists-dir');
  await ws.write('default', '/exists-file.txt', 'E');
  await expectCode(ws.copy('default', '/dir', '/exists-dir'), 'EEXIST');
  await expectCode(ws.copy('default', '/dir', '/exists-dir', { overwrite: true }), 'EEXIST');
  await expectCode(ws.copy('default', '/dir', '/exists-file.txt'), 'EEXIST');
  await expectCode(ws.copy('default', '/dir', '/exists-file.txt', { overwrite: true }), 'EEXIST');
  await expectCode(ws.copy('default', '/a.txt', '/exists-dir'), 'EEXIST');
  await expectCode(ws.copy('default', '/a.txt', '/exists-dir', { overwrite: true }), 'EEXIST');
  assert.equal((await ws.stat('default', '/exists-dir')).type, 'dir');
  assert.equal((await ws.read('default', '/exists-file.txt')).content, 'E');
  await expectCode(ws.stat('default', '/exists-dir/sub'), 'ENOENT');

  // 自身 / 子树 / 根 / 缺失
  await expectCode(ws.copy('default', '/dir', '/dir'), 'EINVAL');
  await expectCode(ws.copy('default', '/dir', '/dir/sub/copy'), 'EINVAL');
  await expectCode(ws.copy('default', '/a.txt', '/a.txt'), 'EINVAL');
  await expectCode(ws.copy('default', '/', '/x'), 'EROOT');
  await expectCode(ws.copy('default', '/dir', '/'), 'EROOT');
  await expectCode(ws.copy('default', '/missing', '/x'), 'ENOENT');
  await expectCode(ws.copy('default', '/dir', '/no-such-parent/dir2'), 'ENOENT');
  // 复制到已有父目录下的新名字
  const inner = await ws.copy('default', '/a.txt', '/dir/sub/copied.txt');
  assert.equal(inner.path, '/dir/sub/copied.txt');
  assert.equal(inner.version, 1);
  assert.equal((await ws.read('default', '/dir/sub/copied.txt')).content, 'A2');
  off();
});

/* ================================================================== *
 * 19. 新增 workspace 工具（glob/applyEdits/copy）
 * ================================================================== */

test('tools: 新增 workspace.glob/applyEdits/copy（读/写审批/校验/审计）', async () => {
  const { DT, ws } = await makeEnv();
  const ap = new DT.Approval();
  const audits = [];
  const tools = new DT.Tools({ approval: ap, audit: (rec) => { audits.push(rec); } });
  const ids = DT.registerWorkspaceTools(tools, { workspace: ws });
  assert.equal(ids.length, 24);
  assert.deepEqual(J(ids.slice(-3)), ['workspace.glob', 'workspace.applyEdits', 'workspace.copy']);
  const meta = {};
  for (const t of tools.list()) meta[t.id] = t;
  assert.equal(meta['workspace.glob'].risk, 'read');
  assert.equal(meta['workspace.applyEdits'].risk, 'write');
  assert.equal(meta['workspace.copy'].risk, 'write');
  assert.equal(tools.list().length, 24);

  await ws.write('default', '/src/a.js', 'const a = 1;\nconst b = 2;\n');
  await ws.write('default', '/src/sub/b.js', 'const b = 2;');
  await ws.write('default', '/README.md', '# hi');

  const reqs = [];
  ap.setHandler(async (req) => { reqs.push(req); return { approved: true }; });

  // glob：只读、无需审批；返回 {ws,pattern,dir,count,paths}
  const g1 = await tools.call('workspace.glob', { ws: 'default', pattern: '**/*.js' });
  assert.deepEqual(J(g1), { ws: 'default', pattern: '**/*.js', dir: '/', count: 2, paths: ['/src/a.js', '/src/sub/b.js'] });
  assert.equal(reqs.length, 0);
  // path 作 dir 别名；返回规范化 dir
  const g2 = await tools.call('workspace.glob', { ws: 'default', pattern: '*.js', path: '/src' });
  assert.equal(g2.dir, '/src');
  assert.equal(g2.count, 1);
  assert.deepEqual(J(g2.paths), ['/src/a.js']);
  assert.equal(reqs.length, 0);
  // 绝对 pattern 忽略 dir，返回 dir '/'
  const g3 = await tools.call('workspace.glob', { ws: 'default', pattern: '/README.md', dir: '/src' });
  assert.equal(g3.dir, '/');
  assert.deepEqual(J(g3.paths), ['/README.md']);
  assert.equal(reqs.length, 0);
  // 非法/越根/缺目录/缺空间（只读，不审批）
  await expectCode(tools.call('workspace.glob', { ws: 'default' }), 'EINVAL');
  await expectCode(tools.call('workspace.glob', { ws: 'default', pattern: 5 }), 'EINVAL');
  await expectCode(tools.call('workspace.glob', { ws: 'default', pattern: '' }), 'EINVAL');
  await expectCode(tools.call('workspace.glob', { ws: 'default', pattern: '../*.js' }), 'EROOT');
  await expectCode(tools.call('workspace.glob', { ws: 'default', pattern: '*', dir: '/nope' }), 'ENOENT');
  await expectCode(tools.call('workspace.glob', { ws: 'default', pattern: '*', dir: 5 }), 'EINVAL');
  await expectCode(tools.call('workspace.glob', { ws: 'nope', pattern: '*' }), 'ENOENT');
  assert.equal(reqs.length, 0);

  // applyEdits：需审批；返回 node
  const edRes = await tools.call('workspace.applyEdits', {
    ws: 'default', path: '/src/a.js',
    edits: [
      { oldText: 'const a = 1;', newText: 'const a = 10;' },
      { oldText: 'const b = 2;', newText: 'const b = 20;' }
    ]
  });
  assert.equal(edRes.path, '/src/a.js');
  assert.equal(edRes.version, 2);
  assert.equal(edRes.type, 'file');
  assert.equal('content' in edRes, false);
  assert.equal((await ws.read('default', '/src/a.js')).content, 'const a = 10;\nconst b = 20;\n');
  assert.ok(reqs.some((r) => r.toolId === 'workspace.applyEdits' && r.risk === 'write' && r.args.path === '/src/a.js' && Array.isArray(r.args.edits) && r.args.edits.length === 2));

  // replaceAll + expectedVersion 通过工具
  await ws.write('default', '/multi.txt', 'x x x');
  const edAll = await tools.call('workspace.applyEdits', {
    ws: 'default', path: '/multi.txt',
    edits: [{ oldText: 'x', newText: 'y', replaceAll: true }],
    expectedVersion: 1
  });
  assert.equal(edAll.version, 2);
  assert.equal((await ws.read('default', '/multi.txt')).content, 'y y y');

  // 缺参/空 edits/非法项：参数校验在审批前失败，不弹审批
  const reqsBefore = reqs.length;
  await expectCode(tools.call('workspace.applyEdits', { ws: 'default', path: '/multi.txt' }), 'EINVAL');
  await expectCode(tools.call('workspace.applyEdits', { ws: 'default', path: '/multi.txt', edits: [] }), 'EINVAL');
  await expectCode(tools.call('workspace.applyEdits', { ws: 'default', path: '/multi.txt', edits: 'x' }), 'EINVAL');
  await expectCode(tools.call('workspace.applyEdits', { ws: 'default', path: '/multi.txt', edits: [{ oldText: '', newText: 'z' }] }), 'EINVAL');
  await expectCode(tools.call('workspace.applyEdits', { ws: 'default', path: '/multi.txt', edits: [{ oldText: 'y', newText: 5 }] }), 'EINVAL');
  await expectCode(tools.call('workspace.applyEdits', { ws: 'default', path: '/multi.txt', edits: [{ oldText: 'y', newText: 'z', replaceAll: 'yes' }] }), 'EINVAL');
  assert.equal(reqs.length, reqsBefore, 'applyEdits 参数校验失败不应触发审批');

  // 审批拒绝 -> EAPPROVAL，文件不变
  ap.setHandler(async () => ({ approved: false, reason: 'no edits' }));
  await expectCode(tools.call('workspace.applyEdits', { ws: 'default', path: '/multi.txt', edits: [{ oldText: 'y', newText: 'z', replaceAll: true }] }), 'EAPPROVAL');
  assert.equal((await ws.read('default', '/multi.txt')).content, 'y y y');

  // 审批通过后执行失败（多处且未 replaceAll）：审计 allowed + ok:false，文件不变
  ap.setHandler(async (req) => { reqs.push(req); return { approved: true }; });
  await expectCode(tools.call('workspace.applyEdits', { ws: 'default', path: '/multi.txt', edits: [{ oldText: 'y', newText: 'z' }] }), 'EINVAL');
  const badAudit = audits.filter((a) => a.tool === 'workspace.applyEdits' && a.ok === false);
  assert.ok(badAudit.some((a) => a.error === 'EINVAL' && a.decision === 'allowed' && a.approval === 'approved'));
  assert.equal((await ws.read('default', '/multi.txt')).content, 'y y y');
  assert.equal((await ws.read('default', '/multi.txt')).version, 2);

  // copy：需审批；返回目标 node
  const cpRes = await tools.call('workspace.copy', { ws: 'default', from: '/README.md', to: '/README.copy.md' });
  assert.equal(cpRes.path, '/README.copy.md');
  assert.equal(cpRes.version, 1);
  assert.ok(reqs.some((r) => r.toolId === 'workspace.copy' && r.risk === 'write' && r.args.from === '/README.md' && r.args.to === '/README.copy.md'));
  assert.equal((await ws.read('default', '/README.copy.md')).content, '# hi');
  assert.equal((await ws.read('default', '/README.md')).content, '# hi');

  // copy 缺参在审批前失败
  const reqsBefore2 = reqs.length;
  await expectCode(tools.call('workspace.copy', { ws: 'default', from: '/README.md' }), 'EINVAL');
  await expectCode(tools.call('workspace.copy', { ws: 'default', to: '/x' }), 'EINVAL');
  await expectCode(tools.call('workspace.copy', { ws: 'default', from: '/README.md', to: '/x', overwrite: 'yes' }), 'EINVAL');
  assert.equal(reqs.length, reqsBefore2, 'copy 参数校验失败不应触发审批');

  // 覆盖 / 冲突 / 自身 / 越根 / 缺父
  await expectCode(tools.call('workspace.copy', { ws: 'default', from: '/README.md', to: '/README.copy.md' }), 'EEXIST');
  const cpOv = await tools.call('workspace.copy', { ws: 'default', from: '/README.md', to: '/README.copy.md', overwrite: true });
  assert.equal(cpOv.path, '/README.copy.md');
  assert.equal(cpOv.version, 1);
  await expectCode(tools.call('workspace.copy', { ws: 'default', from: '/README.md', to: '/README.md' }), 'EINVAL');
  await expectCode(tools.call('workspace.copy', { ws: 'default', from: '/README.md', to: '/' }), 'EROOT');
  await expectCode(tools.call('workspace.copy', { ws: 'default', from: '/README.md', to: '/no-such/x.md' }), 'ENOENT');

  // ctx.approved=true 跳过审批；审计 preapproved
  const direct = await tools.call('workspace.copy', { ws: 'default', from: '/README.md', to: '/README.direct.md' }, { approved: true });
  assert.equal(direct.path, '/README.direct.md');
  assert.ok(audits.some((a) => a.tool === 'workspace.copy' && a.approval === 'preapproved' && a.ok === true));

  // 审计：glob 只读 allowed；applyEdits/copy 审批 approved；applyEdits 拒绝 denied
  assert.ok(audits.some((a) => a.tool === 'workspace.glob' && a.risk === 'read' && a.approval === 'not-required' && a.decision === 'allowed' && a.ok === true));
  assert.ok(audits.some((a) => a.tool === 'workspace.applyEdits' && a.risk === 'write' && a.approval === 'approved' && a.decision === 'allowed' && a.ok === true));
  assert.ok(audits.some((a) => a.tool === 'workspace.copy' && a.risk === 'write' && a.approval === 'approved' && a.decision === 'allowed' && a.ok === true));
  assert.ok(audits.some((a) => a.tool === 'workspace.applyEdits' && a.approval === 'rejected' && a.decision === 'denied' && a.error === 'EAPPROVAL'));
});

test('tools: dataurl 正文默认不回传（read/export/snapshot 收口 + includeData/includeFiles 显式取）', async () => {
  const { DT, ws } = await makeEnv();
  const ap = new DT.Approval();
  const tools = new DT.Tools({ approval: ap, audit: () => {} });
  DT.registerWorkspaceTools(tools, { workspace: ws });
  await ws.write('default', '/img/logo.png', PNG_DATA_URL, { encoding: 'dataurl' });
  await ws.write('default', '/note.txt', 'hello text');

  // read：图片默认元数据（无 content），includeData 才给正文；文本不变
  const rdImg = await tools.call('workspace.read', { ws: 'default', path: '/img/logo.png' });
  assert.equal(rdImg.encoding, 'dataurl');
  assert.equal('content' in rdImg, false);
  assert.equal(rdImg.contentOmitted, true);
  assert.equal(rdImg.contentLength, PNG_DATA_URL.length);
  assert.equal(rdImg.size, PNG_DATA_URL.length);
  assert.ok(typeof rdImg.note === 'string' && rdImg.note.includes('includeData'));
  const rdImgFull = await tools.call('workspace.read', { ws: 'default', path: '/img/logo.png', includeData: true });
  assert.equal(rdImgFull.content, PNG_DATA_URL);
  assert.equal('contentOmitted' in rdImgFull, false);
  const rdTxt = await tools.call('workspace.read', { ws: 'default', path: '/note.txt' });
  assert.equal(rdTxt.content, 'hello text');

  // snapshot：默认只元数据；includeFiles 显式给完整 files
  const snap = await tools.call('workspace.snapshot', { ws: 'default', label: 's1' });
  assert.ok(snap.id.startsWith('snap_'));
  assert.equal(snap.label, 's1');
  assert.equal(snap.fileCount, 2);
  assert.equal(snap.dirCount, 2);
  assert.equal(snap.entryCount, 4);
  assert.equal('files' in snap, false);
  assert.equal(snap.filesOmitted, true);
  const snapFull = await tools.call('workspace.snapshot', { ws: 'default', label: 's2', includeFiles: true });
  assert.ok(Array.isArray(snapFull.files));
  assert.ok(snapFull.files.some((f) => f.path === '/img/logo.png' && f.content === PNG_DATA_URL));

  // export：默认省略 dataurl 正文、保留文本；includeData 给完整；snapshots 里的图片同样处理
  const exp = await tools.call('workspace.export', { ws: 'default', includeSnapshots: true });
  assert.equal(exp.schema, 'devtool-workspace/1');
  assert.equal(exp.dataUrlsOmitted, 3); // 1 个图片 entry + 2 个快照里的图片
  const expImg = exp.entries.find((e) => e.path === '/img/logo.png');
  assert.equal('content' in expImg, false);
  assert.equal(expImg.contentOmitted, true);
  assert.equal(exp.entries.find((e) => e.path === '/note.txt').content, 'hello text');
  assert.ok(exp.snapshots.every((s) => s.files.every((f) => f.encoding !== 'dataurl' || !('content' in f))));

  const expFull = await tools.call('workspace.export', { ws: 'default', includeSnapshots: true, includeData: true });
  assert.equal('dataUrlsOmitted' in expFull, false);
  assert.equal(expFull.entries.find((e) => e.path === '/img/logo.png').content, PNG_DATA_URL);
  assert.equal(expFull.snapshots[0].files.find((f) => f.path === '/img/logo.png').content, PNG_DATA_URL);
  // 完整导出可再导入；默认省略版缺 dataurl content -> import EINVAL（明确行为，需 includeData:true）
  const imp = await tools.call('workspace.import', { data: expFull, name: 'copy' }, { approved: true });
  assert.ok(imp.id.startsWith('ws_'));
  await expectCode(tools.call('workspace.import', { data: exp, name: 'bad' }, { approved: true }), 'EINVAL');
});
