import test from 'node:test';
import assert from 'node:assert/strict';
import { loadAgent } from './_load-agent.mjs';

const MODULES = ['util.js', 'providers/openai.js'];

function load() {
  return loadAgent(MODULES, { Response, Headers, ReadableStream }).AG;
}

const plain = (value) => JSON.parse(JSON.stringify(value));

async function rejection(promise) {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  assert.fail('expected promise to reject');
}

function sse(obj) {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

function sseCrlf(obj) {
  return `data: ${JSON.stringify(obj)}\r\n\r\n`;
}

function streamResponse(chunks, init = {}) {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : chunk);
      }
      controller.close();
    }
  });
  return new Response(body, {
    status: init.status ?? 200,
    statusText: init.statusText,
    headers: { 'content-type': 'text/event-stream', ...(init.headers || {}) }
  });
}

function byteSplitResponse(bytes, chunkSize, headers = {}) {
  const body = new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += chunkSize) {
        controller.enqueue(bytes.slice(i, i + chunkSize));
      }
      controller.close();
    }
  });
  return new Response(body, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream',
      'x-request-id': 'req-abc',
      ...headers
    }
  });
}

test('normalizeUsage keeps missing fields null and maps OpenAI/DeepSeek usage', () => {
  const AG = load();
  const empty = {
    promptTokens: null,
    completionTokens: null,
    totalTokens: null,
    cachedPromptTokens: null,
    reasoningTokens: null
  };

  assert.deepEqual(plain(AG.normalizeUsage(null)), empty);
  assert.deepEqual(plain(AG.normalizeUsage(undefined)), empty);
  assert.deepEqual(plain(AG.normalizeUsage({})), empty);
  assert.deepEqual(plain(AG.normalizeUsage({ prompt_tokens: 100 })), {
    ...empty,
    promptTokens: 100
  });

  assert.deepEqual(plain(AG.normalizeUsage({
    prompt_tokens: 100,
    completion_tokens: 20,
    total_tokens: 120,
    prompt_tokens_details: { cached_tokens: 40 },
    completion_tokens_details: { reasoning_tokens: 5 }
  })), {
    promptTokens: 100,
    completionTokens: 20,
    totalTokens: 120,
    cachedPromptTokens: 40,
    reasoningTokens: 5
  });

  assert.deepEqual(plain(AG.normalizeUsage({
    prompt_tokens: 50,
    completion_tokens: 10,
    total_tokens: 60,
    prompt_cache_hit_tokens: 30,
    prompt_cache_miss_tokens: 20
  })), {
    promptTokens: 50,
    completionTokens: 10,
    totalTokens: 60,
    cachedPromptTokens: 30,
    reasoningTokens: null
  });

  // 显式 0 是有效值，不能和“缺失”混淆。
  assert.deepEqual(plain(AG.normalizeUsage({
    prompt_tokens: 0,
    completion_tokens: 0,
    total_tokens: 0,
    prompt_cache_hit_tokens: 0
  })), {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    cachedPromptTokens: 0,
    reasoningTokens: null
  });

  // DeepSeek 只给 miss 时可由 prompt - miss 还原 hit。
  assert.equal(
    AG.normalizeUsage({ prompt_tokens: 100, prompt_cache_miss_tokens: 70 }).cachedPromptTokens,
    30
  );
});

test('classifyFinish distinguishes known finish reasons and unknown', () => {
  const AG = load();
  const cases = [
    ['stop', 'stop'],
    ['length', 'length'],
    ['content_filter', 'content_filter'],
    ['tool_calls', 'tool_calls'],
    ['insufficient_system_resource', 'insufficient_system_resource'],
    ['aborted', 'aborted'],
    [' STOP ', 'stop'],
    ['something_new', 'unknown'],
    ['', 'unknown'],
    [null, 'unknown'],
    [undefined, 'unknown']
  ];
  for (const [input, expected] of cases) {
    assert.equal(AG.classifyFinish(input), expected, `classifyFinish(${String(input)})`);
  }
});

test('streamChat builds the request, forwards auth, and parses chunked CRLF multi-line SSE', async () => {
  const AG = load();
  const calls = [];

  const firstChunk = {
    id: 'cmpl-1',
    model: 'test-model',
    choices: [{ index: 0, delta: { reasoning_content: '思' } }]
  };
  const firstJson = JSON.stringify(firstChunk);
  const splitAt = firstJson.indexOf(',') + 1;
  const line1 = firstJson.slice(0, splitAt);
  const line2 = firstJson.slice(splitAt);

  const sseText =
    ': keep-alive\r\n' +
    '\r\n' +
    `data: ${line1}\r\n` +
    `data: ${line2}\r\n` +
    '\r\n' +
    sseCrlf({ choices: [{ index: 0, delta: { reasoning_content: '考' }, finish_reason: null }] }) +
    sseCrlf({ choices: [{ index: 0, delta: { content: '你' } }] }) +
    sseCrlf({ choices: [{ index: 0, delta: { content: '好' }, finish_reason: 'stop' }] }) +
    sseCrlf({
      choices: [],
      usage: {
        prompt_tokens: 10,
        completion_tokens: 3,
        total_tokens: 13,
        prompt_tokens_details: { cached_tokens: 4 },
        completion_tokens_details: { reasoning_tokens: 2 }
      }
    }) +
    'data: [DONE]\r\n\r\n';

  const bytes = new TextEncoder().encode(sseText);
  const response = byteSplitResponse(bytes, 5, { authorization: 'Bearer response-secret' });

  const tools = [{
    type: 'function',
    function: {
      name: 'lookup',
      description: 'lookup something',
      parameters: { type: 'object', properties: { q: { type: 'string' } } }
    }
  }];
  const messages = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'hi' }
  ];

  const provider = AG.createOpenAIProvider({
    baseUrl: 'https://example.test/v1/',
    apiKey: 'sk-test-key',
    model: 'default-model',
    headers: { 'X-Custom': 'abc' },
    maxTokensField: 'max_completion_tokens',
    extraBody: { extra_config: 1 },
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return response;
    }
  });

  const events = [];
  const result = await provider.streamChat({
    messages,
    tools,
    tool_choice: 'auto',
    temperature: 0.3,
    maxTokens: 99,
    extraBody: { extra_request: 2 }
  }, {
    onEvent: (event) => events.push(event)
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://example.test/v1/chat/completions');
  assert.equal(calls[0].init.method, 'POST');

  const sentHeaders = calls[0].init.headers;
  assert.equal(sentHeaders['Content-Type'], 'application/json');
  assert.equal(sentHeaders['Accept'], 'text/event-stream');
  assert.equal(sentHeaders['X-Custom'], 'abc');
  assert.equal(sentHeaders['Authorization'], 'Bearer sk-test-key');

  const sent = JSON.parse(calls[0].init.body);
  assert.equal(sent.model, 'default-model');
  assert.deepEqual(sent.messages, messages);
  assert.deepEqual(sent.tools, tools);
  assert.equal(sent.tool_choice, 'auto');
  assert.equal(sent.temperature, 0.3);
  assert.equal(sent.max_completion_tokens, 99);
  assert.equal(sent.max_tokens, undefined);
  assert.equal(sent.stream, true);
  assert.deepEqual(sent.stream_options, { include_usage: true });
  assert.equal(sent.extra_config, 1);
  assert.equal(sent.extra_request, 2);

  assert.equal(result.ok, true);
  assert.equal(result.id, 'cmpl-1');
  assert.equal(result.model, 'test-model');
  assert.equal(result.content, '你好');
  assert.equal(result.reasoning, '思考');
  assert.deepEqual(plain(result.toolCalls), []);
  assert.equal(result.finishReason, 'stop');
  assert.deepEqual(plain(result.usage), {
    promptTokens: 10,
    completionTokens: 3,
    totalTokens: 13,
    cachedPromptTokens: 4,
    reasoningTokens: 2
  });
  assert.deepEqual(plain(result.rawUsage), {
    prompt_tokens: 10,
    completion_tokens: 3,
    total_tokens: 13,
    prompt_tokens_details: { cached_tokens: 4 },
    completion_tokens_details: { reasoning_tokens: 2 }
  });
  assert.equal(result.requestId, 'req-abc');
  assert.equal(result.responseHeaders['x-request-id'], 'req-abc');
  assert.equal(result.responseHeaders.authorization, undefined);
  assert.ok(!JSON.stringify(result).includes('sk-test-key'));
  assert.ok(!JSON.stringify(result).includes('response-secret'));

  assert.deepEqual(events.map((event) => event.type), [
    'reasoning-delta',
    'reasoning-delta',
    'text-delta',
    'text-delta',
    'usage',
    'finish'
  ]);
  assert.equal(
    events.filter((event) => event.type === 'reasoning-delta').map((event) => event.text).join(''),
    '思考'
  );
  assert.equal(
    events.filter((event) => event.type === 'text-delta').map((event) => event.text).join(''),
    '你好'
  );

  const usageEvent = events.find((event) => event.type === 'usage');
  assert.deepEqual(plain(usageEvent.usage), {
    promptTokens: 10,
    completionTokens: 3,
    totalTokens: 13,
    cachedPromptTokens: 4,
    reasoningTokens: 2
  });
  assert.deepEqual(plain(usageEvent.rawUsage), plain(result.rawUsage));

  const finishEvent = events.find((event) => event.type === 'finish');
  assert.equal(finishEvent.finishReason, 'stop');
  assert.equal(finishEvent.classification, 'stop');
  assert.equal(finishEvent.hasVisibleContent, true);
  assert.equal(finishEvent.hasReasoning, true);
  assert.equal(finishEvent.hasToolCalls, false);
  assert.equal(finishEvent.isEmpty, false);
  assert.equal(finishEvent.requestId, 'req-abc');
  assert.deepEqual(plain(finishEvent.usage), plain(result.usage));
});

test('streamChat accumulates parallel fragmented tool calls and emits tool-call-delta', async () => {
  const AG = load();
  const stream = [
    sse({
      id: 'c1',
      model: 'm1',
      choices: [{
        index: 0,
        delta: {
          tool_calls: [{
            index: 0,
            id: 'call_',
            type: 'function',
            function: { name: 'read_', arguments: '' }
          }]
        }
      }]
    }),
    sse({
      choices: [{
        index: 0,
        delta: {
          tool_calls: [{
            index: 1,
            id: 'call_2',
            type: 'function',
            function: { name: 'grep', arguments: '{"q":' }
          }]
        }
      }]
    }),
    sse({
      choices: [{
        index: 0,
        delta: {
          tool_calls: [{
            index: 0,
            id: '1',
            type: 'function',
            function: { name: 'file', arguments: '{"path":"a"}' }
          }]
        }
      }]
    }),
    sse({
      choices: [{
        index: 0,
        delta: {
          tool_calls: [{
            index: 1,
            function: { arguments: '"x"}' }
          }]
        }
      }]
    }),
    sse({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }),
    'data: [DONE]\n\n'
  ].join('');

  const provider = AG.createOpenAIProvider({
    baseUrl: 'https://example.test/v1',
    apiKey: 'sk-tools',
    model: 'm',
    fetchImpl: async () => streamResponse([stream])
  });

  const events = [];
  const result = await provider.streamChat(
    { messages: [{ role: 'user', content: 't' }] },
    { onEvent: (event) => events.push(event) }
  );

  assert.equal(result.id, 'c1');
  assert.equal(result.model, 'm1');
  assert.equal(result.content, '');
  assert.equal(result.reasoning, '');
  assert.equal(result.finishReason, 'tool_calls');
  assert.deepEqual(plain(result.toolCalls), [
    { id: 'call_1', name: 'read_file', arguments: '{"path":"a"}' },
    { id: 'call_2', name: 'grep', arguments: '{"q":"x"}' }
  ]);
  assert.deepEqual(plain(result.usage), {
    promptTokens: null,
    completionTokens: null,
    totalTokens: null,
    cachedPromptTokens: null,
    reasoningTokens: null
  });
  assert.equal(result.rawUsage, null);

  const toolEvents = events.filter((event) => event.type === 'tool-call-delta');
  assert.equal(toolEvents.length, 4);
  assert.deepEqual(plain(toolEvents[0]), {
    type: 'tool-call-delta',
    index: 0,
    idDelta: 'call_',
    nameDelta: 'read_',
    argumentsDelta: ''
  });
  assert.equal(toolEvents[1].index, 1);
  assert.equal(toolEvents[1].argumentsDelta, '{"q":');
  assert.equal(toolEvents[2].idDelta, '1');
  assert.equal(toolEvents[2].nameDelta, 'file');
  assert.equal(toolEvents[3].index, 1);
  assert.equal(toolEvents[3].argumentsDelta, '"x"}');

  const finishEvent = events.find((event) => event.type === 'finish');
  assert.equal(finishEvent.finishReason, 'tool_calls');
  assert.equal(finishEvent.classification, 'tool_calls');
  assert.equal(finishEvent.hasVisibleContent, false);
  assert.equal(finishEvent.hasToolCalls, true);
  assert.equal(finishEvent.isEmpty, false);
});

test('streamChat accepts a non-stream JSON completion, empty API key and includeUsage:false', async () => {
  const AG = load();
  const calls = [];
  const completion = {
    id: 'json-1',
    model: 'local-model',
    choices: [{
      index: 0,
      message: {
        role: 'assistant',
        content: 'Hi',
        reasoning_content: 'why',
        tool_calls: [{
          id: 'call_j',
          type: 'function',
          function: { name: 'do_it', arguments: '{"a":1}' }
        }]
      },
      finish_reason: 'tool_calls'
    }],
    usage: {
      prompt_tokens: 12,
      completion_tokens: 5,
      total_tokens: 17,
      prompt_tokens_details: { cached_tokens: 2 },
      completion_tokens_details: { reasoning_tokens: 1 }
    }
  };

  const response = new Response(JSON.stringify(completion), {
    status: 200,
    headers: { 'content-type': 'application/json', 'x-request-id': 'json-req' }
  });

  const provider = AG.createOpenAIProvider({
    baseUrl: 'http://local.test/v1',
    apiKey: '',
    model: 'local',
    includeUsage: false,
    fetch: async (url, init) => {
      calls.push({ url, init });
      return response;
    }
  });

  const events = [];
  const result = await provider.streamChat({
    messages: [{ role: 'user', content: 'hi' }],
    temperature: 0.5,
    maxTokens: 50
  }, {
    onEvent: (event) => events.push(event)
  });

  assert.equal(calls[0].url, 'http://local.test/v1/chat/completions');
  assert.equal(calls[0].init.method, 'POST');
  const sentHeaders = calls[0].init.headers;
  assert.equal(
    Object.keys(sentHeaders).some((key) => key.toLowerCase() === 'authorization'),
    false
  );

  const sent = JSON.parse(calls[0].init.body);
  assert.equal(sent.model, 'local');
  assert.equal(sent.stream, true);
  assert.equal(sent.temperature, 0.5);
  assert.equal(sent.max_tokens, 50);
  assert.equal(sent.stream_options, undefined);

  assert.equal(result.ok, true);
  assert.equal(result.id, 'json-1');
  assert.equal(result.model, 'local-model');
  assert.equal(result.content, 'Hi');
  assert.equal(result.reasoning, 'why');
  assert.deepEqual(plain(result.toolCalls), [
    { id: 'call_j', name: 'do_it', arguments: '{"a":1}' }
  ]);
  assert.equal(result.finishReason, 'tool_calls');
  assert.deepEqual(plain(result.usage), {
    promptTokens: 12,
    completionTokens: 5,
    totalTokens: 17,
    cachedPromptTokens: 2,
    reasoningTokens: 1
  });
  assert.equal(result.requestId, 'json-req');

  assert.deepEqual(events.map((event) => event.type), [
    'reasoning-delta',
    'text-delta',
    'tool-call-delta',
    'usage',
    'finish'
  ]);
  const toolEvent = events.find((event) => event.type === 'tool-call-delta');
  assert.deepEqual(plain(toolEvent), {
    type: 'tool-call-delta',
    index: 0,
    idDelta: 'call_j',
    nameDelta: 'do_it',
    argumentsDelta: '{"a":1}'
  });
  const finishEvent = events.find((event) => event.type === 'finish');
  assert.equal(finishEvent.classification, 'tool_calls');
  assert.equal(finishEvent.hasVisibleContent, true);
  assert.equal(finishEvent.hasToolCalls, true);
  assert.equal(finishEvent.isEmpty, false);
});

test('streamChat handles a JSON body returned without SSE framing when stream was requested', async () => {
  const AG = load();
  const completion = {
    id: 'fallback-1',
    model: 'fallback-model',
    choices: [{
      index: 0,
      message: { role: 'assistant', content: 'fallback' },
      finish_reason: 'stop'
    }]
  };
  const response = new Response(JSON.stringify(completion), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' }
  });
  const provider = AG.createOpenAIProvider({
    baseUrl: 'https://example.test/v1',
    apiKey: '',
    model: 'm',
    fetchImpl: async () => response
  });

  const events = [];
  const result = await provider.streamChat(
    { messages: [{ role: 'user', content: 'hi' }] },
    { onEvent: (event) => events.push(event) }
  );

  assert.equal(result.content, 'fallback');
  assert.equal(result.finishReason, 'stop');
  assert.equal(result.usage.promptTokens, null);
  assert.equal(result.rawUsage, null);
  assert.deepEqual(events.map((event) => event.type), ['text-delta', 'finish']);
  assert.equal(events[0].text, 'fallback');
});

test('streamChat surfaces HTTP errors with status, redacted summary and retry-after', async () => {
  const AG = load();
  const key = 'sk-secret-123';
  const response = new Response(JSON.stringify({
    error: {
      message: 'Incorrect API key provided: ' + key,
      type: 'invalid_request_error',
      code: 'invalid_api_key'
    }
  }), {
    status: 401,
    statusText: 'Unauthorized',
    headers: { 'content-type': 'application/json', 'retry-after': '2' }
  });
  const provider = AG.createOpenAIProvider({
    baseUrl: 'https://example.test/v1',
    apiKey: key,
    model: 'm',
    fetchImpl: async () => response
  });

  const err = await rejection(provider.streamChat({
    messages: [{ role: 'user', content: 'hi' }]
  }));

  assert.equal(err.isAgentError, true);
  assert.equal(err.code, AG.ERR.EPROVIDER_HTTP);
  assert.equal(err.status, 401);
  assert.equal(err.statusText, 'Unauthorized');
  assert.equal(err.retryAfter, '2');
  assert.equal(err.retryAfterMs, 2000);
  assert.match(err.bodySummary, /Incorrect API key provided/);
  assert.match(err.bodySummary, /\[REDACTED\]/);
  assert.ok(!err.bodySummary.includes(key));
  assert.ok(!err.message.includes(key));
  assert.ok(!/authorization/i.test(err.message));
  assert.equal(err.responseHeaders['retry-after'], '2');
});

test('streamChat maps transport failures to EPROVIDER and redacts the key', async () => {
  const AG = load();
  const key = 'sk-net-key';
  const provider = AG.createOpenAIProvider({
    baseUrl: 'https://example.test/v1',
    apiKey: key,
    model: 'm',
    fetchImpl: async () => {
      throw new Error('connect failed for ' + key);
    }
  });

  const err = await rejection(provider.streamChat({
    messages: [{ role: 'user', content: 'hi' }]
  }));

  assert.equal(err.code, AG.ERR.EPROVIDER);
  assert.match(err.message, /connect failed/);
  assert.ok(!err.message.includes(key));
  assert.match(err.message, /\[REDACTED\]/);
});

test('streamChat turns an SSE error object (and event: error) into EPROVIDER', async () => {
  const AG = load();
  const key = 'sk-sse-secret';

  const providerFor = (chunks) => AG.createOpenAIProvider({
    baseUrl: 'https://example.test/v1',
    apiKey: key,
    model: 'm',
    fetchImpl: async () => streamResponse(chunks)
  });

  const err1 = await rejection(providerFor([
    sse({ error: { message: 'rate limited for ' + key, code: 'rate_limit' } })
  ]).streamChat({ messages: [{ role: 'user', content: 'hi' }] }));
  assert.equal(err1.code, AG.ERR.EPROVIDER);
  assert.equal(err1.status, 200);
  assert.equal(err1.providerError.code, 'rate_limit');
  assert.match(err1.providerError.message, /\[REDACTED\]/);
  assert.ok(!err1.message.includes(key));

  const err2 = await rejection(providerFor([
    'event: error\r\ndata: {"message":"upstream exploded"}\r\n\r\n'
  ]).streamChat({ messages: [{ role: 'user', content: 'hi' }] }));
  assert.equal(err2.code, AG.ERR.EPROVIDER);
  assert.match(err2.message, /upstream exploded/);
});

test('streamChat rejects an invalid JSON data line as a stream error', async () => {
  const AG = load();
  const provider = AG.createOpenAIProvider({
    baseUrl: 'https://example.test/v1',
    apiKey: '',
    model: 'm',
    fetchImpl: async () => streamResponse([
      sse({ choices: [{ index: 0, delta: { content: 'partial' } }] }),
      'data: {not-json}\n\n'
    ])
  });

  const events = [];
  const err = await rejection(provider.streamChat(
    { messages: [{ role: 'user', content: 'hi' }] },
    { onEvent: (event) => events.push(event) }
  ));

  assert.equal(err.code, AG.ERR.EPROVIDER_STREAM);
  assert.match(err.message, /not-json/);
  assert.deepEqual(
    events.filter((event) => event.type === 'text-delta').map((event) => event.text),
    ['partial']
  );
});

test('streamChat cancels and releases the body reader on completion and on stream errors', async () => {
  const AG = load();
  const encoder = new TextEncoder();

  function makeReader(chunks) {
    let index = 0;
    const state = { cancelCount: 0, releaseCount: 0 };
    const reader = {
      read: async () => (index < chunks.length
        ? { done: false, value: chunks[index++] }
        : { done: true, value: undefined }),
      cancel: async () => { state.cancelCount += 1; },
      releaseLock: () => { state.releaseCount += 1; }
    };
    return { reader, state };
  }

  const responseFor = (reader) => ({
    ok: true,
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
    body: { getReader: () => reader }
  });

  const okReader = makeReader([encoder.encode(
    'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n' +
    'data: [DONE]\n\n'
  )]);
  const okProvider = AG.createOpenAIProvider({
    baseUrl: 'https://example.test/v1',
    apiKey: '',
    model: 'm',
    fetchImpl: async () => responseFor(okReader.reader)
  });
  const result = await okProvider.streamChat({ messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(result.content, 'ok');
  assert.equal(okReader.state.cancelCount, 1);
  assert.equal(okReader.state.releaseCount, 1);

  const badReader = makeReader([encoder.encode('data: {bad-json}\n\n')]);
  const badProvider = AG.createOpenAIProvider({
    baseUrl: 'https://example.test/v1',
    apiKey: '',
    model: 'm',
    fetchImpl: async () => responseFor(badReader.reader)
  });
  const err = await rejection(badProvider.streamChat({
    messages: [{ role: 'user', content: 'hi' }]
  }));
  assert.equal(err.code, AG.ERR.EPROVIDER_STREAM);
  assert.equal(badReader.state.cancelCount, 1);
  assert.equal(badReader.state.releaseCount, 1);
});

test('streamChat cancellation aborts the stream with EABORT and releases the reader', { timeout: 5000 }, async () => {
  const AG = load();
  const encoder = new TextEncoder();
  let cancelled = false;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(sse({ choices: [{ index: 0, delta: { content: 'first' } }] })));
    },
    cancel() {
      cancelled = true;
    }
  });
  const response = new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' }
  });

  const ac = new AbortController();
  const calls = [];
  const provider = AG.createOpenAIProvider({
    baseUrl: 'https://example.test/v1',
    apiKey: '',
    model: 'm',
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return response;
    }
  });

  const events = [];
  let seenText;
  const firstText = new Promise((resolve) => { seenText = resolve; });
  const pending = provider.streamChat(
    { messages: [{ role: 'user', content: 'hi' }] },
    {
      signal: ac.signal,
      onEvent(event) {
        events.push(event);
        if (event.type === 'text-delta') seenText();
      }
    }
  );

  await firstText;
  ac.abort();
  const err = await rejection(pending);

  assert.equal(err.code, AG.ERR.EABORT);
  assert.equal(err.aborted, true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(cancelled, true);
  assert.equal(calls[0].init.signal.aborted, true);
  assert.equal(events.filter((event) => event.type === 'text-delta').length, 1);
});

test('streamChat times out a stalled stream with ETIMEOUT', { timeout: 5000 }, async () => {
  const AG = load();
  let cancelled = false;
  const body = new ReadableStream({
    start() { /* 永远不发送数据，也不关闭 */ },
    cancel() {
      cancelled = true;
    }
  });
  const response = new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' }
  });
  const provider = AG.createOpenAIProvider({
    baseUrl: 'https://example.test/v1',
    apiKey: '',
    model: 'm',
    timeoutMs: 25,
    fetchImpl: async () => response
  });

  const err = await rejection(provider.streamChat({
    messages: [{ role: 'user', content: 'hi' }]
  }));

  assert.equal(err.code, AG.ERR.ETIMEOUT);
  assert.equal(err.aborted, true);
  assert.equal(err.timeout, true);
  assert.equal(err.timeoutMs, 25);
  assert.equal(cancelled, true);
});

test('listModels calls /models and normalizes models', async () => {
  const AG = load();
  const calls = [];
  const provider = AG.createOpenAIProvider({
    baseUrl: 'https://example.test/v1/chat/completions/',
    apiKey: 'sk-models',
    model: 'm',
    timeoutMs: 1000,
    fetch: async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({
        data: [
          { id: 'm1', owned_by: 'org' },
          { id: 'm2', context_length: 4096 }
        ]
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
  });

  const result = await provider.listModels();

  assert.equal(calls[0].url, 'https://example.test/v1/models');
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.headers['Authorization'], 'Bearer sk-models');
  assert.equal(result.ok, true);
  assert.deepEqual(plain(result.models), [
    { id: 'm1', ownedBy: 'org' },
    { id: 'm2', contextLength: 4096 }
  ]);
  assert.ok(result.responseHeaders);
});

test('provider failure categories: AUTH/QUOTA/RATE_LIMIT/INVALID_REQUEST/SERVER/HTTP_*', async () => {
  const AG = load();
  async function get(status, error) {
    const provider = AG.createOpenAIProvider({
      baseUrl: 'https://example.test/v1',
      apiKey: 'sk-cat',
      model: 'm',
      fetchImpl: async () => new Response(JSON.stringify({ error }), {
        status,
        headers: { 'content-type': 'application/json' }
      })
    });
    return rejection(provider.streamChat({ messages: [{ role: 'user', content: 'hi' }] }));
  }
  assert.equal((await get(403, { type: 'permission_error', message: 'forbidden' })).category, 'AUTH');
  assert.equal((await get(429, { type: 'rate_limit_error', message: 'rate limited' })).category, 'RATE_LIMIT');
  assert.equal((await get(402, { message: 'insufficient quota' })).category, 'QUOTA');
  assert.equal((await get(400, { type: 'invalid_request_error', message: 'bad request' })).category, 'INVALID_REQUEST');
  const contextByMessage = await get(400, {
    type: 'invalid_request_error',
    message: "This model's maximum context length is 65536 tokens. However, you requested 70000 tokens (70000 in the messages). Please reduce the length of the messages or completion."
  });
  assert.equal(contextByMessage.category, 'CONTEXT_WINDOW_EXCEEDED');
  const contextByCode = await get(400, {
    type: 'invalid_request_error',
    code: 'context_length_exceeded',
    message: 'request too long'
  });
  assert.equal(contextByCode.category, 'CONTEXT_WINDOW_EXCEEDED');
  assert.equal((await get(503, { type: 'api_error', message: 'overloaded' })).category, 'SERVER');
  assert.equal((await get(418, { message: 'teapot' })).category, 'HTTP_418');
});
