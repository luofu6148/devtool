import test from 'node:test';
// 模块在 vm realm 中运行，跨 realm 数组/对象用非 strict deepEqual。
import assert from 'node:assert';
import { loadAgent } from './_load-agent.mjs';

const FILES = [
  'util.js',
  'session-store.js',
  'providers/openai.js',
  'prompt.js',
  'context/token-meter.js',
  'context/compactor.js',
  'tools/registry.js',
  'tools/catalog.js',
  'loop.js',
  'service.js'
];

function summaryTextOf(req) {
  const last = req && req.messages && req.messages[req.messages.length - 1];
  return !!(last && last.role === 'user' && typeof last.content === 'string' &&
    last.content.includes('CONTEXT CHECKPOINT COMPACTION'));
}

function normalUsage() {
  return {
    promptTokens: 100,
    completionTokens: 5,
    totalTokens: 105,
    cachedPromptTokens: 40,
    reasoningTokens: null
  };
}

function makeResponse(content, extra = {}) {
  return {
    ok: true,
    id: 'resp',
    model: 'test-model',
    content,
    reasoning: '',
    toolCalls: [],
    finishReason: 'stop',
    usage: normalUsage(),
    rawUsage: null,
    responseHeaders: {},
    ...extra
  };
}

function makeProvider(handler) {
  const requests = [];
  return {
    requests,
    provider: {
      kind: 'fake',
      async streamChat(request, options) {
        requests.push({ request, options });
        return handler(request, options, requests.length);
      }
    }
  };
}

function emptyTools(AG) {
  const host = { activeWorkspaceId: () => 'default', callTool: async () => ({ ok: true }) };
  return AG.createToolRegistry({ host, defs: [], resolveWorkspaceId: () => 'default' });
}

async function makeService(AG, provider, extra = {}) {
  const store = AG.createSessionStore({ backend: 'memory' });
  await store.open();
  const session = await store.createSession({ title: '新会话' });
  const service = AG.createAgentService({
    store,
    tools: emptyTools(AG),
    provider,
    model: 'test-model',
    maxOutputTokens: extra.maxOutputTokens === undefined ? 100 : extra.maxOutputTokens,
    contextWindow: extra.contextWindow,
    compactionOptions: extra.compactionOptions,
    loopOptions: {
      maxEmptyRetries: 0,
      maxResourceRetries: 0,
      maxContinuations: 0,
      emptyRetryDelayMs: 0,
      resourceRetryBaseMs: 0,
      maxRetryDelayMs: 1,
      maxOverflowRetries: extra.maxOverflowRetries === undefined ? 1 : extra.maxOverflowRetries
    }
  });
  return { store, session, service };
}

async function send(env, content) {
  const res = await env.service.sendMessage(env.session.id, content);
  assert.equal(res.queued, false);
  return res.promise;
}

function isHiddenCompactionUser(m) {
  return m && m.role === 'user' && m.compaction === true && m.hidden === true && m.synthetic === true;
}

test('selectCompactableRange: 不拆工具配对，保留近期尾部；不反复摘要旧 checkpoint', () => {
  const { AG } = loadAgent(FILES);
  const messages = [
    { seq: 1, role: 'user', content: 'u1' },
    {
      seq: 2,
      role: 'assistant',
      content: '',
      toolCalls: [{ callId: 'c1', name: 'read', arguments: '{}' }]
    },
    { seq: 3, role: 'tool', toolCallId: 'c1', name: 'read', content: 'x'.repeat(4000), ok: true, error: null },
    { seq: 4, role: 'assistant', content: 'a2' },
    { seq: 5, role: 'user', content: 'u3' },
    { seq: 6, role: 'assistant', content: 'a3' }
  ];
  const full = AG.selectCompactableRange(messages, { retainTokens: 0 });
  assert.equal(full.startIndex, 0);
  assert.equal(full.endIndex, 4);
  assert.equal(full.shadowedSeqs.includes(2), true);
  assert.equal(full.shadowedSeqs.includes(3), true);

  const tail = AG.selectCompactableRange(messages, { retainTokens: 200 });
  assert.equal(tail.endIndex, 0, '保留尾部从 tool 消息开始时必须一起保留其 assistant 调用');
  assert.equal(tail.shadowedSeqs.includes(2), false);
  assert.equal(tail.shadowedSeqs.includes(3), false);

  const summaryOnly = AG.selectCompactableRange([
    { seq: 10, role: 'user', content: 'old checkpoint', compaction: true, hidden: true, synthetic: true },
    { seq: 11, role: 'assistant', content: 'tail' }
  ], { retainTokens: 0 });
  assert.equal(summaryOnly, null);
});

test('pruneToolResults: 头部+标记+尾部替换，保留错误/配对，按码点且幂等', () => {
  const { AG } = loadAgent(FILES);
  const huge = '😀'.repeat(10000);
  const messages = [
    {
      seq: 1,
      role: 'tool',
      toolCallId: 'c1',
      name: 'read',
      content: huge,
      ok: false,
      error: { code: 'E', message: 'bad' }
    },
    { seq: 2, role: 'tool', toolCallId: 'c2', name: 'read', content: 'small', ok: true, error: null },
    { seq: 3, role: 'assistant', content: 'after' }
  ];
  const result = AG.pruneToolResults(messages, {});
  assert.equal(result.changed, true);
  assert.equal(result.replacements.length, 1);
  assert.equal(result.replacements[0].seq, 1);
  const pruned = result.messages[0];
  assert.equal(pruned.toolCallId, 'c1');
  assert.equal(pruned.name, 'read');
  assert.equal(pruned.ok, false);
  assert.deepEqual(pruned.error, { code: 'E', message: 'bad' });
  assert.equal(pruned.pruned, true);
  assert.ok(pruned.content.includes(AG.contextCompactorDefaults.PRUNE_MARKER));
  assert.equal(pruned.content.includes('\uFFFD'), false);
  assert.equal(result.messages[1].content, 'small');
  assert.equal(messages[0].content, huge, '不修改原消息');

  const again = AG.pruneToolResults(result.messages, {});
  assert.equal(again.changed, false);
  assert.equal(again.replacements.length, 0);
});

test('手动压缩：摘要保留原日志、checkpoint 隐藏、摘要请求复用同一热前缀', async () => {
  const { AG } = loadAgent(FILES);
  const longUser = '用户长内容'.repeat(200);
  const longAnswer = '模型长回答'.repeat(200);
  const longUser2 = '第二轮用户内容'.repeat(150);
  const fake = makeProvider((req) => {
    if (summaryTextOf(req)) return makeResponse('CHECKPOINT SUMMARY');
    return makeResponse(longAnswer);
  });
  const env = await makeService(AG, fake.provider, {
    contextWindow: 200000,
    maxOutputTokens: 1000,
    compactionOptions: { headroomTokens: 65536, maxSummaryTokens: 1000, compactionRetries: 0 }
  });
  assert.equal((await send(env, longUser)).status, 'done');
  assert.equal((await send(env, longUser2)).status, 'done');
  const normal = fake.requests.filter((r) => !summaryTextOf(r.request));
  assert.equal(normal.length, 2);
  const before = await env.store.getProjection(env.session.id);
  assert.equal(before.messages.length, 4);

  const result = await env.service.compact(env.session.id);
  assert.equal(result.compacted, true);
  assert.ok(result.savedTokens > 0);
  const summaryReq = fake.requests.find((r) => summaryTextOf(r.request));
  assert.ok(summaryReq);
  const lastNormal = normal[normal.length - 1].request;
  assert.equal(JSON.stringify(summaryReq.request.messages.slice(0, -1)),
    JSON.stringify(lastNormal.messages), '摘要请求应复用最后正常请求的完整前缀');
  assert.equal(JSON.stringify(summaryReq.request.tools), JSON.stringify(lastNormal.tools));
  assert.equal(summaryReq.request.messages[0].role, 'system');

  const proj = await env.store.getProjection(env.session.id);
  assert.equal(proj.messages.length, 2);
  assert.equal(isHiddenCompactionUser(proj.messages[0]), true);
  assert.ok(proj.messages[0].content.includes('CHECKPOINT SUMMARY'));
  assert.equal(proj.messages[1].role, 'assistant');
  assert.equal(proj.messages[1].content, longAnswer);

  const events = await env.store.listEvents(env.session.id);
  assert.ok(events.some((e) => e.type === 'compaction.start' && e.data.trigger === 'manual'));
  assert.ok(events.some((e) => e.type === 'compaction.summary' && e.data.trigger === 'manual'));
  assert.ok(events.some((e) => e.type === 'compaction.end' && e.data.ok === true && e.data.compacted === true));
  assert.ok(events.some((e) => e.type === 'cache.reset' && e.data.trigger === 'compaction'));
  assert.equal(events.some((e) => e.type === 'compaction.prune'), false);

  const ctx = await env.service.getContext(env.session.id);
  assert.equal(ctx.usage.session.usageCount, 3);
  assert.equal(ctx.usage.session.requestCount, 3);
});

test('自动压缩：Provider 用量越过阈值后先压缩再发下一轮；摘要替换旧历史且保留尾部', async () => {
  const { AG } = loadAgent(FILES);
  const longUser = '长用户消息'.repeat(500);
  const longAnswer = '长助手回答'.repeat(700);
  const fake = makeProvider((req) => {
    if (summaryTextOf(req)) return makeResponse('AUTO CHECKPOINT');
    return makeResponse(longAnswer, {
      usage: { promptTokens: 4500, completionTokens: 100, totalTokens: 4600, cachedPromptTokens: 100, reasoningTokens: null }
    });
  });
  const env = await makeService(AG, fake.provider, {
    // 留出系统提示词增长空间：阈值 4320 > 当前估计 4081，仍低于 Provider 报的 4500 以触发自动压缩。
    contextWindow: 5400,
    maxOutputTokens: 100,
    compactionOptions: {
      headroomTokens: 200,
      maxSummaryTokens: 500,
      retainRatio: 0.16,
      compactionRetries: 0
    }
  });
  assert.equal((await send(env, longUser)).status, 'done');
  assert.equal((await send(env, '下一轮')).status, 'done');
  const events = await env.store.listEvents(env.session.id);
  const summaries = events.filter((e) => e.type === 'compaction.summary');
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0].data.trigger, 'pressure');
  assert.ok(events.some((e) => e.type === 'cache.reset' && e.data.trigger === 'compaction'));
  const proj = await env.store.getProjection(env.session.id);
  assert.equal(isHiddenCompactionUser(proj.messages[0]), true);
  assert.ok(proj.messages.length >= 3);
  const normal = fake.requests.filter((r) => !summaryTextOf(r.request));
  assert.equal(normal.length, 2);
  const second = normal[1].request.messages;
  assert.ok(second.some((m) => m.role === 'user' && m.compaction === true) ||
    second.some((m) => m.role === 'user' && String(m.content).includes('AUTO CHECKPOINT')));
  const ctx = await env.service.getContext(env.session.id);
  assert.ok(ctx.context.estimatedTokens < ctx.context.thresholdTokens);
});

test('Provider 溢出恢复：压缩成功后重试本轮，最多一次；事件记录 overflow', async () => {
  const { AG } = loadAgent(FILES);
  let overflowNext = false;
  const fake = makeProvider((req) => {
    if (summaryTextOf(req)) return makeResponse('OVERFLOW CHECKPOINT');
    if (overflowNext) {
      overflowNext = false;
      throw AG.makeError('EPROVIDER', 'context window exceeded', {
        status: 400,
        category: 'CONTEXT_WINDOW_EXCEEDED'
      });
    }
    return makeResponse('正常回答');
  });
  const env = await makeService(AG, fake.provider, {
    contextWindow: 5000,
    maxOutputTokens: 100,
    compactionOptions: { headroomTokens: 200, maxSummaryTokens: 500, compactionRetries: 0 }
  });
  assert.equal((await send(env, '第一轮'.repeat(600))).status, 'done');
  assert.equal((await send(env, '第二轮'.repeat(600))).status, 'done');
  overflowNext = true;
  const result = await send(env, '第三轮'.repeat(600));
  assert.equal(result.status, 'done');
  const events = await env.store.listEvents(env.session.id);
  assert.ok(events.some((e) => e.type === 'compaction.summary' && e.data.trigger === 'overflow'));
  assert.ok(events.some((e) => e.type === 'compaction.end' && e.data.trigger === 'overflow' && e.data.ok === true));
  assert.ok(events.some((e) => e.type === 'cache.reset' && e.data.trigger === 'compaction'));
  const proj = await env.store.getProjection(env.session.id);
  assert.equal(isHiddenCompactionUser(proj.messages[0]), true);
  assert.equal(proj.messages[proj.messages.length - 1].role, 'assistant');
  assert.equal(proj.messages[proj.messages.length - 1].content, '正常回答');
});

test('摘要失败不破坏原日志；不提交 checkpoint，且会话仍可继续', async () => {
  const { AG } = loadAgent(FILES);
  const fake = makeProvider((req) => {
    if (summaryTextOf(req)) throw new Error('summary backend down');
    return makeResponse('回答'.repeat(300));
  });
  const env = await makeService(AG, fake.provider, {
    contextWindow: 200000,
    maxOutputTokens: 1000,
    compactionOptions: { headroomTokens: 65536, maxSummaryTokens: 1000, compactionRetries: 0 }
  });
  assert.equal((await send(env, '历史一'.repeat(200))).status, 'done');
  assert.equal((await send(env, '历史二'.repeat(200))).status, 'done');
  const before = await env.store.getProjection(env.session.id);
  const result = await env.service.compact(env.session.id);
  assert.equal(result.compacted, false);
  assert.ok(result.error && result.error.message);
  const events = await env.store.listEvents(env.session.id);
  assert.equal(events.filter((e) => e.type === 'compaction.summary').length, 0);
  assert.ok(events.some((e) => e.type === 'compaction.end' && e.data.ok === false));
  const after = await env.store.getProjection(env.session.id);
  assert.equal(after.messages.length, before.messages.length);
  assert.equal(JSON.stringify(after.messages.map((m) => [m.role, m.content, m.seq])),
    JSON.stringify(before.messages.map((m) => [m.role, m.content, m.seq])));
  assert.equal((await send(env, '失败后继续')).status, 'done');
});

test('摘要收益不足不提交；checkpoint 不应比被替换历史更大', async () => {
  const { AG } = loadAgent(FILES);
  const fake = makeProvider((req) => {
    if (summaryTextOf(req)) return makeResponse('总结'.repeat(5000));
    return makeResponse('回答'.repeat(100));
  });
  const env = await makeService(AG, fake.provider, {
    contextWindow: 200000,
    maxOutputTokens: 1000,
    compactionOptions: { headroomTokens: 65536, maxSummaryTokens: 3000, compactionRetries: 0 }
  });
  assert.equal((await send(env, '短历史'.repeat(50))).status, 'done');
  const before = await env.store.getProjection(env.session.id);
  const result = await env.service.compact(env.session.id);
  assert.equal(result.compacted, false);
  assert.equal(result.reason, 'no_gain');
  const events = await env.store.listEvents(env.session.id);
  assert.equal(events.filter((e) => e.type === 'compaction.summary').length, 0);
  assert.ok(events.some((e) => e.type === 'compaction.end' && e.data.reason === 'no_gain'));
  const after = await env.store.getProjection(env.session.id);
  assert.equal(after.messages.length, before.messages.length);
});

test('自动压缩的 Tier 1：只修剪旧工具结果即可降到阈值下时跳过摘要', async () => {
  const { AG } = loadAgent(FILES);
  const store = AG.createSessionStore({ backend: 'memory' });
  await store.open();
  const session = await store.createSession({ title: 'prune' });
  await store.appendEvent(session.id, { type: 'user.message', data: { content: '旧用户' } });
  await store.appendEvent(session.id, {
    type: 'assistant.message',
    data: { content: '', toolCalls: [{ callId: 'c1', name: 'read', arguments: '{}' }] }
  });
  await store.appendEvent(session.id, {
    type: 'tool.result',
    data: { callId: 'c1', name: 'read', content: 'x'.repeat(40000), ok: true, error: null }
  });
  await store.appendEvent(session.id, { type: 'user.message', data: { content: '尾部' } });

  let called = 0;
  const provider = {
    kind: 'fake',
    async streamChat() {
      called++;
      return makeResponse('should not be called');
    }
  };
  const engine = AG.createContextEngine({
    store: store,
    getProvider: () => provider,
    getTools: () => ({ modelTools: () => [] }),
    getSystemPrompt: () => 'SYS',
    getProviderName: () => 'fake',
    getModel: () => 'test-model',
    getContextWindow: () => 2000,
    getMaxOutputTokens: () => 100,
    getReasoningReplay: () => false,
    getCompactionOptions: () => ({
      headroomTokens: 200,
      maxSummaryTokens: 300,
      retainRatio: 0.16,
      compactionRetries: 0
    })
  });
  const result = await engine.maybeCompact({ sessionId: session.id, agentId: 'root' });
  assert.equal(result.changed, true);
  assert.equal(result.pruned, true);
  assert.equal(result.compacted, false);
  assert.equal(called, 0, '修剪不触发模型调用');
  const events = await store.listEvents(session.id);
  assert.ok(events.some((e) => e.type === 'compaction.prune'));
  assert.ok(events.some((e) => e.type === 'cache.reset' && e.data.trigger === 'tool-prune'));
  assert.equal(events.some((e) => e.type === 'compaction.summary'), false);
  const proj = await store.getProjection(session.id);
  const tool = proj.messages.find((m) => m.role === 'tool');
  assert.equal(tool.pruned, true);
  assert.ok(tool.content.includes(AG.contextCompactorDefaults.PRUNE_MARKER));
  assert.equal(tool.toolCallId, 'c1');
});

test('per-agent 预算接口：service.getContextBudget 使用当前窗口与输出预留，缺失窗口返回不可用', async () => {
  const { AG } = loadAgent(FILES);
  const fake = makeProvider(() => makeResponse('ok'));
  const env = await makeService(AG, fake.provider, {
    contextWindow: 1048576,
    maxOutputTokens: 256000,
    compactionOptions: { headroomTokens: 65536 }
  });
  const budget = env.service.getContextBudget();
  assert.equal(budget.available, true);
  assert.equal(budget.thresholdTokens, 727040);
  assert.equal(budget.retainTokens, 126812);
  const overridden = env.service.getContextBudget({ contextWindow: 100000, reservedOutputTokens: 10000 });
  assert.equal(overridden.available, true);
  assert.equal(overridden.thresholdTokens, 24464);
  assert.equal(overridden.retainTokens, 14400);

  const noWindow = await makeService(AG, fake.provider, {
    maxOutputTokens: 1000,
    compactionOptions: { headroomTokens: 100 }
  });
  const unavailable = noWindow.service.getContextBudget();
  assert.equal(unavailable.available, false);
  assert.equal(unavailable.error.code, 'EINVAL');
});

test('Tier 1 多 text 块：按所有文本块合计裁剪，保留块字段与非文本块顺序', () => {
  const { AG } = loadAgent(FILES);
  const messages = [
    {
      seq: 1,
      role: 'tool',
      toolCallId: 'c1',
      name: 'read',
      content: [
        { type: 'text', text: 'A'.repeat(5000), source: { line: 1 } },
        { type: 'image', data: 'data:image/png;base64,AA==' },
        { type: 'text', text: 'B'.repeat(5000), tag: 'second' }
      ],
      ok: true,
      error: null
    }
  ];
  const result = AG.pruneToolResults(messages, {
    thresholdChars: 8192,
    headChars: 4096,
    tailChars: 1024
  });
  assert.equal(result.changed, true);
  const content = result.messages[0].content;
  assert.equal(content.length, 3);
  assert.equal(content[0].source.line, 1);
  assert.equal(content[1].type, 'image');
  assert.equal(content[2].tag, 'second');
  assert.ok(content[0].text.includes(AG.contextCompactorDefaults.PRUNE_MARKER));
  assert.equal(content[2].text, 'B'.repeat(1024));
  assert.equal(messages[0].content[0].text.length, 5000, '不修改原块');
});

test('无安全压缩范围：不写 start/end 失败事件，连续调用日志/统计不增长', async () => {
  const { AG } = loadAgent(FILES);
  const store = AG.createSessionStore({ backend: 'memory' });
  await store.open();
  const session = await store.createSession({ title: 'no-range' });
  await store.appendEvent(session.id, { type: 'user.message', data: { content: 'x'.repeat(10000) } });
  const provider = {
    kind: 'fake',
    async streamChat() {
      throw new Error('should not call provider');
    }
  };
  const engine = AG.createContextEngine({
    store: store,
    getProvider: () => provider,
    getTools: () => ({ modelTools: () => [] }),
    getSystemPrompt: () => 'SYS',
    getProviderName: () => 'fake',
    getModel: () => 'test-model',
    getContextWindow: () => 2000,
    getMaxOutputTokens: () => 100,
    getReasoningReplay: () => false,
    getCompactionOptions: () => ({ headroomTokens: 200, maxSummaryTokens: 300, compactionRetries: 0 })
  });
  const before = (await store.listEvents(session.id)).length;
  const r1 = await engine.maybeCompact({ sessionId: session.id });
  const r2 = await engine.maybeCompact({ sessionId: session.id });
  assert.equal(r1.changed, false);
  assert.equal(r2.changed, false);
  assert.equal(r1.reason, 'no_safe_range');
  const events = await store.listEvents(session.id);
  assert.equal(events.length, before);
  assert.equal(events.some((e) => e.type === 'compaction.start'), false);
  assert.equal(events.some((e) => e.type === 'compaction.end'), false);
});

test('maxOverflowRetries=0 来自 compactionOptions 时禁止溢出恢复', async () => {
  const { AG } = loadAgent(FILES);
  const fake = makeProvider(() => {
    throw AG.makeError('EPROVIDER', 'context window exceeded', {
      status: 400,
      category: 'CONTEXT_WINDOW_EXCEEDED'
    });
  });
  const env = await makeService(AG, fake.provider, {
    contextWindow: 100000,
    maxOutputTokens: 1000,
    compactionOptions: {
      headroomTokens: 65536,
      maxSummaryTokens: 1000,
      compactionRetries: 0,
      maxOverflowRetries: 0
    }
  });
  const result = await send(env, '触发溢出但不允许恢复');
  assert.equal(result.status, 'error');
  assert.equal(result.error.category, 'CONTEXT_WINDOW_EXCEEDED');
  assert.equal(fake.requests.length, 1);
  const events = await env.store.listEvents(env.session.id);
  assert.equal(events.some((e) => e.type === 'compaction.start'), false);
  assert.equal(events.some((e) => e.type === 'compaction.summary'), false);
});

test('摘要响应校验失败（length）仍记录 Provider usage/cache，不提交 checkpoint', async () => {
  const { AG } = loadAgent(FILES);
  const fake = makeProvider((req) => {
    if (summaryTextOf(req)) {
      return makeResponse('partial summary', {
        finishReason: 'length',
        usage: {
          promptTokens: 999,
          completionTokens: 77,
          totalTokens: 1076,
          cachedPromptTokens: 500,
          reasoningTokens: null
        }
      });
    }
    return makeResponse('回答'.repeat(300));
  });
  const env = await makeService(AG, fake.provider, {
    contextWindow: 200000,
    maxOutputTokens: 1000,
    compactionOptions: { headroomTokens: 65536, maxSummaryTokens: 1000, compactionRetries: 0 }
  });
  assert.equal((await send(env, '历史一'.repeat(200))).status, 'done');
  assert.equal((await send(env, '历史二'.repeat(200))).status, 'done');
  const result = await env.service.compact(env.session.id);
  assert.equal(result.compacted, false);
  assert.ok(result.error);
  const events = await env.store.listEvents(env.session.id);
  const ends = events.filter((e) => e.type === 'compaction.end');
  assert.equal(ends.length, 1);
  assert.equal(ends[0].data.ok, false);
  assert.equal(ends[0].data.usage.promptTokens, 999);
  assert.equal(ends[0].data.usage.cachedPromptTokens, 500);
  assert.equal(events.some((e) => e.type === 'compaction.summary'), false);
  const ctx = await env.service.getContext(env.session.id);
  assert.equal(ctx.usage.session.usageCount, 3);
  assert.equal(ctx.usage.session.promptTokens, 1199);
});

test('retainTokens / retainRatio 切换互斥：后设置的保留形式清掉旧形式', async () => {
  const { AG } = loadAgent(FILES);
  const fake = makeProvider(() => makeResponse('ok'));
  const env = await makeService(AG, fake.provider, {
    contextWindow: 100000,
    maxOutputTokens: 1000
  });
  env.service.configure({ compactionOptions: { retainTokens: 1234 } });
  let opts = env.service.getRuntime().compactionOptions;
  assert.equal(opts.retainTokens, 1234);
  assert.equal(Object.prototype.hasOwnProperty.call(opts, 'retainRatio'), false);
  env.service.configure({ compactionOptions: { retainRatio: 0.2 } });
  opts = env.service.getRuntime().compactionOptions;
  assert.equal(opts.retainRatio, 0.2);
  assert.equal(Object.prototype.hasOwnProperty.call(opts, 'retainTokens'), false);
  assert.throws(
    () => env.service.configure({ compactionOptions: { retainTokens: 1, retainRatio: 0.2 } }),
    (e) => e.code === 'EINVAL'
  );
});
