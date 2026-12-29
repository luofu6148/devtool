/*
 * 2.5.2：default 工作区种子/迁移 render playbook。
 * 运行：node --test tests/playbook-seed.test.mjs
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
const CORE_FILES = ['util.js', 'db.js', 'workspace.js'];
const PLAYBOOK_PATH = '/docs/render-playbook.md';

function loadApp() {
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
  for (const f of CORE_FILES) {
    const code = fs.readFileSync(path.join(CORE_DIR, f), 'utf8');
    vm.runInContext(code, sandbox, { filename: `core/${f}` });
  }
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'src', 'app', 'app.js'), 'utf8'), sandbox, { filename: 'app.js' });
  return DT;
}

async function makeEnv() {
  const DT = loadApp();
  const db = DT.createMemoryDB();
  const ws = new DT.Workspace({ db });
  await ws.init();
  return { DT, db, ws };
}

async function markDemoSeeded(db) {
  await db.put('meta', 'demoSeeded', { key: 'demoSeeded', value: true, updatedAt: new Date().toISOString() });
}

async function metaValue(db, key) {
  const rec = await db.get('meta', key);
  return rec && typeof rec === 'object' ? rec.value : rec;
}

async function hasFile(ws, wsId, p) {
  try {
    const st = await ws.stat(wsId, p);
    return !!(st && st.type === 'file');
  } catch (e) {
    return false;
  }
}

test('2.5.2 新 default 种子：写入 /docs/render-playbook.md，并保留样例文件', async () => {
  const { DT, db, ws } = await makeEnv();
  await DT.app.ensureDemoWorkspace(ws, db);
  assert.equal(await hasFile(ws, 'default', PLAYBOOK_PATH), true);
  const file = await ws.read('default', PLAYBOOK_PATH);
  for (const s of [
    '# 渲染 playbook',
    'preview_show',
    'preview_run',
    'screenshot_html',
    'classic scripts 按顺序加载，入口放最后',
    'ESM',
    'manifest',
    'base64',
    '不是 skill、协议或 manifest'
  ]) {
    assert.ok(file.content.includes(s), '种子 playbook 缺: ' + s);
  }
  assert.ok(file.content.length > 2000);
  assert.equal(await hasFile(ws, 'default', '/index.html'), true);
  assert.equal(await hasFile(ws, 'default', '/README.md'), true);
  assert.equal(await hasFile(ws, 'default', '/AGENTS.md'), false, '不自动写 AGENTS（不干扰项目指令）');
  assert.equal(await metaValue(db, 'demoSeeded'), true);
  assert.equal(await metaValue(db, 'renderPlaybookSeeded'), true);
});

test('2.5.2 老 default（demoSeeded=true）迁移补 playbook，不重写样例/用户文件', async () => {
  const { DT, db, ws } = await makeEnv();
  await markDemoSeeded(db);
  await ws.write('default', '/README.md', '# 用户自己的 README');
  await ws.write('default', '/AGENTS.md', '# 用户自己的 AGENTS');
  await DT.app.ensureDemoWorkspace(ws, db);
  assert.equal(await hasFile(ws, 'default', PLAYBOOK_PATH), true);
  assert.equal((await ws.read('default', '/README.md')).content, '# 用户自己的 README');
  assert.equal((await ws.read('default', '/AGENTS.md')).content, '# 用户自己的 AGENTS');
  assert.equal(await hasFile(ws, 'default', '/index.html'), false, '迁移不应重新写入样例文件');
  assert.equal(await metaValue(db, 'renderPlaybookSeeded'), true);
});

test('2.5.2 已有 /docs/render-playbook.md 不覆盖', async () => {
  const { DT, db, ws } = await makeEnv();
  await markDemoSeeded(db);
  await ws.write('default', PLAYBOOK_PATH, '# 用户自定义 playbook\n');
  await DT.app.ensureDemoWorkspace(ws, db);
  assert.equal((await ws.read('default', PLAYBOOK_PATH)).content, '# 用户自定义 playbook\n');
  assert.equal(await metaValue(db, 'renderPlaybookSeeded'), true);
  assert.equal(await hasFile(ws, 'default', '/index.html'), false);
});

test('2.5.2 其他 workspace 不受影响：不写入、不覆盖', async () => {
  const { DT, db, ws } = await makeEnv();
  await markDemoSeeded(db);
  await ws.createWorkspace({ id: 'other', name: '其他项目' });
  await ws.createWorkspace({ id: 'third', name: '第三项目' });
  await ws.write('other', PLAYBOOK_PATH, '# 其他工作区的自定义文件\n');
  await DT.app.ensureDemoWorkspace(ws, db);
  assert.equal(await hasFile(ws, 'default', PLAYBOOK_PATH), true);
  assert.equal((await ws.read('other', PLAYBOOK_PATH)).content, '# 其他工作区的自定义文件\n');
  assert.equal(await hasFile(ws, 'third', PLAYBOOK_PATH), false);
});

test('2.5.2 迁移只补一次：用户删除后不自动恢复', async () => {
  const { DT, db, ws } = await makeEnv();
  await DT.app.ensureDemoWorkspace(ws, db);
  await ws.delete('default', PLAYBOOK_PATH);
  await DT.app.ensureDemoWorkspace(ws, db);
  assert.equal(await hasFile(ws, 'default', PLAYBOOK_PATH), false);
});

const AGENT_PLAYBOOK = path.resolve(ROOT, 'agent', 'docs', 'render-playbook.md');
test('2.5.2 种子内容与 devtool-agent 的 playbook 文档一致（防止双份漂移）', { skip: !fs.existsSync(AGENT_PLAYBOOK) }, async () => {
  const { DT, db, ws } = await makeEnv();
  await DT.app.ensureDemoWorkspace(ws, db);
  const seeded = (await ws.read('default', PLAYBOOK_PATH)).content;
  assert.equal(seeded, fs.readFileSync(AGENT_PLAYBOOK, 'utf8'));
});

test('2.5.6 老版无 §6 种子自动升级到当前 playbook；用户改动不覆盖', { skip: !fs.existsSync(AGENT_PLAYBOOK) }, async () => {
  const current = fs.readFileSync(AGENT_PLAYBOOK, 'utf8');
  const legacy = current.split('\n\n## 6.')[0];
  const { DT, db, ws } = await makeEnv();
  await markDemoSeeded(db);
  await ws.write('default', PLAYBOOK_PATH, legacy);
  await db.put('meta', 'renderPlaybookSeeded', { key: 'renderPlaybookSeeded', value: true, updatedAt: new Date().toISOString() });
  await DT.app.ensureDemoWorkspace(ws, db);
  assert.equal((await ws.read('default', PLAYBOOK_PATH)).content, current, '旧种子应升级到带 §6 的当前 playbook');

  const { DT: DT2, db: db2, ws: ws2 } = await makeEnv();
  await markDemoSeeded(db2);
  const modified = legacy + '\n<!-- 用户自己的修改 -->\n';
  await ws2.write('default', PLAYBOOK_PATH, modified);
  await db2.put('meta', 'renderPlaybookSeeded', { key: 'renderPlaybookSeeded', value: true, updatedAt: new Date().toISOString() });
  await DT2.app.ensureDemoWorkspace(ws2, db2);
  assert.equal((await ws2.read('default', PLAYBOOK_PATH)).content, modified, '用户改过的旧版 playbook 不得覆盖');
});
