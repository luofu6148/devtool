(function (DT) {
  'use strict';

  if (!DT || typeof DT !== 'object') throw new Error('devtool logs.js requires DT');

  var WORKSPACE_ID = 'logs';
  var WORKSPACE_NAME = '运行日志';
  var DEFAULT_MAX = 1024 * 1024;
  var DEFAULT_DAYS = 7;
  var state = {
    ready: false,
    disposed: false,
    workspace: null,
    db: null,
    buildId: '',
    sessionId: '',
    buffer: [],
    maxBytes: DEFAULT_MAX,
    retentionDays: DEFAULT_DAYS,
    autoFlushMs: 1200,
    autoPruneMs: 24 * 3600 * 1000,
    flushTimer: null,
    pruneTimer: null,
    flushing: null,
    lastPruneAt: null,
    errors: []
  };

  function errText(e) { return (e && e.code ? '[' + e.code + '] ' : '') + (e && e.message ? e.message : String(e)); }
  function isCode(e, code) { return !!(e && e.code === code); }
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function localDateKey(d) {
    d = d || new Date();
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }
  function sanitizeKind(kind) {
    var s = String(kind == null ? 'system' : kind).toLowerCase().replace(/[^a-z0-9_-]/g, '');
    return s || 'system';
  }
  function sanitizeSession(id) {
    return String(id || '').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 80);
  }
  function truncateStr(s, n) {
    s = String(s == null ? '' : s);
    return s.length > n ? s.slice(0, n) + '…' : s;
  }
  function makeLine(kind, entry, ts) {
    var out = { ts: ts || new Date().toISOString(), kind: kind };
    if (entry && typeof entry === 'object') {
      Object.keys(entry).forEach(function (k) {
        if (k === 'ts' || k === 'kind') return;
        var v = entry[k];
        if (v === undefined || typeof v === 'function') return;
        if (typeof v === 'string') v = truncateStr(v, 2000);
        else if (typeof v === 'number' || typeof v === 'boolean' || v === null) { /* keep */ }
        else { try { v = JSON.parse(JSON.stringify(v)); } catch (e) { v = String(v); } }
        out[k] = v;
      });
    } else if (entry !== undefined && entry !== null) {
      out.value = truncateStr(entry, 2000);
    }
    return JSON.stringify(out);
  }
  function filePathFor(kind, d) {
    return '/' + localDateKey(d) + '/' + sanitizeKind(kind) + '-' + state.sessionId + '.log';
  }
  function clearTimer(t) { if (t) { try { clearTimeout(t); } catch (e) {} } return null; }
  function unrefTimer(t) {
    try { if (t && typeof t.unref === 'function') t.unref(); } catch (e) {}
    return t;
  }
  function scheduleFlush() {
    if (state.flushTimer || state.disposed || !state.autoFlushMs || !state.ready) return;
    state.flushTimer = unrefTimer(setTimeout(function () {
      state.flushTimer = null;
      flush().catch(function () {});
    }, Math.max(20, Number(state.autoFlushMs) || 1200)));
  }
  function schedulePrune() {
    if (state.pruneTimer || state.disposed || !state.autoPruneMs || !state.ready) return;
    state.pruneTimer = unrefTimer(setTimeout(function () {
      state.pruneTimer = null;
      prune().catch(function () {}).then(function () { schedulePrune(); });
    }, Math.max(1000, Number(state.autoPruneMs) || 3600000)));
  }
  function resetTimers() {
    state.flushTimer = clearTimer(state.flushTimer);
    state.pruneTimer = clearTimer(state.pruneTimer);
  }

  async function listFiles() {
    var ws = state.workspace;
    if (!ws || typeof ws.list !== 'function') return [];
    var out = [];
    async function walk(dir) {
      var items = await ws.list(WORKSPACE_ID, dir);
      for (var i = 0; i < (items || []).length; i++) {
        var it = items[i];
        if (!it || !it.path) continue;
        if (it.type === 'dir') await walk(it.path);
        else if (it.type === 'file') out.push(it);
      }
    }
    await walk('/');
    out.sort(function (a, b) { return a.path < b.path ? -1 : (a.path > b.path ? 1 : 0); });
    return out;
  }
  function sumBytes(files) {
    var n = 0;
    for (var i = 0; i < files.length; i++) n += Number(files[i].size || 0) || 0;
    return n;
  }
  function publicFiles(files, limit) {
    return (files || []).slice(0, limit || 100).map(function (f) {
      return { path: f.path, size: Number(f.size || 0) || 0, updatedAt: f.updatedAt || '' };
    });
  }
  function fileAgeMs(f) {
    var m = String(f.path || '').match(/^\/(\d{4}-\d{2}-\d{2})\//);
    if (m) { var p = Date.parse(m[1] + 'T00:00:00'); if (isFinite(p)) return p; }
    var t = Date.parse(f.updatedAt || '');
    if (isFinite(t)) return t;
    return Date.now();
  }
  async function deleteFilesAndDirs(files) {
    var ws = state.workspace;
    var dirs = Object.create(null);
    for (var i = 0; i < files.length; i++) {
      var p = files[i].path;
      try { await ws.delete(WORKSPACE_ID, p); } catch (e) { throw e; }
      var par = '/' + String(p).split('/').filter(Boolean).slice(0, 1).join('/');
      if (par && par !== '/') dirs[par] = true;
    }
    var dlist = Object.keys(dirs).sort(function (a, b) { return a.length > b.length ? -1 : (a.length < b.length ? 1 : 0); });
    for (var j = 0; j < dlist.length; j++) {
      try { await ws.delete(WORKSPACE_ID, dlist[j], { recursive: false }); } catch (e2) { /* 目录可能已不存在/非空 */ }
    }
  }

  async function init(opts) {
    opts = opts || {};
    if (!opts.workspace || typeof opts.workspace.ensureWorkspace !== 'function' || typeof opts.workspace.write !== 'function') {
      throw (typeof DT.makeError === 'function' ? DT.makeError('EINVAL', 'Logs.init 需要 workspace 服务') : new Error('Logs.init 需要 workspace 服务'));
    }
    resetTimers();
    state.workspace = opts.workspace;
    state.db = opts.db || null;
    state.buildId = String(opts.buildId || '');
    state.sessionId = sanitizeSession(opts.sessionId) || ('s-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8));
    state.maxBytes = Math.max(64 * 1024, Number(opts.maxBytes) || DEFAULT_MAX);
    state.retentionDays = Math.max(1, Number(opts.retentionDays) || DEFAULT_DAYS);
    state.autoFlushMs = opts.autoFlushMs == null ? 1200 : Number(opts.autoFlushMs);
    state.autoPruneMs = opts.autoPruneMs == null ? 24 * 3600 * 1000 : Number(opts.autoPruneMs);
    state.disposed = false;
    state.ready = true;
    state.errors = [];
    if (!Array.isArray(state.buffer)) state.buffer = [];
    await state.workspace.ensureWorkspace(WORKSPACE_ID, WORKSPACE_NAME);
    try { await prune({ silent: true }); } catch (e) { state.errors.push('init prune: ' + errText(e)); }
    scheduleFlush();
    schedulePrune();
    return {
      workspaceId: WORKSPACE_ID,
      sessionId: state.sessionId,
      maxBytes: state.maxBytes,
      retentionDays: state.retentionDays,
      autoFlushMs: state.autoFlushMs,
      autoPruneMs: state.autoPruneMs
    };
  }

  function append(kind, entry) {
    if (!state.ready || state.disposed) return 0;
    try {
      var k = sanitizeKind(kind);
      var item = { kind: k, ts: new Date().toISOString(), entry: entry && typeof entry === 'object' ? entry : { value: entry } };
      state.buffer.push(item);
      var chars = 0;
      for (var i = 0; i < state.buffer.length; i++) chars += 200;
      if (state.buffer.length >= 20) {
        flush().catch(function () {});
      } else {
        scheduleFlush();
      }
      return state.buffer.length;
    } catch (e) { return 0; }
  }

  function flush() {
    if (state.flushing) return state.flushing;
    state.flushing = (async function () {
      if (!state.ready || !state.workspace || state.disposed) return { flushed: 0, files: [], errors: state.disposed ? ['disposed'] : ['not-ready'], bufferCount: state.buffer.length };
      if (!state.buffer.length) return { flushed: 0, files: [], errors: [], bufferCount: 0 };
      var batch = state.buffer.splice(0, state.buffer.length);
      var groups = Object.create(null);
      var order = [];
      for (var i = 0; i < batch.length; i++) {
        var it = batch[i];
        var path = filePathFor(it.kind, new Date());
        if (!groups[path]) { groups[path] = { items: [], lines: [] }; order.push(path); }
        groups[path].items.push(it);
        groups[path].lines.push(makeLine(it.kind, it.entry, it.ts));
      }
      var ws = state.workspace;
      var flushed = 0;
      var files = [];
      var errors = [];
      for (var g = 0; g < order.length; g++) {
        var path = order[g];
        try {
          var old = '';
          var ver = null;
          try {
            var rd = await ws.read(WORKSPACE_ID, path);
            old = rd && typeof rd.content === 'string' ? rd.content : '';
            ver = rd && rd.version != null ? rd.version : null;
          } catch (eRead) {
            if (!isCode(eRead, 'ENOENT')) throw eRead;
          }
          var addition = groups[path].lines.join('\n') + '\n';
          var text = old ? (old.slice(-1) === '\n' ? old + addition : old + '\n' + addition) : addition;
          var writeOpts = { mime: 'application/x-ndjson', encoding: 'utf8' };
          if (ver != null) writeOpts.expectedVersion = ver;
          try {
            await ws.write(WORKSPACE_ID, path, text, writeOpts);
          } catch (eWrite) {
            if (isCode(eWrite, 'STALE_VERSION')) {
              // 重试一次（重新读版本）
              var rd2 = await ws.read(WORKSPACE_ID, path);
              var old2 = rd2 && typeof rd2.content === 'string' ? rd2.content : '';
              var text2 = old2 ? (old2.slice(-1) === '\n' ? old2 + addition : old2 + '\n' + addition) : addition;
              await ws.write(WORKSPACE_ID, path, text2, { mime: 'application/x-ndjson', encoding: 'utf8', expectedVersion: rd2 && rd2.version != null ? rd2.version : undefined });
            } else throw eWrite;
          }
          // 写成功：追加后当前文件大小（近似）；让 status 重新 list 即可
          flushed += groups[path].items.length;
          files.push(path);
        } catch (eFile) {
          errors.push(path + ': ' + errText(eFile));
          // 失败条目不丢：放回缓冲最前面，后续重试
          state.buffer = groups[path].items.concat(state.buffer);
        }
      }
      if (errors.length) state.errors = errors;
      return { flushed: flushed, files: files, errors: errors, bufferCount: state.buffer.length };
    })().then(function (r) {
      state.flushing = null;
      if (state.buffer.length && state.ready && !state.disposed) {
        // 避免无限紧循环；延迟后再试
        scheduleFlush();
      }
      return r;
    }, function (e) {
      state.flushing = null;
      state.errors = ['flush: ' + errText(e)];
      return { flushed: 0, files: [], errors: state.errors, bufferCount: state.buffer.length };
    });
    return state.flushing;
  }

  async function prune(opts) {
    opts = opts || {};
    if (state.flushing) { try { await state.flushing; } catch (e) {} }
    var out = { removed: 0, removedFiles: [], bytesBefore: 0, bytesAfter: 0, files: [], errors: [] };
    if (!state.workspace) return out;
    var before = await listFiles();
    out.bytesBefore = sumBytes(before);
    var now = Date.now();
    var cutoff = now - state.retentionDays * 24 * 3600 * 1000;
    var toRemove = [];
    var remaining = [];
    for (var i = 0; i < before.length; i++) {
      if (fileAgeMs(before[i]) < cutoff) toRemove.push(before[i]);
      else remaining.push(before[i]);
    }
    var total = sumBytes(remaining);
    if (total > state.maxBytes) {
      remaining.sort(function (a, b) { return fileAgeMs(a) - fileAgeMs(b); });
      while (total > state.maxBytes && remaining.length) {
        var oldest = remaining.shift();
        total -= Number(oldest.size || 0) || 0;
        toRemove.push(oldest);
      }
      remaining.sort(function (a, b) { return a.path < b.path ? -1 : (a.path > b.path ? 1 : 0); });
    }
    // 去重（按 path）
    var seen = Object.create(null);
    var unique = [];
    for (var j = 0; j < toRemove.length; j++) {
      if (!seen[toRemove[j].path]) { seen[toRemove[j].path] = true; unique.push(toRemove[j]); }
    }
    try {
      // 逐文件删除；目录清理由 deleteFilesAndDirs 做，但保留当前仍含文件的目录（其 delete 会失败被忽略）
      var ws = state.workspace;
      for (var k = 0; k < unique.length; k++) {
        try { await ws.delete(WORKSPACE_ID, unique[k].path); out.removedFiles.push(unique[k].path); out.removed++; } catch (eDel) { out.errors.push(unique[k].path + ': ' + errText(eDel)); }
      }
      var dirs = Object.create(null);
      for (var m = 0; m < out.removedFiles.length; m++) {
        var parts = String(out.removedFiles[m]).split('/').filter(Boolean);
        if (parts.length > 1) dirs['/' + parts[0]] = true;
      }
      var dlist = Object.keys(dirs).sort(function (a, b) { return a.length > b.length ? -1 : (a.length < b.length ? 1 : 0); });
      for (var d = 0; d < dlist.length; d++) {
        try { await ws.delete(WORKSPACE_ID, dlist[d], { recursive: false }); } catch (eDir) {}
      }
    } catch (e) {
      out.errors.push(errText(e));
    }
    var after = await listFiles();
    out.files = publicFiles(after, 100);
    out.bytesAfter = sumBytes(after);
    state.lastPruneAt = new Date().toISOString();
    if (opts.silent !== true) { /* 保留 lastPruneAt 供 status */ }
    return out;
  }

  async function clear() {
    if (state.flushing) { try { await state.flushing; } catch (e) {} }
    var out = { removed: 0, removedFiles: [], files: [], bytesBefore: 0, bytesAfter: 0, errors: [] };
    if (!state.workspace) return out;
    // 清理时同时丢弃尚未写的缓冲，避免清完又被旧缓冲写回
    state.buffer = [];
    resetTimers();
    var before = await listFiles();
    out.bytesBefore = sumBytes(before);
    out.removedFiles = before.map(function (f) { return f.path; });
    try {
      await deleteFilesAndDirs(before);
      out.removed = before.length;
    } catch (e) { out.errors.push(errText(e)); }
    var after = await listFiles();
    out.files = publicFiles(after, 100);
    out.bytesAfter = sumBytes(after);
    return out;
  }

  async function status() {
    var files = [];
    if (state.workspace) {
      try { files = await listFiles(); } catch (e) { state.errors = ['status: ' + errText(e)]; }
    }
    return {
      ready: !!(state.ready && !state.disposed),
      workspaceId: WORKSPACE_ID,
      sessionId: state.sessionId,
      bufferCount: state.buffer.length,
      bytes: sumBytes(files),
      fileCount: files.length,
      files: publicFiles(files, 100),
      maxBytes: state.maxBytes,
      retentionDays: state.retentionDays,
      lastPruneAt: state.lastPruneAt,
      errors: state.errors.slice()
    };
  }

  function dispose() {
    resetTimers();
    state.disposed = true;
    state.ready = false;
    state.flushing = null;
    // 不清 buffer：调用方应先 flush；这里只停止定时器/写入
    return true;
  }

  DT.Logs = {
    WORKSPACE_ID: WORKSPACE_ID,
    WORKSPACE_NAME: WORKSPACE_NAME,
    init: init,
    append: append,
    flush: flush,
    prune: prune,
    clear: clear,
    status: status,
    dispose: dispose,
    _state: state
  };
})(DT);
