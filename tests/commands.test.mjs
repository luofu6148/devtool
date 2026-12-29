/*
 * 命令台 restore 入口（F1）：快照恢复需要真实用户入口；命令台 restore <id> 走 workspace.restore 工具与审批/审计。
 * 运行：node --test tests/commands.test.mjs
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
const COMMANDS_JS = path.join(ROOT, 'src', 'app', 'ui', 'commands.js');
const CORE_FILES = ['util.js', 'db.js', 'workspace.js', 'approval.js', 'tools.js'];

async function makeEnv() {
  const DT = {};
  const sandbox = { DT, console, TextEncoder, TextDecoder, Buffer, structuredClone, setTimeout, clearTimeout };
  vm.createContext(sandbox);
  for (const f of CORE_FILES) {
    vm.runInContext(fs.readFileSync(path.join(CORE_DIR, f), 'utf8'), sandbox, { filename: 'core/' + f });
  }
  const db = DT.createMemoryDB();
  const ws = new DT.Workspace({ db });
  await ws.init();
  await ws.ensureWorkspace('default', '默认空间');
  const audits = [];
  const approval = new DT.Approval();
  approval.setHandler(async () => ({ approved: true, approval: 'policy:auto', policy: 'auto' }));
  const tools = new DT.Tools({ approval, audit: async (rec) => { audits.push(JSON.parse(JSON.stringify(rec))); } });
  DT.registerWorkspaceTools(tools, { workspace: ws });
  DT.workspace = ws;
  DT.tools = tools;
  const logs = [];
  DT.Logs = { append(kind, entry) { logs.push({ kind, entry }); } };
  DT.uiShared = {
    h() { return { appendChild() {}, addEventListener() {}, setAttribute() {}, classList: { toggle() {} }, textContent: '' }; },
    toast() {},
    errMsg(e) { return (e && e.code ? '[' + e.code + '] ' : '') + (e && e.message ? e.message : String(e)); },
    normPath(p) {
      let s = String(p == null ? '' : p).replace(/\\/g, '/').replace(/\/+/g, '/');
      if (!s.startsWith('/')) s = '/' + s;
      if (s.length > 1) s = s.replace(/\/$/, '');
      return s;
    },
    dirName(p) { const s = String(p); const i = s.lastIndexOf('/'); return i <= 0 ? '/' : s.slice(0, i); },
    baseName(p) { const s = String(p); const i = s.lastIndexOf('/'); return i < 0 ? s : s.slice(i + 1); },
    getWs() { return 'default'; },
    fmtSize(n) { return String(n) + ' B'; },
    isCode(e, code) { return !!(e && e.code === code); },
    mkErr(code, msg, extra) { return DT.makeError(code, msg, extra); }
  };
  DT.UI = { registerPanel() {} };
  vm.runInContext(fs.readFileSync(COMMANDS_JS, 'utf8'), sandbox, { filename: 'ui/commands.js' });
  return { DT, ws, logs, audits };
}

test('commands: restore <id> 走 workspace.restore 审批/审计并真正恢复；缺 id 报用法', async () => {
  const env = await makeEnv();
  const { DT, ws, logs, audits } = env;
  await ws.write('default', '/a.txt', 'v1', {});
  const snap = await ws.snapshot('default', 'before');
  await ws.write('default', '/a.txt', 'v2', { expectedVersion: 1 });

  assert.ok(DT.commands.help().includes('restore <id>'), 'help 应列出 restore <id>');
  await DT.commands.exec('restore ' + snap.id);
  const log = logs[logs.length - 1];
  assert.equal(log.kind, 'commands');
  assert.equal(log.entry.ok, true);
  assert.match(log.entry.output, /已从快照/);
  assert.equal((await ws.read('default', '/a.txt')).content, 'v1');
  const audit = audits.find((a) => a.tool === 'workspace.restore');
  assert.ok(audit, '恢复应经 workspace.restore 审批/审计');
  assert.equal(audit.decision, 'allowed');
  assert.equal(audit.outcome, 'ok');
  assert.equal(audit.approval, 'policy:auto');
  assert.equal(audit.policy, 'auto');

  await DT.commands.exec('restore');
  const bad = logs[logs.length - 1];
  assert.equal(bad.entry.ok, false);
  assert.match(bad.entry.error, /用法: restore/);
});
