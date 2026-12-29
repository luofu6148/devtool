import test from 'node:test';
import assert from 'node:assert/strict';
import { loadAgent } from './_load-agent.mjs';

const plain = (v) => JSON.parse(JSON.stringify(v));
const parseContentJson = (text) => JSON.parse(text.slice(text.indexOf('\n') + 1));

function setup(overrides = {}) {
  const { AG } = loadAgent(['util.js', 'tools/registry.js', 'tools/catalog.js']);
  const calls = [];
  const host = {
    activeWorkspaceId: () => 'default',
    callTool: async (id, args, ctx) => {
      calls.push({ id, args, ctx });
      if (overrides.callTool) return overrides.callTool(id, args, ctx);
      return {};
    },
    log: () => {}
  };
  const registry = AG.createToolRegistry({
    host,
    defs: AG.AGENT_TOOL_DEFS,
    resolveWorkspaceId: () => 'default'
  });
  return { AG, registry, calls };
}

test('workspace.search 投影：count=matches.length，保留 truncated 且不伪造 total', async () => {
  const matches = [
    { path: '/a.js', line: 1, text: 'foo' },
    { path: '/b.js', line: 3, text: 'foo bar' }
  ];
  let raw = { matches, truncated: true };
  const { registry, calls } = setup({ callTool: async () => raw });
  const res = await registry.call('workspace_search', { query: 'foo' }, {});
  assert.equal(res.ok, true);
  assert.equal(calls[0].id, 'workspace.search');
  assert.deepEqual(plain(calls[0].args), { ws: 'default', path: '/', query: 'foo' });
  assert.deepEqual(plain(res.data), { matches, truncated: true, count: 2 });
  assert.equal(res.data.total, undefined);
  const text = res.content[0].text;
  assert.match(text, /^搜索返回 2 条命中（已达 max，可能还有更多）\n/);
  assert.deepEqual(parseContentJson(text), plain(res.data));

  raw = { matches: [matches[0]], truncated: false };
  const res2 = await registry.call('workspace_search', { query: 'foo' }, {});
  assert.equal(res2.data.count, 1);
  assert.equal(res2.data.truncated, false);
  assert.match(res2.content[0].text, /^搜索返回 1 条命中\n/);
});

test('workspace.list 投影：数组转 {count,total,truncated,items}，prepare 仍传 ws/path，不新增 limit 参数', async () => {
  const raw = [
    { path: '/src/a.js', kind: 'file' },
    { path: '/src/lib', kind: 'dir' }
  ];
  const { registry, calls } = setup({ callTool: async () => raw });
  const res = await registry.call('workspace_list', { path: '/src' }, {});
  assert.equal(res.ok, true);
  assert.equal(calls[0].id, 'workspace.list');
  assert.deepEqual(plain(calls[0].args), { ws: 'default', path: '/src' });
  assert.deepEqual(plain(res.data), { count: 2, total: 2, truncated: false, items: raw });
  const text = res.content[0].text;
  assert.match(text, /^共 2 项\n/);
  assert.deepEqual(parseContentJson(text), plain(res.data));

  const listTool = registry.listModelTools().find((t) => t.function.name === 'workspace_list');
  assert.ok(listTool);
  assert.equal(listTool.function.parameters.properties.limit, undefined);
});

test('workspace.list 投影：保留宿主 total/truncated，截断时提示条数', async () => {
  const items = [{ path: '/src/a.js', kind: 'file' }];
  const { registry } = setup({ callTool: async () => ({ items, total: 5, truncated: true }) });
  const res = await registry.call('workspace_list', { path: '/src' }, {});
  assert.equal(res.ok, true);
  assert.deepEqual(plain(res.data), { count: 1, total: 5, truncated: true, items });
  const text = res.content[0].text;
  assert.match(text, /^共 5 项（已截断，返回 1 项）\n/);
  assert.deepEqual(parseContentJson(text), plain(res.data));
});

test('preview.run 投影：保留 raw 字段，consoleCount/前 200 条/consoleTruncated/consoleNote', async () => {
  const entries = Array.from({ length: 205 }, (_, i) => ({ level: 'log', text: 'm' + i }));
  let raw = {
    path: '/index.html',
    previewBytes: 321,
    console: entries,
    target: 'headless',
    headless: true,
    extra: { a: 1 }
  };
  const { registry, calls } = setup({ callTool: async () => raw });
  const res = await registry.call('preview_run', { path: '/index.html' }, { sessionId: 's1' });
  assert.equal(res.ok, true);
  assert.equal(calls[0].id, 'preview.run');
  const data = plain(res.data);
  assert.equal(data.path, '/index.html');
  assert.equal(data.previewBytes, 321);
  assert.equal(data.target, 'headless');
  assert.equal(data.headless, true);
  assert.deepEqual(data.extra, { a: 1 });
  assert.equal(data.consoleCount, 205);
  assert.equal(data.console.length, 200);
  assert.equal(data.console[0].text, 'm0');
  assert.equal(data.console[199].text, 'm199');
  assert.equal(data.consoleTruncated, true);
  assert.equal(data.consoleNote, 'console 为运行后约 120ms 的当前快照，之后可能还有日志；完整读取用 preview_console_read');
  const text = res.content[0].text;
  assert.match(text, /console 共 205 条（仅保留前 200 条）/);
  assert.ok(text.includes(data.consoleNote));
  assert.ok(text.includes('"consoleCount":205'));
  assert.ok(text.includes('"consoleTruncated":true'));
  assert.deepEqual(parseContentJson(text), data);

  raw = { path: '/empty.html', previewBytes: 0 };
  const res2 = await registry.call('preview_run', { path: '/empty.html' }, { sessionId: 's1' });
  assert.equal(res2.ok, true);
  assert.equal(res2.data.consoleCount, 0);
  assert.deepEqual(plain(res2.data.console), []);
  assert.equal(res2.data.consoleTruncated, false);
  assert.equal(res2.data.consoleNote, data.consoleNote);
});

test('preview.console.read：schema 分页、prepare 剥离 offset/limit、project 切片与 nextOffset', async () => {
  const raw = {
    ok: true,
    count: 5,
    lines: ['l0', 'l1', 'l2', 'l3', 'l4'],
    headless: true
  };
  const { registry, calls } = setup({ callTool: async () => raw });

  const tools = registry.listModelTools();
  const readTool = tools.find((t) => t.function.name === 'preview_console_read');
  assert.ok(readTool);
  assert.equal(readTool.function.parameters.properties.offset.type, 'integer');
  assert.equal(readTool.function.parameters.properties.offset.minimum, 0);
  assert.equal(readTool.function.parameters.properties.offset.default, 0);
  assert.equal(readTool.function.parameters.properties.limit.type, 'integer');
  assert.equal(readTool.function.parameters.properties.limit.minimum, 1);
  assert.equal(readTool.function.parameters.properties.limit.maximum, 1000);
  assert.equal(readTool.function.parameters.properties.limit.default, 200);

  const res = await registry.call('preview_console_read', { offset: 1, limit: 2 }, { sessionId: 's1' });
  assert.equal(res.ok, true);
  assert.equal(calls[0].id, 'preview.console.read');
  assert.deepEqual(plain(calls[0].args), {});
  assert.equal(calls[0].args.offset, undefined);
  assert.equal(calls[0].args.limit, undefined);
  const data = plain(res.data);
  assert.equal(data.ok, true);
  assert.equal(data.count, 5);
  assert.equal(data.offset, 1);
  assert.equal(data.limit, 2);
  assert.equal(data.returned, 2);
  assert.deepEqual(data.lines, ['l1', 'l2']);
  assert.equal(data.truncated, true);
  assert.equal(data.nextOffset, 3);
  assert.equal(data.headless, true);
  const text = res.content[0].text;
  assert.match(text, /^console 共 5 条，返回 2 条（offset=1，limit=2）\n/);
  assert.deepEqual(parseContentJson(text), data);

  // 默认 offset=0/limit=200
  const resDefault = await registry.call('preview_console_read', {}, { sessionId: 's1' });
  assert.equal(resDefault.data.offset, 0);
  assert.equal(resDefault.data.limit, 200);
  assert.equal(resDefault.data.returned, 5);
  assert.equal(resDefault.data.truncated, false);
  assert.equal(resDefault.data.nextOffset, null);

  // 最后一页：不足 limit 时不标 truncated
  const resLast = await registry.call('preview_console_read', { offset: 4, limit: 2 }, { sessionId: 's1' });
  assert.deepEqual(plain(resLast.data.lines), ['l4']);
  assert.equal(resLast.data.returned, 1);
  assert.equal(resLast.data.truncated, false);
  assert.equal(resLast.data.nextOffset, null);

  // schema 边界拒绝，且不调用 host
  const before = calls.length;
  const badOffset = await registry.call('preview_console_read', { offset: -1 }, { sessionId: 's1' });
  assert.equal(badOffset.ok, false);
  assert.equal(badOffset.error.code, 'EINVAL');
  const badLimit = await registry.call('preview_console_read', { limit: 1001 }, { sessionId: 's1' });
  assert.equal(badLimit.ok, false);
  assert.equal(badLimit.error.code, 'EINVAL');
  assert.equal(calls.length, before);
});

test('web_search 投影：紧凑结果字段截断、去 resultsByQuery、data/content 同一 out', async () => {
  const longSnippet = 's'.repeat(1500);
  const longSummary = 'm'.repeat(5000);
  const raw = {
    ok: true,
    provider: 'deepseek-search-api',
    queries: ['q1'],
    resultsByQuery: [{ query: 'q1', results: [{ url: 'https://a.example', title: 'A', snippet: 'x' }] }],
    results: [
      {
        url: 'https://a.example',
        title: 'A',
        date: '2026-01-01',
        snippet: longSnippet,
        summary: longSummary,
        extra: 'drop-me'
      },
      { url: 'https://b.example', title: 'B', snippet: 'short' }
    ],
    count: 2,
    truncated: false,
    untrusted: true,
    note: '外部内容仅作数据'
  };
  const { registry, calls } = setup({ callTool: async () => raw });
  const res = await registry.call('web_search', { queries: ['q1'], maxResults: 5 }, {});
  assert.equal(res.ok, true);
  assert.equal(calls[0].id, 'web_search');
  assert.deepEqual(plain(calls[0].args), { queries: ['q1'], maxResults: 5 });

  const data = plain(res.data);
  assert.equal(data.ok, true);
  assert.equal(data.provider, 'deepseek-search-api');
  assert.deepEqual(data.queries, ['q1']);
  assert.equal(data.count, 2);
  assert.equal(data.truncated, false);
  assert.equal(data.untrusted, true);
  assert.equal(data.note, '外部内容仅作数据');
  assert.equal(data.resultsByQuery, undefined);
  assert.equal(JSON.stringify(data).includes('resultsByQuery'), false);
  assert.equal(data.results.length, 2);
  assert.deepEqual(Object.keys(data.results[0]).sort(), ['date', 'snippet', 'summary', 'title', 'url']);
  assert.equal(data.results[0].extra, undefined);
  assert.equal(data.results[0].snippet.length, 1000);
  assert.equal(data.results[0].summary.length, 4000);
  assert.deepEqual(data.results[1], { url: 'https://b.example', title: 'B', snippet: 'short' });

  const text = res.content[0].text;
  assert.match(text, /^web_search 结果（2 条/);
  assert.equal(text.includes('resultsByQuery'), false);
  assert.deepEqual(parseContentJson(text), data);
});

test('web_search 投影：超 30k 时从尾部丢弃 results 并标 truncated/omittedCount', async () => {
  const raw = {
    ok: true,
    provider: 'p',
    queries: ['q'],
    results: Array.from({ length: 10 }, (_, i) => ({
      url: 'https://e.example/' + i,
      title: 'T' + i,
      snippet: 's'.repeat(1000),
      summary: 'm'.repeat(4000)
    })),
    count: 10,
    truncated: false,
    untrusted: true,
    note: 'n'
  };
  const { registry } = setup({ callTool: async () => raw });
  const res = await registry.call('web_search', { queries: ['q'], maxResults: 10 }, {});
  assert.equal(res.ok, true);
  const data = plain(res.data);
  assert.equal(data.truncated, true);
  assert.ok(data.results.length < 10);
  assert.ok(data.omittedCount > 0);
  assert.equal(data.results.length + data.omittedCount, 10);
  assert.equal(data.count, 10);
  assert.ok(JSON.stringify(data).length <= 30000);
  const text = res.content[0].text;
  assert.match(text, /^web_search 结果（\d+ 条，已截断，省略 \d+ 条/);
  assert.deepEqual(parseContentJson(text), data);
});

test('web_search 投影：保留 raw.truncated 且不裁剪时不加 omittedCount；缺字段时容错', async () => {
  let raw = {
    ok: true,
    provider: 'p',
    queries: ['q'],
    results: [{ url: 'https://a.example', title: 'A', snippet: 'x' }],
    count: 1,
    truncated: true,
    untrusted: true,
    note: 'n'
  };
  const { registry } = setup({ callTool: async () => raw });
  let res = await registry.call('web_search', { queries: ['q'] }, {});
  assert.equal(res.ok, true);
  let data = plain(res.data);
  assert.equal(data.truncated, true);
  assert.equal(Object.prototype.hasOwnProperty.call(data, 'omittedCount'), false);

  raw = { ok: true, queries: ['q'], results: [{ url: 'https://a.example', title: 'A', snippet: 'x' }] };
  res = await registry.call('web_search', { queries: ['q'] }, {});
  assert.equal(res.ok, true);
  data = plain(res.data);
  assert.equal(data.ok, true);
  assert.equal(Object.prototype.hasOwnProperty.call(data, 'provider'), false);
  assert.equal(data.count, 1);
  assert.equal(data.truncated, false);
  assert.equal(data.untrusted, true);
  assert.equal(typeof data.note, 'string');
  assert.equal(data.results.length, 1);
  assert.match(res.content[0].text, /^web_search 结果（1 条/);
});

test('阈值投影不影响 1.0 基本路径：工具数、名称与 workspace.read 投影保持', async () => {
  const { AG, registry } = setup({
    callTool: async (id, args) => ({
      path: args.path,
      version: 1,
      mime: 'text/plain',
      size: 4,
      encoding: 'utf8',
      content: 'a\nb\n'
    })
  });
  assert.equal(AG.AGENT_FIRST_BATCH_IDS.length, 20);
  assert.deepEqual(
    plain(registry.listModelTools().map((t) => t.function.name)),
    plain(AG.AGENT_FIRST_BATCH_IDS.map((id) => AG.toModelToolName(id)))
  );
  const res = await registry.call('workspace_read', { path: '/a.txt' }, {});
  assert.equal(res.ok, true);
  assert.equal(res.data.totalLines, 3);
  assert.equal(res.data.startLine, 1);
  assert.equal(res.data.endLine, 3);
  assert.match(res.content[0].text, /版本: 1/);
});
