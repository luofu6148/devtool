(function (AG) {
  'use strict';

  /*
   * Agent UI 纯函数（无 DOM、无 Node API）：
   * - HTML 转义与最小安全 Markdown（标题/段落/列表/加粗/斜体/行内代码/代码块/链接/引用/分隔线）
   * - 时间/token/耗时格式化
   * - assistant.toolCalls 与 tool 消息配对
   * - 工具状态、错误、参数摘要等
   *
   * 安全约定：所有模型/用户/工具文本在进入 DOM 前都必须经过这里的转义；
   * renderMarkdown 只生成白名单标签，不把原始 HTML 透传出去。
   */

  var LINK_RE = /\[([^\]\n]+)\]\(([^()\s]+)\)/g;
  var MAX_HREF_LEN = 2048;

  function stripNul(value) {
    return String(value == null ? '' : value).replace(/\u0000/g, '');
  }

  // 内部转义（调用方已保证没有哨兵字符）。
  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function escapeHtml(value) {
    return esc(stripNul(value));
  }

  function safeHref(raw) {
    var url = String(raw == null ? '' : raw).trim();
    if (!url || url.length > MAX_HREF_LEN) return null;
    // 控制字符/空白在 URL 里一律拒绝（括号已由调用方正则排除）。
    if (/[\u0000-\u001f\u007f\s]/.test(url)) return null;
    if (!/^(https?:\/\/|mailto:)/i.test(url)) return null;
    return url;
  }

  function emphasize(escaped) {
    var s = escaped;
    s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/__([^_\n]+)__/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
    s = s.replace(/(^|[^\w])_([^_\n]+)_(?!\w)/g, '$1<em>$2</em>');
    return s;
  }

  // 处理一段非行内代码的文本：链接 -> 占位符，转义，强调，再放回链接。
  function renderEmphasisAndLinks(raw) {
    var placeholders = [];
    var text = stripNul(raw);
    var withTokens = text.replace(LINK_RE, function (whole, label, urlRaw) {
      var url = safeHref(urlRaw);
      if (!url) return whole;
      var html = '<a href="' + esc(url) + '" target="_blank" rel="noopener noreferrer">' +
        emphasize(esc(label)) + '</a>';
      var token = '\u0000L' + placeholders.length + '\u0000';
      placeholders.push(html);
      return token;
    });
    var out = emphasize(esc(withTokens));
    out = out.replace(/\u0000L(\d+)\u0000/g, function (_all, idx) {
      var i = Number(idx);
      return i >= 0 && i < placeholders.length ? placeholders[i] : '';
    });
    return out;
  }

  function renderInline(raw) {
    var text = stripNul(raw);
    var out = '';
    var last = 0;
    var re = /`([^`\n]+)`/g;
    var m;
    while ((m = re.exec(text))) {
      out += renderEmphasisAndLinks(text.slice(last, m.index));
      out += '<code>' + esc(m[1]) + '</code>';
      last = re.lastIndex;
    }
    out += renderEmphasisAndLinks(text.slice(last));
    return out;
  }

  function renderCodeBlock(code, lang) {
    var labelRaw = String(lang == null ? '' : lang).split(/\s+/)[0] || '';
    var label = labelRaw ? esc(labelRaw.slice(0, 32)) : 'text';
    return '<div class="ag-code">' +
      '<div class="ag-code-head"><span class="ag-code-lang">' + label + '</span>' +
      '<button type="button" class="ag-copy" data-ag-action="copy-code" data-copy-label="复制代码">复制代码</button></div>' +
      '<pre><code>' + esc(code) + '</code></pre></div>';
  }

  /**
   * 最小安全 Markdown。返回只含白名单标签的 HTML 字符串。
   * 支持：ATX 标题、段落、无序/有序列表、引用、分隔线、加粗、斜体、
   * 行内代码、三反引号代码块（语言标签 + 复制按钮）、http(s)/mailto 链接。
   * 未闭合代码围栏按代码块渲染到结尾。
   */
  function renderMarkdown(text) {
    var src = stripNul(text).replace(/\r\n?/g, '\n');
    if (!src) return '';
    var lines = src.split('\n');
    var out = [];
    var para = [];
    var i = 0;

    function flushPara() {
      if (!para.length) return;
      var parts = para.map(function (line) { return renderInline(line); });
      out.push('<p>' + parts.join('<br>') + '</p>');
      para = [];
    }

    while (i < lines.length) {
      var line = lines[i];

      var fence = /^\s*```(.*)$/.exec(line);
      if (fence) {
        flushPara();
        var langRaw = fence[1].trim();
        var codeLines = [];
        i++;
        while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
          codeLines.push(lines[i]);
          i++;
        }
        if (i < lines.length) i++; // 消费闭合围栏
        out.push(renderCodeBlock(codeLines.join('\n'), langRaw));
        continue;
      }

      if (/^\s*$/.test(line)) {
        flushPara();
        i++;
        continue;
      }

      var heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
      if (heading) {
        flushPara();
        var level = Math.min(heading[1].length, 4);
        out.push('<h' + level + '>' + renderInline(heading[2]) + '</h' + level + '>');
        i++;
        continue;
      }

      if (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
        flushPara();
        out.push('<hr>');
        i++;
        continue;
      }

      if (/^\s*>\s?/.test(line)) {
        flushPara();
        var qLines = [];
        while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
          qLines.push(renderInline(lines[i].replace(/^\s*>\s?/, '')));
          i++;
        }
        out.push('<blockquote>' + qLines.join('<br>') + '</blockquote>');
        continue;
      }

      if (/^\s*[-*+]\s+/.test(line)) {
        flushPara();
        var ulItems = [];
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
          ulItems.push('<li>' + renderInline(lines[i].replace(/^\s*[-*+]\s+/, '')) + '</li>');
          i++;
        }
        out.push('<ul>' + ulItems.join('') + '</ul>');
        continue;
      }

      if (/^\s*\d+[.)]\s+/.test(line)) {
        flushPara();
        var olItems = [];
        while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
          olItems.push('<li>' + renderInline(lines[i].replace(/^\s*\d+[.)]\s+/, '')) + '</li>');
          i++;
        }
        out.push('<ol>' + olItems.join('') + '</ol>');
        continue;
      }

      para.push(line);
      i++;
    }
    flushPara();
    return out.join('');
  }

  /* ----------------------------- 文本/内容块 ----------------------------- */

  function truncateChars(value, max) {
    var s = String(value == null ? '' : value);
    var chars = Array.from(s);
    if (chars.length <= max) return s;
    return chars.slice(0, max).join('');
  }

  function contentToText(content) {
    if (content === null || content === undefined) return '';
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      var parts = [];
      for (var i = 0; i < content.length; i++) {
        var b = content[i];
        if (typeof b === 'string') { parts.push(b); continue; }
        if (!b || typeof b !== 'object') continue;
        if (b.type === 'text') parts.push(b.text == null ? '' : String(b.text));
        else if (b.type === 'image') parts.push('[图片]');
        else parts.push('[' + String(b.type || '内容') + ']');
      }
      return parts.join('\n');
    }
    if (typeof content === 'object') {
      try { return JSON.stringify(content, null, 2); } catch (_e) { return String(content); }
    }
    return String(content);
  }

  function formatError(error) {
    if (!error) return '';
    if (typeof error === 'string') return error;
    var code = error.code ? String(error.code) : '';
    var message = error.message ? String(error.message) : '';
    var category = error.category ? String(error.category) : '';
    var out;
    if (code && message) out = '[' + code + '] ' + message;
    else out = message || code || '未知错误';
    if (error.status !== undefined && error.status !== null && error.status !== '') {
      out += ' (HTTP ' + error.status + (category ? ' · ' + category : '') + ')';
    } else if (category) {
      out += ' [' + category + ']';
    }
    return out;
  }

  /* ------------------------------- 工具参数 ------------------------------- */

  function formatToolArguments(raw) {
    if (raw === undefined || raw === null || raw === '') {
      return { ok: true, value: null, text: '(无参数)' };
    }
    if (typeof raw === 'string') {
      var s = raw.trim();
      if (!s) return { ok: true, value: null, text: '(无参数)' };
      try {
        var parsed = JSON.parse(s);
        var pretty;
        try { pretty = JSON.stringify(parsed, null, 2); } catch (_e) { pretty = s; }
        return { ok: true, value: parsed, text: pretty };
      } catch (e) {
        return { ok: false, value: null, text: raw, error: (e && e.message) ? e.message : '参数不是合法 JSON' };
      }
    }
    if (typeof raw === 'object') {
      try { return { ok: true, value: raw, text: JSON.stringify(raw, null, 2) }; }
      catch (_e2) { return { ok: false, value: null, text: String(raw), error: '参数无法序列化' }; }
    }
    return { ok: true, value: null, text: String(raw) };
  }

  function summarizeToolArguments(raw) {
    var parsed = formatToolArguments(raw);
    var value = parsed.value;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return '';
    var keys = ['path', 'query', 'url', 'objective', 'pattern', 'ws'];
    for (var i = 0; i < keys.length; i++) {
      var v = value[keys[i]];
      if (typeof v === 'string' && v.trim()) {
        return truncateChars(v.trim().replace(/\s+/g, ' '), 72);
      }
    }
    return '';
  }

  /* -------------------------- 工具调用 / 结果配对 -------------------------- */

  /**
   * 把消息投影配对成可渲染条目：
   *   user（跳过 synthetic/hidden）、assistant（tools 附带 result|null）、
   *   未配对 tool 消息（orphan）。
   * 配对键：assistant.toolCalls[].callId === tool.toolCallId（非空且字符串相等）。
   */
  function buildToolPairs(messages) {
    var list = Array.isArray(messages) ? messages : [];
    var used = [];
    var paired = [];
    var i;
    for (i = 0; i < list.length; i++) used.push(false);
    for (i = 0; i < list.length; i++) paired.push(null);

    for (i = 0; i < list.length; i++) {
      var am = list[i];
      if (!am || am.role !== 'assistant' || !Array.isArray(am.toolCalls) || !am.toolCalls.length) continue;
      var pairList = [];
      for (var c = 0; c < am.toolCalls.length; c++) {
        var call = am.toolCalls[c] || {};
        var callId = call.callId === undefined || call.callId === null ? '' : String(call.callId);
        var found = null;
        if (callId) {
          for (var t = 0; t < list.length; t++) {
            if (used[t]) continue;
            var tm = list[t];
            if (!tm || tm.role !== 'tool') continue;
            var tid = tm.toolCallId === undefined || tm.toolCallId === null ? '' : String(tm.toolCallId);
            if (tid && tid === callId) {
              used[t] = true;
              found = tm;
              break;
            }
          }
        }
        pairList.push({ call: call, result: found });
      }
      paired[i] = pairList;
    }

    var entries = [];
    for (i = 0; i < list.length; i++) {
      var m = list[i];
      if (!m || typeof m !== 'object') continue;
      if (m.role === 'user') {
        if (m.instructions === true) {
          entries.push({ kind: 'instructions', message: m });
          continue;
        }
        if (m.agentMessage === true) {
          entries.push({ kind: 'agentMessage', message: m });
          continue;
        }
        if (m.compaction === true) {
          entries.push({ kind: 'compaction', message: m });
          continue;
        }
        if (m.synthetic === true || m.hidden === true) continue;
        entries.push({ kind: 'user', message: m });
      } else if (m.role === 'assistant') {
        entries.push({ kind: 'assistant', message: m, tools: paired[i] || [] });
      } else if (m.role === 'tool') {
        if (used[i]) continue;
        entries.push({ kind: 'tool', message: m });
      }
    }
    return entries;
  }

  function toolOutcome(result, opts) {
    var options = opts || {};
    if (!result) {
      if (options.sessionActive === true) return { status: 'pending', label: '等待结果…' };
      return { status: 'missing', label: '结果缺失' };
    }
    var error = result.error || null;
    var code = error && error.code ? String(error.code) : '';
    if (result.ok === true) return { status: 'ok', label: '成功' };
    if (code === 'EUNKNOWN' || result.recovered === true) return { status: 'missing', label: '结果缺失（未知）' };
    if (code === 'EABORT') return { status: 'cancelled', label: '已取消' };
    return { status: 'error', label: '失败' };
  }

  function toolStatusGlyph(status) {
    switch (status) {
      case 'ok': return '✓';
      case 'error': return '✕';
      case 'pending': return '…';
      case 'running': return '…';
      case 'missing': return '?';
      case 'cancelled': return '–';
      default: return '·';
    }
  }

  function isVisibleMessage(message) {
    if (!message || typeof message !== 'object') return false;
    if (message.role === 'user') {
      if (message.compaction === true || message.agentMessage === true || message.instructions === true) return true;
      return message.synthetic !== true && message.hidden !== true;
    }
    if (message.role === 'assistant') {
      var c = contentToText(message.content).trim();
      var r = contentToText(message.reasoning).trim();
      var calls = Array.isArray(message.toolCalls) && message.toolCalls.length > 0;
      return !!(c || r || calls);
    }
    if (message.role === 'tool') return true;
    return false;
  }

  /*
   * 会话级开发者模式有效状态（与 service/loop 同口径）：
   * 只看根/普通会话的 session.meta.developerMode；归档会话视为关闭。
   * 子代理/队友默认不继承：只有在队长会话开启开发者模式并勾选
   * “允许子代理继承开发者模式”后，才由运行时 getSubagentSettings 给出
   * effectiveDeveloperMode（本纯函数不猜测继承值，始终对子代理返回 false）。
   * 仅用于 UI 显示/确认，真正执行由每轮 run 白名单与 registry 执行门保证。
   */
  function developerModeForSession(session) {
    if (!session || typeof session !== 'object') return false;
    if (session.archived === true) return false;
    var depth = Number(session.depth);
    if (session.parentSessionId || (isFinite(depth) && depth > 0)) return false;
    var meta = session.meta;
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return false;
    if (meta.subagent && typeof meta.subagent === 'object') return false;
    return meta.developerMode === true;
  }

  /* -------------------------------- 格式化 -------------------------------- */

  /*
   * 子代理执行时间上限（与后端 session.meta.subagentTimeLimitMs 同口径）：
   * - 0 表示不限（默认）；
   * - 自定义按整数分钟：0..1440（1440 分钟 = 24 小时）；
   * - 提交的实际毫秒值只能是 0，或 1000..86400000（分钟输入实际最小 60000）。
   */
  var SUBAGENT_TIME_LIMIT_MAX_MINUTES = 1440;
  var SUBAGENT_TIME_LIMIT_MAX_MS = 86400000;

  function parseSubagentTimeLimitMinutes(value) {
    var raw = String(value == null ? '' : value).trim();
    if (!/^\d{1,4}$/.test(raw)) {
      return { ok: false, error: '请输入 0..1440 的整数分钟（0 = 不限）' };
    }
    var minutes = parseInt(raw, 10);
    if (!isFinite(minutes) || minutes < 0 || minutes > SUBAGENT_TIME_LIMIT_MAX_MINUTES) {
      return { ok: false, error: '请输入 0..1440 的整数分钟（0 = 不限）' };
    }
    return { ok: true, minutes: minutes, timeLimitMs: minutes === 0 ? 0 : minutes * 60000 };
  }

  function validateSubagentTimeLimitMs(value) {
    var n = Number(value);
    if (!isFinite(n) || Math.floor(n) !== n) {
      return { ok: false, error: '时间上限必须是整数毫秒' };
    }
    if (n < 0 || n > SUBAGENT_TIME_LIMIT_MAX_MS) {
      return { ok: false, error: '时间上限必须在 0..86400000 毫秒之间（0 = 不限）' };
    }
    if (n !== 0 && n < 1000) {
      return { ok: false, error: '时间上限只能是 0（不限）或至少 1000 毫秒' };
    }
    return { ok: true, timeLimitMs: n };
  }

  // 超时上限显示：0/负数/空 = “不限”；否则按小时/分钟/秒格式化。
  function formatTimeLimit(ms) {
    var n = Number(ms);
    if (!isFinite(n) || n <= 0) return '不限';
    if (n < 60000) return formatDuration(n);
    var totalSec = Math.round(n / 1000);
    var h = Math.floor(totalSec / 3600);
    var m = Math.floor((totalSec % 3600) / 60);
    var s = totalSec % 60;
    if (s === 0 && h > 0 && m === 0) return h + ' 小时';
    if (s === 0 && h === 0) return m + ' 分钟';
    if (s === 0) return h + ' 小时 ' + m + ' 分钟';
    if (h === 0) return m + ' 分钟 ' + s + ' 秒';
    return h + ' 小时 ' + m + ' 分钟 ' + s + ' 秒';
  }

  function pad2(n) { return n < 10 ? '0' + n : String(n); }

  function formatRelativeTime(iso, nowMs) {
    var t;
    if (typeof iso === 'number') t = iso;
    else t = Date.parse(String(iso == null ? '' : iso));
    if (!isFinite(t)) return '';
    var now = typeof nowMs === 'number' && isFinite(nowMs) ? nowMs : Date.now();
    var diff = Math.max(0, now - t);
    if (diff < 60000) return '刚刚';
    if (diff < 3600000) return Math.floor(diff / 60000) + ' 分钟前';
    var d = new Date(t);
    var n = new Date(now);
    if (d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate()) {
      return pad2(d.getHours()) + ':' + pad2(d.getMinutes());
    }
    if (d.getFullYear() === n.getFullYear()) return (d.getMonth() + 1) + '月' + d.getDate() + '日';
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }

  function formatTokens(value) {
    if (value === null || value === undefined || value === '') return 'N/A';
    var n = Number(value);
    if (!isFinite(n) || n < 0) return 'N/A';
    var s = String(Math.round(n));
    return s.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }

  function usageTokens(usage) {
    if (!usage || typeof usage !== 'object') return { prompt: 'N/A', completion: 'N/A' };
    return {
      prompt: formatTokens(usage.promptTokens),
      completion: formatTokens(usage.completionTokens)
    };
  }

  function formatDuration(ms) {
    var n = Number(ms);
    if (!isFinite(n) || n < 0) return '';
    if (n < 1000) return Math.round(n) + 'ms';
    if (n < 60000) return (n / 1000).toFixed(1) + 's';
    var totalSec = Math.floor(n / 1000);
    var m = Math.floor(totalSec / 60);
    var s = totalSec % 60;
    return m + 'm' + pad2(s) + 's';
  }

  function formatClock(ms) {
    var totalSec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    var h = Math.floor(totalSec / 3600);
    var m = Math.floor((totalSec % 3600) / 60);
    var s = totalSec % 60;
    if (h > 0) return h + ':' + pad2(m) + ':' + pad2(s);
    return m + ':' + pad2(s);
  }

  function safeImageSrc(src) {
    if (typeof src !== 'string') return null;
    if (src.length > 6000000) return null;
    if (!/^data:image\/(?:png|jpe?g|webp|gif);base64,[a-z0-9+/=\s]+$/i.test(src)) return null;
    return src;
  }

  AG.agentUIHelpers = {
    escapeHtml: escapeHtml,
    renderMarkdown: renderMarkdown,
    renderInline: renderInline,
    contentToText: contentToText,
    truncateChars: truncateChars,
    formatError: formatError,
    formatToolArguments: formatToolArguments,
    summarizeToolArguments: summarizeToolArguments,
    buildToolPairs: buildToolPairs,
    toolOutcome: toolOutcome,
    toolStatusGlyph: toolStatusGlyph,
    isVisibleMessage: isVisibleMessage,
    developerModeForSession: developerModeForSession,
    parseSubagentTimeLimitMinutes: parseSubagentTimeLimitMinutes,
    validateSubagentTimeLimitMs: validateSubagentTimeLimitMs,
    formatTimeLimit: formatTimeLimit,
    formatRelativeTime: formatRelativeTime,
    formatTokens: formatTokens,
    usageTokens: usageTokens,
    formatDuration: formatDuration,
    formatClock: formatClock,
    safeHref: safeHref,
    safeImageSrc: safeImageSrc
  };
})(globalThis.__DEVTOOL_AGENT__ = globalThis.__DEVTOOL_AGENT__ || {});
