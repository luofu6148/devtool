import test from 'node:test';
import assert from 'node:assert/strict';
import { loadAgent } from './_load-agent.mjs';

const FILES = [
  'util.js',
  'session-store.js',
  'providers/openai.js',
  'tools/registry.js',
  'tools/catalog.js',
  'loop.js'
];

function setup(options = {}) {
  const { AG } = loadAgent(FILES);
  const events = [];
  const requests = [];
  const calls = [];
  const logEntries = [];
  const host = {
    activeWorkspaceId: () => 'default',
    callTool: async (id, args, ctx) => {
      calls.push({ id, args, ctx });
      if (options.callTool) return options.callTool(id, args, ctx);
      return { ok: true, path: args.path || '/x', version: 1, content: 'file-content', encoding: 'utf8', mime: 'text/plain', size: 12 };
    },
    log: (kind, entry) => { logEntries.push({ kind, entry }); }
  };
  const tools = AG.createToolRegistry({ host, defs: AG.AGENT_TOOL_DEFS, resolveWorkspaceId: () => 'default' });
  const script = Array.isArray(options.script) ? options.script.slice() : [];
  const provider = {
    kind: 'fake',
    async streamChat(request, callOptions) {
      requests.push(request);
      if (options.streamChat) return options.streamChat(request, callOptions);
      const item = script.shift();
      if (!item) throw new Error('fake provider script exhausted');
      if (typeof item === 'function') return item(request, callOptions);
      if (item && item.throw) throw item.throw;
      const content = item.content || '';
      if (content && callOptions && typeof callOptions.onEvent === 'function') {
        callOptions.onEvent({ type: 'text-delta', text: content });
      }
      return {
        ok: true,
        id: 'resp' + requests.length,
        model: request.model || 'test-model',
        content,
        reasoning: item.reasoning || '',
        toolCalls: item.toolCalls || [],
        finishReason: item.finishReason === undefined ? 'stop' : item.finishReason,
        usage: item.usage || { promptTokens: 10, completionTokens: 5, totalTokens: 15, cachedPromptTokens: null, reasoningTokens: null },
        rawUsage: null,
        responseHeaders: {}
      };
    }
  };
  return { AG, host, tools, provider, events, requests, calls, logEntries };
}

async function makeSession(env) {
  const store = env.AG.createSessionStore({ backend: 'memory' });
  await store.open();
  const session = await store.createSession({ title: '新会话' });
  return { store, session };
}

function noWaitOptions() {
  return {
    options: {
      emptyRetryDelayMs: 0,
      resourceRetryBaseMs: 0,
      maxRetryDelayMs: 1,
      maxEmptyRetries: 2,
      maxResourceRetries: 2,
      maxContinuations: 2
    }
  };
}

async function run(env, store, session, extra = {}) {
  const ac = new AbortController();
  const result = await env.AG.runAgentTurn({
    store,
    provider: env.provider,
    tools: env.tools,
    sessionId: session.id,
    runId: 'run_test_1',
    agentId: 'agent_test',
    userContent: '你好',
    systemPrompt: 'SYS_PROMPT',
    model: 'test-model',
    maxTokens: 100,
    signal: ac.signal,
    emit: (name, payload) => env.events.push({ name, payload }),
    ...extra,
    ...noWaitOptions()
  });
  return { result, signal: ac.signal };
}

test('loop: 普通文本回复，写入 user/assistant/run 事件并闭合', async () => {
  const env = setup({ script: [{ content: '你好，我在。' }] });
  const { store, session } = await makeSession(env);
  const { result } = await run(env, store, session);
  assert.equal(result.status, 'done');
  assert.equal(result.finalText, '你好，我在。');
  assert.equal(env.requests.length, 1);
  assert.equal(env.requests[0].messages[0].role, 'system');
  assert.equal(env.requests[0].messages[0].content, 'SYS_PROMPT');
  assert.equal(env.requests[0].messages[1].role, 'user');
  assert.equal(env.requests[0].tools.length, 20);
  assert.equal(env.requests[0].maxTokens, 100);
  const proj = await store.getProjection(session.id);
  assert.equal(proj.messages.length, 2);
  assert.equal(proj.messages[1].role, 'assistant');
  assert.equal(proj.messages[1].content, '你好，我在。');
  assert.equal(proj.runs.length, 1);
  assert.equal(proj.runs[0].status, 'done');
  assert.equal(proj.session.status, 'idle');
  assert.ok(env.events.some((e) => e.name === 'run:start'));
  assert.ok(env.events.some((e) => e.name === 'run:finish' && e.payload.status === 'done'));
  assert.ok(env.events.some((e) => e.name === 'run:delta' && e.payload.channel === 'text'));
});

test('loop: 子代理模型工具列表隐藏 ask_user；system/tools 前缀仍按子代理上下文稳定构造', async () => {
  const env = setup({ script: [{ content: '子代理完成' }] });
  const { store, session } = await makeSession(env);
  const { result } = await run(env, store, session, {
    agentId: 'sub_1',
    depth: 1,
    subagent: true,
    userContent: '执行子任务'
  });
  assert.equal(result.status, 'done');
  const names = env.requests[0].tools.map((t) => t.function.name);
  assert.equal(names.includes('ask_user'), false);
  assert.equal(names.length, env.AG.AGENT_TOOL_DEFS.length - 1);
});

test('loop: workspace_select 已下线，旧授权参数不会让工具出现', async () => {
  const env = setup({ script: [{ content: 'ok' }] });
  const { store, session } = await makeSession(env);
  const { result } = await run(env, store, session, { workspaceSwitchAllowed: true });
  assert.equal(result.status, 'done');
  const names = env.requests[0].tools.map((t) => t.function.name);
  assert.equal(names.includes('workspace_select'), false);
});

test('loop: 工具调用经 Tools.call 执行，结果回注，下一轮模型看到 tool 消息', async () => {
  const env = setup({
    script: [
      {
        content: '',
        finishReason: 'tool_calls',
        toolCalls: [{ id: 'call_1', name: 'workspace_read', arguments: JSON.stringify({ path: '/a.txt' }) }]
      },
      { content: '读到了 file-content' }
    ]
  });
  const { store, session } = await makeSession(env);
  const { result } = await run(env, store, session);
  assert.equal(result.status, 'done');
  assert.equal(env.calls.length, 1);
  assert.equal(env.calls[0].id, 'workspace.read');
  assert.equal(env.calls[0].args.ws, 'default');
  assert.equal(env.calls[0].args.path, '/a.txt');
  assert.equal(env.calls[0].ctx.sessionId, session.id);
  assert.equal(env.calls[0].ctx.depth, 0);
  assert.equal(env.calls[0].ctx.origin, 'agent');
  assert.equal(env.calls[0].ctx.callId, 'call_1');
  assert.ok(env.calls[0].ctx.requestId);
  assert.equal(env.logEntries.length, 1);
  assert.equal(env.logEntries[0].entry.callId, 'call_1');
  assert.equal(env.logEntries[0].entry.requestId, env.calls[0].ctx.requestId);
  assert.equal(env.requests.length, 2);
  const second = env.requests[1].messages;
  const assistant = second.find((m) => m.role === 'assistant');
  assert.equal(assistant.tool_calls[0].id, 'call_1');
  assert.equal(assistant.tool_calls[0].function.name, 'workspace_read');
  const tool = second.find((m) => m.role === 'tool');
  assert.equal(tool.tool_call_id, 'call_1');
  assert.ok(tool.content.includes('文件: /a.txt'));
  const proj = await store.getProjection(session.id);
  assert.equal(proj.messages.length, 4);
  assert.equal(proj.messages[1].role, 'assistant');
  assert.equal(proj.messages[1].toolCalls[0].callId, 'call_1');
  assert.equal(proj.messages[2].role, 'tool');
  assert.equal(proj.messages[2].toolCallId, 'call_1');
  assert.equal(proj.messages[2].data.meta.toolId, 'workspace.read');
  assert.equal(proj.messages[2].ok, true);
  assert.equal(proj.messages[3].role, 'assistant');
  assert.ok(env.events.some((e) => e.name === 'run:tool-start'));
  assert.ok(env.events.some((e) => e.name === 'run:tool-end'));
});

test('loop: 会话工作区绑定传入工具上下文，工具按绑定根校验路径', async () => {
  const env = setup({
    script: [
      {
        content: '',
        finishReason: 'tool_calls',
        toolCalls: [{ id: 'call_bound', name: 'workspace_read', arguments: '{"path":"/proj/a.txt"}' }]
      },
      { content: 'ok' }
    ]
  });
  const { store, session } = await makeSession(env);
  const { result } = await run(env, store, session, {
    workspaceBinding: { spaceId: 'default', rootPath: '/proj' }
  });
  assert.equal(result.status, 'done');
  assert.equal(env.calls[0].ctx.spaceId, 'default');
  assert.equal(env.calls[0].ctx.workspaceRoot, '/proj');
  assert.equal(env.calls[0].args.path, '/proj/a.txt');
});

test('loop: 每次模型请求前调用 ensureInstructions（工具后的下一次请求也会刷新）', async () => {
  const env = setup({
    script: [
      {
        content: '',
        finishReason: 'tool_calls',
        toolCalls: [{ id: 'call_refresh', name: 'workspace_read', arguments: '{"path":"/proj/a.txt"}' }]
      },
      { content: 'ok' }
    ]
  });
  const { store, session } = await makeSession(env);
  let ensureCalls = 0;
  const { result } = await run(env, store, session, {
    workspaceBinding: { spaceId: 'default', rootPath: '/proj' },
    ensureInstructions: async () => { ensureCalls++; }
  });
  assert.equal(result.status, 'done');
  assert.equal(ensureCalls, 2);
});

test('loop: 同回合连续 concurrencySafe 只读工具并发，结果仍按调用顺序回注', async () => {
  let active = 0;
  let maxActive = 0;
  const order = [];
  const env = setup({
    script: [
      {
        content: '',
        finishReason: 'tool_calls',
        toolCalls: [
          { id: 'c_read_a', name: 'test_readA', arguments: '{}' },
          { id: 'c_read_b', name: 'test_readB', arguments: '{}' }
        ]
      },
      { content: '并行读取完成' }
    ],
    callTool: async (id) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      order.push('start:' + id);
      await new Promise((r) => setTimeout(r, id === 'test.readA' ? 60 : 10));
      active -= 1;
      order.push('end:' + id);
      return { id };
    }
  });
  const tools = env.AG.createToolRegistry({
    host: env.host,
    defs: [
      { id: 'test.readA', title: 'readA', risk: 'read', concurrencySafe: true, inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
      { id: 'test.readB', title: 'readB', risk: 'read', concurrencySafe: true, inputSchema: { type: 'object', properties: {}, additionalProperties: false } }
    ],
    resolveWorkspaceId: () => 'default'
  });
  const { store, session } = await makeSession(env);
  const { result } = await run(env, store, session, { tools });
  assert.equal(result.status, 'done');
  assert.equal(maxActive, 2, '两个连续只读工具应同时执行');
  const toolMsgs = env.requests[1].messages.filter((m) => m.role === 'tool');
  assert.deepEqual(Array.from(toolMsgs, (m) => m.tool_call_id), ['c_read_a', 'c_read_b']);
  const proj = await store.getProjection(session.id);
  assert.deepEqual(Array.from(proj.messages.filter((m) => m.role === 'tool'), (m) => m.toolCallId), ['c_read_a', 'c_read_b']);
});

test('loop: 安全只读与写工具交替时仍串行，不越过写调用', async () => {
  let active = 0;
  let maxActive = 0;
  const order = [];
  const env = setup({
    script: [
      {
        content: '',
        finishReason: 'tool_calls',
        toolCalls: [
          { id: 'c1', name: 'test_readA', arguments: '{}' },
          { id: 'c2', name: 'test_write', arguments: '{}' },
          { id: 'c3', name: 'test_readB', arguments: '{}' }
        ]
      },
      { content: '顺序完成' }
    ],
    callTool: async (id) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      order.push('start:' + id);
      await new Promise((r) => setTimeout(r, 30));
      active -= 1;
      order.push('end:' + id);
      return { id };
    }
  });
  const tools = env.AG.createToolRegistry({
    host: env.host,
    defs: [
      { id: 'test.readA', title: 'readA', risk: 'read', concurrencySafe: true, inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
      { id: 'test.write', title: 'write', risk: 'write', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
      { id: 'test.readB', title: 'readB', risk: 'read', concurrencySafe: true, inputSchema: { type: 'object', properties: {}, additionalProperties: false } }
    ],
    resolveWorkspaceId: () => 'default'
  });
  const { store, session } = await makeSession(env);
  const { result } = await run(env, store, session, { tools });
  assert.equal(result.status, 'done');
  assert.equal(maxActive, 1, '写工具必须作为并发边界');
  assert.deepEqual(order, [
    'start:test.readA', 'end:test.readA',
    'start:test.write', 'end:test.write',
    'start:test.readB', 'end:test.readB'
  ]);
});

test('loop: 空回响有限重试后成功；耗尽则报错并闭合 run', async () => {
  const env = setup({
    script: [
      { content: '', reasoning: '只有思考', finishReason: 'stop' },
      { content: '', reasoning: '', finishReason: 'stop' },
      { content: '第三次有内容' }
    ]
  });
  const { store, session } = await makeSession(env);
  const { result } = await run(env, store, session);
  assert.equal(result.status, 'done');
  assert.equal(result.finalText, '第三次有内容');
  assert.equal(env.requests.length, 3);
  const retries = env.events.filter((e) => e.name === 'run:retry' && e.payload.kind === 'empty');
  assert.equal(retries.length, 2);
  const proj = await store.getProjection(session.id);
  // 空回响不写 assistant 消息
  assert.equal(proj.messages.filter((m) => m.role === 'assistant').length, 1);

  const env2 = setup({
    script: [
      { content: '', finishReason: 'stop' },
      { content: '', finishReason: 'stop' },
      { content: '', finishReason: 'stop' }
    ]
  });
  const s2 = await makeSession(env2);
  const r2 = await run(env2, s2.store, s2.session);
  assert.equal(r2.result.status, 'error');
  assert.equal(r2.result.error.code, 'EPROVIDER_EMPTY');
  const p2 = await s2.store.getProjection(s2.session.id);
  assert.equal(p2.runs[0].status, 'error');
  assert.equal(p2.runs[0].error.code, 'EPROVIDER_EMPTY');
  assert.equal(p2.session.status, 'error');
  assert.equal(p2.messages.filter((m) => m.role === 'assistant').length, 0);
});

test('loop: length 文本续传（隐藏 synthetic user）与次数上限', async () => {
  const env = setup({
    script: [
      { content: 'PART1', finishReason: 'length' },
      { content: 'PART2', finishReason: 'length' },
      { content: 'END', finishReason: 'length' }
    ]
  });
  const { store, session } = await makeSession(env);
  const { result } = await run(env, store, session);
  assert.equal(result.status, 'error');
  assert.equal(result.error.code, 'EPROVIDER_LENGTH');
  assert.equal(env.requests.length, 3);
  const proj = await store.getProjection(session.id);
  const users = proj.messages.filter((m) => m.role === 'user');
  assert.equal(users.length, 3); // 原始 user + 两次 synthetic 续传
  assert.equal(users[1].synthetic, true);
  assert.equal(users[1].hidden, true);
  assert.equal(users[2].synthetic, true);
  assert.equal(proj.messages.filter((m) => m.role === 'assistant').length, 3);
  assert.ok(env.events.some((e) => e.name === 'run:continuation'));
});

test('loop: length + toolCalls 不执行工具，补 EPROVIDER_LENGTH 错误结果后让模型重试', async () => {
  const env = setup({
    script: [
      {
        content: '',
        finishReason: 'length',
        toolCalls: [{ id: 'call_len', name: 'workspace_write', arguments: '{"path":"/x","content":"x"}' }]
      },
      { content: '我重新组织调用' }
    ]
  });
  const { store, session } = await makeSession(env);
  const { result } = await run(env, store, session);
  assert.equal(result.status, 'done');
  assert.equal(env.calls.length, 0);
  assert.equal(env.requests.length, 2);
  assert.equal(env.logEntries.length, 1);
  assert.equal(env.logEntries[0].entry.tool, 'workspace.write');
  assert.equal(env.logEntries[0].entry.callId, 'call_len');
  assert.equal(env.logEntries[0].entry.runId, 'run_test_1');
  assert.equal(env.logEntries[0].entry.errorCode, 'EPROVIDER_LENGTH');
  const proj = await store.getProjection(session.id);
  const tool = proj.messages.find((m) => m.role === 'tool');
  assert.equal(tool.ok, false);
  assert.equal(tool.error.code, 'EPROVIDER_LENGTH');
  assert.match(tool.content[0].text, /未执行/);
});

test('loop: 非法 JSON 工具参数不执行，返回 EINVAL，后续模型可修正', async () => {
  const env = setup({
    script: [
      { content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'bad', name: 'workspace_read', arguments: '{bad json' }] },
      { content: '修好了' }
    ]
  });
  const { store, session } = await makeSession(env);
  const { result } = await run(env, store, session);
  assert.equal(result.status, 'done');
  assert.equal(env.calls.length, 0);
  assert.equal(env.logEntries.length, 1);
  assert.equal(env.logEntries[0].kind, 'agent');
  assert.equal(env.logEntries[0].entry.tool, 'workspace.read');
  assert.equal(env.logEntries[0].entry.callId, 'bad');
  assert.equal(env.logEntries[0].entry.runId, 'run_test_1');
  assert.equal(env.logEntries[0].entry.ok, false);
  assert.equal(env.logEntries[0].entry.errorCode, 'EINVAL');
  const proj = await store.getProjection(session.id);
  const tool = proj.messages.find((m) => m.role === 'tool');
  assert.equal(tool.ok, false);
  assert.equal(tool.error.code, 'EINVAL');
  assert.match(tool.content[0].text, /不是合法 JSON/);
});

test('loop: 429 等资源错误退避重试；401 不重试', async () => {
  const env = setup({
    script: [
      { throw: loadAgentError('EPROVIDER_HTTP', 'ratelimit', { status: 429, retryAfterMs: 0 }) },
      { content: '重试成功' }
    ]
  });
  const { store, session } = await makeSession(env);
  const { result } = await run(env, store, session);
  assert.equal(result.status, 'done');
  assert.equal(env.requests.length, 2);
  assert.equal(env.events.filter((e) => e.name === 'run:retry' && e.payload.kind === 'resource').length, 1);

  const env2 = setup({
    script: [{ throw: loadAgentError('EPROVIDER_HTTP', 'unauthorized', { status: 401 }) }]
  });
  const s2 = await makeSession(env2);
  const r2 = await run(env2, s2.store, s2.session);
  assert.equal(r2.result.status, 'error');
  assert.equal(r2.result.error.code, 'EPROVIDER_HTTP');
  assert.equal(env2.requests.length, 1);
});

test('loop: category AUTH 即使 status=500 也不重试；SERVER 会重试并保留 category', async () => {
  const env = setup({
    script: [{ throw: loadAgentError('EPROVIDER', 'permission denied', { status: 500, category: 'AUTH' }) }]
  });
  const s1 = await makeSession(env);
  const r1 = await run(env, s1.store, s1.session);
  assert.equal(r1.result.status, 'error');
  assert.equal(r1.result.error.code, 'EPROVIDER');
  assert.equal(r1.result.error.category, 'AUTH');
  assert.equal(env.requests.length, 1);

  const env2 = setup({
    script: [
      { throw: loadAgentError('EPROVIDER', 'server down', { status: 500, category: 'SERVER' }) },
      { content: '恢复成功' }
    ]
  });
  const s2 = await makeSession(env2);
  const r2 = await run(env2, s2.store, s2.session);
  assert.equal(r2.result.status, 'done');
  assert.equal(env2.requests.length, 2);
  assert.equal(env2.events.filter((e) => e.name === 'run:retry' && e.payload.kind === 'resource').length, 1);
});

test('loop: 空回响重试期间 abort，清理并闭合为 cancelled', async () => {
  const env = setup({
    streamChat: async (request, opts) => {
      opts.onEvent({ type: 'text-delta', text: 'partial' });
      throw loadAgentError('EABORT', 'cancelled', { aborted: true });
    }
  });
  const { store, session } = await makeSession(env);
  const env2 = { ...env, calls: [], events: env.events, requests: env.requests };
  const { result } = await run(env2, store, session);
  // 上面 fake 没有触发 signal.aborted，loop 会把 EABORT 视为取消
  assert.equal(result.status, 'cancelled');
  const proj = await store.getProjection(session.id);
  assert.equal(proj.runs[0].status, 'cancelled');
  const assistant = proj.messages.find((m) => m.role === 'assistant');
  assert.ok(assistant);
  assert.equal(assistant.content, 'partial');
  assert.equal(assistant.finishReason, 'aborted');
});

test('loop: 缺 finish_reason 的流结束不得当 done；保留部分正文并报 EPROVIDER_STREAM', async () => {
  const env = setup({ script: [{ content: '只有半段正文', finishReason: null }] });
  const { store, session } = await makeSession(env);
  const { result } = await run(env, store, session);
  assert.equal(result.status, 'error');
  assert.equal(result.error.code, 'EPROVIDER_STREAM');
  const proj = await store.getProjection(session.id);
  assert.equal(proj.runs[0].status, 'error');
  const assistant = proj.messages.find((m) => m.role === 'assistant');
  assert.ok(assistant);
  assert.equal(assistant.content, '只有半段正文');
  assert.equal(assistant.finishReason, 'stream_error');
  assert.equal(proj.session.status, 'error');
});

test('loop: finish_reason 缺失且带 toolCalls 时不执行，也要记未执行日志', async () => {
  const env = setup({
    script: [{
      content: '半段',
      finishReason: null,
      toolCalls: [{ id: 'call_drop', name: 'workspace_read', arguments: '{"path":"/a"}' }]
    }]
  });
  const { store, session } = await makeSession(env);
  const { result } = await run(env, store, session);
  assert.equal(result.status, 'error');
  assert.equal(result.error.code, 'EPROVIDER_STREAM');
  assert.equal(env.calls.length, 0);
  assert.equal(env.logEntries.length, 1);
  assert.equal(env.logEntries[0].entry.tool, 'workspace.read');
  assert.equal(env.logEntries[0].entry.callId, 'call_drop');
  assert.equal(env.logEntries[0].entry.runId, 'run_test_1');
  assert.equal(env.logEntries[0].entry.errorCode, 'EPROVIDER_STREAM');
});

test('loop: 启用 reasoningReplay 时，历史 assistant 的 reasoning_content 回到下一次请求', async () => {
  const env = setup({
    script: [
      {
        content: '',
        reasoning: 'THINK_RA1',
        finishReason: 'tool_calls',
        toolCalls: [{ id: 'call_think', name: 'workspace_read', arguments: '{"path":"/a"}' }]
      },
      { content: 'done' }
    ]
  });
  const { store, session } = await makeSession(env);
  const { result } = await run(env, store, session, { reasoningReplay: true });
  assert.equal(result.status, 'done');
  assert.equal(env.requests.length, 2);
  const assistant = env.requests[1].messages.find((m) => m.role === 'assistant');
  assert.equal(assistant.reasoning_content, 'THINK_RA1');
  assert.equal(assistant.tool_calls[0].function.name, 'workspace_read');

  const env2 = setup({
    script: [
      {
        content: '',
        reasoning: 'THINK_RA2',
        finishReason: 'tool_calls',
        toolCalls: [{ id: 'call_think2', name: 'workspace_read', arguments: '{"path":"/a"}' }]
      },
      { content: 'done2' }
    ]
  });
  const s2 = await makeSession(env2);
  await run(env2, s2.store, s2.session);
  const assistant2 = env2.requests[1].messages.find((m) => m.role === 'assistant');
  assert.equal(Object.prototype.hasOwnProperty.call(assistant2, 'reasoning_content'), false);
});

function loadAgentError(code, message, extra) {
  // 借用 provider 测试的同 realm 错误形状；loop 只看 code/status 等字段。
  const e = new Error(message);
  e.name = 'AgentError';
  e.isAgentError = true;
  e.code = code;
  Object.assign(e, extra || {});
  return e;
}

test('loop: maybeCompact changed 后调用 ensureInstructions，压缩阴影基线后重发并进入请求', async () => {
  const env = setup({ script: [{ content: 'done' }] });
  const { store, session } = await makeSession(env);
  const baseline = await store.appendEvent(session.id, {
    type: 'user.message',
    data: {
      content: '<system-reminder>\nOLD BASELINE\n</system-reminder>',
      synthetic: true,
      hidden: true,
      instructions: true,
      instructionsMeta: { mode: 'baseline', hashes: { global: 'old', workspace: null }, sources: [], maxBytes: 65536 }
    }
  });
  const ensureCalls = [];
  const contextEngine = {
    async maybeCompact() {
      await store.appendEvent(session.id, {
        type: 'compaction.summary',
        runId: 'run_test_1',
        data: { compactionId: 'cmp-auto', summary: 'S', content: 'SUMMARY', shadowedSeqs: [baseline.seq] }
      });
      return { changed: true, compacted: true };
    },
    async beginRequest() {}
  };
  const ensureInstructions = async (sessionId, opts) => {
    ensureCalls.push({ sessionId, opts });
    await store.appendEvent(sessionId, {
      type: 'user.message',
      runId: opts && opts.runId,
      data: {
        content: '<system-reminder>\nNEW BASELINE\n</system-reminder>',
        synthetic: true,
        hidden: true,
        instructions: true,
        instructionsMeta: { mode: 'baseline', hashes: { global: 'new', workspace: null }, sources: [], maxBytes: 65536 }
      }
    });
    return { injected: true, mode: 'baseline' };
  };
  const { result } = await run(env, store, session, { contextEngine, ensureInstructions });
  assert.equal(result.status, 'done');
  assert.equal(ensureCalls.length, 2);
  assert.equal(ensureCalls[0].sessionId, session.id);
  assert.equal(ensureCalls[0].opts.runId, 'run_test_1');
  assert.equal(env.requests.length, 1);
  const users = env.requests[0].messages.filter((m) => m.role === 'user');
  assert.ok(users.some((m) => m.content.includes('NEW BASELINE')));
  assert.equal(users.some((m) => m.content.includes('OLD BASELINE')), false);
  assert.ok(users.some((m) => m.content.includes('SUMMARY')));
  assert.ok(users.some((m) => m.content === '你好'));
});

test('loop: overflow compaction changed 后调用 ensureInstructions 并重试', async () => {
  const overflowErr = loadAgentError('CONTEXT_WINDOW_EXCEEDED', 'context too long');
  overflowErr.category = 'CONTEXT_WINDOW_EXCEEDED';
  const env = setup({ script: [{ throw: overflowErr }, { content: 'recovered' }] });
  const { store, session } = await makeSession(env);
  const baseline = await store.appendEvent(session.id, {
    type: 'user.message',
    data: {
      content: '<system-reminder>\nOLD OVERFLOW BASELINE\n</system-reminder>',
      synthetic: true,
      hidden: true,
      instructions: true,
      instructionsMeta: { mode: 'baseline', hashes: { global: 'old', workspace: null }, sources: [], maxBytes: 65536 }
    }
  });
  const ensureCalls = [];
  let compactCalls = 0;
  const contextEngine = {
    async maybeCompact() { return { changed: false, compacted: false }; },
    async beginRequest() {},
    async compactOverflow() {
      compactCalls++;
      await store.appendEvent(session.id, {
        type: 'compaction.summary',
        runId: 'run_test_1',
        data: { compactionId: 'cmp-overflow', summary: 'S', content: 'SUMMARY', shadowedSeqs: [baseline.seq] }
      });
      return { changed: true, compacted: true };
    }
  };
  const ensureInstructions = async (sessionId, opts) => {
    ensureCalls.push({ sessionId, opts });
    await store.appendEvent(sessionId, {
      type: 'user.message',
      runId: opts && opts.runId,
      data: {
        content: '<system-reminder>\nNEW OVERFLOW BASELINE\n</system-reminder>',
        synthetic: true,
        hidden: true,
        instructions: true,
        instructionsMeta: { mode: 'baseline', hashes: { global: 'new', workspace: null }, sources: [], maxBytes: 65536 }
      }
    });
    return { injected: true, mode: 'baseline' };
  };
  const { result } = await run(env, store, session, { contextEngine, ensureInstructions });
  assert.equal(result.status, 'done');
  assert.equal(result.finalText, 'recovered');
  assert.equal(compactCalls, 1);
  assert.equal(ensureCalls.length, 3);
  assert.equal(env.requests.length, 2);
  const retryUsers = env.requests[1].messages.filter((m) => m.role === 'user');
  assert.ok(retryUsers.some((m) => m.content.includes('NEW OVERFLOW BASELINE')));
  assert.equal(retryUsers.some((m) => m.content.includes('OLD OVERFLOW BASELINE')), false);
});

const LOOP_PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=';

function imageBlockFor(callId) {
  return {
    type: 'image',
    image: {
      ws: 'default',
      path: '/img/' + callId + '.png',
      version: 1,
      mime: 'image/png',
      format: 'png',
      rawSize: 68,
      storedSize: 123,
      width: 1,
      height: 1,
      size: 68
    }
  };
}

test('loop: buildProviderMessages 连续 tool 块后追加 user image_url，tool 仅发文本', () => {
  const { AG } = setup();
  const messages = [
    {
      role: 'assistant',
      content: '',
      toolCalls: [
        { callId: 'c1', name: 'read_image', arguments: '{}' },
        { callId: 'c2', name: 'read_image', arguments: '{}' }
      ]
    },
    { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: '<path>/a.png</path>' }, imageBlockFor('c1')] },
    { role: 'tool', toolCallId: 'c2', content: [imageBlockFor('c2')] },
    { role: 'user', content: '继续' }
  ];
  const imagePart1 = { type: 'image_url', image_url: { url: LOOP_PNG_DATA_URL } };
  const imagePart2 = { type: 'image_url', image_url: { url: LOOP_PNG_DATA_URL } };
  const built = AG.agentLoop.buildProviderMessages(messages, 'SYS', {
    supportsImages: true,
    imagesByCallId: { c1: [imagePart1], c2: [imagePart2] }
  });
  assert.deepEqual(Array.from(built, (m) => m.role), ['system', 'assistant', 'tool', 'tool', 'user', 'user']);
  const tool1 = built[2];
  const tool2 = built[3];
  assert.equal(tool1.tool_call_id, 'c1');
  assert.equal(tool1.content, '<path>/a.png</path>');
  assert.equal(tool2.tool_call_id, 'c2');
  assert.equal(tool2.content, '(see attached image)');
  const imageUser = built[4];
  assert.equal(Array.isArray(imageUser.content), true);
  assert.equal(imageUser.content[0].type, 'text');
  assert.equal(imageUser.content[0].text, 'Attached image(s) from tool result:');
  assert.deepEqual(Array.from(imageUser.content.slice(1)), [imagePart1, imagePart2]);
  assert.equal(JSON.stringify(built.slice(0, 4)).includes('image_url'), false);
  assert.equal(built[5].role, 'user');
  assert.equal(built[5].content, '继续');
});

test('loop: buildProviderMessages 无图片解析/摘要请求时保留文本占位且不抛错', () => {
  const { AG } = setup();
  const messages = [
    { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'meta' }, imageBlockFor('c1')] }
  ];
  const built = AG.agentLoop.buildProviderMessages(messages, 'SYS', { reasoningReplay: false });
  assert.equal(built.length, 2);
  assert.equal(built[1].role, 'tool');
  assert.equal(built[1].content, 'meta\n[image 结果未作为文本发送；需要图片能力由运行时处理]');
  assert.equal(JSON.stringify(built).includes('image_url'), false);

  const disabled = AG.agentLoop.buildProviderMessages(messages, 'SYS', {
    supportsImages: false,
    imagesByCallId: { c1: [{ type: 'image_url', image_url: { url: LOOP_PNG_DATA_URL } }] }
  });
  assert.equal(disabled.length, 2);
  assert.equal(disabled[1].role, 'tool');
  assert.equal(disabled[1].content, 'meta\n[image 结果未作为文本发送；需要图片能力由运行时处理]');
});

test('loop: resolveProviderImages 默认取最后 8 个图片块，可显式限制，跳过缺字段/失败引用', async () => {
  const { AG } = setup();
  const messages = [];
  for (let i = 1; i <= 10; i++) {
    messages.push({ role: 'tool', toolCallId: 'c' + i, content: [imageBlockFor('c' + i)] });
  }
  messages.push({ role: 'tool', toolCallId: 'c_bad', content: [{ type: 'image', image: null }] });
  const seen = [];
  const map = await AG.agentLoop.resolveProviderImages(messages, async (ref) => {
    seen.push(ref.path);
    if (ref.path.indexOf('c10') >= 0) return null;
    return { dataUrl: LOOP_PNG_DATA_URL, mime: 'image/png' };
  });
  assert.deepEqual(seen, ['/img/c3.png', '/img/c4.png', '/img/c5.png', '/img/c6.png',
    '/img/c7.png', '/img/c8.png', '/img/c9.png', '/img/c10.png']);
  assert.deepEqual(Object.keys(map).sort(), ['c3', 'c4', 'c5', 'c6', 'c7', 'c8', 'c9']);

  const seen4 = [];
  await AG.agentLoop.resolveProviderImages(messages, async (ref) => {
    seen4.push(ref.path);
    if (ref.path.indexOf('c10') >= 0) return null;
    return { dataUrl: LOOP_PNG_DATA_URL, mime: 'image/png' };
  }, 4);
  assert.deepEqual(seen4, ['/img/c7.png', '/img/c8.png', '/img/c9.png', '/img/c10.png']);
  assert.equal(AG.agentLoop.DEFAULT_PROVIDER_IMAGES, 8);
  assert.equal(AG.agentLoop.MAX_PROVIDER_IMAGES, 32);
  assert.equal(AG.agentLoop.normalizeProviderImageLimit(undefined), 8);
  assert.equal(AG.agentLoop.normalizeProviderImageLimit(0), 8);
  assert.equal(AG.agentLoop.normalizeProviderImageLimit(100), 32);
});

async function appendImageHistory(store, session) {
  await store.appendEvent(session.id, {
    type: 'assistant.message',
    runId: 'run_prev',
    data: {
      content: '',
      reasoning: '',
      toolCalls: [{ callId: 'call_img_1', name: 'read_image', arguments: '{}' }],
      finishReason: 'tool_calls',
      usage: null
    }
  });
  await store.appendEvent(session.id, {
    type: 'tool.result',
    runId: 'run_prev',
    callId: 'call_img_1',
    name: 'read_image',
    content: [
      { type: 'text', text: '<path>default:/img/call_img_1.png</path>\n<type>image</type>' },
      imageBlockFor('call_img_1')
    ],
    ok: true,
    error: null,
    data: { result: { format: 'png', imageContentInjected: true }, meta: { toolId: 'read_image' }, toolId: 'read_image' }
  });
}

test('loop: 工具图片经 resolveImage 注入下一次请求，不改日志里的图片块', async () => {
  const env = setup({ script: [{ content: '看到图片了' }] });
  const { store, session } = await makeSession(env);
  await appendImageHistory(store, session);
  const resolvedRefs = [];
  const { result } = await run(env, store, session, {
    supportsImages: true,
    resolveImage: async (ref) => {
      resolvedRefs.push(ref);
      return { dataUrl: LOOP_PNG_DATA_URL, mime: 'image/png' };
    }
  });
  assert.equal(result.status, 'done');
  assert.equal(resolvedRefs.length, 1);
  assert.equal(resolvedRefs[0].path, '/img/call_img_1.png');
  assert.equal(Object.prototype.hasOwnProperty.call(resolvedRefs[0], 'dataUrl'), false);
  const messages = env.requests[0].messages;
  const roles = Array.from(messages, (m) => m.role);
  assert.deepEqual(roles, ['system', 'assistant', 'tool', 'user', 'user']);
  const tool = messages[2];
  assert.equal(tool.tool_call_id, 'call_img_1');
  assert.match(tool.content, /<path>default:\/img\/call_img_1\.png<\/path>/);
  const imageUser = messages[3];
  assert.equal(imageUser.content[0].text, 'Attached image(s) from tool result:');
  assert.equal(imageUser.content[1].type, 'image_url');
  assert.equal(imageUser.content[1].image_url.url, LOOP_PNG_DATA_URL);
  assert.equal(messages[4].content, '你好');

  const proj = await store.getProjection(session.id);
  const toolMsg = proj.messages.find((m) => m.role === 'tool');
  assert.equal(Array.isArray(toolMsg.content), true);
  const loggedImage = toolMsg.content.find((b) => b.type === 'image');
  assert.ok(loggedImage);
  assert.equal(Object.prototype.hasOwnProperty.call(loggedImage, 'dataUrl'), false);
  assert.equal(JSON.stringify(loggedImage).includes('base64'), false);
  const assistant = proj.messages.find((m) => m.role === 'assistant');
  assert.equal(assistant.toolCalls[0].callId, 'call_img_1');
  assert.equal(assistant.toolCalls.length, 1);
  assert.equal(toolMsg.toolCallId, 'call_img_1');
});

test('loop: supportsImages=false 或 resolveImage 失败时降级为文本占位，不注入 image_url', async () => {
  const env = setup({ script: [{ content: '无图片' }] });
  const { store, session } = await makeSession(env);
  await appendImageHistory(store, session);
  let called = 0;
  const { result } = await run(env, store, session, {
    supportsImages: false,
    resolveImage: async () => { called++; return { dataUrl: LOOP_PNG_DATA_URL, mime: 'image/png' }; }
  });
  assert.equal(result.status, 'done');
  assert.equal(called, 0);
  const req = env.requests[0].messages;
  assert.equal(req.some((m) => m.role === 'user' && Array.isArray(m.content)), false);
  const tool = req.find((m) => m.role === 'tool');
  assert.match(tool.content, /image 结果未作为文本发送/);

  const env2 = setup({ script: [{ content: '降级成功' }] });
  const s2 = await makeSession(env2);
  await appendImageHistory(s2.store, s2.session);
  const r2 = await run(env2, s2.store, s2.session, {
    supportsImages: true,
    resolveImage: async () => null
  });
  assert.equal(r2.result.status, 'done');
  const req2 = env2.requests[0].messages;
  assert.equal(req2.some((m) => m.role === 'user' && Array.isArray(m.content)), false);
  const tool2 = req2.find((m) => m.role === 'tool');
  assert.match(tool2.content, /image 结果未作为文本发送/);
  const proj2 = await s2.store.getProjection(s2.session.id);
  assert.equal(proj2.messages.find((m) => m.role === 'tool').content.some((b) => b.type === 'image'), true);
});
