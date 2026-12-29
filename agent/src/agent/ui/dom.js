(function (AG) {
  'use strict';

  /*
   * Agent UI 的消息区渲染（只负责 DOM 构造，不持有状态）。
   * 所有模型/用户/工具文本都走 textContent 或 helpers.renderMarkdown（内部转义）。
   * 唯一使用 innerHTML 的地方是已经过 renderMarkdown 白名单转义的 HTML。
   */

  var MAX_TEXT_CHARS = 200000;

  function helpers() { return AG.agentUIHelpers; }

  function make(doc, tag, cls, text) {
    var node = doc.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function prettyJson(value) {
    try { return JSON.stringify(value, null, 2); } catch (_e) { return String(value); }
  }

  function cappedText(value) {
    var H = helpers();
    var raw = String(value == null ? '' : value);
    var chars = Array.from(raw);
    if (chars.length <= MAX_TEXT_CHARS) return { text: raw, truncated: false };
    return { text: chars.slice(0, MAX_TEXT_CHARS).join(''), truncated: true };
  }

  function buildPre(doc, value) {
    var r = cappedText(value);
    return make(doc, 'pre', 'ag-pre', r.text + (r.truncated ? '\n…（内容过长，仅显示前 ' + MAX_TEXT_CHARS + ' 字符）' : ''));
  }

  function buildThink(doc, text) {
    var H = helpers();
    var details = make(doc, 'details', 'ag-think');
    var chars = Array.from(String(text || '')).length;
    details.appendChild(make(doc, 'summary', '', '思考 · ' + chars + ' 字符'));
    details.appendChild(make(doc, 'pre', '', String(text || '')));
    return details;
  }

  function buildCompactionMarker(doc) {
    var wrap = make(doc, 'div', 'ag-compaction-marker');
    wrap.appendChild(make(doc, 'div', 'ag-compaction-title', '上下文已压缩'));
    wrap.appendChild(make(doc, 'div', 'ag-compaction-note', '较早历史已收进 checkpoint；原始事件仍保留在会话日志中。'));
    return wrap;
  }

  function shortBytes(n) {
    var v = Number(n);
    if (!isFinite(v) || v < 0) return '';
    if (v < 1024) return Math.round(v) + 'B';
    if (v < 1024 * 1024) return (v / 1024).toFixed(1) + 'KB';
    return (v / (1024 * 1024)).toFixed(1) + 'MB';
  }

  function buildInstructionsMarker(doc, message) {
    var H = helpers();
    var meta = (message && message.instructionsMeta && typeof message.instructionsMeta === 'object')
      ? message.instructionsMeta : {};
    var sources = Array.isArray(meta.sources) ? meta.sources : [];
    var content = H.contentToText(message && message.content);
    var baseline = meta.mode !== 'update';
    var wrap = make(doc, 'div', 'ag-instructions-marker');
    wrap.appendChild(make(doc, 'div', 'ag-instructions-title', baseline ? '已加载项目指令' : '项目指令已更新'));
    var lines = [];
    if (baseline) {
      for (var i = 0; i < sources.length; i++) {
        var s = sources[i] || {};
        if (s.present === false) continue;
        var label = s.label || s.key || 'AGENTS.md';
        if (s.workspaceId) {
          label += '（工作区 ' + s.workspaceId +
            (s.workspaceRoot && s.workspaceRoot !== '/' ? ':' + s.workspaceRoot : '') + '）';
        }
        var bytes = shortBytes(s.bytes || s.originalBytes);
        lines.push(label + (bytes ? '（' + bytes + '）' : '') + (s.truncated ? ' · 已截断' : ''));
      }
      if (!lines.length) lines.push('已加载项目指令文件');
    } else {
      var re = /^(?:Additional|Updated) instructions from: (.+)$|^Instructions removed: (.+)$/gm;
      var match;
      while ((match = re.exec(content)) !== null) {
        if (match[1]) lines.push('更新：' + String(match[1]).trim());
        else if (match[2]) lines.push('移除：' + String(match[2]).trim());
      }
      if (!lines.length) {
        for (var j = 0; j < sources.length; j++) {
          var so = sources[j] || {};
          if (so.present === false) continue;
          var soLabel = so.label || so.key || 'AGENTS.md';
          if (so.workspaceId) {
            soLabel += '（工作区 ' + so.workspaceId +
              (so.workspaceRoot && so.workspaceRoot !== '/' ? ':' + so.workspaceRoot : '') + '）';
          }
          lines.push(soLabel + '（' + (shortBytes(so.bytes || so.originalBytes) || '已更新') + '）');
        }
      }
      if (!lines.length) lines.push('项目指令内容已变化');
    }
    wrap.appendChild(make(doc, 'div', 'ag-instructions-sources', lines.join(' · ')));
    if (content.trim()) {
      var details = make(doc, 'details', 'ag-instructions-details');
      details.appendChild(make(doc, 'summary', '', '查看指令内容'));
      var pre = make(doc, 'pre', 'ag-instructions-content');
      pre.textContent = content;
      details.appendChild(pre);
      wrap.appendChild(details);
    }
    return wrap;
  }

  function buildAgentMessage(doc, message) {
    var H = helpers();
    var wrap = make(doc, 'div', 'ag-msg agent');
    var bubble = make(doc, 'div', 'ag-bubble agent');
    var from = message && message.fromAgentId ? String(message.fromAgentId) : '队友';
    bubble.appendChild(make(doc, 'div', 'ag-agent-msg-label', '来自 ' + from + ' 的消息'));
    var md = make(doc, 'div', 'ag-md');
    md.innerHTML = H.renderMarkdown(H.contentToText(message.content));
    bubble.appendChild(md);
    wrap.appendChild(bubble);
    return wrap;
  }

  function extractImageSrc(block) {
    if (!block || typeof block !== 'object') return null;
    var cand = null;
    if (typeof block.data === 'string') cand = block.data;
    else if (typeof block.dataurl === 'string') cand = block.dataurl;
    else if (typeof block.dataUrl === 'string') cand = block.dataUrl;
    else if (typeof block.url === 'string') cand = block.url;
    else if (block.image_url && typeof block.image_url === 'object' && typeof block.image_url.url === 'string') cand = block.image_url.url;
    else if (block.source && typeof block.source === 'object') {
      if (typeof block.source.data === 'string') cand = block.source.data;
      else if (typeof block.source.url === 'string') cand = block.source.url;
    }
    return helpers().safeImageSrc(cand);
  }

  function appendResultContent(doc, parent, result, opts) {
    var H = helpers();
    var content = result ? result.content : '';
    if (typeof content === 'string') {
      if (content) parent.appendChild(buildPre(doc, content));
      return;
    }
    if (!Array.isArray(content)) {
      var textFallback = H.contentToText(content);
      if (textFallback) parent.appendChild(buildPre(doc, textFallback));
      return;
    }
    var texts = [];
    var images = [];
    var imageRefs = [];
    for (var i = 0; i < content.length; i++) {
      var b = content[i];
      if (typeof b === 'string') { texts.push(b); continue; }
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'text') {
        texts.push(b.text == null ? '' : String(b.text));
      } else if (b.type === 'image' || b.type === 'image_url') {
        var src = extractImageSrc(b);
        if (src) images.push(src);
        else if (b.image && typeof b.image === 'object' && opts && typeof opts.resolveImage === 'function') {
          imageRefs.push(b.image);
        } else {
          texts.push('[图片内容无法直接显示]');
        }
      } else {
        texts.push('[' + String(b.type || '内容') + ']');
      }
    }
    if (texts.length) {
      var joined = texts.join('\n');
      if (joined) parent.appendChild(buildPre(doc, joined));
    }
    for (var j = 0; j < images.length; j++) {
      var img = make(doc, 'img');
      img.src = images[j];
      img.alt = '工具返回的图片';
      img.loading = 'lazy';
      parent.appendChild(img);
    }
    for (var k = 0; k < imageRefs.length; k++) {
      (function (ref) {
        var img = make(doc, 'img');
        img.alt = '工具返回的图片';
        img.loading = 'lazy';
        img.className = 'ag-tool-img-pending';
        parent.appendChild(img);
        Promise.resolve(opts.resolveImage(ref)).then(function (src) {
          if (src) {
            img.src = src;
            img.className = '';
          } else {
            img.alt = '图片无法显示';
            img.className = 'ag-tool-img-failed';
          }
        }).catch(function () {
          img.alt = '图片无法显示';
          img.className = 'ag-tool-img-failed';
        });
      })(imageRefs[k]);
    }
  }

  function metaOf(result) {
    if (!result || !result.data || typeof result.data !== 'object') return null;
    var meta = result.data.meta;
    return (meta && typeof meta === 'object') ? meta : null;
  }

  function toolIdOf(result, info) {
    if (result && result.data && typeof result.data === 'object' && result.data.toolId) return String(result.data.toolId);
    if (info && info.id) return String(info.id);
    return '';
  }

  function copyButton(doc) {
    var b = make(doc, 'button', 'ag-mini-btn', '复制内容');
    b.type = 'button';
    b.setAttribute('data-ag-action', 'copy-pre');
    b.setAttribute('data-copy-label', '复制内容');
    return b;
  }

  function buildToolSection(doc, title, copyable) {
    var sec = make(doc, 'div', 'ag-tool-sec');
    var head = make(doc, 'div', 'ag-tool-sec-head');
    head.appendChild(make(doc, 'span', 'ag-tool-sec-title', title));
    if (copyable) head.appendChild(copyButton(doc));
    sec.appendChild(head);
    return sec;
  }

  function buildToolCard(doc, call, result, opts, orphan) {
    var H = helpers();
    var info = opts && typeof opts.toolInfo === 'function' ? opts.toolInfo(call.name) : null;
    var title = (info && info.title) ? info.title : (call.name || '工具');
    var outcome = H.toolOutcome(result, { sessionActive: !!(opts && opts.sessionActive) });
    if (!result && opts && opts.activeCallId && call.callId && String(opts.activeCallId) === String(call.callId)) {
      outcome = { status: 'running', label: '执行中…' };
    }
    var meta = metaOf(result);
    var stateLabel = outcome.label;
    if (meta && typeof meta.durationMs === 'number' && isFinite(meta.durationMs)) {
      stateLabel += ' · ' + H.formatDuration(meta.durationMs);
    }

    var details = make(doc, 'details', 'ag-tool');
    details.setAttribute('data-status', outcome.status);
    var summary = make(doc, 'summary');
    var statusEl = make(doc, 'span', 'ag-tool-status ' + outcome.status, H.toolStatusGlyph(outcome.status));
    statusEl.setAttribute('aria-hidden', 'true');
    var nameEl = make(doc, 'span', 'ag-tool-name', title);
    if (call.name && title !== call.name) nameEl.title = call.name;
    var hintText = H.summarizeToolArguments(call.arguments);
    var hintEl = make(doc, 'span', 'ag-tool-hint', hintText);
    var stateEl = make(doc, 'span', 'ag-tool-state', stateLabel);
    summary.appendChild(statusEl);
    summary.appendChild(nameEl);
    summary.appendChild(hintEl);
    summary.appendChild(stateEl);
    details.appendChild(summary);

    var body = make(doc, 'div', 'ag-tool-body');
    var metaParts = [];
    var canonicalId = toolIdOf(result, info);
    if (canonicalId) metaParts.push('工具 ' + canonicalId);
    else if (call.name) metaParts.push('工具 ' + call.name);
    if (meta && meta.truncated === true) metaParts.push('结果已截断');
    if (result && result.recovered === true) metaParts.push('结果由系统补记（未重新执行工具）');
    if (orphan) metaParts.push('未找到对应的工具调用记录');

    // 参数（调用）
    var argsParsed = H.formatToolArguments(call.arguments);
    var argsSec = buildToolSection(doc, '参数', true);
    var argsVisible = orphan && (call.arguments === null || call.arguments === undefined)
      ? '(未记录调用参数)'
      : argsParsed.text;
    argsSec.appendChild(buildPre(doc, argsVisible));
    if (!orphan && call.arguments !== null && call.arguments !== undefined && !argsParsed.ok) {
      argsSec.appendChild(make(doc, 'div', 'ag-tool-meta', '参数不是合法 JSON，工具可能无法按预期执行。'));
    }
    body.appendChild(argsSec);

    // 结果
    var resultSec = buildToolSection(doc, '结果', !!result);
    if (result) {
      if (result.ok === false && result.error) {
        resultSec.appendChild(make(doc, 'div', 'ag-tool-error', H.formatError(result.error)));
      }
      appendResultContent(doc, resultSec, result, opts);
      if (result.data && typeof result.data === 'object' && result.data.result !== undefined && result.data.result !== null) {
        var dataDetails = make(doc, 'details', 'ag-tool-data');
        dataDetails.appendChild(make(doc, 'summary', '', '结构化数据'));
        dataDetails.appendChild(buildPre(doc, prettyJson(result.data.result)));
        resultSec.appendChild(dataDetails);
      }
    } else {
      var note = '没有记录到工具结果（结果缺失）。';
      if (outcome.status === 'running') note = '工具正在执行，结果尚未返回。';
      else if (outcome.status === 'pending') note = '等待工具结果…';
      resultSec.appendChild(make(doc, 'div', 'ag-tool-meta', note));
    }
    body.appendChild(resultSec);

    if (metaParts.length) body.appendChild(make(doc, 'div', 'ag-tool-meta', metaParts.join(' · ')));
    details.appendChild(body);
    return details;
  }

  function buildAssistant(doc, entry, opts) {
    var H = helpers();
    var msg = entry.message || {};
    var contentText = H.contentToText(msg.content);
    var reasoningText = H.contentToText(msg.reasoning);
    var tools = Array.isArray(entry.tools) ? entry.tools : [];
    if (!contentText.trim() && !reasoningText.trim() && tools.length === 0) return null;

    var wrap = make(doc, 'div', 'ag-msg assistant');
    var bubble = make(doc, 'div', 'ag-bubble assistant');
    if (reasoningText.trim()) bubble.appendChild(buildThink(doc, reasoningText));
    if (contentText.trim()) {
      var md = make(doc, 'div', 'ag-md');
      // renderMarkdown 只输出白名单标签，所有文本已转义。
      md.innerHTML = H.renderMarkdown(contentText);
      bubble.appendChild(md);
    }
    if (tools.length) {
      var toolsEl = make(doc, 'div', 'ag-tools');
      for (var i = 0; i < tools.length; i++) {
        var pair = tools[i] || {};
        toolsEl.appendChild(buildToolCard(doc, pair.call || {}, pair.result || null, opts, false));
      }
      bubble.appendChild(toolsEl);
    }

    var tags = [];
    if (msg.finishReason === 'aborted') tags.push(['已停止', 'warn']);
    else if (msg.finishReason === 'length') tags.push(['达到长度上限', 'warn']);
    else if (msg.finishReason === 'content_filter') tags.push(['内容被过滤', 'warn']);
    else if (msg.finishReason === 'error') tags.push(['出错前已生成', 'error']);
    if (tags.length) {
      var tagRow = make(doc, 'div', 'ag-msg-tags');
      for (var t = 0; t < tags.length; t++) {
        tagRow.appendChild(make(doc, 'span', 'ag-pill ' + tags[t][1], tags[t][0]));
      }
      bubble.appendChild(tagRow);
    }
    if (contentText.trim()) {
      var actions = make(doc, 'div', 'ag-msg-actions');
      var copyBtn = make(doc, 'button', 'ag-mini-btn ag-msg-copy', '复制回复');
      copyBtn.type = 'button';
      copyBtn.setAttribute('data-ag-action', 'copy-message');
      copyBtn.setAttribute('data-ag-copy-text', contentText);
      copyBtn.setAttribute('data-copy-label', '复制回复');
      actions.appendChild(copyBtn);
      bubble.appendChild(actions);
    }
    wrap.appendChild(bubble);
    return wrap;
  }

  function buildUser(doc, message) {
    var H = helpers();
    var wrap = make(doc, 'div', 'ag-msg user');
    var bubble = make(doc, 'div', 'ag-bubble user');
    bubble.appendChild(make(doc, 'div', 'ag-user-text', H.contentToText(message.content)));
    wrap.appendChild(bubble);
    return wrap;
  }

  function buildOrphanTool(doc, message, opts) {
    var wrap = make(doc, 'div', 'ag-msg assistant');
    var bubble = make(doc, 'div', 'ag-bubble assistant');
    var toolsEl = make(doc, 'div', 'ag-tools');
    var call = {
      callId: message.toolCallId || '',
      name: message.name || '',
      arguments: null
    };
    toolsEl.appendChild(buildToolCard(doc, call, message, opts, true));
    bubble.appendChild(toolsEl);
    wrap.appendChild(bubble);
    return wrap;
  }

  /**
   * 渲染消息历史到 container（清空后重建）。返回实际渲染的条目数。
   * opts: { messages, sessionActive, activeCallId, toolInfo(name)->{title,id} }
   */
  function renderHistory(container, opts) {
    var H = helpers();
    var options = opts || {};
    var doc = container.ownerDocument || document;
    var entries = H.buildToolPairs(options.messages || []);
    var frag = doc.createDocumentFragment();
    var count = 0;
    for (var i = 0; i < entries.length; i++) {
      var entry = entries[i];
      var node = null;
      if (entry.kind === 'user') node = buildUser(doc, entry.message);
      else if (entry.kind === 'assistant') node = buildAssistant(doc, entry, options);
      else if (entry.kind === 'instructions') node = buildInstructionsMarker(doc, entry.message);
      else if (entry.kind === 'agentMessage') node = buildAgentMessage(doc, entry.message);
      else if (entry.kind === 'compaction') node = buildCompactionMarker(doc);
      else if (entry.kind === 'tool') node = buildOrphanTool(doc, entry.message, options);
      if (node) {
        frag.appendChild(node);
        count++;
      }
    }
    container.textContent = '';
    container.appendChild(frag);
    return count;
  }

  AG.agentUIDom = {
    renderHistory: renderHistory,
    _maxTextChars: MAX_TEXT_CHARS
  };
})(globalThis.__DEVTOOL_AGENT__ = globalThis.__DEVTOOL_AGENT__ || {});
