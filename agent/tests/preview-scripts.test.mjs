/*
 * preview_run：.js 入口 + classic scripts 的 Agent 侧契约
 * （schema/描述、rootPath 守卫、scripts 归一/排序/去重、旧 HTML 行为回归）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadAgent } from './_load-agent.mjs';

const plain = (v) => JSON.parse(JSON.stringify(v));
const CTX = (extra = {}) => ({
  sessionId: 's1', agentId: 'root', depth: 0, actor: 'agent', origin: 'agent',
  spaceId: 'default', workspaceRoot: '/', ...extra
});

function setup(overrides = {}) {
  const { AG } = loadAgent(['util.js', 'tools/registry.js', 'tools/catalog.js']);
  const calls = [];
  const host = {
    activeWorkspaceId: () => 'default',
    callTool: async (id, args, ctx) => {
      calls.push({ id, args: plain(args) });
      if (overrides.callTool) return overrides.callTool(id, args, ctx);
      return { ok: true, path: args.path, kind: args.scripts && args.scripts.length ? 'js' : 'html', scripts: args.scripts || [], console: [] };
    },
    log: () => {}
  };
  const registry = AG.createToolRegistry({
    host,
    defs: AG.AGENT_TOOL_DEFS.concat(AG.AGENT_EXTRA_TOOL_DEFS),
    resolveWorkspaceId: () => 'default'
  });
  return { AG, registry, calls };
}

test('preview_run: schema/描述支持 scripts，注明 classic/rootPath/ESM/Node 边界', () => {
  const { AG, registry } = setup();
  const entry = registry.resolve('preview_run');
  for (const s of ['scripts', 'classic', 'rootPath', 'ESM', 'require', 'Node', '#app']) {
    assert.ok(entry.description.includes(s), 'description 缺: ' + s);
  }
  const model = registry.listModelTools().find((t) => t.function.name === 'preview_run');
  const props = model.function.parameters.properties;
  assert.equal(props.scripts.type, 'array');
  assert.equal(props.scripts.maxItems, 32);
  assert.ok(props.path.description.includes('.js'));
  assert.equal(AG.AGENT_FIRST_BATCH_IDS.length, 20, '第一批 20 个工具数量不变');
});

test('preview_run: .js + scripts 归一为绝对路径、入口去重最后、rootPath 透传', async () => {
  const { registry, calls } = setup();
  const r = await registry.call('preview_run', {
    path: 'app.js',
    scripts: ['helper.js', 'app.js', 'helper.js', 'util.js']
  }, CTX({ workspaceRoot: '/app' }));
  assert.equal(r.ok, true, JSON.stringify(r.error));
  assert.equal(calls[0].id, 'preview.run');
  assert.equal(calls[0].args.path, '/app/app.js');
  assert.deepEqual(calls[0].args.scripts, ['/app/helper.js', '/app/util.js']);
  assert.equal(calls[0].args.rootPath, '/app');
  assert.equal(calls[0].args.ws, 'default');
  assert.equal(r.data.kind, 'js');
  assert.deepEqual(Array.from(r.data.scripts), ['/app/helper.js', '/app/util.js']);

  // 旧 HTML 入口仍正常，scripts 为空数组可传
  const r2 = await registry.call('preview_run', { path: 'index.html', scripts: [] }, CTX({ workspaceRoot: '/app' }));
  assert.equal(r2.ok, true, JSON.stringify(r2.error));
  assert.equal(calls[1].args.path, '/app/index.html');
  assert.deepEqual(calls[1].args.scripts, []);
  assert.equal(calls[1].args.rootPath, '/app');

  // 无 scripts 的旧调用形状保持不变（不注入 scripts 字段）
  const r3 = await registry.call('preview_run', { path: 'index.html' }, CTX({ workspaceRoot: '/app' }));
  assert.equal(r3.ok, true, JSON.stringify(r3.error));
  assert.equal(calls[2].args.scripts, undefined);
  assert.equal(calls[2].args.rootPath, '/app');
});

test('preview_run: path/scripts 受 rootPath 守卫；scripts 仅 classic .js 且只配 JS 入口', async () => {
  const ctx = CTX({ workspaceRoot: '/app' });
  const cases = [
    [{ path: '/other/app.js' }, 'EROOT'],
    [{ path: '../escape.js' }, 'EROOT'],
    [{ path: 'app/app.js', scripts: ['/other/helper.js'] }, 'EROOT'],
    [{ path: 'app/app.js', scripts: ['../escape.js'] }, 'EROOT'],
    [{ path: 'app/app.js', scripts: ['helper.mjs'] }, 'EINVAL'],
    [{ path: 'app/app.js', scripts: 'helper.js' }, 'EINVAL'],
    [{ path: 'app/app.js', scripts: [123] }, 'EINVAL'],
    [{ path: 'index.html', scripts: ['helper.js'] }, 'EINVAL'],
    [{ path: 'app/app.js', scripts: new Array(33).fill('helper.js') }, 'EINVAL']
  ];
  for (const [args, code] of cases) {
    const { registry, calls } = setup();
    const r = await registry.call('preview_run', args, ctx);
    assert.equal(r.ok, false, JSON.stringify(args).slice(0, 120));
    assert.equal(r.error.code, code, JSON.stringify(args).slice(0, 120) + ' → ' + r.error.code + ' ' + r.error.message);
    assert.equal(calls.length, 0, '校验失败不得调用 devtool preview.run');
  }
  // .mjs 入口允许 classic scripts（只试运行，不解析 ESM）
  {
    const { registry, calls } = setup();
    const r = await registry.call('preview_run', { path: 'app.mjs', scripts: ['helper.js'] }, ctx);
    assert.equal(r.ok, true, JSON.stringify(r.error));
    assert.equal(calls[0].args.path, '/app/app.mjs');
    assert.deepEqual(calls[0].args.scripts, ['/app/helper.js']);
  }
});
