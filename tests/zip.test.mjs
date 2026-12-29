/*
 * devtool ZIP 纯函数测试（Node 24，无 DOM）。
 * 覆盖：CRC / 单文件 / 多文件 / 中文 UTF-8 / 二进制 / 目录递归 / 空目录 /
 *       重复路径 / 选择去重 / 限额 / 路径穿越防护 / data URL 解码。
 * 运行：node --test tests/zip.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ctx = { DT: {}, console, TextEncoder, TextDecoder, atob: globalThis.atob, btoa: globalThis.btoa, Uint8Array, DataView, ArrayBuffer, setTimeout, clearTimeout };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'src/app/ui/zip.js'), 'utf8'), ctx, { filename: 'ui/zip.js' });
const Zip = ctx.DT.Zip;

const H = (bytes) => Uint8Array.from(bytes); // vm Uint8Array -> host

function readZip(raw) {
  const bytes = H(raw);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const entries = [];
  let off = 0;
  while (off + 4 <= bytes.length && view.getUint32(off, true) === 0x04034b50) {
    const flags = view.getUint16(off + 6, true);
    const method = view.getUint16(off + 8, true);
    const crc = view.getUint32(off + 14, true);
    const csize = view.getUint32(off + 18, true);
    const usize = view.getUint32(off + 22, true);
    const nameLen = view.getUint16(off + 26, true);
    const extraLen = view.getUint16(off + 28, true);
    const name = new TextDecoder().decode(bytes.subarray(off + 30, off + 30 + nameLen));
    const start = off + 30 + nameLen + extraLen;
    const data = bytes.subarray(start, start + csize);
    entries.push({ name, flags, method, crc, csize, usize, data });
    off = start + csize;
  }
  const cdStart = off;
  let cdCount = 0;
  while (off + 4 <= bytes.length && view.getUint32(off, true) === 0x02014b50) {
    const nameLen = view.getUint16(off + 28, true);
    const extraLen = view.getUint16(off + 30, true);
    const commentLen = view.getUint16(off + 32, true);
    off += 46 + nameLen + extraLen + commentLen;
    cdCount++;
  }
  assert.equal(cdCount, entries.length, 'central directory count');
  assert.equal(view.getUint32(off, true), 0x06054b50, 'EOCD signature');
  assert.equal(view.getUint16(off + 10, true), entries.length, 'EOCD total entries');
  assert.equal(off + 22, bytes.length, 'EOCD is last');
  return entries;
}

function fakeWorkspace(entries) {
  // entries: { '/a/b.txt': {type:'file', content:'...', encoding, mime}, '/dir': {type:'dir'} }
  const norm = (p) => {
    p = String(p || '/');
    if (!p.startsWith('/')) p = '/' + p;
    p = p.replace(/\/+/g, '/').replace(/\/$/, '') || '/';
    return p;
  };
  const all = {};
  for (const [p, e] of Object.entries(entries)) all[norm(p)] = { path: norm(p), ...e };
  const node = (e) => ({
    path: e.path,
    name: e.path === '/' ? '/' : e.path.slice(e.path.lastIndexOf('/') + 1),
    parent: e.path === '/' ? null : (e.path.slice(0, e.path.lastIndexOf('/')) || '/'),
    type: e.type,
    size: e.type === 'dir' ? 0 : String(e.content == null ? '' : e.content).length,
    mime: e.mime || '',
    encoding: e.encoding || 'utf8'
  });
  return {
    all,
    async stat(ws, p) {
      const e = all[norm(p)];
      if (!e) { const err = new Error('不存在: ' + p); err.code = 'ENOENT'; throw err; }
      return node(e);
    },
    async list(ws, p) {
      const dir = all[norm(p)];
      if (!dir || dir.type !== 'dir') { const err = new Error('不是目录: ' + p); err.code = 'ENOTDIR'; throw err; }
      const prefix = norm(p) === '/' ? '/' : norm(p) + '/';
      return Object.values(all)
        .filter((e) => e.path !== norm(p) && e.path.startsWith(prefix) && !e.path.slice(prefix.length).includes('/'))
        .map(node);
    },
    async read(ws, p) {
      const e = all[norm(p)];
      if (!e) { const err = new Error('不存在: ' + p); err.code = 'ENOENT'; throw err; }
      if (e.type === 'dir') { const err = new Error('是目录'); err.code = 'EISDIR'; throw err; }
      return {
        path: e.path,
        content: e.content == null ? '' : e.content,
        encoding: e.encoding || 'utf8',
        mime: e.mime || ''
      };
    }
  };
}

test('crc32 matches standard check value', () => {
  assert.equal(Zip.crc32('123456789'), 0xcbf43926);
});

test('single text file ZIP preserves name, bytes, store method and UTF-8 flag', () => {
  const raw = Zip.build([{ name: 'hello.txt', data: '你好, ZIP\n' }], { date: new Date(2026, 0, 2, 3, 4, 6) });
  const entries = readZip(raw);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].name, 'hello.txt');
  assert.equal(entries[0].method, 0);
  assert.equal(entries[0].flags & 0x0800, 0x0800);
  assert.equal(new TextDecoder().decode(entries[0].data), '你好, ZIP\n');
  assert.equal(entries[0].crc, Zip.crc32('你好, ZIP\n'));
});

test('multi-file ZIP with Chinese names roundtrips', () => {
  const raw = Zip.build([
    { name: '文档/说明.md', data: '# 标题\n正文' },
    { name: 'src/app.js', data: 'console.log("中文");\n' }
  ]);
  const entries = readZip(raw);
  assert.deepEqual(entries.map((e) => e.name), ['文档/说明.md', 'src/app.js']);
  assert.equal(new TextDecoder().decode(entries[0].data), '# 标题\n正文');
  assert.equal(new TextDecoder().decode(entries[1].data), 'console.log("中文");\n');
});

test('binary data is stored byte-identical', () => {
  const bin = new Uint8Array(256);
  for (let i = 0; i < 256; i++) bin[i] = i;
  const entries = readZip(Zip.build([{ name: 'img.png', data: bin }]));
  assert.equal(entries.length, 1);
  assert.deepEqual(Array.from(entries[0].data), Array.from(bin));
  assert.equal(entries[0].usize, 256);
});

test('duplicate entry names are deduplicated with a suffix', () => {
  const entries = readZip(Zip.build([
    { name: 'a/x.txt', data: 'one' },
    { name: 'a/x.txt', data: 'two' },
    { name: 'a/x.txt', data: 'three' }
  ]));
  assert.deepEqual(entries.map((e) => e.name), ['a/x.txt', 'a/x (1).txt', 'a/x (2).txt']);
  assert.deepEqual(entries.map((e) => new TextDecoder().decode(e.data)), ['one', 'two', 'three']);
});

test('path safety: traversal / control chars / empty are rejected, absolute prefix and backslash normalized', () => {
  assert.equal(Zip.safeName('/a/b.txt'), 'a/b.txt');
  assert.equal(Zip.safeName('a\\b\\c.txt'), 'a/b/c.txt');
  assert.equal(Zip.safeName('./a//b.txt'), 'a/b.txt');
  for (const bad of ['../x', 'a/../../x', '/a/../b', '', '/', 'a\u0000b', 'a\u0007b', 'C:/x']) {
    assert.throws(() => Zip.safeName(bad), (e) => e.code === 'EINVAL', 'should reject: ' + JSON.stringify(bad));
  }
  assert.throws(() => Zip.build([{ name: '../escape.txt', data: 'x' }]), (e) => e.code === 'EINVAL');
});

test('parseDataUrl supports base64 and percent-encoded, rejects non data URLs', () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const parsed = Zip.parseDataUrl('data:image/png;base64,' + png.toString('base64'));
  assert.equal(parsed.mime, 'image/png');
  assert.deepEqual(Array.from(parsed.bytes), Array.from(png));
  const txt = Zip.parseDataUrl('data:text/plain;charset=utf-8,' + encodeURIComponent('中文文本'));
  assert.equal(txt.mime, 'text/plain');
  assert.equal(new TextDecoder().decode(txt.bytes), '中文文本');
  assert.equal(Zip.parseDataUrl('not-a-data-url'), null);
});

test('collect recurses directories, dedupes selections, ignores empty dirs/limits', async () => {
  const ws = fakeWorkspace({
    '/': { type: 'dir' },
    '/docs': { type: 'dir' },
    '/docs/readme.md': { type: 'file', content: '# readme', mime: 'text/markdown' },
    '/docs/nested': { type: 'dir' },
    '/docs/nested/a.txt': { type: 'file', content: 'A' },
    '/img': { type: 'dir' },
    '/img/p.png': { type: 'file', content: 'data:image/png;base64,iVBORw0KGgo=', encoding: 'dataurl', mime: 'image/png' },
    '/empty': { type: 'dir' },
    '/empty/sub': { type: 'dir' }
  });
  const plan = await Zip.collect(ws, 'default', ['/docs', '/docs/readme.md', '/img/p.png', '/empty']);
  assert.deepEqual(Array.from(plan.files, (f) => f.name), ['docs/nested/a.txt', 'docs/readme.md', 'img/p.png']);
  assert.equal(plan.emptyDirs, 1, 'leaf empty directory ignored');
  assert.equal(plan.files.length, 3);

  const entries = await Zip.readEntries(ws, 'default', plan.files);
  const zip = Zip.build(entries);
  const parsed = readZip(zip);
  assert.deepEqual(parsed.map((e) => e.name), ['docs/nested/a.txt', 'docs/readme.md', 'img/p.png']);
  assert.deepEqual(Array.from(parsed[2].data), Array.from(Buffer.from('iVBORw0KGgo=', 'base64')));

  const z2 = await Zip.zipWorkspace(ws, 'default', ['/empty']);
  assert.equal(z2.files.length, 0);
  assert.equal(z2.emptyDirs, 1);
  assert.equal(readZip(z2.bytes).length, 0, 'empty directory produces zero-file ZIP');
});

test('limits: selection count / file count / total bytes / build limits', async () => {
  const files = {
    '/': { type: 'dir' },
    '/a.txt': { type: 'file', content: 'aaaa' },
    '/b.txt': { type: 'file', content: 'bbbb' },
    '/big.bin': { type: 'file', content: 'x'.repeat(100) }
  };
  const ws = fakeWorkspace(files);
  await assert.rejects(Zip.collect(ws, 'default', ['/a.txt', '/b.txt'], { maxSelections: 1 }), (e) => e.code === 'ELIMIT');
  await assert.rejects(Zip.collect(ws, 'default', ['/'], { maxFiles: 1 }), (e) => e.code === 'ELIMIT');
  await assert.rejects(Zip.collect(ws, 'default', ['/'], { maxBytes: 5 }), (e) => e.code === 'ELIMIT');
  await assert.rejects(Zip.collect(ws, 'default', [], {}), (e) => e.code === 'EINVAL');
  await assert.rejects(Zip.readEntries(ws, 'default', [
    { path: '/big.bin', name: 'big.bin' }
  ], { maxBytes: 10 }), (e) => e.code === 'ELIMIT');
  assert.throws(() => Zip.build([{ name: 'a.txt', data: '1234' }, { name: 'b.txt', data: '5678' }], { maxFiles: 1 }), (e) => e.code === 'ELIMIT');
  assert.throws(() => Zip.build([{ name: 'a.txt', data: '1234' }, { name: 'b.txt', data: '5678' }], { maxBytes: 5 }), (e) => e.code === 'ELIMIT');
});

test('utf8 text starting with data: is stored as literal text, not decoded', async () => {
  const ws = fakeWorkspace({
    '/': { type: 'dir' },
    '/note.txt': { type: 'file', content: 'data:not,a,url 中文', encoding: 'utf8' }
  });
  const plan = await Zip.collect(ws, 'default', ['/note.txt']);
  const entries = await Zip.readEntries(ws, 'default', plan.files);
  assert.equal(new TextDecoder().decode(entries[0].bytes), 'data:not,a,url 中文');
  const parsed = readZip(Zip.build(entries));
  assert.equal(new TextDecoder().decode(parsed[0].data), 'data:not,a,url 中文');
});
