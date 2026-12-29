import test from 'node:test';
import assert from 'node:assert/strict';
import { loadAgent } from './_load-agent.mjs';

const { AG } = loadAgent([
  'util.js',
  'ui/styles.js',
  'ui/helpers.js',
  'ui/dom.js',
  'ui/index.js'
]);

const H = AG.agentUIHelpers;

/* ------------------------------- escape ------------------------------- */

test('escapeHtml: 转义 HTML 特殊字符与 NUL', () => {
  assert.equal(H.escapeHtml('<script>alert("x")</script>'), '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;');
  assert.equal(H.escapeHtml("a & b 'c'"), 'a &amp; b &#39;c&#39;');
  assert.equal(H.escapeHtml('a\u0000b'), 'ab');
  assert.equal(H.escapeHtml(null), '');
});

/* ------------------------------- Markdown ------------------------------- */

test('renderMarkdown: 标题/段落/列表/强调/行内代码', () => {
  const md = H.renderMarkdown('# 标题\n\n第一段 **粗体** 和 *斜体* 与 `code`。\n第二行\n\n- 项目一\n- 项目二\n\n1. 甲\n2. 乙');
  assert.match(md, /<h1>标题<\/h1>/);
  assert.match(md, /<p>第一段 <strong>粗体<\/strong> 和 <em>斜体<\/em> 与 <code>code<\/code>。<br>第二行<\/p>/);
  assert.match(md, /<ul><li>项目一<\/li><li>项目二<\/li><\/ul>/);
  assert.match(md, /<ol><li>甲<\/li><li>乙<\/li><\/ol>/);
});

test('renderMarkdown: 代码块带语言标签与复制按钮，代码被转义', () => {
  const md = H.renderMarkdown('```js\nconst x = "<img src=x onerror=alert(1)>";\n```');
  assert.match(md, /class="ag-code"/);
  assert.match(md, /class="ag-code-lang">js</);
  assert.match(md, /data-ag-action="copy-code"/);
  assert.match(md, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.equal(md.includes('<img'), false);
  // 未闭合围栏仍按代码块渲染到结尾
  const open = H.renderMarkdown('```\n<b>hi</b>');
  assert.match(open, /&lt;b&gt;hi&lt;\/b&gt;/);
  assert.match(open, /<\/code><\/pre><\/div>$/);
});

test('renderMarkdown: 模型内容中的 HTML/脚本被转义，不产生可执行标签', () => {
  const md = H.renderMarkdown('<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>\n\n<a href="javascript:alert(1)">x</a>');
  assert.equal(md.includes('<script'), false);
  assert.equal(md.includes('<img'), false);
  assert.equal(md.includes('<a '), false);
  assert.match(md, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test('renderMarkdown: 链接只允许 http(s)/mailto，并加 target=_blank rel=noopener noreferrer', () => {
  const md = H.renderMarkdown('[官网](https://example.com/a?x=1&y=2) 和 [mail](mailto:a@b.com)');
  assert.match(md, /<a href="https:\/\/example\.com\/a\?x=1&amp;y=2" target="_blank" rel="noopener noreferrer">官网<\/a>/);
  assert.match(md, /<a href="mailto:a@b\.com" target="_blank" rel="noopener noreferrer">mail<\/a>/);

  const bad = H.renderMarkdown('[点我](javascript:alert(1)) [data](data:text/html,<script>alert(1)</script>) [rel](/local)');
  assert.equal(bad.includes('href="javascript:'), false);
  assert.equal(bad.includes('href="data:'), false);
  assert.equal(bad.includes('href="/local"'), false);
  assert.equal(bad.includes('<script'), false);
  assert.match(bad, /\[点我\]\(javascript:alert\(1\)\)/);
});

test('renderMarkdown: 链接 URL 里的引号/括号类注入不会逃出属性', () => {
  const md = H.renderMarkdown('[x](https://example.com/"><script>alert(1)</script>)');
  assert.equal(md.includes('<script'), false);
  // URL 含空白/尖括号不满足链接正则，保持为普通文本
  assert.equal(/<a [^>]*href="[^"]*"[^>]*>/.test(md), false);
});

test('renderMarkdown: 标记文本不污染占位符（NUL 被剥离）', () => {
  const md = H.renderMarkdown('[a](https://x.test) \u0000L0\u0000 b');
  assert.match(md, /<a href="https:\/\/x\.test"[^>]*>a<\/a>/);
  assert.equal(md.includes('\u0000'), false);
  // 原文里被剥离 NUL 后的 L0 仍应作为普通文本保留，不能错配到内部占位符。
  assert.ok(md.includes('L0 b'));
});

test('renderMarkdown: 引用与分隔线', () => {
  const md = H.renderMarkdown('> 引用 **重点**\n\n---');
  assert.match(md, /<blockquote>引用 <strong>重点<\/strong><\/blockquote>/);
  assert.match(md, /<hr>/);
});

/* ----------------------------- 内容/工具参数 ----------------------------- */

test('contentToText: 字符串、ContentBlock 数组与对象', () => {
  assert.equal(H.contentToText('abc'), 'abc');
  assert.equal(H.contentToText([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }]), 'a\nb');
  assert.equal(H.contentToText([{ type: 'image' }]), '[图片]');
  assert.deepEqual(JSON.parse(H.contentToText({ a: 1 })), { a: 1 });
  assert.equal(H.contentToText(null), '');
});

test('formatToolArguments: JSON 美化、空参数、非法 JSON', () => {
  const ok = H.formatToolArguments('{"path":"/a.js","limit":2}');
  assert.equal(ok.ok, true);
  assert.equal(ok.value.path, '/a.js');
  assert.match(ok.text, /"path": "\/a\.js"/);
  assert.equal(H.formatToolArguments(null).text, '(无参数)');
  assert.equal(H.formatToolArguments('   ').text, '(无参数)');
  const bad = H.formatToolArguments('{oops');
  assert.equal(bad.ok, false);
  assert.equal(bad.text, '{oops');
  assert.ok(bad.error);
});

test('summarizeToolArguments: 取 path/query 等简短摘要', () => {
  assert.equal(H.summarizeToolArguments('{"path":"/src/app.js"}'), '/src/app.js');
  assert.equal(H.summarizeToolArguments('{"query":"  hello   world  "}'), 'hello world');
  assert.equal(H.summarizeToolArguments('{"other":1}'), '');
  assert.equal(H.summarizeToolArguments(null), '');
  const long = H.summarizeToolArguments(JSON.stringify({ path: '/'.repeat(200) }));
  assert.ok(Array.from(long).length <= 72);
});

/* ----------------------------- 工具配对/状态 ----------------------------- */

test('buildToolPairs: 跳过 hidden/synthetic user；assistant 调用与 tool 结果按 callId 配对', () => {
  const messages = [
    { role: 'user', content: 'hidden', synthetic: true, hidden: true },
    { role: 'user', content: '真实问题' },
    { role: 'assistant', content: '', reasoning: '想', toolCalls: [
      { callId: 'c1', name: 'workspace_read', arguments: '{"path":"a"}' },
      { callId: 'c2', name: 'workspace_list', arguments: '{}' }
    ] },
    { role: 'tool', toolCallId: 'c1', name: 'workspace_read', content: [{ type: 'text', text: '文件内容' }], ok: true, data: { meta: { durationMs: 12 } } }
  ];
  const entries = H.buildToolPairs(messages);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].kind, 'user');
  assert.equal(entries[0].message.content, '真实问题');
  assert.equal(entries[1].kind, 'assistant');
  assert.equal(entries[1].tools.length, 2);
  assert.equal(entries[1].tools[0].call.callId, 'c1');
  assert.equal(entries[1].tools[0].result.content[0].text, '文件内容');
  // 缺失结果的调用不能被当作成功
  assert.equal(entries[1].tools[1].result, null);
  const out = H.toolOutcome(entries[1].tools[1].result, { sessionActive: false });
  assert.equal(out.status, 'missing');
  assert.notEqual(out.status, 'ok');
});

test('buildToolPairs: 压缩 checkpoint 隐藏 user 显示为可读标记，不被当普通 synthetic 丢弃', () => {
  const messages = [
    { role: 'user', content: 'hidden', synthetic: true, hidden: true },
    { role: 'user', content: 'checkpoint', synthetic: true, hidden: true, compaction: true, seq: 9 },
    { role: 'user', content: '后续问题', seq: 10 }
  ];
  const entries = H.buildToolPairs(messages);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].kind, 'compaction');
  assert.equal(entries[0].message.seq, 9);
  assert.equal(entries[1].kind, 'user');
  assert.equal(entries[1].message.content, '后续问题');
  assert.equal(H.isVisibleMessage(messages[1]), true);
});

test('buildToolPairs: agentMessage 隐藏 synthetic user 仍可见，并保留发送者身份', () => {
  const messages = [
    { role: 'user', content: '来自队友', synthetic: true, hidden: true, agentMessage: true, fromAgentId: 'sub_1' },
    { role: 'user', content: '普通用户消息' }
  ];
  const entries = H.buildToolPairs(messages);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].kind, 'agentMessage');
  assert.equal(entries[0].message.fromAgentId, 'sub_1');
  assert.equal(entries[1].kind, 'user');
  assert.equal(H.isVisibleMessage(messages[0]), true);
});

test('buildToolPairs: 项目指令隐藏 user 可见并保留来源元数据', () => {
  const messages = [
    { role: 'user', content: '<system-reminder>x</system-reminder>', synthetic: true, hidden: true, visible: false, instructions: true,
      instructionsMeta: { mode: 'baseline', sources: [{ key: 'workspace', label: '/AGENTS.md', present: true, bytes: 123 }] } }
  ];
  const entries = H.buildToolPairs(messages);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].kind, 'instructions');
  assert.equal(entries[0].message.instructionsMeta.mode, 'baseline');
  assert.equal(H.isVisibleMessage(messages[0]), true);
});

test('buildToolPairs: 未配对 tool 消息作为 orphan 保留；运行中缺结果显示等待', () => {
  const messages = [
    { role: 'tool', toolCallId: 'x', name: 'web_search', content: 'r', ok: true, data: null }
  ];
  const entries = H.buildToolPairs(messages);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].kind, 'tool');

  const pending = H.toolOutcome(null, { sessionActive: true });
  assert.equal(pending.status, 'pending');
  assert.match(pending.label, /等待/);
});

test('buildToolPairs: 重复 callId 按顺序消费，不重复配对', () => {
  const messages = [
    { role: 'assistant', content: '', toolCalls: [{ callId: 'dup', name: 't' }, { callId: 'dup', name: 't' }] },
    { role: 'tool', toolCallId: 'dup', content: 'first', ok: true },
    { role: 'tool', toolCallId: 'dup', content: 'second', ok: false, error: { code: 'EIO', message: 'x' } }
  ];
  const entries = H.buildToolPairs(messages);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].tools[0].result.content, 'first');
  assert.equal(entries[0].tools[1].result.content, 'second');
});

test('toolOutcome: 成功/失败/取消/系统补记的未知结果', () => {
  assert.equal(H.toolOutcome({ ok: true }, {}).status, 'ok');
  assert.equal(H.toolOutcome({ ok: false, error: { code: 'EINVAL', message: 'bad' } }, {}).status, 'error');
  assert.equal(H.toolOutcome({ ok: false, error: { code: 'EABORT' } }, {}).status, 'cancelled');
  const unknown = H.toolOutcome({ ok: false, recovered: true, error: { code: 'EUNKNOWN', message: 'missing' } }, {});
  assert.equal(unknown.status, 'missing');
  assert.notEqual(unknown.status, 'ok');
  assert.equal(H.toolOutcome(null, {}).status, 'missing');
});

test('toolStatusGlyph: 每个状态都有稳定图标', () => {
  for (const st of ['ok', 'error', 'pending', 'running', 'missing', 'cancelled']) {
    const g = H.toolStatusGlyph(st);
    assert.equal(typeof g, 'string');
    assert.ok(g.length > 0);
  }
});

/* ------------------------------- 格式化 ------------------------------- */

test('formatTokens: 缺失为 N/A，保留 0，千分位', () => {
  assert.equal(H.formatTokens(null), 'N/A');
  assert.equal(H.formatTokens(undefined), 'N/A');
  assert.equal(H.formatTokens(''), 'N/A');
  assert.equal(H.formatTokens(NaN), 'N/A');
  assert.equal(H.formatTokens(0), '0');
  assert.equal(H.formatTokens(1234), '1,234');
  assert.equal(H.formatTokens(1234567), '1,234,567');
  const empty = H.usageTokens(null);
  assert.equal(empty.prompt, 'N/A');
  assert.equal(empty.completion, 'N/A');
  const some = H.usageTokens({ promptTokens: 100, completionTokens: 0 });
  assert.equal(some.prompt, '100');
  assert.equal(some.completion, '0');
});

test('formatRelativeTime / formatDuration / formatClock', () => {
  const now = Date.UTC(2026, 11, 26, 12, 0, 0);
  assert.equal(H.formatRelativeTime(now - 5000, now), '刚刚');
  assert.equal(H.formatRelativeTime(now - 5 * 60000, now), '5 分钟前');
  const sameDay = new Date(now - 2 * 3600000).toISOString();
  assert.match(H.formatRelativeTime(sameDay, now), /^\d{2}:\d{2}$/);
  assert.equal(H.formatRelativeTime('not-a-date', now), '');

  assert.equal(H.formatDuration(500), '500ms');
  assert.equal(H.formatDuration(1500), '1.5s');
  assert.equal(H.formatDuration(65000), '1m05s');
  assert.equal(H.formatDuration(-1), '');

  assert.equal(H.formatClock(0), '0:00');
  assert.equal(H.formatClock(65000), '1:05');
  assert.equal(H.formatClock(3661000), '1:01:01');
});

/* ------------------------------ 安全辅助 ------------------------------ */

test('safeHref / safeImageSrc 白名单', () => {
  assert.equal(H.safeHref('https://a.test/x'), 'https://a.test/x');
  assert.equal(H.safeHref('http://a.test'), 'http://a.test');
  assert.equal(H.safeHref('mailto:a@b.test'), 'mailto:a@b.test');
  assert.equal(H.safeHref('javascript:alert(1)'), null);
  assert.equal(H.safeHref('data:text/html,x'), null);
  assert.equal(H.safeHref('https://a.test/ bad'), null);
  assert.equal(H.safeHref(''), null);

  assert.ok(H.safeImageSrc('data:image/png;base64,AAAA'));
  assert.equal(H.safeImageSrc('data:image/svg+xml;base64,AAAA'), null);
  assert.equal(H.safeImageSrc('java\nscript:alert(1)'), null);
  assert.equal(H.safeImageSrc('https://example.com/a.png'), null);
  assert.equal(H.safeImageSrc(null), null);
});

test('UI 样式已导出，且不引用外部字体/CDN', () => {
  assert.equal(typeof AG.AGENT_UI_STYLES, 'string');
  assert.ok(AG.AGENT_UI_STYLES.length > 1000);
  assert.equal(/@import\b/i.test(AG.AGENT_UI_STYLES), false);
  assert.equal(/https?:\/\//i.test(AG.AGENT_UI_STYLES), false);
  assert.ok(AG.AGENT_UI_STYLES.includes('100dvh'));
  assert.ok(AG.AGENT_UI_STYLES.includes('env(safe-area-inset-bottom'));
});

/* ------------------------- 子代理执行时间上限 ------------------------- */

test('formatTimeLimit: 0/非法值显示不限，分钟/小时友好格式化', () => {
  assert.equal(H.formatTimeLimit(0), '不限');
  assert.equal(H.formatTimeLimit(-1), '不限');
  assert.equal(H.formatTimeLimit(null), '不限');
  assert.equal(H.formatTimeLimit('abc'), '不限');
  assert.equal(H.formatTimeLimit(500), '500ms');
  assert.equal(H.formatTimeLimit(300000), '5 分钟');
  assert.equal(H.formatTimeLimit(3600000), '1 小时');
  assert.equal(H.formatTimeLimit(5400000), '1 小时 30 分钟');
  assert.equal(H.formatTimeLimit(86400000), '24 小时');
});

test('parseSubagentTimeLimitMinutes: 整数 0..1440，0=不限，非法报错', () => {
  const zero = H.parseSubagentTimeLimitMinutes('0');
  assert.equal(zero.ok, true);
  assert.equal(zero.minutes, 0);
  assert.equal(zero.timeLimitMs, 0);
  const five = H.parseSubagentTimeLimitMinutes('5');
  assert.equal(five.ok, true);
  assert.equal(five.minutes, 5);
  assert.equal(five.timeLimitMs, 300000);
  const max = H.parseSubagentTimeLimitMinutes('1440');
  assert.equal(max.ok, true);
  assert.equal(max.minutes, 1440);
  assert.equal(max.timeLimitMs, 86400000);
  assert.equal(H.parseSubagentTimeLimitMinutes('').ok, false);
  assert.equal(H.parseSubagentTimeLimitMinutes('1.5').ok, false);
  assert.equal(H.parseSubagentTimeLimitMinutes('-1').ok, false);
  assert.equal(H.parseSubagentTimeLimitMinutes('1441').ok, false);
  assert.equal(H.parseSubagentTimeLimitMinutes('abc').ok, false);
});

test('validateSubagentTimeLimitMs: 只允许 0 或 1000..86400000 的整数毫秒', () => {
  assert.equal(H.validateSubagentTimeLimitMs(0).ok, true);
  assert.equal(H.validateSubagentTimeLimitMs(1000).ok, true);
  assert.equal(H.validateSubagentTimeLimitMs(86400000).ok, true);
  assert.equal(H.validateSubagentTimeLimitMs(500).ok, false);
  assert.equal(H.validateSubagentTimeLimitMs(-1).ok, false);
  assert.equal(H.validateSubagentTimeLimitMs(86400001).ok, false);
  assert.equal(H.validateSubagentTimeLimitMs(1000.5).ok, false);
  assert.equal(H.validateSubagentTimeLimitMs('x').ok, false);
});

test('Agent FAB 在左侧，位于 devtool 按钮下方且样式对齐', () => {
  const css = AG.AGENT_UI_STYLES;
  const start = css.indexOf('.ag-fab {');
  assert.ok(start >= 0);
  const block = css.slice(start, css.indexOf('}', start) + 1);
  assert.match(block, /left:\s*0/);
  assert.match(block, /top:\s*calc\(38% \+ 64px\)/);
  assert.match(block, /transform:\s*translateY\(-50%\)/);
  assert.match(block, /width:\s*38px/);
  assert.match(block, /height:\s*56px/);
  assert.match(block, /linear-gradient\(135deg, #3f6dff, #8a4dff\)/);
  assert.equal(/right:\s*14px/.test(block), false);
  assert.equal(/bottom:\s*calc\(/.test(block), false);
  assert.match(css, /\.ag-fab-label\s*\{/);
});

test('agentUIDom 在无 DOM 时只导出函数，不在加载时触碰 document', () => {
  assert.equal(typeof AG.agentUIDom, 'object');
  assert.equal(typeof AG.agentUIDom.renderHistory, 'function');
  // Node 环境没有 document，模块加载不应抛错（上面的 import 已经加载成功）。
  assert.equal(typeof AG.mountAgentUI, 'function');
});
