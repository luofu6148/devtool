(function (AG) {
  'use strict';

  /*
   * 工作区指令（AGENTS.md 机制）：
   * - 全局指令来自 Agent 设置（lead 的设置页负责编辑，settings-store 持久化）；
   * - 项目指令只读取当前有效工作区根的 /AGENTS.md；
   * - 两者都作为持久的 user 角色消息（system-reminder 包裹）进入对话，
   *   不进入 system prompt / tools schema，保护前缀缓存。
   *
   * 浏览器工作区没有文件系统 home/cwd，因此语义按 DSH 简化：
   * - 不监控外部写文件，下一次 run / 压缩后重新加载；
   * - 每段（global、workspace）各自受 maxBytes（默认 65536 UTF-8 字节）限制，
   *   超限时截断该段内容并在模型可见文本中写出预算提示；
   * - 临时读取失败（网络/服务不可用/非文本）不产生移除通知，保留旧可见基线；
   *   只有确定不存在（ENOENT/空文件/内容被清空）才视为移除。
   */

  var ERR = AG.ERR;
  var DEFAULT_MAX_BYTES = 65536;
  var GLOBAL_KEY = 'global';
  var WORKSPACE_KEY = 'workspace';
  var GLOBAL_LABEL = '全局 AGENTS.md（Agent 设置）';
  var WORKSPACE_LABEL = '/AGENTS.md';
  var WORKSPACE_PATH = '/AGENTS.md';
  var SOURCE_KEYS = [GLOBAL_KEY, WORKSPACE_KEY];
  var LABELS = { global: GLOBAL_LABEL, workspace: WORKSPACE_LABEL };

  function encodeUtf8(text) {
    var s = String(text == null ? '' : text);
    var out = [];
    for (var i = 0; i < s.length; i++) {
      var code = s.charCodeAt(i);
      if (code < 0x80) {
        out.push(code);
      } else if (code < 0x800) {
        out.push(0xC0 | (code >> 6), 0x80 | (code & 0x3F));
      } else if (code >= 0xD800 && code <= 0xDBFF) {
        var next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
        if (next >= 0xDC00 && next <= 0xDFFF) {
          var cp = 0x10000 + ((code - 0xD800) << 10) + (next - 0xDC00);
          i++;
          out.push(
            0xF0 | (cp >> 18),
            0x80 | ((cp >> 12) & 0x3F),
            0x80 | ((cp >> 6) & 0x3F),
            0x80 | (cp & 0x3F)
          );
        } else {
          out.push(0xEF, 0xBF, 0xBD);
        }
      } else if (code >= 0xDC00 && code <= 0xDFFF) {
        out.push(0xEF, 0xBF, 0xBD);
      } else {
        out.push(0xE0 | (code >> 12), 0x80 | ((code >> 6) & 0x3F), 0x80 | (code & 0x3F));
      }
    }
    return out;
  }

  // 双 32 位 FNV-1a（不同种子），稳定、无需 crypto；仅用于判断内容是否变化。
  function fnv1a32(bytes, seed) {
    var h = seed >>> 0;
    for (var i = 0; i < bytes.length; i++) {
      h ^= bytes[i];
      h = Math.imul(h, 16777619) >>> 0;
    }
    return h >>> 0;
  }

  function pad8(hex) {
    var s = String(hex);
    while (s.length < 8) s = '0' + s;
    return s;
  }

  function hashText(text) {
    var bytes = encodeUtf8(text);
    var a = fnv1a32(bytes, 0x811c9dc5);
    var b = fnv1a32(bytes, 0x9e3779b9);
    return pad8(a.toString(16)) + pad8(b.toString(16));
  }

  function truncateUtf8(value, maxBytes) {
    var s = String(value == null ? '' : value);
    var limit = Number(maxBytes);
    if (!isFinite(limit) || limit < 0) limit = 0;
    limit = Math.floor(limit);
    if (AG.byteLength(s) <= limit) return s;
    var out = '';
    var used = 0;
    var i = 0;
    while (i < s.length) {
      var code = s.charCodeAt(i);
      var cp = code;
      var units = 1;
      if (code >= 0xD800 && code <= 0xDBFF && i + 1 < s.length) {
        var next = s.charCodeAt(i + 1);
        if (next >= 0xDC00 && next <= 0xDFFF) {
          cp = 0x10000 + ((code - 0xD800) << 10) + (next - 0xDC00);
          units = 2;
        } else {
          cp = 0xFFFD;
        }
      } else if (code >= 0xDC00 && code <= 0xDFFF) {
        cp = 0xFFFD;
      }
      var bytes = cp < 0x80 ? 1 : (cp < 0x800 ? 2 : (cp < 0x10000 ? 3 : 4));
      if (used + bytes > limit) break;
      out += s.slice(i, i + units);
      used += bytes;
      i += units;
    }
    return out;
  }

  function normalizeMaxBytes(value) {
    var n = Number(value);
    if (!isFinite(n) || n <= 0) return DEFAULT_MAX_BYTES;
    return Math.floor(n);
  }

  function makeSource(key, label, rawText, maxBytes, extra) {
    var trimmed = typeof rawText === 'string' ? rawText.trim() : '';
    var present = trimmed.length > 0;
    var originalBytes = present ? AG.byteLength(trimmed) : 0;
    var text = present ? truncateUtf8(trimmed, maxBytes) : '';
    var bytes = present ? AG.byteLength(text) : 0;
    var source = {
      key: key,
      label: label,
      text: text,
      bytes: bytes,
      originalBytes: originalBytes,
      truncated: present && originalBytes > bytes,
      hash: present ? hashText(trimmed) : null,
      present: present
    };
    if (extra && typeof extra === 'object') {
      Object.keys(extra).forEach(function (k) {
        if (extra[k] !== undefined) source[k] = extra[k];
      });
    }
    return source;
  }

  function makeUnavailable(key, label, extra) {
    var source = {
      key: key,
      label: label,
      text: '',
      bytes: 0,
      originalBytes: 0,
      truncated: false,
      hash: null,
      present: false,
      unavailable: true
    };
    if (extra && typeof extra === 'object') {
      Object.keys(extra).forEach(function (k) {
        if (extra[k] !== undefined) source[k] = extra[k];
      });
    }
    return source;
  }

  function errorInfo(err, fallbackCode, fallbackMessage) {
    var e = err && typeof err === 'object' ? err : {};
    var info = {
      code: typeof e.code === 'string' && e.code ? e.code : (fallbackCode || ERR.EIO),
      message: typeof e.message === 'string' && e.message ? e.message : (fallbackMessage || String(err || fallbackMessage || '读取指令失败'))
    };
    if (typeof e.status === 'number') info.status = e.status;
    return info;
  }

  function isMissingError(err) {
    if (!err || typeof err !== 'object') return false;
    var code = err.code;
    if (code === 'ENOENT' || code === 'NOT_FOUND' || code === '404') return true;
    if (err.status === 404) return true;
    if (err.name === 'NotFoundError') return true;
    return false;
  }

  function isTextEncoding(enc) {
    if (enc === undefined || enc === null || enc === '') return true;
    var s = String(enc).trim().toLowerCase();
    if (!s) return true;
    return s === 'utf8' || s === 'utf-8' || s === 'text' || s === 'text/plain' || s === 'plain';
  }

  function createInstructionsLoader(options) {
    options = options || {};
    var host = options.host || null;
    var getGlobal = options.getGlobalInstructions;
    var maxBytes = normalizeMaxBytes(options.maxBytes);

    async function loadGlobal() {
      if (typeof getGlobal !== 'function') {
        return { source: makeSource(GLOBAL_KEY, GLOBAL_LABEL, '', maxBytes), error: null };
      }
      try {
        var value = getGlobal();
        if (value && typeof value.then === 'function') value = await value;
        if (value === undefined || value === null) value = '';
        if (typeof value !== 'string') {
          throw AG.makeError(ERR.EINVAL, '全局指令必须是字符串');
        }
        return { source: makeSource(GLOBAL_KEY, GLOBAL_LABEL, value, maxBytes), error: null };
      } catch (err) {
        return {
          source: makeUnavailable(GLOBAL_KEY, GLOBAL_LABEL),
          error: errorInfo(err, ERR.EIO, '读取全局指令失败')
        };
      }
    }

    async function loadWorkspace(opts) {
      var wsId = '';
      var rootPath = '/';
      var wsPath = WORKSPACE_PATH;
      try {
        opts = opts || {};
        if (typeof opts.spaceId === 'string' && opts.spaceId) {
          wsId = opts.spaceId;
          if (typeof opts.rootPath === 'string' && opts.rootPath) rootPath = opts.rootPath;
        } else {
          if (!host || typeof host.activeWorkspaceId !== 'function') {
            return {
              source: makeUnavailable(WORKSPACE_KEY, WORKSPACE_LABEL, { workspaceId: '' }),
              error: errorInfo(null, ERR.EIO, '缺少工作区服务，无法读取 ' + WORKSPACE_PATH)
            };
          }
          wsId = String(host.activeWorkspaceId() || '');
        }
        if (rootPath.charAt(0) !== '/') rootPath = '/' + rootPath;
        if (rootPath.length > 1 && rootPath.charAt(rootPath.length - 1) === '/') rootPath = rootPath.slice(0, -1);
        wsPath = rootPath === '/' ? '/AGENTS.md' : rootPath + '/AGENTS.md';
        var services = typeof host.getServices === 'function' ? host.getServices() : null;
        var wsService = services && services.workspace;
        if (!wsService || typeof wsService.read !== 'function') {
          return {
            source: makeUnavailable(WORKSPACE_KEY, WORKSPACE_LABEL, { workspaceId: wsId, workspaceRoot: rootPath }),
            error: errorInfo(null, ERR.EIO, 'Workspace 服务不可用，无法读取 ' + wsPath)
          };
        }
        var raw;
        try {
          raw = await wsService.read(wsId, wsPath);
        } catch (readErr) {
          if (isMissingError(readErr)) {
            return {
              source: makeSource(WORKSPACE_KEY, WORKSPACE_LABEL, '', maxBytes, { workspaceId: wsId, workspaceRoot: rootPath }),
              error: null
            };
          }
          return {
            source: makeUnavailable(WORKSPACE_KEY, WORKSPACE_LABEL, { workspaceId: wsId, workspaceRoot: rootPath }),
            error: errorInfo(readErr, ERR.EIO, '读取 ' + wsPath + ' 失败')
          };
        }
        if (raw === undefined || raw === null) {
          return {
            source: makeSource(WORKSPACE_KEY, WORKSPACE_LABEL, '', maxBytes, { workspaceId: wsId, workspaceRoot: rootPath }),
            error: null
          };
        }
        if (typeof raw === 'string') {
          return {
            source: makeSource(WORKSPACE_KEY, WORKSPACE_LABEL, raw, maxBytes, { workspaceId: wsId, workspaceRoot: rootPath }),
            error: null
          };
        }
        if (!AG.isPlainObject(raw)) {
          return {
            source: makeUnavailable(WORKSPACE_KEY, WORKSPACE_LABEL, { workspaceId: wsId, workspaceRoot: rootPath }),
            error: errorInfo(null, ERR.EINVAL, wsPath + ' 返回了无效的读取结果')
          };
        }
        if (!isTextEncoding(raw.encoding)) {
          return {
            source: makeUnavailable(WORKSPACE_KEY, WORKSPACE_LABEL, { workspaceId: wsId, workspaceRoot: rootPath }),
            error: errorInfo(null, ERR.EUNSUPPORTED, wsPath + ' 不是文本文件（encoding=' + raw.encoding + '）')
          };
        }
        if (raw.contentOmitted === true || typeof raw.content !== 'string') {
          return {
            source: makeUnavailable(WORKSPACE_KEY, WORKSPACE_LABEL, { workspaceId: wsId, workspaceRoot: rootPath }),
            error: errorInfo(null, ERR.EIO, wsPath + ' 的文本内容不可用')
          };
        }
        return {
          source: makeSource(WORKSPACE_KEY, WORKSPACE_LABEL, raw.content, maxBytes, { workspaceId: wsId, workspaceRoot: rootPath }),
          error: null
        };
      } catch (err) {
        return {
          source: makeUnavailable(WORKSPACE_KEY, WORKSPACE_LABEL, { workspaceId: wsId, workspaceRoot: rootPath }),
          error: errorInfo(err, ERR.EIO, '读取 ' + wsPath + ' 失败')
        };
      }
    }

    async function load(opts) {
      var results = await Promise.all([loadGlobal(), loadWorkspace(opts)]);
      var globalResult = results[0];
      var workspaceResult = results[1];
      var out = {
        global: globalResult.source,
        workspace: workspaceResult.source,
        hashes: {
          global: globalResult.source.present ? globalResult.source.hash : null,
          workspace: workspaceResult.source.present ? workspaceResult.source.hash : null
        },
        maxBytes: maxBytes
      };
      var errors = {};
      var hasError = false;
      if (globalResult.error) {
        errors.global = globalResult.error;
        hasError = true;
      }
      if (workspaceResult.error) {
        errors.workspace = workspaceResult.error;
        hasError = true;
      }
      if (hasError) out.error = errors;
      return out;
    }

    return { load: load, maxBytes: maxBytes };
  }

  function escapeInstructionFrame(body) {
    return String(body == null ? '' : body).replace(/<\/system-reminder>/g, '<\\/system-reminder>');
  }

  function wrapSystemReminder(body) {
    return '<system-reminder>\n' + escapeInstructionFrame(body) + '\n</system-reminder>';
  }

  function budgetMarker(sources, maxBytes) {
    var parts = [];
    for (var i = 0; i < sources.length; i++) {
      var s = sources[i];
      if (!s || s.present !== true || s.truncated !== true) continue;
      parts.push('truncated ' + (s.label || LABELS[s.key] || s.key) +
        ' from ' + (s.originalBytes || 0) + ' to ' + (s.bytes || 0) + ' bytes');
    }
    if (!parts.length) return '';
    return 'Workspace instruction budget ' + maxBytes + ' bytes: ' + parts.join('; ');
  }

  function baselineIntro() {
    return 'The following workspace instructions may be relevant to your work. '
      + 'Use them as guidance when applicable. More specific instructions take precedence over broader ones. '
      + 'They do not override system, developer, or direct user instructions.';
  }

  function additionalGuidance(key) {
    if (key === GLOBAL_KEY) {
      return 'These user-global instructions apply to all work. Use them as guidance when relevant; '
        + 'more specific instructions take precedence. '
        + 'They do not override system, developer, or direct user instructions.';
    }
    return 'These instructions apply to work under the workspace root. Use them as guidance when relevant; '
      + 'more specific instructions take precedence. '
      + 'They do not override system, developer, or direct user instructions.';
  }

  function extractPreviousHashes(previousMeta) {
    if (!previousMeta || typeof previousMeta !== 'object') return null;
    if (!AG.isPlainObject(previousMeta.hashes)) return null;
    var out = {};
    for (var i = 0; i < SOURCE_KEYS.length; i++) {
      var key = SOURCE_KEYS[i];
      var h = previousMeta.hashes[key];
      out[key] = typeof h === 'string' && h ? h : null;
    }
    return out;
  }

  function extractPreviousSources(previousMeta) {
    var map = {};
    if (!previousMeta || typeof previousMeta !== 'object') return map;
    var list = Array.isArray(previousMeta.sources) ? previousMeta.sources : [];
    for (var i = 0; i < list.length; i++) {
      var s = list[i];
      if (!s || typeof s !== 'object' || !s.key) continue;
      map[s.key] = s;
    }
    return map;
  }

  function sourceMeta(source, key) {
    var out = {
      key: source.key || key,
      label: source.label || LABELS[key] || key,
      present: source.present === true,
      hash: typeof source.hash === 'string' && source.hash ? source.hash : null,
      bytes: source.bytes || 0,
      originalBytes: source.originalBytes || 0,
      truncated: source.truncated === true
    };
    if (source.workspaceId !== undefined) out.workspaceId = source.workspaceId;
    if (source.workspaceRoot !== undefined) out.workspaceRoot = source.workspaceRoot;
    if (source.unavailable === true) out.unavailable = true;
    if (source.stale === true) out.stale = true;
    return out;
  }

  function sourceTitle(source) {
    var label = (source && source.label) || 'AGENTS.md';
    if (!source || !source.workspaceId) return label;
    var id = String(source.workspaceId);
    if (source.workspaceRoot && source.workspaceRoot !== '/') id += ':' + source.workspaceRoot;
    return label + '（工作区 ' + id + '）';
  }

  function planInstructions(current, previousMeta) {
    current = current || {};
    var maxBytes = normalizeMaxBytes(current.maxBytes);
    var prevHashes = extractPreviousHashes(previousMeta);
    var prevSources = extractPreviousSources(previousMeta);
    var baseline = prevHashes === null;
    var states = {};
    var sourceList = [];

    for (var k = 0; k < SOURCE_KEYS.length; k++) {
      var key = SOURCE_KEYS[k];
      var cur = current[key] && typeof current[key] === 'object' ? current[key] : null;
      var label = (cur && cur.label) || LABELS[key];
      var prevSource = prevSources[key] || null;
      var previousHash = prevHashes ? prevHashes[key] : null;
      var unavailable = !!(cur && cur.unavailable === true) && prevHashes !== null;
      var state;
      if (unavailable) {
        state = {
          key: key,
          label: label,
          text: '',
          bytes: prevSource && prevSource.bytes ? prevSource.bytes : 0,
          originalBytes: prevSource && prevSource.originalBytes ? prevSource.originalBytes : 0,
          truncated: !!(prevSource && prevSource.truncated === true),
          hash: previousHash,
          present: !!previousHash,
          unavailable: true,
          stale: true
        };
        if (cur && cur.workspaceId !== undefined) state.workspaceId = cur.workspaceId;
        else if (prevSource && prevSource.workspaceId !== undefined) state.workspaceId = prevSource.workspaceId;
        if (cur && cur.workspaceRoot !== undefined) state.workspaceRoot = cur.workspaceRoot;
        else if (prevSource && prevSource.workspaceRoot !== undefined) state.workspaceRoot = prevSource.workspaceRoot;
      } else {
        var raw = cur || {};
        var present = raw.present === true || (typeof raw.hash === 'string' && raw.hash.length > 0);
        var hash = present ? (typeof raw.hash === 'string' && raw.hash ? raw.hash : null) : null;
        if (present && !hash && typeof raw.text === 'string' && raw.text) hash = hashText(raw.text);
        state = {
          key: key,
          label: label,
          text: typeof raw.text === 'string' ? raw.text : '',
          bytes: raw.bytes || 0,
          originalBytes: raw.originalBytes || 0,
          truncated: raw.truncated === true,
          hash: hash,
          present: !!hash
        };
        if (raw.unavailable === true) state.unavailable = true;
        if (raw.workspaceId !== undefined) state.workspaceId = raw.workspaceId;
        else if (prevSource && prevSource.workspaceId !== undefined) state.workspaceId = prevSource.workspaceId;
        if (raw.workspaceRoot !== undefined) state.workspaceRoot = raw.workspaceRoot;
        else if (prevSource && prevSource.workspaceRoot !== undefined) state.workspaceRoot = prevSource.workspaceRoot;
      }
      states[key] = state;
      sourceList.push(sourceMeta(state, key));
    }

    var changes = [];
    if (!baseline) {
      for (var c = 0; c < SOURCE_KEYS.length; c++) {
        var changeKey = SOURCE_KEYS[c];
        var oldHash = prevHashes[changeKey];
        var newHash = states[changeKey].hash;
        var oldPresent = !!oldHash;
        var newPresent = !!newHash;
        if (!oldPresent && !newPresent) continue;
        if (oldPresent && newPresent && oldHash === newHash) continue;
        var action;
        if (!oldPresent && newPresent) action = 'additional';
        else if (oldPresent && !newPresent) action = 'removed';
        else action = 'updated';
        changes.push({ key: changeKey, action: action, source: states[changeKey] });
      }
      if (!changes.length) return null;
    } else {
      var anyPresent = false;
      for (var p = 0; p < SOURCE_KEYS.length; p++) {
        if (states[SOURCE_KEYS[p]].present) anyPresent = true;
      }
      if (!anyPresent) return null;
    }

    var bodyParts = [];
    if (baseline) {
      var presentSources = [];
      for (var b = 0; b < SOURCE_KEYS.length; b++) {
        var baselineSource = states[SOURCE_KEYS[b]];
        if (baselineSource.present) presentSources.push(baselineSource);
      }
      var marker = budgetMarker(presentSources, maxBytes);
      if (marker) bodyParts.push(marker);
      bodyParts.push(baselineIntro());
      for (var s = 0; s < presentSources.length; s++) {
        var source = presentSources[s];
        bodyParts.push('Instructions from: ' + sourceTitle(source) + '\n\n' + source.text);
      }
    } else {
      var changedSources = [];
      for (var ch = 0; ch < changes.length; ch++) {
        if (changes[ch].action !== 'removed') changedSources.push(changes[ch].source);
      }
      var changeMarker = budgetMarker(changedSources, maxBytes);
      if (changeMarker) bodyParts.push(changeMarker);
      for (var u = 0; u < changes.length; u++) {
        var change = changes[u];
        var src = change.source;
        if (change.action === 'additional') {
          bodyParts.push(
            'Additional instructions from: ' + sourceTitle(src) + '\n\n' +
            additionalGuidance(change.key) + '\n\n' + src.text
          );
        } else if (change.action === 'updated') {
          bodyParts.push(
            'Updated instructions from: ' + sourceTitle(src) + '\n\n' +
            'This file changed after it was loaded. Use the following content instead of the previously loaded instructions from this file.\n\n' +
            src.text
          );
        } else {
          bodyParts.push(
            'Instructions removed: ' + sourceTitle(src) + '\n\n' +
            'The previously loaded instructions from this file no longer apply.'
          );
        }
      }
    }

    var content = wrapSystemReminder(bodyParts.filter(function (part) { return part && part.length > 0; }).join('\n\n'));
    var meta = {
      mode: baseline ? 'baseline' : 'update',
      hashes: {
        global: states.global.hash || null,
        workspace: states.workspace.hash || null
      },
      sources: sourceList,
      maxBytes: maxBytes
    };
    var eventData = {
      content: content,
      synthetic: true,
      hidden: true,
      visible: false,
      instructions: true,
      instructionsMeta: meta
    };
    return { eventData: eventData, content: content, meta: meta };
  }

  AG.createInstructionsLoader = createInstructionsLoader;
  AG.planInstructions = planInstructions;
  AG.instructionDefaults = {
    DEFAULT_MAX_BYTES: DEFAULT_MAX_BYTES,
    GLOBAL_LABEL: GLOBAL_LABEL,
    WORKSPACE_LABEL: WORKSPACE_LABEL,
    WORKSPACE_PATH: WORKSPACE_PATH,
    hashText: hashText,
    truncateUtf8: truncateUtf8
  };
  AG.INSTRUCTIONS_DEFAULT_MAX_BYTES = DEFAULT_MAX_BYTES;
})(globalThis.__DEVTOOL_AGENT__ = globalThis.__DEVTOOL_AGENT__ || {});
