import test from 'node:test';
import assert from 'node:assert';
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

function requestEvent(seq, data) {
  return {
    seq,
    type: 'context.request',
    at: '2026-01-01T00:00:' + String(seq).padStart(2, '0') + '.000Z',
    data
  };
}

function assistantEvent(seq, requestId, usage) {
  return {
    seq,
    type: 'assistant.message',
    at: '2026-01-01T00:00:' + String(seq).padStart(2, '0') + '.000Z',
    data: {
      content: 'ok',
      requestId,
      usage
    }
  };
}

function resetEvent(seq, data) {
  return {
    seq,
    type: 'cache.reset',
    at: '2026-01-01T00:00:' + String(seq).padStart(2, '0') + '.000Z',
    data
  };
}

function roundTrip(value) {
  return JSON.parse(JSON.stringify(value));
}

test('context-usage-trend: 逐请求样本顺序、字段、usage 绑定与 null', () => {
  const AG = setup();
  const events = [
    requestEvent(1, {
      purpose: 'assistant',
      requestId: 'req1',
      runId: 'run1',
      agentId: 'root',
      depth: 0,
      provider: 'p1',
      model: 'm1',
      contextWindow: 1000,
      systemTokens: 30,
      toolsTokens: 20,
      messageTokens: 50,
      estimatedPromptTokens: 100
    }),
    assistantEvent(2, 'req1', {
      promptTokens: 110,
      completionTokens: 5,
      totalTokens: 115,
      cachedPromptTokens: 40
    }),
    requestEvent(3, {
      purpose: 'assistant',
      requestId: 'req2',
      runId: 'run1',
      agentId: 'root',
      depth: 0,
      provider: 'p2',
      model: 'm2',
      contextWindow: 2000,
      systemTokens: 40,
      toolsTokens: 30,
      messageTokens: 30,
      estimatedPromptTokens: 100
    }),
    assistantEvent(4, 'req2', {
      prompt_tokens: 200,
      completion_tokens: 10,
      total_tokens: 210,
      prompt_cache_hit_tokens: 100,
      prompt_cache_miss_tokens: 100
    }),
    requestEvent(5, {
      purpose: 'assistant',
      requestId: 'req3',
      agentId: 'child',
      depth: 1,
      provider: 'p1',
      model: 'm1',
      contextWindow: 1000,
      systemTokens: 5,
      toolsTokens: 0,
      messageTokens: 8,
      estimatedPromptTokens: 13
    }),
    requestEvent(6, {
      purpose: 'compaction',
      requestId: 'req4',
      agentId: 'root',
      depth: 0,
      provider: 'p1',
      model: 'm1',
      contextWindow: 1000,
      systemTokens: 10,
      toolsTokens: 0,
      messageTokens: 20,
      estimatedPromptTokens: 30
    })
  ];
  const options = { contextWindow: 1000, maxOutputTokens: 100, headroomTokens: 0 };
  const beforeEvents = JSON.stringify(events);
  const beforeOptions = JSON.stringify(options);
  const result = AG.projectContext(events, options);
  const second = AG.projectContext(events, options);

  assert.equal(JSON.stringify(result), JSON.stringify(second));
  assert.equal(JSON.stringify(events), beforeEvents);
  assert.equal(JSON.stringify(options), beforeOptions);
  assert.doesNotThrow(() => JSON.stringify(result));

  const requests = result.usage.requests;
  assert.equal(requests.length, 4);
  assert.deepEqual(roundTrip(requests.map((r) => r.requestId)),
    ['req1', 'req2', 'req3', 'req4']);
  assert.deepEqual(roundTrip(requests.map((r) => r.purpose)),
    ['assistant', 'assistant', 'assistant', 'compaction']);
  assert.equal(result.usage.requestsTotal, 4);
  assert.equal(result.usage.requestsTruncated, false);
  assert.equal(result.usage.requestsOmitted, 0);

  const first = requests[0];
  assert.equal(first.requestId, 'req1');
  assert.equal(first.at, '2026-01-01T00:00:01.000Z');
  assert.equal(first.seq, 1);
  assert.equal(first.runId, 'run1');
  assert.equal(first.agentId, 'root');
  assert.equal(first.depth, 0);
  assert.equal(first.provider, 'p1');
  assert.equal(first.model, 'm1');
  assert.equal(first.contextWindow, 1000);
  assert.equal(first.systemTokens, 30);
  assert.equal(first.toolsTokens, 20);
  assert.equal(first.messageTokens, 50);
  assert.equal(first.estimatedPromptTokens, 100);
  assert.equal(first.usageCount, 1);
  assert.equal(first.usage.promptTokens, 110);
  assert.equal(first.usage.cacheReadTokens, 40);
  assert.equal(first.cacheHitRate, 40 / 110);

  const secondReq = requests[1];
  assert.equal(secondReq.cacheHitRate, 0.5);
  assert.equal(secondReq.usage.promptTokens, 200);
  assert.equal(secondReq.usage.cacheReadTokens, 100);

  const third = requests[2];
  assert.equal(third.agentId, 'child');
  assert.equal(third.depth, 1);
  assert.equal(third.usage, null);
  assert.equal(third.usageCount, 0);
  assert.equal(third.cacheHitRate, null);

  const fourth = requests[3];
  assert.equal(fourth.purpose, 'compaction');
  assert.equal(fourth.usage, null);

  // 原有聚合语义不变：4 条 context.request，2 条 assistant usage。
  assert.equal(result.usage.session.requestCount, 4);
  assert.equal(result.usage.session.usageCount, 2);
  assert.equal(result.usage.session.promptTokens, 310);
});

test('context-usage-trend: 同一 requestId 多条 usage 计 usageCount 且取最后一条', () => {
  const AG = setup();
  const events = [
    requestEvent(1, {
      purpose: 'assistant', requestId: 'reqA', agentId: 'root', depth: 0
    }),
    assistantEvent(2, 'reqA', {
      promptTokens: 100,
      completionTokens: 1,
      totalTokens: 101,
      cachedPromptTokens: 20
    }),
    assistantEvent(3, 'reqA', {
      promptTokens: 100,
      completionTokens: 7,
      totalTokens: 107,
      cachedPromptTokens: 60
    }),
    requestEvent(4, {
      purpose: 'assistant', requestId: 'reqB', agentId: 'root', depth: 0
    }),
    assistantEvent(5, 'reqB', {
      promptTokens: 50,
      completionTokens: 2,
      totalTokens: 52,
      cachedPromptTokens: 10
    }),
    // 未知 requestId 不创建样本，也不改变已有样本。
    assistantEvent(6, 'reqUnknown', {
      promptTokens: 99,
      completionTokens: 3,
      totalTokens: 102,
      cachedPromptTokens: 9
    })
  ];
  const result = AG.projectContext(events, { contextWindow: 1000, headroomTokens: 0 });
  const requests = result.usage.requests;

  assert.equal(requests.length, 2);
  assert.equal(result.usage.requestsTotal, 2);
  assert.equal(requests[0].requestId, 'reqA');
  assert.equal(requests[0].usageCount, 2);
  assert.equal(requests[0].usage.completionTokens, 7);
  assert.equal(requests[0].cacheHitRate, 60 / 100);

  assert.equal(requests[1].requestId, 'reqB');
  assert.equal(requests[1].usageCount, 1);
  assert.equal(requests[1].usage.promptTokens, 50);

  // 聚合仍计入所有 assistant usage（含未知 requestId），与样本数独立。
  assert.equal(result.usage.session.requestCount, 2);
  assert.equal(result.usage.session.usageCount, 4);
  assert.equal(result.usage.session.promptTokens, 349);
  assert.equal(result.lastRequest.requestId, 'reqB');
  assert.equal(result.lastRequest.usage.promptTokens, 50);
});

test('context-usage-trend: cache.reset 列表字段/顺序与 resetCount 语义', () => {
  const AG = setup();
  const events = [
    resetEvent(1, {
      requestId: 'req1',
      reason: 'system-prompt',
      trigger: 'request',
      from: { systemHash: 'old' },
      to: { systemHash: 'new' }
    }),
    resetEvent(2, {
      reason: 'tool-schema',
      trigger: 'request',
      from: { toolsHash: 'a', toolsCount: 1 },
      to: { toolsHash: 'b', toolsCount: 2 }
    }),
    resetEvent(3, {
      reason: 'request-config',
      trigger: 'request',
      from: { maxTokens: 100 },
      to: { maxTokens: 200 }
    }),
    resetEvent(4, {
      compactionId: 'c1',
      reason: 'compaction',
      trigger: 'compaction',
      from: 'history',
      to: 'checkpoint'
    }),
    resetEvent(5, {
      compactionId: 'c1',
      reason: 'tool-prune',
      trigger: 'tool-prune',
      from: 'tool-results',
      to: 'pruned-tool-results'
    }),
    resetEvent(6, { trigger: 'request' })
  ];
  const result = AG.projectContext(events, { contextWindow: 1000, headroomTokens: 0 });
  const resets = result.cache.resets;

  assert.equal(resets.length, 6);
  assert.equal(result.cache.resetCount, 6);
  assert.equal(result.cache.resetsTotal, 6);
  assert.equal(result.cache.resetsTruncated, false);
  assert.equal(result.cache.resetsOmitted, 0);

  assert.deepEqual(roundTrip(resets.map((r) => r.reason)),
    ['system-prompt', 'tool-schema', 'request-config', 'compaction', 'tool-prune', null]);
  assert.deepEqual(roundTrip(resets.map((r) => r.trigger)),
    ['request', 'request', 'request', 'compaction', 'tool-prune', 'request']);
  assert.deepEqual(roundTrip(resets.map((r) => r.seq)), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(roundTrip(resets.map((r) => r.index)), [0, 1, 2, 3, 4, 5]);

  const first = resets[0];
  assert.equal(first.at, '2026-01-01T00:00:01.000Z');
  assert.equal(first.from.systemHash, 'old');
  assert.equal(first.to.systemHash, 'new');
  assert.equal(first.compactionId, null);

  const compactionReset = resets[3];
  assert.equal(compactionReset.compactionId, 'c1');
  assert.equal(compactionReset.from, 'history');
  assert.equal(compactionReset.to, 'checkpoint');

  const sparse = resets[5];
  assert.equal(sparse.from, null);
  assert.equal(sparse.to, null);
  assert.equal(sparse.compactionId, null);

  // lastReset 保持原有完整 resetInfo 语义。
  assert.equal(result.cache.lastReset.trigger, 'request');
  assert.equal(result.cache.lastReset.reason, undefined);
  assert.equal(result.cache.lastReset.seq, 6);
});

test('context-usage-trend: limit 截断、总数/丢弃数与空事件', () => {
  const AG = setup();
  const empty = AG.projectContext([], { contextWindow: 1000, headroomTokens: 0 });
  assert.deepEqual(roundTrip(empty.usage.requests), []);
  assert.deepEqual(roundTrip(empty.cache.resets), []);
  assert.equal(empty.usage.requestsTotal, 0);
  assert.equal(empty.usage.requestsTruncated, false);
  assert.equal(empty.usage.requestsOmitted, 0);
  assert.equal(empty.cache.resetsTotal, 0);
  assert.equal(empty.cache.resetsTruncated, false);
  assert.equal(empty.cache.resetsOmitted, 0);

  const events = [];
  for (let i = 1; i <= 5; i++) {
    events.push(requestEvent(i, {
      purpose: 'assistant',
      requestId: 'req' + i,
      agentId: 'root',
      depth: 0
    }));
  }
  for (let i = 6; i <= 9; i++) {
    events.push(resetEvent(i, {
      reason: 'system-prompt',
      trigger: 'request',
      from: 'a',
      to: 'b'
    }));
  }
  // 给最后的请求留言，确认窗口内样本的 usage 绑定仍生效。
  events.push(assistantEvent(10, 'req5', {
    promptTokens: 10, completionTokens: 1, totalTokens: 11, cachedPromptTokens: 5
  }));

  const options = {
    contextWindow: 1000,
    headroomTokens: 0,
    usageSampleLimit: 2,
    cacheResetLimit: 2
  };
  const beforeOptions = JSON.stringify(options);
  const result = AG.projectContext(events, options);
  assert.equal(JSON.stringify(options), beforeOptions);

  assert.deepEqual(roundTrip(result.usage.requests.map((r) => r.requestId)),
    ['req4', 'req5']);
  assert.equal(result.usage.requestsTotal, 5);
  assert.equal(result.usage.requestsTruncated, true);
  assert.equal(result.usage.requestsOmitted, 3);
  assert.equal(result.usage.requests[1].usageCount, 1);
  assert.equal(result.usage.requests[1].usage.promptTokens, 10);

  assert.deepEqual(roundTrip(result.cache.resets.map((r) => r.seq)), [8, 9]);
  assert.equal(result.cache.resetCount, 4);
  assert.equal(result.cache.resetsTotal, 4);
  assert.equal(result.cache.resetsTruncated, true);
  assert.equal(result.cache.resetsOmitted, 2);

  const zero = AG.projectContext(events, {
    contextWindow: 1000,
    headroomTokens: 0,
    usageSampleLimit: 0,
    cacheResetLimit: 0
  });
  assert.deepEqual(roundTrip(zero.usage.requests), []);
  assert.equal(zero.usage.requestsTotal, 5);
  assert.equal(zero.usage.requestsOmitted, 5);
  assert.equal(zero.usage.requestsTruncated, true);
  assert.deepEqual(roundTrip(zero.cache.resets), []);
  assert.equal(zero.cache.resetCount, 4);
  assert.equal(zero.cache.resetsTotal, 4);
  assert.equal(zero.cache.resetsOmitted, 4);
  assert.equal(zero.cache.resetsTruncated, true);
});
