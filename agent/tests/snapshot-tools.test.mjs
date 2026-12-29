/*
 * Agent 快照工具（简化文件备份模型）：catalog 暴露、当前绑定工作区范围、
 * 单文件快照 prepare、只读/写边界、子代理不能恢复/删除、prompt 提示。
 * 运行：node --test tests/snapshot-tools.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadAgent } from './_load-agent.mjs';

const plain = (v) => JSON.parse(JSON.stringify(v));

function setup() {
  const { AG } = loadAgent(['util.js', 'tools/registry.js', 'tools/catalog.js']);
  const calls = [];
  const host = {
    activeWorkspaceId: () => 'default',
    callTool: async (id, args, ctx) => {
      calls.push({ id, args: plain(args), ctx: plain(ctx || {}) });
      return { ok: true, echo: args };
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

test('catalog: 暴露简化快照工具；名称/风险/schema 正确；不暴露旧快照全量恢复工具', () => {
  const { AG, registry } = setup();
  const names = registry.listModelTools().map((t) => t.function.name);
  for (const n of ['workspace_snapshot_create', 'workspace_snapshot_list', 'workspace_snapshot_read', 'workspace_snapshot_restoreFile', 'workspace_snapshot_delete', 'workspace_snapshot_deleteMany']) {
    assert.ok(names.includes(n), '缺少模型工具 ' + n);
  }
  assert.equal(registry.resolve('workspace_snapshot_create').risk, 'write');
  assert.equal(registry.resolve('workspace_snapshot_list').risk, 'read');
  assert.equal(registry.resolve('workspace_snapshot_read').risk, 'read');
  assert.equal(registry.resolve('workspace_snapshot_restoreFile').risk, 'danger');
  assert.equal(registry.resolve('workspace_snapshot_delete').risk, 'danger');
  assert.equal(registry.resolve('workspace_snapshot_deleteMany').risk, 'danger');
  assert.equal(registry.resolve('workspace_snapshot'), null, '旧全量快照工具不暴露给 agent');
  assert.equal(registry.resolve('workspace_restore'), null, '旧全量恢复工具不暴露给 agent');
  const create = registry.listModelTools().find((t) => t.function.name === 'workspace_snapshot_create');
  assert.equal(Object.prototype.hasOwnProperty.call(create.function.parameters.properties, 'ws'), false, '快照工具固定使用当前绑定工作区，不提供 ws 切空间');
  assert.ok(create.function.parameters.properties.paths);
  for (const n of ['workspace_snapshot_list', 'workspace_snapshot_read', 'workspace_snapshot_delete']) {
    const t = registry.listModelTools().find((x) => x.function.name === n);
    assert.equal(Object.prototype.hasOwnProperty.call(t.function.parameters.properties, 'ws'), false, n + ' 全局按 id/元数据操作，不提供 ws 切空间');
  }
  const restore = registry.listModelTools().find((t) => t.function.name === 'workspace_snapshot_restoreFile');
  assert.deepEqual(Array.from(restore.function.parameters.required).sort(), ['id', 'path']);
  assert.ok(restore.function.parameters.properties.target);
  const delMany = registry.listModelTools().find((t) => t.function.name === 'workspace_snapshot_deleteMany');
  assert.deepEqual(Array.from(delMany.function.parameters.required), ['ids']);
  assert.equal(delMany.function.parameters.properties.ids.maxItems, 100);
  assert.equal(Object.prototype.hasOwnProperty.call(delMany.function.parameters.properties, 'ws'), false, '批量删除只固定使用当前绑定工作区，模型不能传 ws');
  assert.equal(AG.AGENT_FIRST_BATCH_IDS.length, 20);
});

test('snapshot create: 只传一个文件时参数原样保留；省略 paths 默认绑定根；越根/特殊空间拒绝', async () => {
  const { registry, calls } = setup();
  const ctx = { spaceId: 'ws1', workspaceRoot: '/proj' };

  let r = await registry.call('workspace_snapshot_create', { paths: ['/proj/a.txt'], label: 'only-a' }, ctx);
  assert.equal(r.ok, true);
  let call = calls[calls.length - 1];
  assert.equal(call.id, 'workspace.snapshot.create');
  assert.equal(call.args.ws, 'ws1', '使用当前会话绑定工作区的稳定 id');
  assert.deepEqual(call.args.paths, ['/proj/a.txt'], '单文件路径原样保留，仅备份该文件');
  assert.equal(call.args.label, 'only-a');

  r = await registry.call('workspace_snapshot_create', { label: 'whole-root' }, ctx);
  assert.equal(r.ok, true);
  call = calls[calls.length - 1];
  assert.deepEqual(call.args.paths, ['/proj'], '绑定根不是 / 时默认只备份绑定根');

  r = await registry.call('workspace_snapshot_create', {}, { spaceId: 'default', workspaceRoot: '/' });
  assert.equal(r.ok, true);
  call = calls[calls.length - 1];
  assert.equal(call.args.ws, 'default');
  assert.equal(Object.prototype.hasOwnProperty.call(call.args, 'paths'), false, '绑定根为 / 且省略 paths 时备份根');

  const before = calls.length;
  r = await registry.call('workspace_snapshot_create', { paths: ['/other/a.txt'] }, ctx);
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'EROOT');
  assert.equal(calls.length, before, '越出绑定根不得调用 devtool');

  r = await registry.call('workspace_snapshot_create', { paths: ['/x.txt'] }, { spaceId: '_self', workspaceRoot: '/' });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'EROOT');
  assert.equal(calls.length, before, '特殊空间不允许新快照');

  r = await registry.call('workspace_snapshot_create', { paths: [] }, ctx);
  assert.equal(r.ok, true);
  assert.deepEqual(calls[calls.length - 1].args.paths, ['/proj']);
});

test('snapshot list/read: 全局读取，不按当前绑定 ws/root 隐藏；路径反查/读取参数透传', async () => {
  const { registry, calls } = setup();
  const ctx = { spaceId: 'ws1', workspaceRoot: '/proj' };

  let r = await registry.call('workspace_snapshot_list', { path: '/proj' }, ctx);
  assert.equal(r.ok, true);
  let call = calls[calls.length - 1];
  assert.equal(call.id, 'workspace.snapshot.list');
  assert.equal(Object.prototype.hasOwnProperty.call(call.args, 'ws'), false, '全局列表不固定当前 ws');
  assert.equal(call.args.path, '/proj');

  r = await registry.call('workspace_snapshot_list', {}, ctx);
  assert.equal(r.ok, true);
  assert.equal(Object.prototype.hasOwnProperty.call(calls[calls.length - 1].args, 'path'), false, '省略 path 是全局列表，不默认当前根');

  r = await registry.call('workspace_snapshot_list', { path: '/proj/a.txt' }, ctx);
  assert.equal(r.ok, true);
  assert.equal(calls[calls.length - 1].args.path, '/proj/a.txt');

  r = await registry.call('workspace_snapshot_list', { path: '/etc' }, ctx);
  assert.equal(r.ok, true);
  assert.equal(calls[calls.length - 1].args.path, '/etc', '快照内路径不受当前 root guard');

  r = await registry.call('workspace_snapshot_read', { id: 'snap_1' }, ctx);
  assert.equal(r.ok, true);
  call = calls[calls.length - 1];
  assert.equal(call.id, 'workspace.snapshot.read');
  assert.equal(Object.prototype.hasOwnProperty.call(call.args, 'ws'), false, '全局读取不固定当前 ws');
  assert.equal(call.args.id, 'snap_1');
  assert.equal(Object.prototype.hasOwnProperty.call(call.args, 'path'), false, 'read 省略 path = 快照根');

  r = await registry.call('workspace_snapshot_read', { id: 'snap_1', path: '/proj/a.txt', includeData: true }, ctx);
  assert.equal(r.ok, true);
  call = calls[calls.length - 1];
  assert.equal(call.args.path, '/proj/a.txt');
  assert.equal(call.args.includeData, true);

  // 来源快照路径可在当前根之外（可能是别的/已删除工作区的路径）
  r = await registry.call('workspace_snapshot_read', { id: 'snap_1', path: '/other/a.txt' }, ctx);
  assert.equal(r.ok, true);
  assert.equal(calls[calls.length - 1].args.path, '/other/a.txt');
  r = await registry.call('workspace_snapshot_read', { id: 'snap_1', path: '/etc/passwd' }, ctx);
  assert.equal(r.ok, true);
});

test('restoreFile/delete: 源快照任意/目标当前根；root 非 / 必须显式 targetPath；子代理/特殊空间/越界拒绝', async () => {
  const { registry, calls } = setup();
  const ctx = { spaceId: 'ws1', workspaceRoot: '/proj' };
  const sub = { spaceId: 'ws1', workspaceRoot: '/proj', origin: 'subagent', depth: 1 };

  // root 非 /：省略 targetPath 拒绝（旧根路径可能越界），不进入 devtool
  const beforeRoot = calls.length;
  let r = await registry.call('workspace_snapshot_restoreFile', { id: 'snap_1', path: '/proj/a.txt' }, ctx);
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'EINVAL');
  assert.equal(r.error.reason, 'snapshot_target_required');
  assert.equal(calls.length, beforeRoot, '省略 targetPath 不调用 devtool');

  // 源快照 path 来自其它/已删除工作区（当前根外）也允许；目标在当前根内
  r = await registry.call('workspace_snapshot_restoreFile', { id: 'snap_1', path: '/elsewhere/a.txt', targetPath: '/proj/copy.txt' }, ctx);
  assert.equal(r.ok, true);
  let call = calls[calls.length - 1];
  assert.equal(call.id, 'workspace.snapshot.restoreFile');
  assert.equal(call.args.ws, 'ws1');
  assert.equal(call.args.path, '/elsewhere/a.txt', '源快照内路径不按当前 root guard');
  assert.equal(call.args.targetPath, '/proj/copy.txt');

  r = await registry.call('workspace_snapshot_restoreFile', { id: 'snap_1', path: '/proj/a.txt', target: '/proj/copy.txt' }, ctx);
  assert.equal(r.ok, true);
  assert.equal(calls[calls.length - 1].args.target, '/proj/copy.txt');

  r = await registry.call('workspace_snapshot_restoreFile', { id: 'snap_1', path: '/proj/a.txt', targetPath: '/proj/copy2.txt' }, ctx);
  assert.equal(r.ok, true);
  assert.equal(calls[calls.length - 1].args.targetPath, '/proj/copy2.txt');
  assert.equal(Object.prototype.hasOwnProperty.call(calls[calls.length - 1].args, 'target'), false);

  const before = calls.length;
  r = await registry.call('workspace_snapshot_restoreFile', { id: 'snap_1', path: '/proj/a.txt', target: '/other/copy.txt' }, ctx);
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'EROOT');
  assert.equal(calls.length, before, 'target 越出绑定根不得调用');

  // root 为 / 时省略 targetPath 才允许默认快照旧路径
  r = await registry.call('workspace_snapshot_restoreFile', { id: 'snap_1', path: '/old.txt' }, { spaceId: 'default', workspaceRoot: '/' });
  assert.equal(r.ok, true);
  assert.equal(calls[calls.length - 1].args.ws, 'default');
  assert.equal(Object.prototype.hasOwnProperty.call(calls[calls.length - 1].args, 'targetPath'), false);

  const beforeSub = calls.length;
  r = await registry.call('workspace_snapshot_restoreFile', { id: 'snap_1', path: '/proj/a.txt' }, sub);
  assert.equal(r.ok, false);
  assert.equal(r.error.reason, 'subagent_forbidden');
  r = await registry.call('workspace_snapshot_delete', { id: 'snap_1' }, sub);
  assert.equal(r.ok, false);
  assert.equal(r.error.reason, 'subagent_forbidden');
  r = await registry.call('workspace_snapshot_deleteMany', { ids: ['snap_1', 'snap_2'] }, sub);
  assert.equal(r.ok, false);
  assert.equal(r.error.reason, 'subagent_forbidden');
  assert.equal(calls.length, beforeSub, '子代理恢复/删除不进入 devtool');

  r = await registry.call('workspace_snapshot_restoreFile', { id: 'snap_1', path: '/x.txt' }, { spaceId: '_self', workspaceRoot: '/' });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'EROOT');

  // 删除按 id 全局：不传 ws，也不因当前是特殊空间/源 ws 不存在而阻断
  r = await registry.call('workspace_snapshot_delete', { id: 'snap_1' }, ctx);
  assert.equal(r.ok, true);
  assert.equal(calls[calls.length - 1].id, 'workspace.snapshot.delete');
  assert.equal(Object.prototype.hasOwnProperty.call(calls[calls.length - 1].args, 'ws'), false);
  r = await registry.call('workspace_snapshot_delete', { id: 'snap_1' }, { spaceId: '_self', workspaceRoot: '/' });
  assert.equal(r.ok, true);
  r = await registry.call('workspace_snapshot_delete', { id: 'snap_1' }, { spaceId: 'logs', workspaceRoot: '/' });
  assert.equal(r.ok, true);

  // 批量删除：全局按 id；不传 ws；ids 透传给 devtool（由 devtool 去重/一次审批）
  r = await registry.call('workspace_snapshot_deleteMany', { ids: ['snap_1', 'snap_2', 'snap_1'] }, ctx);
  assert.equal(r.ok, true);
  call = calls[calls.length - 1];
  assert.equal(call.id, 'workspace.snapshot.deleteMany');
  assert.equal(Object.prototype.hasOwnProperty.call(call.args, 'ws'), false, '全局批量删除不传 ws');
  assert.deepEqual(call.args.ids, ['snap_1', 'snap_2', 'snap_1']);
  r = await registry.call('workspace_snapshot_deleteMany', { ids: ['snap_1'] }, { spaceId: '_self', workspaceRoot: '/' });
  assert.equal(r.ok, true);

  const prior = calls.length;
  r = await registry.call('workspace_snapshot_deleteMany', { ids: ['snap_1'], ws: 'other' }, ctx);
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'EINVAL');
  assert.equal(calls.length, prior, '模型侧不允许用 ws 切换批量删除范围');
  r = await registry.call('workspace_snapshot_deleteMany', { ids: [] }, ctx);
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'EINVAL');
  assert.equal(calls.length, prior, '空 ids 在模型 schema 层直接拒绝');
});

test('prompt/工具描述: 全局配额、无每会话限制、特殊空间、单文件恢复/人工确认/子代理拒绝与路径语义', () => {
  const { AG } = loadAgent(['util.js', 'prompt.js']);
  const prompt = AG.buildSystemPrompt();
  for (const s of [
    '全局配额非每会话',
    '特殊空间禁建',
    '恢复/删除需人工确认',
    '快照批量删除',
    '一次确认',
    '子代理不可',
    'fileCount 只统计 type=file',
    'sourceVersion/snapshotVersion',
    'expectedVersion'
  ]) {
    assert.ok(prompt.includes(s), 'prompt 缺: ' + s);
  }
  const { AG: AG2 } = loadAgent(['util.js', 'tools/registry.js', 'tools/catalog.js']);
  const defs = {};
  for (const d of AG2.AGENT_EXTRA_TOOL_DEFS) defs[d.id] = d;
  for (const id of ['workspace.snapshot.create', 'workspace.snapshot.list', 'workspace.snapshot.read', 'workspace.snapshot.restoreFile', 'workspace.snapshot.delete', 'workspace.snapshot.deleteMany']) {
    assert.ok(defs[id], '缺工具定义 ' + id);
  }
  assert.ok(defs['workspace.delete'], '缺工具定义 workspace.delete');
  assert.match(defs['workspace.delete'].description, /不会自动创建快照/);
  assert.doesNotMatch(defs['workspace.delete'].description, /autoSnapshot|fail-closed/);
  assert.match(defs['workspace.snapshot.create'].description, /只传一个文件/);
  assert.match(defs['workspace.snapshot.create'].description, /全局快照备份区配额/);
  assert.match(defs['workspace.snapshot.create'].description, /_self\/logs\/agent-files/);
  assert.match(defs['workspace.snapshot.create'].description, /不自动创建快照/);
  assert.match(defs['workspace.snapshot.create'].description, /fileCount=仅文件数/);
  assert.match(defs['workspace.snapshot.list'].description, /全局/);
  assert.match(defs['workspace.snapshot.list'].description, /不要求来源工作区仍存在/);
  assert.match(defs['workspace.snapshot.list'].description, /dirCount/);
  assert.match(defs['workspace.snapshot.read'].description, /不要求来源工作区存在/);
  assert.match(defs['workspace.snapshot.read'].description, /目录条目仍保留/);
  assert.match(defs['workspace.snapshot.restoreFile'].description, /targetPath/);
  assert.match(defs['workspace.snapshot.restoreFile'].description, /已删除的工作区/);
  assert.match(defs['workspace.snapshot.restoreFile'].description, /当前根不是 \//);
  assert.match(defs['workspace.snapshot.restoreFile'].description, /不会自动跟随文件\/目录改名或移动/);
  assert.match(defs['workspace.snapshot.restoreFile'].description, /不递增/);
  assert.match(defs['workspace.snapshot.restoreFile'].description, /sourceVersion\/snapshotVersion/);
  assert.match(defs['workspace.snapshot.delete'].description, /全局/);
  assert.match(defs['workspace.snapshot.delete'].description, /不要求来源工作区存在/);
  assert.match(defs['workspace.snapshot.delete'].description, /auto 也强制用户人工确认/);
  assert.match(defs['workspace.snapshot.delete'].description, /子代理不能恢复\/删除/);
  assert.match(defs['workspace.snapshot.deleteMany'].description, /一次调用只触发一次用户人工确认/);
  assert.match(defs['workspace.snapshot.deleteMany'].description, /释放全局备份区配额/);
  assert.match(defs['workspace.snapshot.deleteMany'].description, /不可恢复/);
  assert.match(defs['workspace.snapshot.deleteMany'].description, /整批失败/);
  assert.match(defs['workspace.snapshot.deleteMany'].description, /全局/);
  assert.match(defs['workspace.snapshot.deleteMany'].description, /不要求来源工作区存在/);
  assert.match(defs['workspace.snapshot.deleteMany'].description, /子代理不能恢复\/删除/);
});
