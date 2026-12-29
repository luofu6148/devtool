import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CORE = path.join(ROOT, 'src/app/core');

function loadLogs() {
  const DT = {};
  const ctx = { DT, console, setTimeout, clearTimeout, TextEncoder, TextDecoder, structuredClone, Buffer };
  vm.createContext(ctx);
  for (const f of ['util.js', 'db.js', 'workspace.js', 'logs.js']) {
    vm.runInContext(fs.readFileSync(path.join(CORE, f), 'utf8'), ctx, { filename: f });
  }
  return DT;
}
async function makeEnv(opts = {}) {
  const DT = loadLogs();
  const db = DT.createMemoryDB();
  const ws = new DT.Workspace({ db });
  await ws.init();
  const info = await DT.Logs.init(Object.assign({ workspace: ws, db, sessionId: 't1', autoFlushMs: 0, autoPruneMs: 0, maxBytes: 128 * 1024, retentionDays: 7 }, opts));
  return { DT, db, ws, info };
}
async function filesOf(ws, dir = '/') {
  const out = [];
  async function walk(p) {
    const items = await ws.list('logs', p);
    for (const it of items) {
      if (it.type === 'dir') await walk(it.path);
      else if (it.type === 'file') out.push(it);
    }
  }
  await walk(dir);
  return out.sort((a, b) => (a.path < b.path ? -1 : 1));
}
const J = (v) => JSON.parse(JSON.stringify(v));

test('logs: init/append/flush writes JSONL per kind/session and appends', async () => {
  const { DT, ws, info } = await makeEnv();
  assert.equal(info.workspaceId, 'logs');
  await ws.write('_self', '/keep.txt', 'k');
  await ws.write('default', '/keep.txt', 'd');
  const spaces = await ws.listWorkspaces({ includeSelf: true });
  assert.ok(spaces.some((w) => w.id === 'logs' && w.name === '运行日志'));

  assert.equal(DT.Logs.append('commands', { cmd: 'ls', ok: true, output: 'a\nb' }), 1);
  DT.Logs.append('editor', { level: 'log', text: 'hello 中文' });
  DT.Logs.append('top', { label: '草稿', ok: true, value: '{"a":1}' });
  let st = await DT.Logs.status();
  assert.equal(st.bufferCount, 3);
  const res = await DT.Logs.flush();
  assert.equal(res.flushed, 3);
  assert.equal(res.errors.length, 0);

  let files = await filesOf(ws);
  assert.equal(files.length, 3);
  const names = files.map((f) => f.path.split('/').pop()).sort();
  assert.deepEqual(J(names), ['commands-t1.log', 'editor-t1.log', 'top-t1.log']);
  const cmdFile = files.find((f) => f.path.includes('commands-t1.log'));
  const cmdRaw = (await ws.read('logs', cmdFile.path)).content;
  const cmdLines = cmdRaw.trim().split('\n').map((x) => JSON.parse(x));
  assert.equal(cmdLines.length, 1);
  assert.equal(cmdLines[0].kind, 'commands');
  assert.equal(cmdLines[0].cmd, 'ls');
  assert.equal(cmdLines[0].output, 'a\nb');
  assert.ok(cmdLines[0].ts);
  const ed = JSON.parse((await ws.read('logs', files.find((f) => f.path.includes('editor-t1.log')).path)).content.trim());
  assert.equal(ed.text, 'hello 中文');
  const top = JSON.parse((await ws.read('logs', files.find((f) => f.path.includes('top-t1.log')).path)).content.trim());
  assert.equal(top.value, '{"a":1}');

  // append second command -> same file, old line retained
  DT.Logs.append('commands', { cmd: 'pwd', ok: true, output: '/' });
  const r2 = await DT.Logs.flush();
  assert.equal(r2.flushed, 1);
  files = await filesOf(ws);
  assert.equal(files.length, 3);
  const cmdRaw2 = (await ws.read('logs', cmdFile.path)).content;
  const lines2 = cmdRaw2.trim().split('\n').map((x) => JSON.parse(x));
  assert.equal(lines2.length, 2);
  assert.equal(lines2[0].cmd, 'ls');
  assert.equal(lines2[1].cmd, 'pwd');

  st = await DT.Logs.status();
  assert.equal(st.bufferCount, 0);
  assert.equal(st.fileCount, 3);
  assert.equal(st.ready, true);
  // logs do not touch default/_self
  assert.equal((await ws.read('default', '/keep.txt')).content, 'd');
  assert.equal((await ws.read('_self', '/keep.txt')).content, 'k');
  DT.Logs.dispose();
});

test('logs: prune by retention removes old date files only; clears empty dirs; keeps audit/other spaces', async () => {
  const { DT, db, ws } = await makeEnv();
  await db.put('audit', 'a1', { id: 'a1', tool: 'test' });
  await ws.write('logs', '/2020-01-01/commands-old.log', '{"old":1}\n', { mime: 'application/x-ndjson' });
  await ws.write('logs', '/2020-01-02/editor-old.log', '{"old":2}\n', { mime: 'application/x-ndjson' });
  DT.Logs.append('commands', { cmd: 'now' });
  await DT.Logs.flush();
  const before = await DT.Logs.status();
  assert.ok(before.fileCount >= 3);
  const p = await DT.Logs.prune();
  assert.ok(p.removed >= 2);
  assert.ok(p.removedFiles.some((x) => x.includes('/2020-01-01/commands-old.log')));
  assert.ok(p.removedFiles.some((x) => x.includes('/2020-01-02/editor-old.log')));
  const files = await filesOf(ws);
  assert.equal(files.some((f) => f.path.includes('2020-01-01') || f.path.includes('2020-01-02')), false);
  assert.ok(files.some((f) => f.path.includes('commands-t1.log')));
  assert.deepEqual(J(p.files.map((f) => f.path)), J(files.map((f) => f.path)));
  assert.ok(p.bytesAfter <= 128 * 1024);
  assert.equal((await db.get('audit', 'a1')).tool, 'test');
  assert.equal((await ws.list('default', '/')).length, 0);
  DT.Logs.dispose();
});

test('logs: prune by maxBytes removes oldest date files and keeps newest within limit', async () => {
  const { DT, ws } = await makeEnv({ maxBytes: 64 * 1024 });
  await DT.Logs.clear();
  const chunk = 'x'.repeat(30 * 1024) + '\n';
  function dayKey(daysAgo) {
    const d = new Date();
    d.setDate(d.getDate() - daysAgo);
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return d.getFullYear() + '-' + m + '-' + day;
  }
  const oldest = dayKey(3);
  const middle = dayKey(2);
  const newest = dayKey(1);
  await ws.write('logs', '/' + oldest + '/a-commands.log', chunk, { mime: 'application/x-ndjson' });
  await ws.write('logs', '/' + middle + '/b-commands.log', chunk, { mime: 'application/x-ndjson' });
  await ws.write('logs', '/' + newest + '/c-commands.log', chunk, { mime: 'application/x-ndjson' });
  const before = await DT.Logs.status();
  assert.ok(before.bytes > 64 * 1024);
  const p = await DT.Logs.prune();
  assert.ok(p.removed >= 1);
  assert.ok(p.removedFiles.includes('/' + oldest + '/a-commands.log'));
  assert.equal((await ws.stat('logs', '/' + oldest + '/a-commands.log').catch(() => null)), null);
  assert.ok((await ws.stat('logs', '/' + middle + '/b-commands.log')).type === 'file');
  assert.ok((await ws.stat('logs', '/' + newest + '/c-commands.log')).type === 'file');
  assert.ok(p.bytesAfter <= 64 * 1024, 'bytesAfter=' + p.bytesAfter);
  DT.Logs.dispose();
});

test('logs: clear removes logs files/buffer, preserves workspace/audit/default/_self', async () => {
  const { DT, db, ws } = await makeEnv();
  await ws.write('_self', '/keep.txt', 'k');
  await ws.write('default', '/keep.txt', 'd');
  await db.put('audit', 'a2', { id: 'a2' });
  await ws.write('logs', '/2026-12-26/x-commands.log', '{"x":1}\n', { mime: 'application/x-ndjson' });
  DT.Logs.append('editor', { text: 'pending' });
  const p = await DT.Logs.clear();
  assert.ok(p.removed >= 1);
  assert.ok(p.removedFiles.includes('/2026-12-26/x-commands.log'));
  assert.equal((await filesOf(ws)).length, 0);
  const st = await DT.Logs.status();
  assert.equal(st.fileCount, 0);
  assert.equal(st.bufferCount, 0);
  assert.ok((await ws.listWorkspaces({ includeSelf: true })).some((w) => w.id === 'logs'));
  assert.ok((await db.get('audit', 'a2')) != null);
  assert.equal((await ws.read('_self', '/keep.txt')).content, 'k');
  assert.equal((await ws.read('default', '/keep.txt')).content, 'd');
  DT.Logs.dispose();
});

test('logs: append before init/dispose is ignored; init after dispose works; status reflects ready', async () => {
  const DT = loadLogs();
  assert.equal(DT.Logs.append('commands', { cmd: 'x' }), 0);
  const st0 = await DT.Logs.status();
  assert.equal(st0.ready, false);
  const db = DT.createMemoryDB();
  const ws = new DT.Workspace({ db });
  await ws.init();
  await DT.Logs.init({ workspace: ws, db, sessionId: 't2', autoFlushMs: 0, autoPruneMs: 0 });
  assert.equal(DT.Logs.append('system', { note: 'ok' }), 1);
  await DT.Logs.flush();
  DT.Logs.dispose();
  assert.equal(DT.Logs.append('commands', { cmd: 'after-dispose' }), 0);
  const st1 = await DT.Logs.status();
  assert.equal(st1.ready, false);
  await DT.Logs.init({ workspace: ws, db, sessionId: 't3', autoFlushMs: 0, autoPruneMs: 0 });
  assert.equal(DT.Logs.append('system', { note: 'again' }), 1);
  const r = await DT.Logs.flush();
  assert.equal(r.flushed, 1);
  const files = await filesOf(ws);
  assert.ok(files.some((f) => f.path.includes('system-t3.log')));
  DT.Logs.dispose();
});
