import test from 'node:test';
import assert from 'node:assert/strict';
import { loadAgent } from './_load-agent.mjs';

const plain = (v) => JSON.parse(JSON.stringify(v));

function setup(overrides = {}) {
  const { AG } = loadAgent(['util.js', 'tools/registry.js', 'tools/catalog.js', 'tools/top-level.js']);
  const calls = [];
  const logEntries = [];
  const host = {
    activeWorkspaceId: () => 'default',
    callTool: async (id, args, ctx) => {
      calls.push({ id, args, ctx });
      if (overrides.callTool) return overrides.callTool(id, args, ctx);
      return { ok: true, echo: args };
    },
    log: (kind, entry) => { logEntries.push({ kind, entry }); }
  };
  const registry = AG.createToolRegistry({ host, defs: AG.AGENT_TOOL_DEFS, resolveWorkspaceId: () => 'default' });
  return { AG, registry, host, calls, logEntries };
}

test('catalog: 第一批 20 个工具、名称唯一、模型名合法无点号', () => {
  const { AG, registry } = setup();
  const ids = AG.AGENT_FIRST_BATCH_IDS;
  assert.equal(ids.length, 20);
  assert.equal(new Set(ids).size, 20);
  assert.ok(ids.includes('workspace.spaces'));
  assert.ok(ids.includes('ask_user'));
  const tools = registry.listModelTools();
  assert.equal(tools.length, 20);
  const names = tools.map((t) => t.function.name);
  assert.equal(new Set(names).size, 20);
  for (const n of names) assert.match(n, /^[A-Za-z][A-Za-z0-9_-]{0,63}$/);
  for (const t of tools) assert.equal(t.function.parameters.type, 'object');
  assert.equal(registry.resolve('workspace_read').id, 'workspace.read');
  assert.equal(registry.resolve('ask_user').id, 'ask_user');
  assert.equal(registry.resolve('create_goal').risk, 'write');
  assert.equal(registry.resolve('todo_write').risk, 'read');
  assert.ok(registry.toolsHash.includes(':'));
});

test('schema: 嵌套校验、额外字段拒绝、类型/范围', () => {
  const { AG } = setup();
  assert.equal(AG.validateJsonSchema({ type: 'object', properties: { a: { type: 'string' } }, required: ['a'] }, { a: 'x' }).length, 0);
  assert.ok(AG.validateJsonSchema({ type: 'object', properties: { a: { type: 'string' } }, required: ['a'] }, {}).length > 0);
  assert.ok(AG.validateJsonSchema({ type: 'object', properties: { a: { type: 'string' } }, additionalProperties: false }, { a: 'x', b: 1 }).length > 0);
  assert.ok(AG.validateJsonSchema({ type: 'array', items: { type: 'integer', minimum: 2 } }, [1, 3]).length > 0);
});


test('workspace_write: encoding=dataurl 透传到 host', async () => {
  const { registry, calls } = setup();
  const r = await registry.call('workspace_write', {
    path: '/x.png', content: 'data:image/png;base64,AA==', encoding: 'dataurl', mime: 'image/png'
  }, {});
  assert.equal(r.ok, true);
  const call = calls[calls.length - 1];
  assert.equal(call.id, 'workspace.write');
  assert.equal(call.args.encoding, 'dataurl');
  assert.equal(call.args.mime, 'image/png');
});
test('workspace.read: 默认工作区、行号投影、offset/limit、下一段提示', async () => {
  const { registry, calls } = setup({
    callTool: async (id, args) => ({
      path: args.path,
      version: 2,
      mime: 'text/javascript',
      size: 5,
      encoding: 'utf8',
      content: 'a\nb\nc\n'
    })
  });
  const res = await registry.call('workspace_read', { path: '/a.js', offset: 2, limit: 2 }, { sessionId: 's1' });
  assert.equal(res.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].id, 'workspace.read');
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0].args)), { ws: 'default', path: '/a.js' });
  const text = res.content[0].text;
  assert.match(text, /版本: 2/);
  assert.match(text, /2 \| b/);
  assert.match(text, /3 \| c/);
  assert.match(text, /offset=4/);
  assert.equal(res.data.startLine, 2);
  assert.equal(res.data.endLine, 3);
  assert.equal(res.data.nextOffset, 4);
  assert.equal(res.meta.toolId, 'workspace.read');
  assert.equal(res.meta.risk, 'read');
});

test('workspace.read: 图片/二进制只给元数据并引导 read_image', async () => {
  const { registry } = setup({
    callTool: async () => ({
      path: '/x.png', version: 1, mime: 'image/png', size: 100, encoding: 'dataurl',
      contentOmitted: true, contentLength: 100
    })
  });
  const res = await registry.call('workspace_read', { path: '/x.png' }, {});
  assert.equal(res.ok, true);
  assert.match(res.content[0].text, /read_image/);
  assert.equal(res.data.content, undefined);
});

test('workspace.read schema: includeData 是可选布尔（默认 false），描述说明上下文成本', () => {
  const { AG, registry } = setup();
  const tool = registry.listModelTools().find((t) => t.function.name === 'workspace_read');
  assert.ok(tool);
  const props = tool.function.parameters.properties;
  assert.equal(props.includeData.type, 'boolean');
  assert.equal(props.includeData.default, false);
  assert.match(props.includeData.description, /上下文/);
  assert.match(props.includeData.description, /read_image/);
  assert.match(tool.function.description, /includeData/);
  assert.equal(AG.validateJsonSchema(tool.function.parameters, { path: '/x.png' }).length, 0);
  assert.equal(AG.validateJsonSchema(tool.function.parameters, { path: '/x.png', includeData: true }).length, 0);
  assert.ok(AG.validateJsonSchema(tool.function.parameters, { path: '/x.png', includeData: 'yes' }).length > 0);
});

test('workspace.read: 默认不带 dataurl 正文（即使宿主直接返回 content），includeData 才显式返回', async () => {
  const dataUrl = 'data:image/png;base64,AAAA';
  const { registry, calls } = setup({
    callTool: async (id, args) => ({
      path: args.path, version: 1, mime: 'image/png', size: dataUrl.length, encoding: 'dataurl', content: dataUrl
    })
  });

  let res = await registry.call('workspace_read', { path: '/x.png' }, {});
  assert.equal(res.ok, true);
  assert.deepEqual(plain(calls[0].args), { ws: 'default', path: '/x.png' });
  assert.equal(res.data.content, undefined);
  assert.equal(res.data.contentOmitted, true);
  assert.equal(res.data.contentLength, dataUrl.length);
  assert.equal(res.content[0].text.includes('AAAA'), false);
  assert.match(res.content[0].text, /read_image/);

  res = await registry.call('workspace_read', { path: '/x.png', includeData: true }, {});
  assert.equal(res.ok, true);
  assert.equal(calls[1].id, 'workspace.read');
  assert.equal(calls[1].args.includeData, true);
  assert.equal(res.data.content, dataUrl);
  assert.equal(res.data.contentLength, dataUrl.length);
  assert.match(res.content[0].text, /includeData=true/);
  assert.ok(res.content[0].text.includes(dataUrl));
});

test('workspace.read: includeData 超过单次字符上限报 ELIMIT，不返回正文', async () => {
  const huge = 'data:image/png;base64,' + 'A'.repeat(1000000);
  const { registry, calls } = setup({
    callTool: async (id, args) => ({
      path: args.path, version: 1, mime: 'image/png', size: huge.length, encoding: 'dataurl', content: huge
    })
  });
  const res = await registry.call('workspace_read', { path: '/big.png', includeData: true }, {});
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'ELIMIT');
  assert.match(res.error.message, /1000000|上限/);
  assert.match(res.content[0].text, /ELIMIT/);
  assert.equal(res.data, null);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].args.includeData, true);
  assert.equal(res.content[0].text.includes('AAAA'), false);
});

test('workspace.read: 文本文件行为/行号分段不变（includeData 不影响文本）', async () => {
  const { registry, calls } = setup({
    callTool: async (id, args) => ({
      path: args.path, version: 3, mime: 'text/plain', size: 4, encoding: 'utf8', content: 'a\nb\n'
    })
  });
  const res = await registry.call('workspace_read', { path: '/a.txt', includeData: true }, {});
  assert.equal(res.ok, true);
  assert.equal(calls[0].args.includeData, true);
  assert.equal(res.data.content, 'a\nb\n');
  assert.equal(res.data.totalLines, 3);
  assert.match(res.content[0].text, /1 \| a/);
});

test('工作区边界: 非当前工作区拒绝；agent-files 只读；只读工具允许', async () => {
  const { registry, calls } = setup();
  let res = await registry.call('workspace_stat', { ws: 'other', path: '/x' }, {});
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'EROOT');
  assert.equal(calls.length, 0);

  res = await registry.call('workspace_stat', { ws: 'agent-files', path: '/uploads/x' }, {});
  assert.equal(res.ok, true);
  assert.equal(calls.length, 1);

  res = await registry.call('workspace_write', { ws: 'agent-files', path: '/x', content: 'x' }, {});
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'EROOT');
  assert.equal(calls.length, 1);

  res = await registry.call('workspace_write', { path: '/x', content: 'x', overwrite: true }, {});
  assert.equal(res.ok, true);
  const wa = calls[calls.length - 1];
  assert.equal(wa.id, 'workspace.write');
  assert.equal(wa.args.ws, 'default');
});

test('错误路径: 未知工具/参数不合法/审批拒绝都返回规范错误结果', async () => {
  const { registry } = setup();
  let res = await registry.call('no_such_tool', {}, {});
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'ENOENT');

  res = await registry.call('workspace_read', {}, {});
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'EINVAL');
  assert.match(res.content[0].text, /缺少必填字段 path/);

  const { registry: r2 } = setup({
    callTool: async () => {
      const e = new Error('工具调用被拒绝');
      e.name = 'AgentError'; e.isAgentError = true; e.code = 'EAPPROVAL';
      e.reason = '用户拒绝'; e.approval = 'rejected'; e.policy = 'confirm';
      throw e;
    }
  });
  res = await r2.call('workspace_write', { path: '/x', content: 'x', overwrite: true }, {});
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'EAPPROVAL');
  assert.equal(res.error.reason, '用户拒绝');
  assert.equal(res.error.approval, 'rejected');
  assert.equal(res.error.policy, 'confirm');
  assert.match(res.content[0].text, /用户拒绝/);
});

test('结果预算: 超长内容头尾截断并标记；hash 稳定', () => {
  const { AG } = setup();
  const big = 'x'.repeat(1000);
  const r = AG.applyModelBudget([{ type: 'text', text: big }], 200);
  assert.equal(r.info.truncated, true);
  assert.ok(r.blocks[0].text.length < 400);
  assert.match(r.blocks[0].text, /内容已截断/);
  assert.ok(r.blocks.length > 1);

  const a = setup();
  const b = setup();
  assert.equal(a.registry.toolsHash, b.registry.toolsHash);
  assert.deepEqual(a.registry.listModelTools(), b.registry.listModelTools());
});

test('Model 工具 schema 中 ask_user 结构与 devtool 输入相容', async () => {
  const { registry, calls } = setup();
  const res = await registry.call('ask_user', {
    title: '确认',
    questions: [{ question: '继续吗？', options: [{ label: '继续' }, { label: '停止' }] }]
  }, { depth: 0 });
  assert.equal(res.ok, true);
  assert.equal(calls[0].id, 'ask_user');
  assert.equal(calls[0].args.questions[0].question, '继续吗？');
});

test('并发：preview.run/preview.console.read/test.run 共用 headless 锁，不交错', async () => {
  let running = 0;
  let max = 0;
  const seen = [];
  const { registry } = setup({
    callTool: async (id) => {
      seen.push(id);
      running++;
      max = Math.max(max, running);
      await new Promise((r) => setTimeout(r, 25));
      running--;
      return { ok: true, id };
    }
  });
  await Promise.all([
    registry.call('preview_run', { path: '/index.html' }, { sessionId: 's1' }),
    registry.call('preview_console_read', {}, { sessionId: 's1' }),
    registry.call('test_run', {}, { sessionId: 's3' })
  ]);
  assert.equal(max, 1);
  assert.equal(seen.length, 3);
  assert.ok(seen.includes('preview.run'));
  assert.ok(seen.includes('preview.console.read'));
  assert.ok(seen.includes('test.run'));
});

test('headless 预览归属：其他会话不能读取别人的控制台；重新 preview 后切换归属', async () => {
  const { registry } = setup();
  let r = await registry.call('preview_run', { path: '/index.html' }, { sessionId: 's1' });
  assert.equal(r.ok, true);
  r = await registry.call('preview_console_read', {}, { sessionId: 's2' });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'EINVAL');
  assert.match(r.content[0].text, /另一个会话/);
  r = await registry.call('preview_console_read', {}, { sessionId: 's1' });
  assert.equal(r.ok, true);
  await registry.call('preview_run', { path: '/index.html' }, { sessionId: 's2' });
  r = await registry.call('preview_console_read', {}, { sessionId: 's2' });
  assert.equal(r.ok, true);
  r = await registry.call('preview_console_read', {}, { sessionId: 's1' });
  assert.equal(r.ok, false);
});

test('v2.0 增量工具：delete/move/data.diagnostics 不影响第一批 20 个；可按需加入顶层执行', async () => {
  const { AG, registry, calls } = setup();
  assert.equal(AG.AGENT_FIRST_BATCH_IDS.length, 20);
  assert.equal(AG.AGENT_EXTRA_TOOL_DEFS.length, 24);
  assert.deepEqual(Array.from(AG.AGENT_EXTRA_TOOL_DEFS.map((d) => d.id)),
    ['workspace.delete', 'workspace.move', 'workspace.snapshot.create', 'workspace.snapshot.list',
      'workspace.snapshot.read', 'workspace.snapshot.restoreFile', 'workspace.snapshot.delete',
      'workspace.snapshot.deleteMany', 'data.diagnostics', 'job.list', 'job.output', 'job.kill',
      'subagent.spawn', 'subagent.fork', 'send_message', 'subagent.list', 'subagent.wait', 'subagent.stop',
      'team.task.create', 'team.task.list', 'team.task.get', 'team.task.update', 'preview.show', 'screenshot.html']);

  const extra = AG.createToolRegistry({
    host: { activeWorkspaceId: () => 'default', callTool: async (id, args) => { calls.push({ id, args }); return { ok: true }; } },
    defs: AG.AGENT_TOOL_DEFS.concat(AG.AGENT_EXTRA_TOOL_DEFS)
  });
  assert.equal(extra.listModelTools().length, 44);
  assert.ok(extra.resolve('workspace_delete'));
  assert.equal(extra.resolve('workspace_snapshot_deleteMany').risk, 'danger');
  assert.equal(extra.resolve('workspace.delete').risk, 'danger');
  assert.equal(extra.resolve('workspace.move').risk, 'write');
  assert.equal(extra.resolve('data.diagnostics').risk, 'read');
  assert.equal(extra.resolve('job_list').risk, 'read');
  assert.equal(extra.resolve('job_output').risk, 'read');
  assert.equal(extra.resolve('job_kill').risk, 'write');
  assert.equal(extra.resolve('subagent_spawn').risk, 'write');
  assert.equal(extra.resolve('subagent_fork').risk, 'write');
  assert.equal(extra.resolve('send_message').risk, 'read');
  assert.equal(extra.resolve('subagent_list').risk, 'read');
  assert.equal(extra.resolve('subagent_wait').risk, 'read');
  assert.equal(extra.resolve('subagent_stop').risk, 'write');
  assert.equal(extra.resolve('team_task_create').risk, 'write');
  assert.equal(extra.resolve('team_task_list').risk, 'read');
  assert.equal(extra.resolve('team_task_get').risk, 'read');
  assert.equal(extra.resolve('team_task_update').risk, 'write');
  assert.equal(extra.resolve('runtime.topEval'), null);

  // 顶层执行是动态的：只有显式 add 后才出现在模型工具列表；remove 后消失。
  const before = extra.toolsHash;
  extra.add(AG.createTopLevelCatalogDef());
  assert.equal(extra.listModelTools().length, 45);
  assert.ok(extra.resolve('runtime.topEval'));
  assert.equal(extra.resolve('runtime.topEval').risk, 'advanced');
  assert.notEqual(extra.toolsHash, before);
  // 顶层执行实际运行由 top-level 测试/浏览器验证；这里只验证动态注册。
  assert.equal(extra.remove('runtime.topEval'), true);
  assert.equal(extra.listModelTools().length, 44);
  assert.equal(extra.resolve('runtime.topEval'), null);
});

test('v2.0 增量工具：delete 递归参数/只读边界与 diagnostics 参数校验', async () => {
  const { AG, calls } = setup();
  const registry = AG.createToolRegistry({
    host: { activeWorkspaceId: () => 'default', callTool: async (id, args) => { calls.push({ id, args }); return { ok: true }; } },
    defs: AG.AGENT_TOOL_DEFS.concat(AG.AGENT_EXTRA_TOOL_DEFS)
  });
  let r = await registry.call('workspace_delete', { path: '/x', recursive: true }, {});
  assert.equal(r.ok, true);
  assert.equal(calls[calls.length - 1].id, 'workspace.delete');
  assert.equal(calls[calls.length - 1].args.recursive, true);

  r = await registry.call('workspace_delete', { ws: 'agent-files', path: '/x' }, {});
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'EROOT');

  r = await registry.call('workspace_move', { from: '/a', to: '/b' }, {});
  assert.equal(r.ok, true);
  assert.equal(r.error, undefined);
  assert.equal(calls[calls.length - 1].id, 'workspace.move');

  r = await registry.call('workspace_move', { from: '/a', to: '/b', extra: 1 }, {});
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'EINVAL');

  r = await registry.call('data_diagnostics', {}, {});
  assert.equal(r.ok, true);
  assert.equal(calls[calls.length - 1].id, 'data.diagnostics');
  r = await registry.call('data_diagnostics', { x: 1 }, {});
  assert.equal(r.ok, false);
});

test('background: run_in_background 立即返回 jobId，不执行前景工具，也不把该参数传给后台 args', async () => {
  const { AG } = loadAgent(['util.js', 'tools/registry.js', 'tools/catalog.js']);
  const calls = [];
  const started = [];
  const host = {
    activeWorkspaceId: () => 'default',
    callTool: async (id, args) => {
      calls.push({ id, args });
      return { ok: true, echo: args };
    },
    log: () => {}
  };
  const registry = AG.createToolRegistry({
    host,
    defs: AG.AGENT_TOOL_DEFS,
    resolveWorkspaceId: () => 'default',
    startBackgroundJob: async (spec) => {
      started.push(spec);
      return { ok: true, jobId: 'job_bg_1', state: 'queued', kind: spec.kind, timeoutMs: 1000 };
    }
  });
  const bg = await registry.call('test_run', { path: '/x.test.js', run_in_background: true }, {
    sessionId: 's1', agentId: 'root'
  });
  assert.equal(bg.ok, true);
  assert.equal(bg.data.jobId, 'job_bg_1');
  assert.equal(bg.meta.background, true);
  assert.equal(calls.length, 0, '启动后台 job 时不应执行前景工具');
  assert.equal(started.length, 1);
  assert.equal(started[0].args.path, '/x.test.js');
  assert.equal(Object.prototype.hasOwnProperty.call(started[0].args, 'run_in_background'), false);

  const fg = await registry.call('test_run', { path: '/x.test.js', run_in_background: false }, {});
  assert.equal(fg.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(Object.prototype.hasOwnProperty.call(calls[0].args, 'run_in_background'), false);
});

test('workspace 写锁：同一工作区并发写入按队列串行（同 run 内也不交错）', async () => {
  const { AG } = loadAgent(['util.js', 'tools/registry.js', 'tools/catalog.js']);
  let active = 0;
  let maxActive = 0;
  let writes = 0;
  const host = {
    activeWorkspaceId: () => 'default',
    callTool: async (id) => {
      if (id === 'workspace.write') {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 20));
        writes++;
        active--;
      }
      return { ok: true };
    },
    log: () => {}
  };
  const registry = AG.createToolRegistry({
    host,
    defs: AG.AGENT_TOOL_DEFS,
    resolveWorkspaceId: () => 'default'
  });
  const [a, b] = await Promise.all([
    registry.call('workspace_write', { path: '/a.txt', content: 'a', overwrite: true }, {}),
    registry.call('workspace_write', { path: '/b.txt', content: 'b', overwrite: true }, {})
  ]);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(writes, 2);
  assert.equal(maxActive, 1, '同一工作区写入不能同时执行');
});

test('子代理限制：ask_user / subagent_spawn / subagent_fork 在子代理上下文被拒绝；runtime.topEval 走白名单门', async () => {
  const { AG, host, calls } = setup();
  const registry = AG.createToolRegistry({
    host,
    defs: AG.AGENT_TOOL_DEFS.concat(AG.AGENT_EXTRA_TOOL_DEFS).concat([AG.createTopLevelCatalogDef()]),
    resolveWorkspaceId: () => 'default'
  });
  const ctx = { sessionId: 's1', agentId: 'sub_1', depth: 1, origin: 'subagent', actor: 'agent' };
  for (const [name, args] of [
    ['ask_user', { questions: [{ question: 'x' }] }],
    ['subagent_spawn', { brief: 'x' }],
    ['subagent_fork', { brief: 'x' }],
  ]) {
    const r = await registry.call(name, args, ctx);
    assert.equal(r.ok, false, name + ' should be forbidden for subagent');
    assert.equal(r.error.code, 'EINVAL');
    assert.equal(r.error.reason, 'subagent_forbidden');
  }
  // runtime.topEval 不再按子代理身份固定拒绝：默认无当前 run 白名单时 EAPPROVAL；
  // 队长开启开发者模式且允许继承（loop 生成 ctx.topEvalAllowed=true）时可执行。
  const denied = await registry.call('runtime_topEval', { code: '1' }, ctx);
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, 'EAPPROVAL');
  assert.equal(denied.error.reason, 'developer_mode_required');
  assert.equal(calls.length, 0);
  const allowed = await registry.call('runtime_topEval', { code: '1' }, { ...ctx, topEvalAllowed: true });
  assert.equal(allowed.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].id, 'runtime.topEval');
});

test('A2.5 concurrencySafe：只读白名单进入 registry 标记；写/预览/消息/等待类不并发', () => {
  const { AG } = setup();
  const ids = Array.from(AG.AGENT_CONCURRENCY_SAFE_IDS);
  for (const id of ['workspace.spaces', 'workspace.list', 'workspace.stat', 'workspace.read',
    'workspace.search', 'workspace.glob', 'preview.console.read', 'read_image',
    'web_search', 'web_fetch', 'get_goal', 'data.diagnostics', 'job.list']) {
    assert.ok(ids.includes(id), id + ' should be concurrencySafe');
  }
  for (const id of ['workspace.write', 'workspace.applyEdits', 'preview.run', 'test.run',
    'todo_write', 'ask_user', 'job.output', 'send_message', 'subagent.spawn']) {
    assert.equal(ids.includes(id), false, id + ' must stay serial');
  }
  const registry = AG.createToolRegistry({
    host: setup().host,
    defs: AG.AGENT_TOOL_DEFS.concat(AG.AGENT_EXTRA_TOOL_DEFS),
    resolveWorkspaceId: () => 'default'
  });
  assert.equal(registry.resolve('workspace_read').concurrencySafe, true);
  assert.equal(registry.resolve('workspace_write').concurrencySafe, false);
  assert.equal(registry.resolve('test_run').concurrencySafe, false);
  assert.equal(registry.resolve('send_message').concurrencySafe, false);
});

test('运行日志：根 Agent/子代理/顶层执行区分 kind；记录 actor/depth/tool/结果或错误', async () => {
  const { AG, registry, logEntries } = setup();
  await registry.call('workspace_read', { path: '/a.js' }, { actor: 'agent', origin: 'agent', depth: 0, agentId: 'root', sessionId: 's1' });
  assert.equal(logEntries.length, 1);
  assert.equal(logEntries[0].kind, 'agent');
  assert.equal(logEntries[0].entry.actor, 'agent');
  assert.equal(logEntries[0].entry.origin, 'agent');
  assert.equal(logEntries[0].entry.depth, 0);
  assert.equal(logEntries[0].entry.agentId, 'root');
  assert.equal(logEntries[0].entry.sessionId, 's1');
  assert.equal(logEntries[0].entry.tool, 'workspace.read');
  assert.equal(logEntries[0].entry.ok, true);
  assert.match(logEntries[0].entry.argsSummary, /a\.js/);
  assert.ok(logEntries[0].entry.resultSummary);

  await registry.call('workspace_read', { path: '/b.js' }, { actor: 'agent', origin: 'subagent', depth: 1, agentId: 'child-1', sessionId: 's1' });
  assert.equal(logEntries[1].kind, 'subagent');
  assert.equal(logEntries[1].entry.origin, 'subagent');
  assert.equal(logEntries[1].entry.depth, 1);
  assert.equal(logEntries[1].entry.agentId, 'child-1');

  registry.add(AG.createTopLevelCatalogDef());
  await registry.call('runtime.topEval', { code: 'document.title = "x"; 1+1', label: '顶层测试' }, { actor: 'agent', origin: 'agent', depth: 0, agentId: 'root', sessionId: 's1', topEvalAllowed: true });
  var top = logEntries[2];
  assert.equal(top.kind, 'top');
  assert.equal(top.entry.level, 'top');
  assert.equal(top.entry.tool, 'runtime.topEval');
  assert.equal(top.entry.label, '顶层测试');
  assert.match(top.entry.code, /document\.title/);
  assert.equal(top.entry.origin, 'agent');

  // 审批/执行错误也要进日志（但不应导致工具调用流程改变）。
  const fail = setup({ callTool: async () => { const e = new Error('denied'); e.code = 'EAPPROVAL'; e.approval = 'policy:readonly'; e.policy = 'readonly'; throw e; } });
  const r = await fail.registry.call('workspace_read', { path: '/x' }, { actor: 'agent', origin: 'agent', depth: 0, agentId: 'root', sessionId: 's2' });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'EAPPROVAL');
  assert.equal(fail.logEntries.length, 1);
  assert.equal(fail.logEntries[0].kind, 'agent');
  assert.equal(fail.logEntries[0].entry.ok, false);
  assert.equal(fail.logEntries[0].entry.errorCode, 'EAPPROVAL');
  assert.equal(fail.logEntries[0].entry.approval, 'policy:readonly');
  assert.equal(fail.logEntries[0].entry.policy, 'readonly');
});

test('运行日志：host 没有 log 时静默跳过，不影响工具结果', async () => {
  const { AG } = loadAgent(['util.js', 'tools/registry.js', 'tools/catalog.js']);
  const calls = [];
  const host = { activeWorkspaceId: () => 'default', callTool: async (id) => { calls.push(id); return { ok: true }; } };
  const registry = AG.createToolRegistry({ host, defs: AG.AGENT_TOOL_DEFS });
  const r = await registry.call('workspace_read', { path: '/a' }, {});
  assert.equal(r.ok, true);
  assert.equal(calls.length, 1);
});

test('运行日志：执行前失败也记录（未知工具/参数校验/子代理禁用/不支持后台）', async () => {
  const { registry, logEntries, calls } = setup();
  const ctx = { actor: 'agent', origin: 'agent', depth: 0, sessionId: 's1', runId: 'run_1', callId: 'call_1' };

  let r = await registry.call('no_such_tool', {}, ctx);
  assert.equal(r.ok, false);
  assert.equal(logEntries.at(-1).entry.tool, 'no_such_tool');
  assert.equal(logEntries.at(-1).entry.runId, 'run_1');
  assert.equal(logEntries.at(-1).entry.callId, 'call_1');
  assert.equal(logEntries.at(-1).entry.errorCode, 'ENOENT');

  r = await registry.call('workspace_read', 'not-an-object', ctx);
  assert.equal(r.ok, false);
  assert.equal(logEntries.at(-1).entry.tool, 'workspace.read');
  assert.equal(logEntries.at(-1).entry.errorCode, 'EINVAL');

  r = await registry.call('workspace_read', {}, ctx);
  assert.equal(r.ok, false);
  assert.equal(logEntries.at(-1).entry.tool, 'workspace.read');
  assert.equal(logEntries.at(-1).entry.errorCode, 'EINVAL');

  r = await registry.call('ask_user', { questions: [{ question: 'x' }] }, { ...ctx, depth: 1, origin: 'subagent' });
  assert.equal(r.ok, false);
  assert.equal(logEntries.at(-1).kind, 'subagent');
  assert.equal(logEntries.at(-1).entry.tool, 'ask_user');
  assert.equal(logEntries.at(-1).entry.errorCode, 'EINVAL');

  r = await registry.call('workspace_read', { path: '/a', run_in_background: true }, ctx);
  assert.equal(r.ok, false);
  assert.equal(logEntries.at(-1).entry.tool, 'workspace.read');
  assert.equal(logEntries.at(-1).entry.errorCode, 'EINVAL');
  assert.equal(calls.length, 0);
});

test('运行日志：后台启动调用记录 background/jobId，后台执行由 registry 另记', async () => {
  const { AG } = loadAgent(['util.js', 'tools/registry.js', 'tools/catalog.js']);
  const logEntries = [];
  const calls = [];
  const registry = AG.createToolRegistry({
    host: {
      activeWorkspaceId: () => 'default',
      callTool: async (id, args) => { calls.push({ id, args }); return { ok: true }; },
      log: (kind, entry) => { logEntries.push({ kind, entry }); }
    },
    defs: AG.AGENT_TOOL_DEFS,
    resolveWorkspaceId: () => 'default',
    startBackgroundJob: async (spec) => ({ ok: true, jobId: 'job_bg_log', state: 'queued', kind: spec.kind })
  });
  const r = await registry.call('test_run', { path: '/x.test.js', run_in_background: true }, {
    sessionId: 's1', agentId: 'root', runId: 'run_bg', callId: 'call_bg'
  });
  assert.equal(r.ok, true);
  assert.equal(calls.length, 0);
  assert.equal(logEntries.length, 1);
  assert.equal(logEntries[0].entry.tool, 'test.run');
  assert.equal(logEntries[0].entry.background, true);
  assert.equal(logEntries[0].entry.jobId, 'job_bg_log');
  assert.equal(logEntries[0].entry.runId, 'run_bg');
  assert.equal(logEntries[0].entry.callId, 'call_bg');
  assert.equal(logEntries[0].entry.ok, true);
});

test('运行日志：prepare 抛错与调用前已取消也记录，且不影响结果结构', async () => {
  const { registry, logEntries, calls } = setup();
  registry.add({
    id: 'custom.prepare',
    title: '准备失败',
    risk: 'read',
    inputSchema: { type: 'object', properties: {}, additionalProperties: true },
    prepare: function () { throw new Error('prepare boom'); }
  });
  let r = await registry.call('custom.prepare', { x: 1 }, { sessionId: 's1', runId: 'run_p', callId: 'call_p' });
  assert.equal(r.ok, false);
  assert.equal(calls.length, 0);
  assert.equal(logEntries.at(-1).entry.tool, 'custom.prepare');
  assert.equal(logEntries.at(-1).entry.errorCode, 'EIO');
  assert.equal(logEntries.at(-1).entry.callId, 'call_p');

  const ac = new AbortController();
  ac.abort();
  r = await registry.call('workspace_read', { path: '/a' }, {
    sessionId: 's1', runId: 'run_c', callId: 'call_c', signal: ac.signal
  });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'EABORT');
  assert.equal(calls.length, 0);
  assert.equal(logEntries.at(-1).entry.tool, 'workspace.read');
  assert.equal(logEntries.at(-1).entry.errorCode, 'EABORT');
  assert.equal(logEntries.at(-1).entry.callId, 'call_c');
});

test('test_run scripts 仅支持 classic .js，且路径受当前工作区约束', async () => {
  const { AG, registry } = setup();
  let r = await registry.call('test_run', { path: '/x.test.js', scripts: ['/lib.mjs'] }, { sessionId: 's1' });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'EINVAL');
  r = await registry.call('test_run', { path: '/x.test.js', scripts: ['/../lib.js'] }, { sessionId: 's1' });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'EROOT');
});
