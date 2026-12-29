import test from 'node:test';
import assert from 'node:assert/strict';
import { loadAgent } from './_load-agent.mjs';

const FILES = [
  'util.js',
  'session-store.js',
  'providers/openai.js',
  'context/token-meter.js'
];

function setup() {
  return loadAgent(FILES).AG;
}

function baseEvents() {
  return [
    {
      seq: 1,
      type: 'run.started',
      runId: 'run1',
      at: '2026-01-01T00:00:01.000Z',
      data: { agentId: 'root', depth: 0 }
    },
    {
      seq: 2,
      type: 'user.message',
      runId: 'run1',
      at: '2026-01-01T00:00:02.000Z',
      data: { content: 'hello' }
    },
    {
      seq: 3,
      type: 'context.request',
      runId: 'run1',
      at: '2026-01-01T00:00:03.000Z',
      data: {
        purpose: 'assistant',
        requestId: 'req1',
        agentId: 'root',
        depth: 0,
        estimatedPromptTokens: 100,
        systemTokens: 30,
        toolsTokens: 20,
        messageTokens: 50
      }
    },
    {
      seq: 4,
      type: 'assistant.message',
      runId: 'run1',
      at: '2026-01-01T00:00:04.000Z',
      data: {
        content: 'hi',
        reasoning: '',
        toolCalls: [],
        finishReason: 'stop',
        requestId: 'req1',
        usage: {
          promptTokens: 110,
          completionTokens: 5,
          totalTokens: 115,
          cachedPromptTokens: 40,
          reasoningTokens: null
        }
      }
    }
  ];
}

test('token-meter: contextDefaults 与稳定 contextHash', () => {
  const AG = setup();
  assert.equal(AG.contextDefaults.thresholdRatio, 0.8);
  assert.equal(AG.contextDefaults.headroomTokens, 65536);
  assert.equal(AG.contextDefaults.retainRatio, 0.16);
  assert.equal(AG.contextDefaults.maxSummaryTokens, 65536);
  assert.equal(AG.contextDefaults.compactionRetries, 1);
  assert.equal(AG.contextDefaults.maxOverflowRetries, 1);

  assert.equal(AG.contextHash('abc'), AG.contextHash('abc'));
  assert.match(AG.contextHash('abc'), /^fnv1a32:[0-9a-f]{8}:3$/);
  assert.match(AG.contextHash('abcd'), /:4$/);
  assert.notEqual(AG.contextHash('abc'), AG.contextHash('abcd'));
});

test('token-meter: 文本/内容/消息/toolCalls/reasoning/tools 估算公式', () => {
  const AG = setup();
  assert.equal(AG.estimateTextTokens(''), 0);
  assert.equal(AG.estimateTextTokens('abcd'), 1);
  assert.equal(AG.estimateTextTokens('abcde'), 2);

  assert.equal(AG.estimateContentTokens('abcd'), 5);
  assert.equal(AG.estimateContentTokens([
    { type: 'text', text: 'abcd' },
    { type: 'reasoning', text: 'abcdefgh' }
  ]), 5 + 6);
  const image = { type: 'image', url: 'x' };
  assert.equal(AG.estimateContentTokens([image]), 1200);
  // 图片块即使没有 base64 也按图计；estimatedTokens 优先。
  assert.equal(
    AG.estimateContentTokens([{ type: 'image', image: { ws: 'default', path: '/a.png', version: 1 } }]),
    1200
  );
  assert.equal(
    AG.estimateContentTokens([{ type: 'image', estimatedTokens: 321 }]),
    321
  );
  const textOnly = { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'hello' }] };
  const withImage = {
    role: 'tool',
    toolCallId: 'c1',
    content: [
      { type: 'text', text: 'hello' },
      { type: 'image', image: { ws: 'default', path: '/a.png', version: 1, mime: 'image/png' } }
    ]
  };
  assert.equal(
    AG.estimateMessageTokens(withImage) - AG.estimateMessageTokens(textOnly),
    1200
  );

  // system：trim 后文本，空为 0，不加块开销。
  assert.equal(AG.estimateSystemTokens('   '), 0);
  assert.equal(AG.estimateSystemTokens('  abcd  '), 5);
  assert.equal(AG.estimateSystemTokens({ role: 'system', content: '  abcd  ' }), 5);
  assert.equal(AG.estimateSystemTokens({
    role: 'system',
    content: [{ type: 'text', text: ' abcd ' }, { type: 'text', text: 'efgh' }]
  }), 7);
  assert.equal(AG.estimateMessageTokens({ role: 'system', content: '  abcd  ' }), 5);

  // 用户消息：字符串 content 一个 text 块 + 角色框架。
  assert.equal(AG.estimateMessageTokens({ role: 'user', content: 'abcd' }), 9);

  const call = { name: 'read', arguments: '{}' };
  const assistant = {
    role: 'assistant',
    content: 'abcd',
    reasoning: 'abcdefgh',
    toolCalls: [call]
  };
  // content 5 + role 4 + call(1 + 1 + 4)
  assert.equal(AG.estimateMessageTokens(assistant), 15);
  assert.equal(AG.estimateMessageTokens(assistant, { includeReasoning: true }), 21);
  assert.equal(AG.estimateMessageTokens({
    role: 'assistant',
    content: '',
    toolCalls: [{ name: 'x', arguments: { a: 1 } }]
  }), 4 + 4 + 1 + 2 + 4);

  assert.equal(AG.estimateToolsTokens(null), 0);
  assert.equal(AG.estimateToolsTokens([]), 0);
  const tools = [{ type: 'function', function: { name: 'x' } }];
  assert.equal(
    AG.estimateToolsTokens(tools),
    4 + Math.ceil(JSON.stringify(tools).length / 4)
  );
});

test('token-meter: usageDetails 支持归一化/DeepSeek/OpenAI/cacheWrite 与缺失 null', () => {
  const AG = setup();

  const deepseek = AG.usageDetails(null, {
    prompt_tokens: 100,
    completion_tokens: 20,
    total_tokens: 120,
    prompt_cache_hit_tokens: 30,
    prompt_cache_miss_tokens: 70,
    completion_tokens_details: { reasoning_tokens: 5 }
  });
  assert.equal(deepseek.promptTokens, 100);
  assert.equal(deepseek.completionTokens, 20);
  assert.equal(deepseek.totalTokens, 120);
  assert.equal(deepseek.cachedPromptTokens, 30);
  assert.equal(deepseek.cacheReadTokens, 30);
  assert.equal(deepseek.cacheWriteTokens, null);
  assert.equal(deepseek.uncachedInputTokens, 70);
  assert.equal(deepseek.outputTokens, 20);
  assert.equal(deepseek.reasoningTokens, 5);

  const openai = AG.usageDetails(null, {
    prompt_tokens: 200,
    completion_tokens: 50,
    total_tokens: 250,
    prompt_tokens_details: { cached_tokens: 80, cache_write_tokens: 10 }
  });
  assert.equal(openai.cachedPromptTokens, 80);
  assert.equal(openai.cacheReadTokens, 80);
  assert.equal(openai.cacheWriteTokens, 10);
  assert.equal(openai.uncachedInputTokens, 110);
  assert.equal(openai.reasoningTokens, null);

  const cacheWrite = AG.usageDetails({
    promptTokens: 100,
    completionTokens: 5,
    totalTokens: 120,
    cachedPromptTokens: 20,
    cacheWriteTokens: 15,
    reasoningTokens: 2
  });
  assert.equal(cacheWrite.cacheWriteTokens, 15);
  assert.equal(cacheWrite.uncachedInputTokens, 65);
  assert.equal(cacheWrite.outputTokens, 5);
  assert.equal(cacheWrite.reasoningTokens, 2);

  const anthropicLike = AG.usageDetails(null, {
    prompt_tokens: 60,
    completion_tokens: 4,
    prompt_cache_hit_tokens: 20,
    cache_creation_input_tokens: 10
  });
  assert.equal(anthropicLike.cacheReadTokens, 20);
  assert.equal(anthropicLike.cacheWriteTokens, 10);
  assert.equal(anthropicLike.uncachedInputTokens, 30);

  const missDerived = AG.usageDetails({ promptTokens: 100 }, { prompt_cache_miss_tokens: 30 });
  assert.equal(missDerived.cachedPromptTokens, 70);
  assert.equal(missDerived.uncachedInputTokens, 30);

  const normalizedNullFallsBackToRaw = AG.usageDetails(
    { promptTokens: 50, completionTokens: 1, totalTokens: 51, cachedPromptTokens: null },
    { prompt_cache_hit_tokens: 10 }
  );
  assert.equal(normalizedNullFallsBackToRaw.cacheReadTokens, 10);
  assert.equal(normalizedNullFallsBackToRaw.uncachedInputTokens, 40);

  const zero = AG.usageDetails({
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    cachedPromptTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0
  });
  assert.equal(zero.promptTokens, 0);
  assert.equal(zero.completionTokens, 0);
  assert.equal(zero.totalTokens, 0);
  assert.equal(zero.cacheReadTokens, 0);
  assert.equal(zero.uncachedInputTokens, 0);

  const missing = AG.usageDetails(null, null);
  assert.deepEqual(JSON.parse(JSON.stringify(missing)), {
    promptTokens: null,
    completionTokens: null,
    totalTokens: null,
    cachedPromptTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    uncachedInputTokens: null,
    outputTokens: null,
    reasoningTokens: null
  });
  // prompt 已知但 cacheRead 未知：不能把缺失 cache 当 0。
  assert.equal(AG.usageDetails({ promptTokens: 100 }).uncachedInputTokens, null);
});

test('token-meter: resolveContextBudget 公式、reserved 优先级与显式 retainTokens', () => {
  const AG = setup();
  const budget = AG.resolveContextBudget({
    contextWindow: 1048576,
    maxOutputTokens: 256000
  });
  assert.equal(budget.available, true);
  assert.equal(budget.contextWindow, 1048576);
  assert.equal(budget.reservedOutputTokens, 256000);
  assert.equal(budget.messageBudgetTokens, 792576);
  assert.equal(budget.headroomTokens, 65536);
  assert.equal(budget.thresholdRatio, 0.8);
  assert.equal(budget.retainRatio, 0.16);
  assert.equal(budget.thresholdTokens, 727040);
  assert.equal(budget.retainTokens, 126812);
  assert.equal(budget.maxSummaryTokens, 65536);
  assert.equal(budget.compactionRetries, 1);
  assert.equal(budget.maxOverflowRetries, 1);

  const reservedPriority = AG.resolveContextBudget({
    contextWindow: 100000,
    reservedOutputTokens: 1000,
    maxOutputTokens: 9000,
    headroomTokens: 0
  });
  assert.equal(reservedPriority.available, true);
  assert.equal(reservedPriority.reservedOutputTokens, 1000);
  assert.equal(reservedPriority.messageBudgetTokens, 99000);
  assert.equal(reservedPriority.thresholdTokens, 80000);
  assert.equal(reservedPriority.retainTokens, 15840);

  const explicitRetain = AG.resolveContextBudget({
    contextWindow: 100000,
    maxOutputTokens: 1000,
    headroomTokens: 0,
    retainTokens: 1234
  });
  assert.equal(explicitRetain.available, true);
  assert.equal(explicitRetain.retainTokens, 1234);
  assert.equal(explicitRetain.retainRatio, null);

  const input = {
    contextWindow: 100000,
    maxOutputTokens: 1000,
    headroomTokens: 0,
    retainTokens: 1234
  };
  const before = JSON.stringify(input);
  AG.resolveContextBudget(input);
  assert.equal(JSON.stringify(input), before);
});

test('token-meter: resolveContextBudget 小窗口/非法输入返回 EINVAL 不抛异常', () => {
  const AG = setup();
  for (const bad of [
    { contextWindow: 8192, maxOutputTokens: 1000 },
    { contextWindow: 0, maxOutputTokens: 1000 },
    { contextWindow: -1, maxOutputTokens: 1000 },
    { contextWindow: 3.5, maxOutputTokens: 1000 },
    { contextWindow: '100', maxOutputTokens: 1000 },
    { contextWindow: 1000, reservedOutputTokens: -1 },
    { contextWindow: 1000, headroomTokens: -1 },
    { contextWindow: 1000, headroomTokens: 0, retainTokens: 800 }
  ]) {
    let result;
    assert.doesNotThrow(() => { result = AG.resolveContextBudget(bad); });
    assert.equal(result.available, false);
    assert.ok(result.error);
    assert.equal(result.error.code, 'EINVAL');
    assert.equal(typeof result.error.message, 'string');
  }
  assert.equal(AG.resolveContextBudget(null).available, false);
});

test('token-meter: projectContext breakdown、provider anchor 与 surface delta', () => {
  const AG = setup();
  const events = baseEvents();
  const options = {
    contextWindow: 1000,
    maxOutputTokens: 100,
    headroomTokens: 0,
    thresholdRatio: 0.8,
    retainRatio: 0.1
  };
  const beforeEvents = JSON.stringify(events);
  const beforeOptions = JSON.stringify(options);
  const result = AG.projectContext(events, options);

  assert.equal(result.logRevision, 4);
  assert.equal(result.context.available, true);
  assert.equal(result.context.budgetAvailable, true);
  assert.equal(result.context.contextWindow, 1000);
  assert.equal(result.context.reservedOutputTokens, 100);
  assert.equal(result.context.headroomTokens, 0);
  assert.equal(result.context.thresholdTokens, 800);
  assert.equal(result.context.retainTokens, 90);
  assert.equal(result.context.breakdown.systemTokens, 30);
  assert.equal(result.context.breakdown.toolsTokens, 20);
  assert.equal(result.context.breakdown.messageTokens, 19);
  assert.equal(result.context.estimatedTokens, 69);
  assert.equal(result.context.pressureSource, 'provider');
  assert.equal(result.context.pressureTokens, 110);
  assert.equal(result.context.projectedTokens, 79);
  assert.equal(result.context.pressureRatio, 79 / 1000);

  const session = result.usage.session;
  assert.equal(session.requestCount, 1);
  assert.equal(session.usageCount, 1);
  assert.equal(session.complete, true);
  assert.equal(session.promptTokens, 110);
  assert.equal(session.cachedPromptTokens, 40);
  assert.equal(session.cacheReadTokens, 40);
  assert.equal(session.cacheWriteTokens, null);
  assert.equal(session.uncachedInputTokens, 70);
  assert.equal(session.outputTokens, 5);
  assert.equal(session.reasoningTokens, null);
  assert.equal(session.totalTokens, 115);
  assert.equal(session.cacheHitRate, 40 / 110);
  assert.equal(session.cacheReadAvailable, true);
  assert.equal(session.cacheWriteAvailable, false);
  assert.equal(session.incomplete, false);

  assert.equal(result.usage.agents.length, 1);
  assert.equal(result.usage.agents[0].agentId, 'root');
  assert.equal(result.usage.agents[0].depth, 0);
  assert.equal(result.usage.agents[0].requestCount, 1);
  assert.equal(result.usage.agents[0].usageCount, 1);
  assert.equal(result.usage.agents[0].promptTokens, 110);
  assert.equal(result.usage.agents[0].cacheHitRate, 40 / 110);

  assert.equal(result.cache.hitRate, 40 / 110);
  assert.equal(result.cache.cacheReadTokens, 40);
  assert.equal(result.cache.uncachedInputTokens, 70);
  assert.equal(result.cache.cacheWriteTokens, null);
  assert.equal(result.cache.available, true);
  assert.equal(result.cache.complete, true);
  assert.equal(result.cache.resetCount, 0);
  assert.equal(result.cache.lastReset, null);
  assert.equal(result.compaction.summaryCount, 0);
  assert.equal(result.compaction.pruneCount, 0);
  assert.equal(result.compaction.totalSavedTokens, 0);
  assert.equal(result.compaction.last, null);
  assert.equal(result.lastRequest.requestId, 'req1');
  assert.equal(result.lastRequest.agentId, 'root');
  assert.equal(result.lastRequest.depth, 0);
  assert.equal(result.lastRequest.estimatedPromptTokens, 100);
  assert.equal(result.lastRequest.systemTokens, 30);
  assert.equal(result.lastRequest.toolsTokens, 20);
  assert.equal(result.lastRequest.usage.promptTokens, 110);

  assert.doesNotThrow(() => JSON.stringify(result));
  assert.equal(JSON.stringify(events), beforeEvents);
  assert.equal(JSON.stringify(options), beforeOptions);

  // 追加一条新消息：provider anchor 不动，projected 只跟随表面增量。
  const grown = baseEvents().concat([{
    seq: 5,
    type: 'user.message',
    runId: 'run1',
    at: '2026-01-01T00:00:05.000Z',
    data: { content: 'abcd' }
  }]);
  const grownBefore = JSON.stringify(grown);
  const next = AG.projectContext(grown, options);
  assert.equal(next.context.breakdown.messageTokens, 28);
  assert.equal(next.context.estimatedTokens, 78);
  assert.equal(next.context.pressureSource, 'provider');
  assert.equal(next.context.pressureTokens, 110);
  assert.equal(next.context.projectedTokens, 88);
  assert.equal(JSON.stringify(grown), grownBefore);
});

test('token-meter: projectContext 的 systemPrompt/modelTools 当前估算覆盖 request 快照', () => {
  const AG = setup();
  const events = baseEvents();
  const result = AG.projectContext(events, {
    contextWindow: 1000,
    maxOutputTokens: 100,
    headroomTokens: 0,
    thresholdRatio: 0.8,
    retainRatio: 0.1,
    systemPrompt: 'abcd',
    modelTools: []
  });
  assert.equal(result.context.breakdown.systemTokens, 5);
  assert.equal(result.context.breakdown.toolsTokens, 0);
  assert.equal(result.context.breakdown.messageTokens, 19);
  assert.equal(result.context.estimatedTokens, 24);
  // anchor 仍用 request 时的 estimatedPromptTokens=100 做表面增量基准。
  assert.equal(result.context.pressureSource, 'provider');
  assert.equal(result.context.pressureTokens, 110);
  assert.equal(result.context.projectedTokens, 34);
});

test('token-meter: request 触发的 cache.reset 使 provider anchor 回退估算', () => {
  const AG = setup();
  const events = baseEvents().concat([{
    seq: 5,
    type: 'cache.reset',
    runId: 'run1',
    at: '2026-01-01T00:00:05.000Z',
    data: {
      requestId: 'req2',
      reason: 'system-prompt',
      trigger: 'request',
      from: { systemHash: 'old' },
      to: { systemHash: 'new' }
    }
  }]);
  const result = AG.projectContext(events, {
    contextWindow: 1000,
    maxOutputTokens: 100,
    headroomTokens: 0,
    thresholdRatio: 0.8,
    retainRatio: 0.1
  });
  assert.equal(result.context.pressureSource, 'estimated');
  assert.equal(result.context.pressureTokens, 69);
  assert.equal(result.context.projectedTokens, 69);
  assert.equal(result.context.estimatedTokens, 69);
  assert.equal(result.cache.resetCount, 1);
  assert.equal(result.cache.lastReset.trigger, 'request');
  assert.equal(result.cache.lastReset.reason, 'system-prompt');
  assert.equal(result.cache.lastReset.from.systemHash, 'old');
  assert.equal(result.cache.lastReset.to.systemHash, 'new');
  assert.equal(result.cache.lastReset.seq, 5);
});

test('token-meter: compaction 触发的 cache.reset 不破坏 provider anchor，并汇总压缩 usage/节省', () => {
  const AG = setup();
  const events = baseEvents().concat([
    {
      seq: 5,
      type: 'compaction.summary',
      runId: 'run1',
      at: '2026-01-01T00:00:05.000Z',
      data: {
        compactionId: 'c1',
        trigger: 'pressure',
        agentId: 'root',
        depth: 0,
        summary: 'abcd',
        summaryTokens: 12,
        savedTokens: 30,
        shadowedTokenCount: 50,
        usage: {
          promptTokens: 10,
          completionTokens: 2,
          totalTokens: 12,
          cachedPromptTokens: null,
          reasoningTokens: null
        }
      }
    },
    {
      seq: 6,
      type: 'cache.reset',
      runId: 'run1',
      at: '2026-01-01T00:00:06.000Z',
      data: {
        compactionId: 'c1',
        reason: 'compaction',
        trigger: 'compaction',
        from: 'history',
        to: 'checkpoint'
      }
    },
    {
      seq: 7,
      type: 'compaction.end',
      runId: 'run1',
      at: '2026-01-01T00:00:07.000Z',
      data: {
        compactionId: 'c1',
        trigger: 'pressure',
        ok: true,
        changed: true,
        savedTokens: 30
      }
    }
  ]);
  const result = AG.projectContext(events, {
    contextWindow: 1000,
    maxOutputTokens: 100,
    headroomTokens: 0,
    thresholdRatio: 0.8,
    retainRatio: 0.1
  });

  // compaction.summary 插入了 checkpoint user 消息；surface delta 反映 19 -> 28。
  assert.equal(result.context.breakdown.messageTokens, 28);
  assert.equal(result.context.estimatedTokens, 78);
  assert.equal(result.context.pressureSource, 'provider');
  assert.equal(result.context.pressureTokens, 110);
  assert.equal(result.context.projectedTokens, 88);
  assert.equal(result.cache.resetCount, 1);
  assert.equal(result.cache.lastReset.trigger, 'compaction');
  assert.equal(result.cache.lastReset.reason, 'compaction');

  // regular context.request 1 + 压缩尝试 1；assistant usage 1 + summary usage 1。
  assert.equal(result.usage.session.requestCount, 2);
  assert.equal(result.usage.session.usageCount, 2);
  assert.equal(result.usage.session.complete, true);
  assert.equal(result.usage.session.promptTokens, 120);
  assert.equal(result.usage.session.cacheReadTokens, 40);
  assert.equal(result.usage.session.cacheHitRate, null);

  assert.equal(result.compaction.summaryCount, 1);
  assert.equal(result.compaction.pruneCount, 0);
  assert.equal(result.compaction.totalSavedTokens, 30);
  assert.equal(result.compaction.last.type, 'compaction.end');
  assert.equal(result.compaction.last.compactionId, 'c1');
  assert.equal(result.compaction.last.savedTokens, 30);
  assert.equal(result.compaction.last.summaryChars, 4);
  assert.equal(result.compaction.last.summaryTokens, 12);
});

test('token-meter: 缺失 usage 或缺失 cache 时 cacheHitRate 为 null', () => {
  const AG = setup();
  const options = {
    contextWindow: 1000,
    maxOutputTokens: 100,
    headroomTokens: 0,
    thresholdRatio: 0.8,
    retainRatio: 0.1
  };

  // 完全没有 assistant usage。
  const noUsageEvents = baseEvents().slice(0, 3);
  const noUsage = AG.projectContext(noUsageEvents, options);
  assert.equal(noUsage.context.pressureSource, 'estimated');
  assert.equal(noUsage.context.pressureTokens, 60);
  assert.equal(noUsage.context.projectedTokens, 60);
  assert.equal(noUsage.usage.session.requestCount, 1);
  assert.equal(noUsage.usage.session.usageCount, 0);
  assert.equal(noUsage.usage.session.complete, false);
  assert.equal(noUsage.usage.session.incomplete, true);
  assert.equal(noUsage.usage.session.promptTokens, null);
  assert.equal(noUsage.usage.session.cacheHitRate, null);
  assert.equal(noUsage.cache.hitRate, null);
  assert.equal(noUsage.cache.available, false);
  assert.equal(noUsage.cache.complete, false);
  assert.equal(noUsage.cache.cacheReadTokens, null);
  assert.equal(noUsage.cache.uncachedInputTokens, null);
  assert.equal(noUsage.cache.cacheWriteTokens, null);

  // usage 存在但没有 cacheRead：prompt/total 可汇总，cache 相关保持 null。
  const events = baseEvents();
  events[3].data.usage = {
    promptTokens: 110,
    completionTokens: 5,
    totalTokens: 115
  };
  const partial = AG.projectContext(events, options);
  assert.equal(partial.usage.session.usageCount, 1);
  assert.equal(partial.usage.session.promptTokens, 110);
  assert.equal(partial.usage.session.complete, true);
  assert.equal(partial.usage.session.incomplete, true);
  assert.equal(partial.usage.session.cacheReadTokens, null);
  assert.equal(partial.usage.session.cacheWriteTokens, null);
  assert.equal(partial.usage.session.uncachedInputTokens, null);
  assert.equal(partial.usage.session.cacheHitRate, null);
  assert.equal(partial.usage.session.cacheReadAvailable, false);
  assert.equal(partial.usage.session.cacheWriteAvailable, false);
  assert.equal(partial.cache.hitRate, null);
  assert.equal(partial.cache.available, false);
  assert.equal(partial.cache.complete, false);
  // provider anchor 仍可用（prompt 与 request 估算都已知）。
  assert.equal(partial.context.pressureSource, 'provider');
  assert.equal(partial.context.pressureTokens, 110);
});

test('token-meter: per-agent 分组，compaction.start/summary/end usage 计入且不重复尝试', () => {
  const AG = setup();
  const events = [
    {
      seq: 1,
      type: 'run.started',
      runId: 'run1',
      at: '2026-01-01T00:00:01.000Z',
      data: { agentId: 'root', depth: 0 }
    },
    {
      seq: 2,
      type: 'run.started',
      runId: 'run2',
      at: '2026-01-01T00:00:02.000Z',
      data: { agentId: 'helper', depth: 1 }
    },
    {
      seq: 3,
      type: 'context.request',
      runId: 'run1',
      at: '2026-01-01T00:00:03.000Z',
      data: {
        requestId: 'req1',
        purpose: 'assistant',
        estimatedPromptTokens: 100,
        systemTokens: 10,
        toolsTokens: 0
      }
    },
    {
      seq: 4,
      type: 'assistant.message',
      runId: 'run1',
      at: '2026-01-01T00:00:04.000Z',
      data: {
        content: 'ok',
        reasoning: '',
        toolCalls: [],
        requestId: 'req1',
        usage: {
          promptTokens: 120,
          completionTokens: 10,
          totalTokens: 130,
          cachedPromptTokens: 20,
          reasoningTokens: null
        }
      }
    },
    {
      seq: 5,
      type: 'context.request',
      runId: 'run2',
      at: '2026-01-01T00:00:05.000Z',
      data: {
        requestId: 'req2',
        purpose: 'assistant',
        estimatedPromptTokens: 40,
        systemTokens: 0,
        toolsTokens: 0
      }
    },
    {
      seq: 6,
      type: 'assistant.message',
      runId: 'run2',
      at: '2026-01-01T00:00:06.000Z',
      data: {
        content: 'ok',
        reasoning: '',
        toolCalls: [],
        requestId: 'req2',
        usage: {
          promptTokens: 45,
          completionTokens: 5,
          totalTokens: 50,
          cachedPromptTokens: 10,
          reasoningTokens: null
        }
      }
    },
    {
      seq: 7,
      type: 'compaction.start',
      runId: 'run1',
      at: '2026-01-01T00:00:07.000Z',
      data: {
        compactionId: 'c1',
        trigger: 'pressure',
        agentId: 'root',
        depth: 0,
        thresholdTokens: 800,
        retainTokens: 100,
        pressureTokens: 130,
        contextWindow: 1000
      }
    },
    {
      seq: 8,
      type: 'compaction.summary',
      runId: 'run1',
      at: '2026-01-01T00:00:08.000Z',
      data: {
        compactionId: 'c1',
        trigger: 'pressure',
        agentId: 'root',
        depth: 0,
        summary: 'abcd',
        shadowedSeqs: [],
        shadowedRange: { startSeq: -1, endSeq: -1 },
        summaryTokens: 12,
        savedTokens: 30,
        usage: {
          promptTokens: 10,
          completionTokens: 2,
          totalTokens: 12,
          cachedPromptTokens: null,
          reasoningTokens: null
        }
      }
    },
    {
      seq: 9,
      type: 'compaction.end',
      runId: 'run1',
      at: '2026-01-01T00:00:09.000Z',
      data: {
        compactionId: 'c1',
        trigger: 'pressure',
        ok: true,
        changed: true,
        savedTokens: 30,
        usageBreakdown: {
          promptTokens: 11,
          completionTokens: 3,
          totalTokens: 14,
          cachedPromptTokens: 5,
          cacheWriteTokens: 0,
          uncachedInputTokens: 6,
          outputTokens: 3,
          reasoningTokens: 1
        }
      }
    }
  ];
  const before = JSON.stringify(events);
  const result = AG.projectContext(events, {
    contextWindow: 1000,
    maxOutputTokens: 100,
    headroomTokens: 0,
    thresholdRatio: 0.8,
    retainRatio: 0.1
  });
  assert.equal(JSON.stringify(events), before);
  assert.equal(result.logRevision, 9);
  assert.equal(result.context.pressureSource, 'provider');
  assert.equal(result.context.pressureTokens, 45);
  assert.equal(result.context.projectedTokens, 32);

  const session = result.usage.session;
  assert.equal(session.requestCount, 3); // 2 regular context.request + 1 compaction attempt
  assert.equal(session.usageCount, 4);
  assert.equal(session.complete, true);
  assert.equal(session.incomplete, true); // summary 缺 cacheRead
  assert.equal(session.promptTokens, 186);
  assert.equal(session.totalTokens, 206);
  assert.equal(session.cachedPromptTokens, 35);
  assert.equal(session.cacheWriteTokens, 0);
  assert.equal(session.uncachedInputTokens, 141);
  assert.equal(session.outputTokens, 20);
  assert.equal(session.reasoningTokens, 1);
  assert.equal(session.cacheHitRate, null);
  assert.equal(session.cacheReadAvailable, true);
  assert.equal(session.cacheWriteAvailable, true);

  const agents = result.usage.agents;
  assert.equal(agents.length, 2);
  const root = agents.find((a) => a.agentId === 'root');
  const helper = agents.find((a) => a.agentId === 'helper');
  assert.ok(root);
  assert.ok(helper);
  assert.equal(root.depth, 0);
  assert.equal(root.requestCount, 2);
  assert.equal(root.usageCount, 3);
  assert.equal(root.complete, true);
  assert.equal(root.promptTokens, 141);
  assert.equal(root.totalTokens, 156);
  assert.equal(root.cachedPromptTokens, 25);
  assert.equal(root.cacheWriteTokens, 0);
  assert.equal(root.uncachedInputTokens, 106);
  assert.equal(root.outputTokens, 15);
  assert.equal(root.reasoningTokens, 1);
  assert.equal(root.cacheHitRate, null);
  assert.equal(root.incomplete, true);

  assert.equal(helper.depth, 1);
  assert.equal(helper.requestCount, 1);
  assert.equal(helper.usageCount, 1);
  assert.equal(helper.complete, true);
  assert.equal(helper.promptTokens, 45);
  assert.equal(helper.totalTokens, 50);
  assert.equal(helper.cachedPromptTokens, 10);
  assert.equal(helper.cacheWriteTokens, null);
  assert.equal(helper.uncachedInputTokens, 35);
  assert.equal(helper.outputTokens, 5);
  assert.equal(helper.reasoningTokens, null);
  assert.equal(helper.cacheHitRate, 10 / 45);
  assert.equal(helper.cacheReadAvailable, true);
  assert.equal(helper.cacheWriteAvailable, false);
  assert.equal(helper.incomplete, false);

  assert.equal(result.cache.hitRate, null);
  assert.equal(result.cache.cacheReadTokens, 35);
  assert.equal(result.cache.uncachedInputTokens, 141);
  assert.equal(result.cache.cacheWriteTokens, 0);
  assert.equal(result.cache.available, true);
  assert.equal(result.cache.complete, false);

  assert.equal(result.compaction.summaryCount, 1);
  assert.equal(result.compaction.pruneCount, 0);
  assert.equal(result.compaction.totalSavedTokens, 30);
  assert.equal(result.compaction.last.type, 'compaction.end');
  assert.equal(result.compaction.last.compactionId, 'c1');
  assert.equal(result.compaction.last.savedTokens, 30);
  assert.equal(result.compaction.last.summaryChars, 4);
  assert.equal(result.compaction.last.summaryTokens, 12);
  assert.equal(result.compaction.last.trigger, 'pressure');

  assert.equal(result.lastRequest.requestId, 'req2');
  assert.equal(result.lastRequest.agentId, 'helper');
  assert.equal(result.lastRequest.depth, 1);
  assert.equal(result.lastRequest.estimatedPromptTokens, 40);
  assert.equal(result.lastRequest.usage.promptTokens, 45);
});

test('token-meter: 空事件 source=none，prune 计入 pruneCount 与 totalSavedTokens', () => {
  const AG = setup();
  const empty = AG.projectContext([], {
    contextWindow: 1000,
    maxOutputTokens: 100,
    headroomTokens: 0,
    thresholdRatio: 0.8,
    retainRatio: 0.1
  });
  assert.equal(empty.logRevision, 0);
  assert.equal(empty.context.pressureSource, 'none');
  assert.equal(empty.context.pressureTokens, 0);
  assert.equal(empty.context.projectedTokens, 0);
  assert.equal(empty.context.estimatedTokens, 0);
  assert.equal(empty.context.breakdown.systemTokens, 0);
  assert.equal(empty.context.breakdown.toolsTokens, 0);
  assert.equal(empty.context.breakdown.messageTokens, 0);
  assert.equal(empty.usage.session.requestCount, 0);
  assert.equal(empty.usage.session.usageCount, 0);
  assert.equal(empty.usage.session.complete, false);
  assert.equal(empty.usage.agents.length, 0);
  assert.equal(empty.lastRequest, null);

  const events = baseEvents().concat([
    {
      seq: 5,
      type: 'compaction.prune',
      runId: 'run1',
      at: '2026-01-01T00:00:05.000Z',
      data: {
        compactionId: 'c2',
        trigger: 'pressure',
        savedTokens: 25
      }
    },
    {
      seq: 6,
      type: 'compaction.end',
      runId: 'run1',
      at: '2026-01-01T00:00:06.000Z',
      data: {
        compactionId: 'c2',
        trigger: 'pressure',
        ok: true,
        changed: true,
        savedTokens: 25
      }
    }
  ]);
  const pruned = AG.projectContext(events, { contextWindow: 1000, maxOutputTokens: 100, headroomTokens: 0 });
  assert.equal(pruned.compaction.pruneCount, 1);
  assert.equal(pruned.compaction.summaryCount, 0);
  assert.equal(pruned.compaction.totalSavedTokens, 25);
  assert.equal(pruned.compaction.last.type, 'compaction.end');
  assert.equal(pruned.compaction.last.compactionId, 'c2');
  assert.equal(pruned.compaction.last.savedTokens, 25);
  assert.equal(pruned.compaction.last.summaryChars, null);
});

test('token-meter: 失败的 compaction.end 不覆盖上一次成功的 last', () => {
  const AG = setup();
  const events = [
    { seq: 1, type: 'run.started', runId: 'r1', data: { agentId: 'root', depth: 0 } },
    { seq: 2, type: 'compaction.start', runId: 'r1', data: { compactionId: 'c1', trigger: 'pressure', agentId: 'root', depth: 0 } },
    {
      seq: 3,
      type: 'compaction.summary',
      runId: 'r1',
      data: {
        compactionId: 'c1',
        trigger: 'pressure',
        agentId: 'root',
        summary: 'abcd',
        savedTokens: 30,
        summaryTokens: 12
      }
    },
    {
      seq: 4,
      type: 'compaction.end',
      runId: 'r1',
      data: { compactionId: 'c1', trigger: 'pressure', ok: true, compacted: true, savedTokens: 30 }
    },
    { seq: 5, type: 'compaction.start', runId: 'r2', data: { compactionId: 'c2', trigger: 'pressure', agentId: 'root', depth: 0 } },
    {
      seq: 6,
      type: 'compaction.end',
      runId: 'r2',
      data: { compactionId: 'c2', trigger: 'pressure', ok: false, compacted: false, reason: 'no_safe_range' }
    }
  ];
  const result = AG.projectContext(events, {
    contextWindow: 1000,
    maxOutputTokens: 100,
    headroomTokens: 0
  });
  assert.equal(result.compaction.last.compactionId, 'c1');
  assert.equal(result.compaction.last.type, 'compaction.end');
  assert.equal(result.compaction.last.savedTokens, 30);
});
