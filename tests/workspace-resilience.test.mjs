/*
 * workspace 容错加固测试（Node 24，无 DOM）。
 * 覆盖：坏 entries 隔离/降级、list/tree/stat/read 不整树失败、根记录损坏缺省、
 *       非法 dataurl/mime 写入拒绝、只读诊断 diagnose、坏记录不扩散到 copy/move/snapshot/export。
 * 运行：node --test tests/workspace-resilience.test.mjs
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
const FILES = ['util.js', 'db.js', 'workspace.js'];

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

const J = (v) => JSON.parse(JSON.stringify(v));
const TS = '2026-01-01T00:00:00.000Z';

async function expectCode(promise, code) {
  let err;
  let rejected = false;
  try { await promise; } catch (e) { rejected = true; err = e; }
  assert.equal(rejected, true, `期望以 ${code} 拒绝，实际成功`);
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

function key(DT, p) { return DT.entryKey('default', p); }

function rec(p, overrides = {}) {
  const isRoot = p === '/';
  const parent = isRoot ? null : (p.slice(0, p.lastIndexOf('/')) || '/');
  const base = {
    ws: 'default',
    path: p,
    name: isRoot ? '/' : p.slice(p.lastIndexOf('/') + 1),
    parent,
    type: 'file',
    size: 0,
    mime: 'text/plain',
    encoding: 'utf8',
    version: 1,
    content: '',
    createdAt: TS,
    updatedAt: TS
  };
  return Object.assign(base, overrides);
}

async function putRaw(db, DT, storagePath, entry) {
  await db.put('entries', key(DT, storagePath), entry);
}

/* ================================================================== *
 * 1. 坏条目混入 default：树/列表/stat/read 稳定，其它文件照常显示
 * ================================================================== */
test('workspace 容错：坏 entries 被隔离/降级，整棵文件树仍可列出与读取其它文件', async () => {
  const { DT, db, ws } = await makeEnv({ maxFileBytes: 4096 });
  await ws.write('default', '/ok/keep.txt', 'hello');
  await ws.write('default', '/ok/deep/n.txt', 'nested');
  await ws.write('default', '/good.json', '{"a":1}');
  await ws.mkdir('default', '/sub');

  // 缺 mime/encoding/name/parent/size/version 的最小记录
  await putRaw(db, DT, '/no-mime.txt', {
    ws: 'default', path: '/no-mime.txt', type: 'file', content: 'plain text'
  });
  // content 非字符串
  await putRaw(db, DT, '/nonstring.txt', rec('/nonstring.txt', {
    content: { evil: true }, size: 1
  }));
  // 非法 dataurl（编码声明为 dataurl，正文 base64 非法）
  const badData = 'data:image/png;base64,***';
  await putRaw(db, DT, '/bad-dataurl.png', rec('/bad-dataurl.png', {
    encoding: 'dataurl', mime: 'image/png', content: badData, size: badData.length
  }));
  // 缺 mime + 二进制正文 -> 降级 application/octet-stream
  const blob = '\u0000\u0001\u0002\u0000bad';
  await putRaw(db, DT, '/blob.dat', rec('/blob.dat', {
    mime: undefined, content: blob, size: blob.length
  }));
  // 超过 maxFileBytes 的超大正文
  const huge = 'x'.repeat(10000);
  await putRaw(db, DT, '/huge.txt', rec('/huge.txt', {
    content: huge, size: huge.length
  }));
  // 文件名/父路径字段故意写错：仍应按规范 path 归到 /sub 下且显示正确名称
  await putRaw(db, DT, '/sub/child.txt', rec('/sub/child.txt', {
    name: 'WRONG.txt', parent: '/', content: 'childok', size: 7
  }));
  // 超长文件名（段 > 512）与超长 path（> 4096）：跳过并计数
  const longName = '/' + 'x'.repeat(600);
  await putRaw(db, DT, longName, rec(longName));
  const longPath = '/deep/' + 'y'.repeat(5000);
  await putRaw(db, DT, longPath, rec(longPath));
  // 同一规范 path 的重复记录：规范键上的干净记录胜出
  await putRaw(db, DT, '/dup.txt', rec('/dup.txt', { content: 'canon', size: 5 }));
  await db.put('entries', key(DT, 'dup.txt'), rec('dup.txt', {
    content: { bad: true }, name: 'WRONG', parent: '/'
  }));

  const countBefore = (await db.getAll('entries')).length;

  // 根列表：不抛错，其它文件都在；坏条目也在但带 corrupt 标记
  const rootList = await ws.list('default', '/');
  assert.equal(Array.isArray(rootList), true);
  const names = rootList.map((n) => n.name);
  for (const want of ['ok', 'sub', 'good.json', 'no-mime.txt', 'nonstring.txt', 'bad-dataurl.png', 'blob.dat', 'huge.txt', 'dup.txt']) {
    assert.ok(names.includes(want), '根列表应包含 ' + want + '，实际: ' + names.join(','));
  }
  assert.equal(names.includes('child.txt'), false, '错 parent 的子项不应直接出现在根');
  assert.equal(names.includes(longName.slice(1)), false, '超长文件名条目应被跳过');
  assert.equal(rootList.warnings.corrupt >= 5, true, '应统计损坏条目: ' + JSON.stringify(rootList.warnings));
  assert.equal(rootList.warnings.skipped >= 2, true, '应统计跳过条目: ' + JSON.stringify(rootList.warnings));
  assert.ok(Array.isArray(rootList.warnings.issues) && rootList.warnings.issues.length > 0);

  // tree 同样稳定
  const rootTree = await ws.tree('default', '/');
  assert.equal(rootTree.type, 'dir');
  assert.equal(rootTree.children.length, rootList.length);
  assert.ok(rootTree.warnings && rootTree.warnings.corrupt >= 5);

  // 坏 parent 的子项仍能在规范父目录下显示
  const subList = await ws.list('default', '/sub');
  assert.deepEqual(J(subList.map((n) => n.name)), ['child.txt']);
  assert.equal(subList[0].parent, '/sub');
  assert.equal(subList[0].corrupt, true);
  assert.ok(subList[0].corruptReasons.includes('parent_mismatch'));
  assert.ok(subList[0].corruptReasons.includes('name_mismatch'));
  const subTree = await ws.tree('default', '/sub');
  assert.deepEqual(J(subTree.children.map((n) => n.name)), ['child.txt']);

  // stat 缺字段条目：推断 mime/parent/name，并标记 corrupt
  const stMissing = await ws.stat('default', '/no-mime.txt');
  assert.equal(stMissing.type, 'file');
  assert.equal(stMissing.name, 'no-mime.txt');
  assert.equal(stMissing.parent, '/');
  assert.equal(stMissing.mime, 'text/plain');
  assert.equal(stMissing.corrupt, true);
  assert.ok(stMissing.corruptReasons.includes('missing_mime'));
  assert.ok(stMissing.corruptReasons.includes('missing_encoding'));

  // read 坏 content：稳定返回空正文 + corrupt，不抛 TypeError
  const rdNonString = await ws.read('default', '/nonstring.txt');
  assert.equal(rdNonString.content, '');
  assert.equal(rdNonString.corrupt, true);
  assert.ok(rdNonString.corruptReasons.includes('non_string_content'));
  await expectCode(ws.patch('default', '/nonstring.txt', { oldText: 'x', newText: 'y' }), 'EINVAL');
  await expectCode(ws.applyEdits('default', '/nonstring.txt', [{ oldText: 'x', newText: 'y' }]), 'EINVAL');

  // read 非法 dataurl：保留正文供界面提示，不抛错
  const rdBadData = await ws.read('default', '/bad-dataurl.png');
  assert.equal(rdBadData.content, badData);
  assert.equal(rdBadData.encoding, 'dataurl');
  assert.equal(rdBadData.corrupt, true);
  assert.ok(rdBadData.corruptReasons.includes('invalid_dataurl'));

  // read 超大正文：正文被隔离为空，不把坏内容扩散出去
  const rdHuge = await ws.read('default', '/huge.txt');
  assert.equal(rdHuge.content, '');
  assert.equal(rdHuge.corrupt, true);
  assert.ok(rdHuge.corruptReasons.includes('content_oversize'));

  // 未知 mime + 二进制正文降级为通用二进制
  const stBlob = await ws.stat('default', '/blob.dat');
  assert.equal(stBlob.mime, 'application/octet-stream');
  assert.equal(stBlob.corrupt, true);
  assert.ok(stBlob.corruptReasons.includes('binary_degraded'));
  const rdBlob = await ws.read('default', '/blob.dat');
  assert.equal(rdBlob.mime, 'application/octet-stream');
  assert.equal(rdBlob.corrupt, true);

  // 重复 path 选干净记录
  assert.equal((await ws.read('default', '/dup.txt')).content, 'canon');

  // 正常路径错误与权限边界不被吞掉
  await expectCode(ws.list('default', '/missing'), 'ENOENT');
  await expectCode(ws.list('default', '/good.json'), 'ENOTDIR');
  await expectCode(ws.tree('default', '/good.json'), 'ENOTDIR');
  await expectCode(ws.read('default', '/ok'), 'EISDIR');
  await expectCode(ws.stat('default', '/missing'), 'ENOENT');
  await expectCode(ws.write('default', '/../escape.txt', 'x'), 'EROOT');

  // 读取/列出是只读的：坏记录保持原样，没有自动写库
  assert.equal((await db.getAll('entries')).length, countBefore);
  const stillRaw = await db.get('entries', key(DT, '/no-mime.txt'));
  assert.equal(stillRaw.mime, undefined, 'list/read 不应自动改写原始坏记录');

  // 只读诊断：统计 + issue 计数 + 不含正文
  const diag = await ws.diagnose('default');
  assert.equal(diag.ws, 'default');
  assert.equal(diag.root, 'ok');
  assert.equal(diag.corrupt >= 5, true);
  assert.equal(diag.skipped >= 2, true);
  assert.equal(diag.issueCounts.non_string_content >= 1, true);
  assert.equal(diag.issueCounts.invalid_dataurl >= 1, true);
  assert.equal(diag.issueCounts.duplicate_path >= 1, true);
  assert.equal(diag.issueCounts.path_too_long >= 1, true);
  assert.equal(diag.issueCounts.name_too_long >= 1, true);
  assert.equal(JSON.stringify(diag).includes('x'.repeat(1000)), false, '诊断不应回传大正文');
  assert.ok(Array.isArray(diag.notes) && diag.notes.length > 0);

  // 缺 type 的坏记录可被识别并安全删除，只删规范键，不影响其它文件
  await putRaw(db, DT, '/notype.dat', {
    ws: 'default', path: '/notype.dat', content: 'raw', encoding: 'utf8', mime: 'text/plain',
    name: 'notype.dat', parent: '/', size: 3, version: 1
  });
  const listWithNoType = await ws.list('default', '/');
  const noTypeNode = listWithNoType.find((n) => n.path === '/notype.dat');
  assert.equal(noTypeNode.type, 'file');
  assert.equal(noTypeNode.corrupt, true);
  assert.ok(noTypeNode.corruptReasons.includes('invalid_type'));
  const delRes = await ws.delete('default', '/notype.dat');
  assert.equal(delRes.deletedFiles, 1);
  assert.equal((await ws.list('default', '/')).some((n) => n.path === '/notype.dat'), false);
  assert.equal((await ws.read('default', '/ok/keep.txt')).content, 'hello');
});

/* ================================================================== *
 * 2. 根记录损坏/缺失：根列表仍可用
 * ================================================================== */
test('workspace 容错：根 / 记录被写坏或缺失时 list/tree/stat 仍稳定', async () => {
  const { DT, db, ws } = await makeEnv();
  await ws.write('default', '/a.txt', 'a');
  await ws.write('default', '/b.txt', 'b');

  // 根记录被 raw 写成 file
  await db.put('entries', key(DT, '/'), rec('/', {
    type: 'file', content: 'not a dir', size: 9
  }));
  let list = await ws.list('default', '/');
  assert.deepEqual(J(list.map((n) => n.name)).sort(), ['a.txt', 'b.txt']);
  const rootStat = await ws.stat('default', '/');
  assert.equal(rootStat.type, 'dir');
  assert.equal(rootStat.corrupt, true);
  assert.ok(rootStat.corruptReasons.includes('invalid_root_type'));
  const rootTree = await ws.tree('default', '/');
  assert.equal(rootTree.type, 'dir');
  await expectCode(ws.read('default', '/'), 'EISDIR');
  const diagWrong = await ws.diagnose('default');
  assert.equal(diagWrong.root, 'wrong_type');

  // 根记录完全缺失
  await db.del('entries', key(DT, '/'));
  list = await ws.list('default', '/');
  assert.deepEqual(J(list.map((n) => n.name)).sort(), ['a.txt', 'b.txt']);
  const stMissing = await ws.stat('default', '/');
  assert.equal(stMissing.type, 'dir');
  assert.equal(stMissing.corrupt, true);
  assert.ok(stMissing.corruptReasons.includes('missing_root'));
  const treeMissing = await ws.tree('default', '/');
  assert.equal(treeMissing.children.length, 2);
  await expectCode(ws.read('default', '/'), 'EISDIR');
  const diagMissing = await ws.diagnose('default');
  assert.equal(diagMissing.root, 'missing');

  // 根坏也不影响新写入
  await ws.write('default', '/c.txt', 'c');
  assert.equal((await ws.read('default', '/c.txt')).content, 'c');
  assert.deepEqual(J((await ws.list('default', '/')).map((n) => n.name)).sort(), ['a.txt', 'b.txt', 'c.txt']);
});

/* ================================================================== *
 * 3. 写入校验：非法 dataurl/mime 被拒，不写坏树
 * ================================================================== */
test('workspace 写入边界：非法 dataurl/mime 被拒且不落库，合法写入照常', async () => {
  const { DT, db, ws } = await makeEnv();
  await ws.write('default', '/keep.txt', 'ok');
  const badDataUrls = [
    'not-a-data-url',
    'data:image/png',
    'data:image/png;base64,***',
    'data:image/png;base64,A',
    'data:image/png;base64,AB=C',
    'data:bad mime;base64,QUJD',
    'data:image/png;base64,QUJD\nEXTRA'
  ];
  for (const bad of badDataUrls) {
    await expectCode(ws.write('default', '/bad.png', bad, { encoding: 'dataurl' }), 'EINVAL');
  }
  await expectCode(ws.write('default', '/bad.png', 'x', { encoding: 'dataurl', mime: 'image/png' }), 'EINVAL');
  await expectCode(ws.write('default', '/bad.txt', 'x', { mime: 'not a mime' }), 'EINVAL');
  await expectCode(ws.write('default', '/bad.txt', 'x', { mime: 'image/png; bad param' }), 'EINVAL');
  await expectCode(ws.write('default', '/bad.txt', 'x', { mime: 123 }), 'EINVAL');
  assert.equal(await db.get('entries', key(DT, '/bad.png')), undefined, '非法写入不应落库');
  assert.equal(await db.get('entries', key(DT, '/bad.txt')), undefined, '非法 mime 写入不应落库');

  // 合法 dataurl（含空 media 的 ;base64 形式）和合法 mime 仍可写
  const goodPng = 'data:image/png;base64,QUJD';
  const png = await ws.write('default', '/ok.png', goodPng, { encoding: 'dataurl' });
  assert.equal(png.encoding, 'dataurl');
  assert.equal(png.mime, 'image/png');
  const emptyMedia = await ws.write('default', '/ok.bin', 'data:;base64,QUJD', { encoding: 'dataurl' });
  assert.equal(emptyMedia.encoding, 'dataurl');
  const custom = await ws.write('default', '/custom.dat', 'x', { mime: 'application/x-custom; charset=utf-8' });
  assert.equal(custom.mime, 'application/x-custom; charset=utf-8');

  const list = await ws.list('default', '/');
  assert.deepEqual(J(list.map((n) => n.name)).sort(), ['custom.dat', 'keep.txt', 'ok.bin', 'ok.png']);
  assert.equal(list.warnings.corrupt, 0, '非法写入被拒后树应保持干净: ' + JSON.stringify(list.warnings));
  assert.equal((await db.getAll('entries')).some((e) => e && e.path === '/bad.png'), false);
});

/* ================================================================== *
 * 4. 坏记录不扩散：copy/move/snapshot/export 产出结构干净的数据
 * ================================================================== */
test('workspace 容错：坏记录经 copy/move/snapshot/export 不扩散', async () => {
  const { DT, db, ws } = await makeEnv({ maxFileBytes: 1024 });
  await ws.mkdir('default', '/src');
  await ws.write('default', '/src/good.txt', 'good');
  await putRaw(db, DT, '/src/odd.txt', rec('/src/odd.txt', {
    content: { bad: true }, size: 1, mime: 'text/plain', encoding: 'utf8'
  }));
  const huge = 'z'.repeat(5000);
  await putRaw(db, DT, '/src/huge.txt', rec('/src/huge.txt', {
    content: huge, size: huge.length
  }));
  await putRaw(db, DT, '/src/missing.txt', {
    ws: 'default', path: '/src/missing.txt', type: 'file', content: 'raw'
  });

  // copy 整棵目录：目标记录字段全部合法，坏正文被隔离为空
  await ws.copy('default', '/src', '/dst');
  const dstList = await ws.list('default', '/dst');
  assert.deepEqual(J(dstList.map((n) => n.name)).sort(), ['good.txt', 'huge.txt', 'missing.txt', 'odd.txt']);
  assert.equal((await ws.read('default', '/dst/good.txt')).content, 'good');
  assert.equal((await ws.read('default', '/dst/odd.txt')).content, '');
  assert.equal((await ws.read('default', '/dst/huge.txt')).content, '');
  const dstRaw = await db.getAll('entries');
  for (const e of dstRaw.filter((x) => x && x.ws === 'default' && typeof x.path === 'string' && x.path.startsWith('/dst'))) {
    assert.equal(typeof e.name, 'string');
    assert.equal(typeof e.parent, 'string');
    assert.equal(typeof e.type, 'string');
    assert.equal(typeof e.version, 'number');
    if (e.type === 'file') {
      assert.equal(typeof e.content, 'string');
      assert.equal(typeof e.mime, 'string');
      assert.equal(typeof e.encoding, 'string');
      assert.equal(typeof e.size, 'number');
    }
  }

  // move 坏文件：新位置是归一化后的干净记录
  await ws.move('default', '/src/odd.txt', '/moved-odd.txt');
  const moved = await ws.read('default', '/moved-odd.txt');
  assert.equal(moved.content, '');
  assert.equal(moved.corrupt, undefined, 'move 后应是干净的归一化记录');

  // snapshot / export 不把非字符串或超大正文带出去
  const snap = await ws.snapshot('default', '容错快照');
  for (const e of snap.files) {
    if (e.type === 'file') {
      assert.equal(typeof e.content, 'string');
      assert.equal(e.content.length <= 1024, true);
    }
  }
  const exp = await ws.exportWorkspace('default', { includeSnapshots: true });
  for (const e of exp.entries) {
    if (e.type === 'file') {
      assert.equal(typeof e.content, 'string');
      assert.equal(e.content.length <= 1024, true);
    }
  }
  assert.equal(JSON.stringify(exp).includes('z'.repeat(2000)), false, '导出不应包含超大正文');
});
