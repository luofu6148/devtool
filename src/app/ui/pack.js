/* devtool UI · 封测/打包 + 模块 JSON 安装器。
 * 两种打包模式：
 * - self（默认）：开发工具自打包。_self 内核源码必选，可带当前工作区/设置/小模块；
 *   生成 HTML 自安装包（await DT.Pack.buildArtifact + verifyArtifact，≤950KB）与 JSON 大包。
 * - files：打包其他文件（JSON 包，不要求 _self 内核源码）。从所选空间递归列出全部文件，
 *   多选后逐字读取（dataurl 保留原 data URL，utf8 原样），生成 kind=workspace 的 JSON 包并校验；
 *   不产出 HTML，不污染 self 的 lastGood/sourceHash。
 * - JSON 包：普通 JSON（不 base64），可 >1MB，走下载 + 本地文件安装器
 * - 下载提醒：环境/浏览器可能每页只成功下载一次；本工具不硬限制下载次数，只做提醒（优先复制 HTML/JSON；批量文件用文件树打包 ZIP）
 * - 源文件逐字读取，不做 trim/minify/escape
 */
(function (DT) {
  'use strict';

  var S = DT.uiShared;
  if (!S) throw new Error('devtool ui/pack.js requires ui/workspace.js loaded first');
  var h = S.h;
  var toast = S.toast;
  var confirmModal = S.confirm;
  var fmtSize = S.fmtSize;
  var errMsg = S.errMsg;
  var mkErr = S.mkErr;
  var byteLen = S.byteLen;
  var extOf = S.extOf;
  var yieldUI = S.yieldUI;
  var readFileText = S.readFileText;
  var downloadText = S.downloadText;
  var copyText = S.copyText;
  var normPath = S.normPath;
  var getWs = S.getWs;
  var sheetDialog = S.sheet;

  var HTML_TARGET = 900 * 1024;
  var HTML_LIMIT = 950 * 1024;
  var HARD_LIMIT = 1000000;
  var SMALL_MODULE_LIMIT = 1024 * 1024;
  var MODULE_HARD_LIMIT = 20 * 1024 * 1024;

  var downloadUsed = false; // 仅本页内存：刷新页面后重置

  var K = {
    root: null,
    els: {},
    mode: 'self', // 'self' 自打包 | 'files' 打包其他文件
    files: null,  // files 模式状态；renderPanel 时用 newFilesState() 重置
    modules: [],
    moduleChoice: {},
    includeWs: true,
    includeSettings: true,
    includeModules: true,
    building: false,
    result: null,
    lastGood: null,
    busy: false,
    rendered: false,
    installBusy: false,
    toolTries: 0
  };
  K.files = newFilesState();

  function jsonClone(v) {
    try { return JSON.parse(JSON.stringify(v)); } catch (e) { return null; }
  }

  function newFilesState() {
    return {
      spaces: [],
      ws: '',
      wsName: '',
      loading: false,
      loaded: false,
      error: '',
      all: [],
      selected: {},
      search: '',
      name: '',
      version: '1.0.0',
      nameDirty: false,
      versionDirty: false,
      building: false,
      result: null,
      seq: 0
    };
  }

  function publicModule(rec) {
    if (!rec) return null;
    return {
      id: rec.id, name: rec.name, version: rec.version, size: rec.size || 0,
      enabled: rec.enabled !== false, installedAt: rec.installedAt || '',
      manifest: rec.manifest || null
    };
  }

  function sortModules(list) {
    return (list || []).slice().sort(function (a, b) {
      var ac = String(a.installedAt || '');
      var bc = String(b.installedAt || '');
      if (ac !== bc) return ac < bc ? 1 : -1;
      return String(a.id || '') < String(b.id || '') ? -1 : 1;
    });
  }

  /* ================================================================== *
   * 1. modules 存储（store 'modules'；优先 DT.Modules，未定义时由本模块提供）
   * ================================================================== */

  async function rawModuleList() {
    try {
      var arr = await S.dbAll('modules');
      return sortModules((arr || []).filter(function (r) { return r && typeof r === 'object' && r.id; }));
    } catch (e) {
      return [];
    }
  }

  async function modulesList() {
    if (DT.Modules && DT.Modules !== Modules && typeof DT.Modules.list === 'function') {
      try {
        var r = await Promise.resolve(DT.Modules.list());
        if (Array.isArray(r)) return sortModules(r);
      } catch (e) {}
    }
    return rawModuleList();
  }

  async function moduleGet(id) {
    if (DT.Modules && DT.Modules !== Modules && typeof DT.Modules.get === 'function') {
      try {
        var r = await Promise.resolve(DT.Modules.get(id));
        if (r) return r;
      } catch (e) {}
    }
    try { return await S.dbGet('modules', id); } catch (e) { return null; }
  }

  async function modulePut(rec) {
    if (DT.Modules && DT.Modules !== Modules && typeof DT.Modules.install === 'function') {
      try { var r = await Promise.resolve(DT.Modules.install(rec)); if (r) return r; } catch (e) {}
    }
    await S.dbPut('modules', rec.id, rec);
    return rec;
  }

  async function moduleDel(id) {
    if (DT.Modules && DT.Modules !== Modules && typeof DT.Modules.remove === 'function') {
      try { await Promise.resolve(DT.Modules.remove(id)); return true; } catch (e) {}
    }
    await S.dbDel('modules', id);
    return true;
  }

  /* 把 files 映射转为 devtool-workspace/1（供 JSON 包/工作区导入） */
  function filesToWorkspaceData(name, files, id) {
    var entries = [];
    var dirs = Object.create(null);
    var list = files && typeof files === 'object' ? Object.keys(files) : [];
    list.sort();
    function addDirs(path) {
      var p = normPath(path);
      var parts = p.split('/').filter(function (x) { return !!x; });
      parts.pop();
      var acc = '';
      for (var i = 0; i < parts.length; i++) {
        acc += '/' + parts[i];
        if (!dirs[acc]) {
          dirs[acc] = true;
          entries.push({ type: 'dir', path: acc, name: parts[i], parent: acc.slice(0, acc.lastIndexOf('/')) || '/', version: 1 });
        }
      }
    }
    list.forEach(function (k) {
      var p = normPath(k);
      if (p === '/') return;
      var c = files[k];
      if (typeof c !== 'string') return;
      addDirs(p);
      var enc = /^data:/i.test(c) ? 'dataurl' : 'utf8';
      var ext = extOf(p);
      var mime = enc === 'dataurl' ? 'application/octet-stream' : (ext === 'html' ? 'text/html' : ext === 'css' ? 'text/css' : ext === 'js' ? 'text/javascript' : ext === 'json' ? 'application/json' : ext === 'md' ? 'text/markdown' : 'text/plain');
      entries.push({ type: 'file', path: p, name: p.slice(p.lastIndexOf('/') + 1), parent: p.slice(0, p.lastIndexOf('/')) || '/', content: c, encoding: enc, mime: mime, version: 1 });
      var last = p.slice(0, p.lastIndexOf('/')) || '/';
      if (last !== '/' && !dirs[last]) {
        dirs[last] = true;
        entries.push({ type: 'dir', path: last, name: last.slice(last.lastIndexOf('/') + 1), parent: last.slice(0, last.lastIndexOf('/')) || '/', version: 1 });
      }
    });
    entries.sort(function (a, b) { return a.path < b.path ? -1 : (a.path > b.path ? 1 : 0); });
    return { schema: 'devtool-workspace/1', workspace: { id: id || 'imported', name: name || '导入的 JSON 包' }, entries: entries };
  }

  function recordFromModuleJson(json, raw) {
    var id = String(json.id || '').trim();
    var name = String(json.name || '').trim();
    var version = json.version == null ? '' : String(json.version).trim();
    var errors = [];
    if (!id) errors.push('缺少 id（非空字符串）');
    if (!name) errors.push('缺少 name（非空字符串）');
    if (!version) errors.push('缺少 version（字符串或数字）');
    if (id && !/^[A-Za-z0-9][A-Za-z0-9._:@-]*$/.test(id)) {
      // 仍允许安装，但给出提示
    }
    if (errors.length) return { ok: false, errors: errors, warnings: [] };
    id = id.slice(0, 120);
    var warnings = [];
    var size = byteLen(raw);
    if (size > MODULE_HARD_LIMIT) return { ok: false, errors: ['模块 JSON 超过 20MB 上限，拒绝安装'], warnings: [] };
    if (size > SMALL_MODULE_LIMIT) warnings.push('模块大小 ' + fmtSize(size) + ' > 1MB：仅 JSON 安装，不会进入自安装 HTML');
    return {
      ok: true, errors: [], warnings: warnings,
      record: {
        id: id, name: name.slice(0, 160), version: version.slice(0, 80),
        manifest: json, source: raw, size: size,
        installedAt: new Date().toISOString(), enabled: true
      },
      summary: '模块 ' + name + ' v' + version + '（' + fmtSize(size) + '）'
    };
  }

  /* 解析安装器输入：原始模块 JSON / devtool-package/1 / devtool-workspace/1 */
  async function parseInstallerInput(text, filename) {
    var raw = String(text == null ? '' : text);
    var out = { ok: false, errors: [], warnings: [], action: null, record: null, summary: '', kind: '', size: byteLen(raw) };
    var json;
    try { json = JSON.parse(raw); } catch (e) { out.errors.push('不是合法 JSON：' + errMsg(e)); return out; }
    if (!json || typeof json !== 'object' || Array.isArray(json)) { out.errors.push('JSON 顶层必须是对象'); return out; }

    // devtool-package/1
    if (json.schema === 'devtool-package/1') {
      var v = null;
      if (DT.Pack && typeof DT.Pack.validateJsonPackage === 'function') {
        try { v = await Promise.resolve(DT.Pack.validateJsonPackage(raw)); } catch (e) { v = { ok: false, errors: ['validateJsonPackage 异常：' + errMsg(e)] }; }
      } else {
        v = { ok: true, errors: [], warnings: ['DT.Pack.validateJsonPackage 不可用，跳过 checksum 校验'] };
      }
      if (v && !v.ok) { out.errors = (v.errors || []).concat(['devtool-package 校验失败']); return out; }
      if (v && Array.isArray(v.warnings)) out.warnings = out.warnings.concat(v.warnings);
      var pkg = (v && v.package) || json;
      var kind = String(pkg.kind || 'module').toLowerCase();
      out.kind = kind;
      out.pkg = pkg;
      var pkgName = String(pkg.name || 'unnamed');
      var pkgVer = String(pkg.version || '0.0.0');
      out.summary = 'JSON 包 ' + pkgName + ' v' + pkgVer + '（kind=' + kind + '，' + fmtSize(byteLen(raw)) + '）';
      if (kind === 'workspace' || kind === 'devtool-workspace') {
        out.action = 'workspace';
        out.workspaceData = filesToWorkspaceData(pkgName, pkg.files || {}, 'jsonpkg');
        out.summary += '：将导入为新工作区';
        out.ok = true;
        return out;
      }
      if (kind === 'devtool-self' || kind === 'bundle' || kind === 'self') {
        out.action = 'bundle';
        out.ok = true;
        out.summary += '：将导入为工作区 + 安装 extras 模块/设置（不替换内核 _self；同 id 模块覆盖）';
        return out;
      }
      // 其他（module / agent / plugin / …）→ 模块安装
      var rec = {
        id: (pkg.meta && pkg.meta.moduleId) ? String(pkg.meta.moduleId) : pkgName.replace(/[^A-Za-z0-9._:@-]+/g, '-').replace(/^-+|-+$/g, '') || 'pkg-module',
        name: (pkg.meta && pkg.meta.displayName) ? String(pkg.meta.displayName) : pkgName,
        version: pkgVer,
        manifest: pkg, source: raw, size: byteLen(raw),
        installedAt: new Date().toISOString(), enabled: true
      };
      if (rec.size > MODULE_HARD_LIMIT) { out.errors.push('JSON 包超过 20MB 上限，拒绝安装为模块'); return out; }
      if (rec.size > SMALL_MODULE_LIMIT) out.warnings.push('模块 > 1MB：仅 JSON 安装，不会进入自安装 HTML');
      out.action = 'module';
      out.record = rec;
      out.summary += '：将安装为模块 ' + rec.id;
      out.ok = true;
      return out;
    }

    // devtool-workspace/1
    if (json.schema === 'devtool-workspace/1') {
      if (!Array.isArray(json.entries)) { out.errors.push('工作区 JSON 缺少 entries 数组'); return out; }
      out.action = 'workspace';
      out.kind = 'workspace';
      out.workspaceData = json;
      out.summary = '工作区包 ' + ((json.workspace && json.workspace.name) || '未命名') + '（' + json.entries.length + ' 条）';
      out.ok = true;
      return out;
    }

    // 原始模块 manifest（最小：id/name/version）
    var r = recordFromModuleJson(json, raw);
    if (!r.ok) { out.errors = r.errors; return out; }
    out.action = 'module';
    out.kind = 'module';
    out.record = r.record;
    out.warnings = out.warnings.concat(r.warnings || []);
    out.summary = r.summary;
    out.ok = true;
    return out;
  }

  async function installRecord(rec, opts) {
    opts = opts || {};
    var existing = await moduleGet(rec.id);
    if (existing && !opts.overwrite) {
      var ok = await confirmModal({
        title: '模块已存在',
        message: '模块 ' + rec.id + ' 已安装（v' + String(existing.version || '?') + '）。覆盖安装为 v' + rec.version + '？',
        confirmText: '覆盖安装',
        danger: true
      });
      if (!ok) return null;
    }
    rec.installedAt = new Date().toISOString();
    rec.enabled = true;
    await modulePut(rec);
    return rec;
  }

  async function installBundle(pkg, raw) {
    // 1) files -> 新工作区
    var wsName = String(pkg.name || 'JSON 包') + '（JSON 包）';
    var wsData = filesToWorkspaceData(wsName, pkg.files || {}, 'bundle');
    var createdWs = await DT.workspace.importWorkspace(wsData, { name: wsName });
    var messages = [];
    messages.push('已导入工作区 ' + ((createdWs && createdWs.name) || wsName));
    // 2) extras.workspaces
    var extras = pkg.extras || {};
    var exWs = Array.isArray(extras.workspaces) ? extras.workspaces : [];
    for (var i = 0; i < exWs.length; i++) {
      var ex = exWs[i];
      if (!ex || !ex.files) continue;
      try {
        var wd = filesToWorkspaceData(ex.name || ex.id || ('导入空间 ' + (i + 1)), ex.files, ex.id);
        var w = await DT.workspace.importWorkspace(wd, {});
        messages.push('已导入空间 ' + ((w && w.name) || ex.name || ex.id));
      } catch (e) { messages.push('空间导入失败 ' + (ex.name || ex.id) + ': ' + errMsg(e)); }
    }
    // 3) extras.modules（同 id 模块覆盖安装；保留旧记录附加字段，enabled 重置为 true）
    var exMods = Array.isArray(extras.modules) ? extras.modules : [];
    var installed = 0, overwritten = 0;
    for (var j = 0; j < exMods.length; j++) {
      var m = exMods[j];
      if (!m || !m.id || !m.version) continue;
      var mid = String(m.id);
      try {
        var existingRec = await moduleGet(mid);
        var rec = {
          id: mid, name: String(m.name || mid), version: String(m.version),
          manifest: m.manifest || m, source: typeof m.source === 'string' ? m.source : JSON.stringify(m),
          size: m.size || (typeof m.source === 'string' ? byteLen(m.source) : byteLen(JSON.stringify(m))),
          installedAt: new Date().toISOString(), enabled: true
        };
        if (existingRec && typeof existingRec === 'object') {
          // 覆盖时只替换本格式认识的字段；旧记录里的其他字段保留，enabled 一律重置为 true
          rec = Object.assign({}, existingRec, rec);
          rec.enabled = true;
        }
        await modulePut(rec);
        if (existingRec) overwritten++; else installed++;
      } catch (e) { messages.push('模块安装失败 ' + mid + ': ' + errMsg(e)); }
    }
    if (exMods.length) messages.push('模块装入 ' + installed + ' 个' + (overwritten ? '，覆盖 ' + overwritten + ' 个' : ''));
    // 4) extras.settings（浅合并）
    if (extras.settings && typeof extras.settings === 'object') {
      try {
        var cur = await S.getSettings();
        var patch = {};
        Object.keys(extras.settings).forEach(function (k) { if (!(k in (cur || {}))) patch[k] = extras.settings[k]; });
        if (patch.approvalPolicy === 'auto' || patch.approvalPolicy === 'confirm' || patch.approvalPolicy === 'readonly') {
          patch.approvalPolicyUpdatedAt = Date.now();
          try { localStorage.setItem('devtool.v2.approvalPolicy', JSON.stringify({ v: patch.approvalPolicy, at: patch.approvalPolicyUpdatedAt })); } catch (e3) {}
        }
        if (Object.keys(patch).length) { await S.saveSettings(patch); messages.push('已合并设置项 ' + Object.keys(patch).join(', ')); }
      } catch (e) { messages.push('设置合并失败: ' + errMsg(e)); }
    }
    return messages;
  }

  async function handleInstallerText(text, filename) {
    var parsed = await parseInstallerInput(text, filename);
    if (!parsed.ok) {
      toast('JSON 解析/校验失败：' + (parsed.errors || []).join('；'), 'error');
      K.lastInstall = { ok: false, errors: parsed.errors, warnings: parsed.warnings || [], name: filename || '' };
      renderInstallStatus();
      return parsed;
    }
    var extraNote = '';
    if (parsed.action === 'module') {
      extraNote = (parsed.record.size > SMALL_MODULE_LIMIT ? '\n该模块 >1MB：只安装到 modules（JSON），不会进入自安装 HTML。' : '');
      var go = await confirmModal({
        title: '安装模块',
        message: (parsed.summary || '') + '\n来源文件：' + (filename || '(未命名)') + (parsed.warnings && parsed.warnings.length ? '\n提示：' + parsed.warnings.join('；') : '') + extraNote + '\n\n确认写入 modules 存储？',
        confirmText: '安装',
        danger: false
      });
      if (!go) { K.lastInstall = { ok: false, cancelled: true, errors: [], warnings: [], name: filename || '' }; renderInstallStatus(); return parsed; }
      try {
        var rec = await installRecord(parsed.record);
        if (rec) {
          K.lastInstall = { ok: true, message: '已安装模块 ' + rec.id + ' v' + rec.version + '（' + fmtSize(rec.size) + '）', errors: [], warnings: parsed.warnings || [], name: filename || '' };
          toast(K.lastInstall.message, 'ok');
          await reloadModules();
        } else {
          K.lastInstall = { ok: false, cancelled: true, errors: [], warnings: [], name: filename || '' };
        }
      } catch (e) {
        K.lastInstall = { ok: false, message: '模块安装失败：' + errMsg(e), errors: [errMsg(e)], warnings: parsed.warnings || [], name: filename || '' };
        toast(K.lastInstall.message, 'error');
      }
    } else if (parsed.action === 'workspace') {
      var go2 = await confirmModal({
        title: '导入工作区（JSON 包）',
        message: (parsed.summary || '') + '\n来源文件：' + (filename || '(未命名)') + '\n\n将新建一个工作区导入，不覆盖已有空间；确认？',
        confirmText: '导入',
        danger: false
      });
      if (!go2) { K.lastInstall = { ok: false, cancelled: true, errors: [], warnings: [], name: filename || '' }; renderInstallStatus(); return parsed; }
      try {
        var ws = await DT.workspace.importWorkspace(parsed.workspaceData, {});
        K.lastInstall = { ok: true, message: '已导入工作区 ' + ((ws && ws.name) || '') + '（id: ' + ((ws && ws.id) || '?') + '）', errors: [], warnings: parsed.warnings || [], name: filename || '' };
        toast(K.lastInstall.message, 'ok');
      } catch (e) {
        K.lastInstall = { ok: false, message: '工作区导入失败：' + errMsg(e), errors: [errMsg(e)], warnings: parsed.warnings || [], name: filename || '' };
        toast(K.lastInstall.message, 'error');
      }
    } else if (parsed.action === 'bundle') {
      var go3 = await confirmModal({
        title: '导入 JSON 大包',
        message: (parsed.summary || '') + '\n来源文件：' + (filename || '(未命名)') + '\n\n将把包内文件导入为新工作区，并安装其中的 extras（模块/工作区/设置；同 id 模块将覆盖已装版本）。不会替换内核 _self、不会自动执行代码。确认？',
        confirmText: '导入大包',
        danger: true
      });
      if (!go3) { K.lastInstall = { ok: false, cancelled: true, errors: [], warnings: [], name: filename || '' }; renderInstallStatus(); return parsed; }
      try {
        var msgs = await installBundle(parsed.pkg, text);
        K.lastInstall = { ok: true, message: msgs.join('；'), errors: [], warnings: parsed.warnings || [], name: filename || '' };
        toast(K.lastInstall.message, 'ok');
        await reloadModules();
      } catch (e) {
        K.lastInstall = { ok: false, message: 'JSON 大包导入失败：' + errMsg(e), errors: [errMsg(e)], warnings: parsed.warnings || [], name: filename || '' };
        toast(K.lastInstall.message, 'error');
      }
    }
    renderInstallStatus();
    return parsed;
  }

  async function handleInstallerFile(file) {
    if (!file) return;
    if (K.installBusy) { toast('正在处理上一个 JSON 文件，请稍候', 'info'); return; }
    K.installBusy = true;
    try {
      if (file.size && file.size > MODULE_HARD_LIMIT + 1024) {
        toast('文件过大（>20MB），拒绝读取', 'error');
        return;
      }
      var text = await readFileText(file);
      await handleInstallerText(text, file.name || '');
    } catch (e) {
      toast('读取 JSON 文件失败：' + errMsg(e), 'error');
      K.lastInstall = { ok: false, message: '读取失败：' + errMsg(e), errors: [errMsg(e)], warnings: [], name: file.name || '' };
      renderInstallStatus();
    } finally {
      K.installBusy = false;
    }
  }

  /* ================================================================== *
   * 2. 读取 _self 源码 + 组装 extras + 打包
   * ================================================================== */

  async function walkWorkspaceFiles(ws, path, out, depth) {
    var nodes = await DT.workspace.list(ws, path);
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      if (!n) continue;
      var p = n.path || normPath((n.parent || '/') + '/' + n.name);
      if (n.type === 'dir') {
        if (depth < 20) await walkWorkspaceFiles(ws, p, out, depth + 1);
      } else {
        out.push(n);
      }
      if (out.length % 8 === 0) await yieldUI();
    }
  }

  async function readSelfSource() {
    var files = [];
    var usedFallback = false;
    try {
      await walkWorkspaceFiles('_self', '/', files, 0);
    } catch (e) {
      // 兜底：当前运行 payload 的 source（只读；仅当 _self 不可用时）
      var payload = window.__DEVTOOL_V2_PAYLOAD__ || (DT.services && DT.services.payload) || null;
      if (payload && payload.source && typeof payload.source === 'object') {
        usedFallback = true;
        var source0 = {};
        Object.keys(payload.source).forEach(function (k) {
          var key = String(k).replace(/^\/+/, '');
          if (/^src\//.test(key)) key = key.slice(4);
          if (typeof payload.source[k] === 'string') source0[key] = payload.source[k];
        });
        return { source: source0, files: Object.keys(source0).map(function (k) { return { path: '/' + k, name: k, size: byteLen(source0[k]), type: 'file' }; }), skipped: [], usedFallback: true, error: errMsg(e) };
      }
      throw mkErr('ENOENT', '无法读取 _self 内核源码工作区：' + errMsg(e));
    }
    var source = {};
    var skipped = [];
    for (var i = 0; i < files.length; i++) {
      var f = files[i];
      var rawPath = f.path || normPath((f.parent || '/') + '/' + f.name);
      var key = String(rawPath).replace(/^\/+/, '');
      if (/^src\//.test(key)) key = key.slice(4); // 历史兼容
      if (/^dist\//.test(key) || key === 'dist') continue; // 不把构建产物当源码
      try {
        var r = await DT.workspace.read('_self', rawPath);
        if (r && r.encoding === 'utf8' && typeof r.content === 'string') {
          source[key] = r.content; // 逐字保留，不 trim/escape
        } else {
          skipped.push({ path: rawPath, reason: '非文本（' + (r && r.encoding) + '）' });
        }
      } catch (e) {
        skipped.push({ path: rawPath, reason: errMsg(e) });
      }
      if (i % 8 === 7) await yieldUI();
    }
    return { source: source, files: files, skipped: skipped, usedFallback: false };
  }

  async function buildExtras(opts) {
    opts = opts || {};
    var extras = {};
    var parts = { workspaces: 0, settings: 0, modules: 0, moduleCount: 0, modulesIncluded: [], modulesExcluded: [] };
    var meta = { workspaceName: '', settingsKeys: 0 };

    if (opts.includeWorkspace !== false) {
      var ws = getWs();
      if (ws && ws !== '_self' && ws !== 'logs') {
        try {
          var ex = await DT.workspace.exportWorkspace(ws, { includeSnapshots: false });
          var files = {};
          (ex.entries || []).forEach(function (en) {
            if (en && en.type === 'file') {
              files[en.path] = { content: en.content == null ? '' : en.content, encoding: en.encoding || 'utf8', mime: en.mime || '' };
            }
          });
          var name = (ex.workspace && ex.workspace.name) || ws;
          extras.workspaces = [{ id: ws, name: name, files: files }];
          extras.activeWorkspaceId = ws;
          parts.workspaces = byteLen(JSON.stringify(extras.workspaces));
          meta.workspaceName = name;
        } catch (e) { meta.workspaceError = errMsg(e); }
      }
    }

    if (opts.includeSettings !== false) {
      try {
        var st = await S.getSettings();
        if (st && typeof st === 'object' && Object.keys(st).length) {
          extras.settings = st;
          parts.settings = byteLen(JSON.stringify(st));
          meta.settingsKeys = Object.keys(st).length;
        }
      } catch (e) {}
    }

    if (opts.includeModules !== false) {
      var recs = await modulesList();
      var wantedIds = Array.isArray(opts.modules) ? opts.modules : null;
      var chosen = [];
      recs.forEach(function (rec) {
        if (rec.enabled === false) { parts.modulesExcluded.push({ id: rec.id, reason: '已停用' }); return; }
        if (wantedIds) {
          if (wantedIds.indexOf(rec.id) === -1) return;
        } else if (K.moduleChoice[rec.id] === false) {
          parts.modulesExcluded.push({ id: rec.id, reason: '未勾选' }); return;
        }
        if ((rec.size || 0) >= SMALL_MODULE_LIMIT) {
          parts.modulesExcluded.push({ id: rec.id, reason: '>1MB，仅 JSON 安装' });
          return;
        }
        chosen.push({
          id: rec.id, name: rec.name, version: rec.version,
          manifest: rec.manifest || null, source: rec.source || '', size: rec.size || 0
        });
      });
      if (chosen.length) {
        extras.modules = chosen;
        parts.modules = byteLen(JSON.stringify(chosen));
        parts.moduleCount = chosen.length;
        parts.modulesIncluded = chosen.map(function (m) { return m.id; });
      }
    }
    return { extras: extras, parts: parts, meta: meta };
  }

  async function buildJsonPkg(source, manifest, extrasFull) {
    if (!DT.Pack || typeof DT.Pack.buildJsonPackage !== 'function') return null;
    try {
      var sourceHash = await DT.Pack.computeSourceHash(source);
      var buildId = DT.Pack.makeBuildId ? DT.Pack.makeBuildId(manifest.name, manifest.version, sourceHash) : '';
      var pkg = await Promise.resolve(DT.Pack.buildJsonPackage({
        kind: 'devtool-self',
        name: manifest.name || 'devtool',
        version: manifest.version || '0.1.0',
        files: source,
        meta: { buildId: buildId, sourceHash: sourceHash, note: '源码逐字保留的 devtool JSON 大包；用封测页安装器导入' },
        extras: {
          workspaces: (extrasFull.extras && extrasFull.extras.workspaces) || [],
          settings: (extrasFull.extras && extrasFull.extras.settings) || {},
          modules: (extrasFull.extras && extrasFull.extras.modules) || [],
          activeWorkspaceId: (extrasFull.extras && extrasFull.extras.activeWorkspaceId) || ''
        }
      }));
      var v = null;
      if (typeof DT.Pack.validateJsonPackage === 'function') {
        try { v = await Promise.resolve(DT.Pack.validateJsonPackage(pkg.json)); } catch (e) { v = { ok: false, errors: [errMsg(e)] }; }
      }
      return { built: pkg, verify: v, buildId: buildId, sourceHash: sourceHash };
    } catch (e) {
      return { error: errMsg(e) };
    }
  }

  /* ================================================================== *
   * 2b. 打包其他文件（files 模式：JSON 包，不要求 _self 内核源码）
   * ================================================================== */

  function isFileSelected(key) {
    return K.files.selected[key] !== false;
  }

  function filesSelectionStats() {
    var all = K.files.all || [];
    var count = 0, bytes = 0;
    for (var i = 0; i < all.length; i++) {
      var f = all[i];
      if (isFileSelected(f.key)) { count++; bytes += Number(f.size) || 0; }
    }
    return { count: count, bytes: bytes, total: all.length };
  }

  function selectedFileKeys() {
    var all = K.files.all || [];
    var out = [];
    for (var i = 0; i < all.length; i++) if (isFileSelected(all[i].key)) out.push(all[i].key);
    return out;
  }

  function filesVisible() {
    var all = K.files.all || [];
    var q = String(K.files.search || '').trim().toLowerCase();
    if (!q) return all.slice();
    return all.filter(function (f) {
      return String(f.key || '').toLowerCase().indexOf(q) !== -1 ||
        String(f.path || '').toLowerCase().indexOf(q) !== -1;
    });
  }

  function filesDownloadHintText() {
    return dlUsed()
      ? '本页已尝试过下载（此环境可能每页只能成功一次，浏览器限制）；仍可再次尝试，不保证成功；优先“复制 JSON”/重新生成。'
      : '本页尚未下载；此环境可能每页只能成功下载一次（浏览器限制，不是本工具强制）：≤1MB 优先“复制 JSON”；>1MB 用“下载 JSON”并走本页安装器导入；批量文件请用文件树“选择”→“下载所选”打成一个 ZIP。';
  }

  async function loadFilesMode(opts) {
    opts = opts || {};
    var F = K.files;
    var seq = ++F.seq;
    F.loading = true;
    F.error = '';
    if (opts.ws && opts.ws !== F.ws) { F.all = []; F.selected = {}; }
    renderFilesList();
    try {
      if (!DT.workspace || typeof DT.workspace.listWorkspaces !== 'function') throw mkErr('EIO', '工作区服务未就绪');
      var list = await DT.workspace.listWorkspaces();
      if (F !== K.files || seq !== F.seq) return;
      list = (list || []).filter(function (w) { return w && w.id && w.id !== '_self'; });
      if (!list.length) list = [{ id: 'default', name: '默认空间' }];
      F.spaces = list;
      var wanted = opts.ws || F.ws;
      if (!wanted || wanted === '_self' || !list.some(function (w) { return w.id === wanted; })) {
        var active = getWs();
        wanted = (active && active !== '_self' && list.some(function (w) { return w.id === active; })) ? active : list[0].id;
      }
      var wsChanged = F.ws !== wanted;
      F.ws = wanted;
      var rec = list.filter(function (w) { return w.id === wanted; })[0] || { id: wanted, name: wanted };
      F.wsName = rec.name || rec.id || wanted;
      if (wsChanged || opts.resetSelection) {
        F.selected = {};
        F.search = '';
        F.nameDirty = false;
        F.versionDirty = false;
        F.name = F.wsName;
        F.version = '1.0.0';
        F.result = null;
        renderFilesResult();
      } else {
        if (!F.nameDirty || !F.name) F.name = F.wsName;
        if (!F.version) F.version = '1.0.0';
      }
      renderFilesSpaces();
      if (K.els.filesSearchInput) K.els.filesSearchInput.value = F.search;
      if (K.els.filesNameInput) K.els.filesNameInput.value = F.name;
      if (K.els.filesVersionInput) K.els.filesVersionInput.value = F.version;
      var nodes = [];
      await walkWorkspaceFiles(F.ws, '/', nodes, 0);
      if (F !== K.files || seq !== F.seq) return;
      var files = [];
      for (var i = 0; i < nodes.length; i++) {
        var n = nodes[i];
        if (!n) continue;
        var rawPath = n.path || normPath((n.parent || '/') + '/' + (n.name || ''));
        var key = String(rawPath).replace(/^\/+/, '');
        if (!key) continue;
        files.push({
          key: key,
          path: '/' + key,
          name: n.name || key.slice(key.lastIndexOf('/') + 1),
          size: Number(n.size) || 0,
          encoding: n.encoding || ''
        });
      }
      files.sort(function (a, b) { return a.key < b.key ? -1 : (a.key > b.key ? 1 : 0); });
      var nextSel = {};
      for (var j = 0; j < files.length; j++) {
        var fk = files[j].key;
        nextSel[fk] = F.selected[fk] === undefined ? true : !!F.selected[fk];
      }
      F.selected = nextSel;
      F.all = files;
      F.loaded = true;
    } catch (e) {
      if (F !== K.files || seq !== F.seq) return;
      F.error = errMsg(e);
      F.all = [];
      F.selected = {};
      F.loaded = true;
    } finally {
      if (F === K.files && seq === F.seq) {
        F.loading = false;
        renderFilesList();
      }
    }
  }

  /* 逐字读取所选文件 -> devtool-package/1（kind=workspace）-> validateJsonPackage */
  async function buildFilesJsonPack(opts) {
    opts = opts || {};
    if (!DT.Pack || typeof DT.Pack.buildJsonPackage !== 'function') throw mkErr('EIO', '打包器 DT.Pack 未就绪');
    if (!DT.workspace || typeof DT.workspace.read !== 'function') throw mkErr('EIO', '工作区服务未就绪');
    var F = K.files;
    var ws = String(opts.ws || F.ws || '');
    var name = String(opts.name != null ? opts.name : (F.name || '')).trim();
    var version = String(opts.version != null ? opts.version : (F.version || '')).trim();
    if (!ws) throw mkErr('EINVAL', '请选择空间');
    if (ws === '_self') throw mkErr('EINVAL', '打包其他文件不允许选择 _self 源码空间；自打包请切回 self 模式');
    if (!name) throw mkErr('EINVAL', '包名不能为空');
    if (!version) throw mkErr('EINVAL', '版本不能为空');
    var keys = Array.isArray(opts.files) ? opts.files.slice() : selectedFileKeys();
    if (!keys.length) throw mkErr('EINVAL', '请至少勾选一个文件');
    var wsName = F.wsName || ws;
    if (opts.ws && opts.ws !== F.ws) {
      try {
        var wr = await DT.workspace.getWorkspace(ws);
        if (wr && wr.name) wsName = wr.name;
      } catch (e0) {}
    }
    var byKey = {};
    (F.all || []).forEach(function (f) { byKey[f.key] = f; });
    var files = {};
    var skipped = [];
    var totalBytes = 0;
    var seen = {};
    for (var i = 0; i < keys.length; i++) {
      var key = String(keys[i] == null ? '' : keys[i]).replace(/^\/+/, '');
      if (!key || seen[key]) continue;
      seen[key] = true;
      var node = byKey[key];
      var path = node && node.path ? node.path : '/' + key;
      try {
        var r = await DT.workspace.read(ws, path);
        if (!r || typeof r.content !== 'string') {
          skipped.push({ key: key, reason: '内容不是字符串（' + (r && r.encoding) + '）' });
          continue;
        }
        // 逐字保留：utf8 原样；dataurl 保留原 data URL（不解码/不重编码）
        files[key] = r.content;
        totalBytes += byteLen(r.content);
      } catch (e) {
        skipped.push({ key: key, reason: errMsg(e) });
      }
      if (i % 8 === 7) await yieldUI();
    }
    if (!Object.keys(files).length) {
      throw mkErr('EINVAL', '所选文件均读取失败：' + (skipped.map(function (s) { return s.key + '（' + s.reason + '）'; }).join('；') || '无内容'));
    }
    var built = await Promise.resolve(DT.Pack.buildJsonPackage({
      kind: 'workspace',
      name: name,
      version: version,
      files: files,
      meta: {
        note: '开发工具“打包其他文件”生成的 JSON 包；用模块/工作区安装器导入，不需要内核源码',
        sourceWorkspace: ws,
        sourceWorkspaceName: wsName,
        fileCount: Object.keys(files).length
      }
    }));
    var verify = null;
    if (typeof DT.Pack.validateJsonPackage === 'function') {
      try { verify = await Promise.resolve(DT.Pack.validateJsonPackage(built.json)); }
      catch (e1) { verify = { ok: false, errors: ['validateJsonPackage 异常：' + errMsg(e1)] }; }
    } else {
      verify = { ok: true, errors: [], warnings: ['DT.Pack.validateJsonPackage 不可用，跳过 checksum 校验'] };
    }
    var errors = [];
    if (verify && verify.ok === false) errors = (verify.errors || []).concat(['JSON 包校验失败']);
    if (skipped.length) errors = errors.concat(skipped.map(function (s) { return '读取失败 ' + s.key + '：' + s.reason; }));
    var warnings = [];
    if (built.warnings && built.warnings.length) warnings = warnings.concat(built.warnings);
    if (verify && verify.warnings && verify.warnings.length) warnings = warnings.concat(verify.warnings);
    var ok = !!(verify && verify.ok) && skipped.length === 0;
    return {
      ok: ok,
      kind: 'workspace',
      ws: ws,
      wsName: wsName,
      name: name,
      version: version,
      fileCount: Object.keys(files).length,
      selectedCount: Object.keys(seen).length,
      filesBytes: totalBytes,
      checksum: built.checksum || '',
      size: built.size || byteLen(built.json),
      json: ok ? built.json : null,
      jsonSize: built.size || byteLen(built.json),
      built: ok ? built : null,
      verify: verify || null,
      verifyOk: !!(verify && verify.ok),
      errors: errors,
      warnings: warnings,
      skipped: skipped,
      createdAt: new Date().toISOString(),
      buildId: name + '@' + version
    };
  }

  async function doFilesBuildClick() {
    if (K.mode !== 'files') return;
    var F = K.files;
    if (F.building) { toast('正在生成 JSON 包，请稍候…', 'info'); return; }
    if (F.loading) { toast('文件列表还在加载，请稍候…', 'info'); return; }
    F.building = true;
    if (K.els.btnFilesBuild) K.els.btnFilesBuild.disabled = true;
    if (K.els.btnFilesBuild) K.els.btnFilesBuild.textContent = '生成/校验中…';
    if (K.els.filesList) {
      var boxes = K.els.filesList.querySelectorAll('input[type=checkbox]');
      for (var bi = 0; bi < boxes.length; bi++) boxes[bi].disabled = true;
    }
    if (K.els.filesResult) {
      K.els.filesResult.textContent = '';
      K.els.filesResult.appendChild(h('div', 'dt-pack-progress dt-muted', '正在逐字读取所选文件并生成 JSON 包（kind=workspace），随后用 validateJsonPackage 校验 checksum…'));
    }
    updateFilesActionButtons();
    try { if (DT.UI && typeof DT.UI.setBusy === 'function') DT.UI.setBusy(true); } catch (e) {}
    try {
      var res = await buildFilesJsonPack({});
      F.result = res;
      renderFilesResult();
      if (res.ok) toast('已生成 JSON 包并校验通过：' + res.name + ' v' + res.version + '（' + fmtSize(res.size) + '）', 'ok');
      else toast('JSON 包未通过校验/读取失败；详见结果。', 'warn');
    } catch (e) {
      F.result = {
        ok: false, kind: 'workspace', ws: F.ws, wsName: F.wsName,
        name: F.name || '', version: F.version || '', fileCount: 0, selectedCount: 0,
        size: 0, jsonSize: 0, checksum: '', json: null, verify: null, verifyOk: false,
        errors: [errMsg(e)], warnings: [], skipped: [], createdAt: new Date().toISOString(), buildId: ''
      };
      renderFilesResult();
      toast('生成 JSON 包失败：' + errMsg(e), 'error');
    } finally {
      F.building = false;
      if (K.els.btnFilesBuild) K.els.btnFilesBuild.textContent = '生成 JSON 包并校验';
      try { if (DT.UI && typeof DT.UI.setBusy === 'function') DT.UI.setBusy(false); } catch (e2) {}
      renderFilesList();
      updateFilesActionButtons();
    }
  }

  function filesJsonFilename(r) {
    var base = String((r && r.name) || '').replace(/[^\w.@-]+/g, '_').replace(/^_+|_+$/g, '');
    if (!base) base = String((r && r.ws) || 'files').replace(/[^\w.@-]+/g, '_').replace(/^_+|_+$/g, '') || 'files';
    var ver = String((r && r.version) || '1.0.0').replace(/[^\w.+-]+/g, '_') || '1.0.0';
    return 'devtool-files-' + base.slice(0, 48) + '-' + ver.slice(0, 24) + '.json';
  }

  async function copyFilesJsonSafe() {
    var r = K.files.result;
    if (!r || !r.ok || !r.json) { toast('还没有可复制的 JSON 包，请先“生成 JSON 包并校验”', 'warn'); return false; }
    var size = byteLen(r.json);
    if (size > HARD_LIMIT) {
      toast('JSON 超过 1MB 红线，不能复制粘贴；请改用“下载 JSON”+ 本页安装器导入', 'error');
      return false;
    }
    var ok = await copyText(r.json);
    if (ok) toast('已复制 JSON 包（' + fmtSize(size) + '）到剪贴板；保存为 .json 或粘贴到安装器即可导入', 'ok');
    else toast('复制失败（可能超出剪贴板限制）：请改用“下载 JSON”+ 安装器导入', 'error');
    return ok;
  }

  function downloadFilesJson() {
    var r = K.files.result;
    if (!r || !r.ok || !r.json) { toast('尚未生成可下载的 JSON 包，请先“生成 JSON 包并校验”', 'warn'); return; }
    var size = r.jsonSize || byteLen(r.json);
    var fn = filesJsonFilename(r);
    return confirmModal({
      title: '下载 JSON 包（占用本页下载机会）',
      message: 'JSON 包约 ' + fmtSize(size) + '（' + fn + '，普通 JSON，不 base64，可 >1MB）。\n提醒：此环境每页可能只允许成功下载一次（浏览器限制，不是本工具硬限制）；本次会尝试一次下载机会。\n下载后用本页“模块安装 / JSON 包导入”选择该文件导入为新工作区。',
      confirmText: '下载 JSON'
    }).then(function (ok) {
      if (!ok) return;
      downloadOnce(fn, r.json, 'application/json');
    });
  }

  function renderFilesSpaces() {
    var sel = K.els.filesWsSel;
    if (!sel) return;
    sel.textContent = '';
    (K.files.spaces || []).forEach(function (w) {
      var opt = document.createElement('option');
      opt.value = w.id;
      opt.textContent = w.name ? (w.name + (w.name !== w.id ? '（' + w.id + '）' : '')) : w.id;
      opt.title = w.id;
      sel.appendChild(opt);
    });
    if (K.files.ws) sel.value = K.files.ws;
    updateFilesActionButtons();
  }

  function updateFilesSummary() {
    var e = K.els;
    if (!e || !e.filesSummary) return;
    var st = filesSelectionStats();
    var visible = filesVisible().length;
    var text = '已选 ' + st.count + ' / 共 ' + st.total + ' 个文件 · 约 ' + fmtSize(st.bytes);
    if (visible !== st.total) text += ' · 当前搜索匹配 ' + visible + ' 个';
    e.filesSummary.textContent = text;
  }

  function renderFilesList() {
    var e = K.els;
    var F = K.files;
    if (!e || !e.filesList) return;
    updateFilesSummary();
    if (e.filesStatus) {
      if (F.loading) e.filesStatus.textContent = '正在读取「' + (F.wsName || F.ws || '当前空间') + '」的文件列表（递归 workspace.list）…';
      else if (F.error) e.filesStatus.textContent = '读取文件列表失败：' + F.error + '（可点“刷新文件列表”重试）';
      else if (!F.all.length) e.filesStatus.textContent = '该空间暂无文件：可在“工作区”创建文件，或切换空间后点“刷新文件列表”。';
      else e.filesStatus.textContent = '';
    }
    if (F.loading && !F.all.length) {
      e.filesList.textContent = '';
      e.filesList.appendChild(h('div', 'dt-empty', '正在加载文件列表…'));
    } else {
      var visible = filesVisible();
      e.filesList.textContent = '';
      if (!visible.length) {
        e.filesList.appendChild(h('div', 'dt-empty', F.all.length ? '没有匹配“' + F.search + '”的文件（搜索仅过滤显示，不影响已选文件）。' : '该空间暂无文件。'));
      } else {
        visible.forEach(function (f) {
          var row = h('label', 'dt-tree-row dt-ws-row dt-pack-filerow');
          row.title = f.key;
          var chk = h('input');
          chk.type = 'checkbox';
          chk.checked = isFileSelected(f.key);
          chk.disabled = !!(F.loading || F.building);
          chk.style.width = '18px';
          chk.style.height = '18px';
          chk.style.flex = 'none';
          chk.style.accentColor = 'var(--dt-accent)';
          chk.addEventListener('change', function () {
            F.selected[f.key] = !!chk.checked;
            updateFilesSummary();
            updateFilesActionButtons();
          });
          row.appendChild(chk);
          row.appendChild(h('span', 'dt-ws-name', f.key));
          row.appendChild(h('span', 'dt-ws-size', fmtSize(f.size || 0)));
          e.filesList.appendChild(row);
        });
      }
    }
    updateFilesActionButtons();
  }

  function updateFilesActionButtons() {
    var e = K.els;
    if (!e) return;
    var F = K.files;
    var inFiles = K.mode === 'files';
    var busy = !!(F.loading || F.building);
    var st = filesSelectionStats();
    if (e.btnFilesBuild) e.btnFilesBuild.disabled = !inFiles || busy || !F.ws || st.count === 0;
    var jsonUsable = !!(F.result && F.result.ok && F.result.json);
    if (e.btnFilesCopy) e.btnFilesCopy.disabled = !inFiles || !jsonUsable;
    if (e.btnFilesDl) e.btnFilesDl.disabled = !inFiles || !jsonUsable;
    if (e.filesWsSel) e.filesWsSel.disabled = busy;
    if (e.filesRefreshBtn) e.filesRefreshBtn.disabled = busy;
    if (e.filesSearchInput) e.filesSearchInput.disabled = busy;
    if (e.filesSelectAllBtn) e.filesSelectAllBtn.disabled = busy || !(F.all && F.all.length);
    if (e.filesSelectNoneBtn) e.filesSelectNoneBtn.disabled = busy || !(F.all && F.all.length);
    if (e.filesNameInput) e.filesNameInput.disabled = busy;
    if (e.filesVersionInput) e.filesVersionInput.disabled = busy;
  }

  function renderFilesResult() {
    var el = K.els.filesResult;
    if (!el) return;
    el.textContent = '';
    var r = K.files.result;
    if (!r) {
      el.appendChild(h('div', 'dt-empty', '尚未生成 JSON 包。选择空间、勾选文件、填写包名/版本后点“生成 JSON 包并校验”。'));
      updateFilesActionButtons();
      return;
    }
    var status = h('div', 'dt-pack-status ' + (r.ok ? 'is-ok' : 'is-err'));
    if (r.ok) {
      status.appendChild(h('div', 'dt-pack-status-title', '✓ JSON 包校验通过（未生成 HTML）'));
      status.appendChild(h('div', 'dt-pack-status-sub', 'validateJsonPackage：重算 files checksum，核对 schema/kind/name/version；不执行代码、不写入空间。其他文件 JSON 用模块/工作区安装器导入，不需要内核源码；HTML 自安装仅用于开发工具自身升级。'));
    } else {
      status.appendChild(h('div', 'dt-pack-status-title', '✗ 未生成可用 JSON 包'));
      status.appendChild(h('div', 'dt-pack-status-sub', '读取失败、为空或校验失败时会拒绝产出；详见下方错误。'));
    }
    el.appendChild(status);

    var kv = h('div', 'dt-pack-kv');
    function addKv(k, v, mono) {
      var row = h('div', 'dt-pack-kvrow');
      row.appendChild(h('span', 'dt-pack-k', k));
      var val = (v == null || v === '') ? '—' : String(v);
      row.appendChild(h(mono ? 'code' : 'span', mono ? 'dt-pack-v dt-pack-hash' : 'dt-pack-v', val));
      kv.appendChild(row);
    }
    addKv('包名', r.name);
    addKv('版本', r.version);
    addKv('kind', r.kind || 'workspace');
    addKv('来源空间', (r.wsName || r.ws || '—') + (r.ws && r.wsName && r.wsName !== r.ws ? '（' + r.ws + '）' : ''));
    addKv('文件数', r.ok ? (r.fileCount + ' 个（已选 ' + r.selectedCount + '）') : '—');
    addKv('JSON 大小', r.ok ? (fmtSize(r.size) + '（' + r.size + ' B）') : '—');
    addKv('checksum', r.checksum || '', true);
    addKv('生成时间', String(r.createdAt || '').replace('T', ' ').slice(0, 19));
    el.appendChild(kv);

    if (r.errors && r.errors.length) {
      var ebox = h('div', 'dt-pack-errors');
      ebox.appendChild(h('div', 'dt-pack-err-title', '错误 / 被拒绝原因'));
      r.errors.forEach(function (t) { ebox.appendChild(h('div', 'dt-pack-err-item', '• ' + t)); });
      el.appendChild(ebox);
    }
    if (r.warnings && r.warnings.length) {
      var wbox = h('div', 'dt-pack-warnings');
      wbox.appendChild(h('div', 'dt-pack-warn-title', '提示 / 警告'));
      r.warnings.forEach(function (t) { wbox.appendChild(h('div', 'dt-pack-warn-item', '• ' + t)); });
      el.appendChild(wbox);
    }
    if (r.ok) {
      el.appendChild(h('div', 'dt-pack-note', '校验通过后可“复制 JSON”（≤1MB）或“下载 JSON”（>1MB 必须下载）；在本页“模块安装 / JSON 包导入”选择该文件即可导入为新工作区，不需要内核源码。'));
      if ((r.size || 0) > HARD_LIMIT) el.appendChild(h('div', 'dt-pack-note dt-warn', 'JSON 超过 1MB 红线：不可复制；请用“下载 JSON”一次下载后走本页安装器导入。'));
    } else {
      el.appendChild(h('div', 'dt-pack-note dt-warn', '未生成可用 JSON 包；请检查所选空间/文件后重试。'));
    }
    updateFilesActionButtons();
  }

  function syncModeUI() {
    var e = K.els;
    if (!e) return;
    if (e.selfSec) e.selfSec.classList.toggle('dt-hidden', K.mode !== 'self');
    if (e.filesSec) e.filesSec.classList.toggle('dt-hidden', K.mode !== 'files');
    if (e.modeSelf) e.modeSelf.checked = K.mode === 'self';
    if (e.modeFiles) e.modeFiles.checked = K.mode === 'files';
    if (e.optChkWs) e.optChkWs.disabled = K.mode !== 'self';
    if (e.optChkSettings) e.optChkSettings.disabled = K.mode !== 'self';
    if (e.optChkModules) e.optChkModules.disabled = K.mode !== 'self';
    updateActionButtons();
    updateFilesActionButtons();
    updateDownloadState();
  }

  function setMode(mode) {
    var next = mode === 'files' ? 'files' : 'self';
    var changed = K.mode !== next;
    K.mode = next;
    syncModeUI();
    if (next === 'files') {
      if (!K.files.loaded && !K.files.loading) loadFilesMode({});
      else renderFilesList();
    } else {
      renderResult();
    }
    return changed;
  }

  async function buildSelfPack(opts) {
    opts = opts || {};
    if (K.building) throw mkErr('EIO', '已有打包任务进行中，请稍候');
    K.building = true;
    try {
      if (!DT.Pack || typeof DT.Pack.buildArtifact !== 'function') throw mkErr('EIO', '打包器 DT.Pack 未就绪');
      if (!DT.workspace) throw mkErr('EIO', '工作区服务未就绪');

      var self = await readSelfSource();
      var source = self.source;
      var manifest = null;
      try {
        manifest = JSON.parse(source['manifest.json']);
      } catch (e) {
        throw mkErr('EINVAL', '_self/manifest.json 缺失或不是合法 JSON：' + errMsg(e));
      }
      if (!manifest || !manifest.name || !manifest.version || !Array.isArray(manifest.appOrder)) {
        throw mkErr('EINVAL', 'manifest 缺少 name/version/appOrder');
      }
      var shell = source['boot/shell.html'];
      var launcher = source['boot/launcher.js'];
      var topBoot = source['boot/top-boot.js'];
      if (typeof shell !== 'string' || typeof launcher !== 'string' || typeof topBoot !== 'string') {
        throw mkErr('EINVAL', '_self 缺少 boot/shell.html、boot/launcher.js 或 boot/top-boot.js');
      }

      var sourceHash = await DT.Pack.computeSourceHash(source);
      var buildId = DT.Pack.makeBuildId ? DT.Pack.makeBuildId(manifest.name, manifest.version, sourceHash) : (manifest.name + '@' + manifest.version + '+' + sourceHash.slice(0, 12));

      var includeWorkspace = opts.includeWorkspace !== false;
      var includeSettings = opts.includeSettings !== false;
      var includeModules = opts.includeModules !== false;

      // 完整 extras
      var full = await buildExtras({ includeWorkspace: includeWorkspace, includeSettings: includeSettings, includeModules: includeModules, modules: opts.modules });

      // HTML 尝试矩阵：完整 -> 去掉模块 -> 仅内核。超限自动降级并说明。
      var attempts = [];
      attempts.push({ label: '内核 + 工作区/设置/小模块', extras: full.extras, parts: full.parts });
      if (full.parts.modules > 0) {
        var noMod = await buildExtras({ includeWorkspace: includeWorkspace, includeSettings: includeSettings, includeModules: false });
        attempts.push({ label: '排除小模块（模块改用 JSON 安装）', extras: noMod.extras, parts: noMod.parts, drop: 'modules' });
      }
      if (full.parts.workspaces > 0 || full.parts.settings > 0) {
        attempts.push({ label: '仅内核源码', extras: {}, parts: { workspaces: 0, settings: 0, modules: 0, moduleCount: 0, modulesIncluded: [], modulesExcluded: full.parts.modulesExcluded } , drop: 'extras' });
      }

      var result = null;
      var failures = [];
      var dropped = null;
      var usedAttemptParts = full.parts;
      for (var ai = 0; ai < attempts.length; ai++) {
        var def = attempts[ai];
        await yieldUI();
        try {
          var built = await Promise.resolve(DT.Pack.buildArtifact({
            source: source,
            manifest: manifest,
            shellTemplate: shell,
            launcher: launcher,
            topBoot: topBoot,
            extras: def.extras,
            builtAt: new Date().toISOString(),
            maxBytes: HTML_LIMIT
          }));
          var v = null;
          if (typeof DT.Pack.verifyArtifact === 'function') {
            v = await Promise.resolve(DT.Pack.verifyArtifact(built.html, { maxBytes: HTML_LIMIT }));
          }
          if (v && !v.ok) {
            failures.push(def.label + '：回环校验失败 ' + ((v.errors || []).join('; ')));
            continue;
          }
          result = { built: built, verify: v, label: def.label, extras: def.extras };
          usedAttemptParts = def.parts || full.parts;
          if (ai > 0) dropped = def;
          break;
        } catch (e) {
          failures.push(def.label + '：' + errMsg(e));
        }
      }

      // JSON 大包总是按完整 extras 生成（可 >1MB）
      var jsonRes = await buildJsonPkg(source, manifest, full);

      var warnings = [];
      if (result && result.built.warnings) warnings = warnings.concat(result.built.warnings);
      if (result && result.verify && result.verify.warnings) warnings = warnings.concat(result.verify.warnings);
      if (dropped) {
        if (dropped.drop === 'modules') warnings.push('HTML 超限：已自动排除小模块（' + fmtSize(full.parts.modules) + '），模块请改用 JSON 包/安装器导入');
        else warnings.push('HTML 超限：已自动排除工作区/设置/小模块，仅打包内核源码；大内容请改用 JSON 包');
      }
      if (full.parts.modulesExcluded && full.parts.modulesExcluded.length) {
        warnings.push('未进入 HTML 的模块：' + full.parts.modulesExcluded.map(function (m) { return m.id + '（' + m.reason + '）'; }).join('、'));
      }
      if (self.skipped && self.skipped.length) warnings.push('_self 跳过 ' + self.skipped.length + ' 个非文本/读取失败文件');
      if (self.usedFallback) warnings.push('_self 不可读，已用当前运行 payload 的 source 兜底（' + (self.error || '') + '）');

      var shellBytes = byteLen(shell);
      var launcherBytes = byteLen(launcher);
      var topBootBytes = byteLen(topBoot);
      var sourceJsonBytes = byteLen(JSON.stringify(source));
      var extrasBytes = byteLen(JSON.stringify(result ? result.extras : full.extras));
      var payloadJsonBytes = 0;
      if (result && result.built && result.built.payloadJson) payloadJsonBytes = byteLen(result.built.payloadJson);

      var out = {
        ok: !!result,
        buildId: buildId,
        sourceHash: sourceHash,
        builtAt: new Date().toISOString(),
        html: result ? result.built.html : null,
        htmlSize: result ? (result.built.size || byteLen(result.built.html)) : 0,
        verify: result ? result.verify : null,
        verifyOk: !!(result && (!result.verify || result.verify.ok)),
        label: result ? result.label : '',
        droppedModules: !!(dropped && dropped.drop === 'modules'),
        droppedExtras: !!(dropped && dropped.drop === 'extras'),
        errors: failures,
        warnings: warnings,
        parts: {
          kernelSourceBytes: sourceJsonBytes,
          fileCount: Object.keys(source).length,
          workspaceBytes: usedAttemptParts.workspaces || 0,
          settingsBytes: usedAttemptParts.settings || 0,
          modulesBytes: usedAttemptParts.modules || 0,
          modulesCount: usedAttemptParts.moduleCount || 0,
          modulesIncluded: usedAttemptParts.modulesIncluded || [],
          shellBytes: shellBytes,
          launcherBytes: launcherBytes,
          topBootBytes: topBootBytes,
          payloadJsonBytes: payloadJsonBytes,
          extrasBytes: extrasBytes,
          htmlBytes: result ? (result.built.size || 0) : 0,
          jsonBytes: jsonRes && jsonRes.built ? jsonRes.built.size : 0
        },
        extrasSummary: {
          workspace: includeWorkspace ? (full.meta.workspaceName || '（无/跳过）') : '（不含）',
          settings: includeSettings ? (full.meta.settingsKeys || 0) + ' 项' : '（不含）',
          modules: (usedAttemptParts.modulesIncluded || []).length + ' 个'
        },
        json: jsonRes && jsonRes.built ? jsonRes.built.json : null,
        jsonSize: jsonRes && jsonRes.built ? jsonRes.built.size : 0,
        jsonVerify: jsonRes && jsonRes.verify ? jsonRes.verify : null,
        jsonError: jsonRes && jsonRes.error ? jsonRes.error : '',
        jsonBuildId: jsonRes && jsonRes.buildId ? jsonRes.buildId : '',
        jsonSourceHash: jsonRes && jsonRes.sourceHash ? jsonRes.sourceHash : '',
        usedFallback: !!self.usedFallback
      };

      if (result && out.verifyOk) {
        var lg = {
          buildId: out.buildId,
          sourceHash: out.sourceHash,
          size: out.htmlSize,
          builtAt: out.builtAt,
          label: out.label,
          verifyOk: true,
          warnings: out.warnings,
          includeWorkspace: includeWorkspace,
          includeSettings: includeSettings,
          includeModules: includeModules,
          html: out.html
        };
        K.lastGood = lg;
        try { await S.metaSet('lastPack', lg); } catch (e) { /* 保存 lastGood 失败不阻止本次结果 */ }
      }
      K.result = out;
      return out;
    } finally {
      K.building = false;
    }
  }

  /* ================================================================== *
   * 3. 下载/复制（环境可能每页只成功一次；只提醒，不硬阻止重试）
   * ================================================================== */

  function dlUsed() {
    return !!(downloadUsed || (S.downloadState && S.downloadState.used));
  }

  function downloadHintText() {
    return dlUsed()
      ? '本页已尝试过下载（此环境可能每页只能成功一次，浏览器限制）；仍可再次尝试，不保证成功；优先“复制 HTML”/重新生成。'
      : '本页尚未下载；此环境可能每页只能成功下载一次（浏览器限制，不是本工具强制）：优先“复制 HTML”粘贴；大包用“下载 JSON”（单文件）；批量文件请用文件树“选择”→“下载所选”打成一个 ZIP。';
  }

  function updateDownloadState() {
    var used = dlUsed();
    if (K.els.dlHint) {
      K.els.dlHint.textContent = downloadHintText();
      K.els.dlHint.classList.toggle('is-used', used);
    }
    if (K.els.filesDlHint) {
      K.els.filesDlHint.textContent = filesDownloadHintText();
      K.els.filesDlHint.classList.toggle('is-used', used);
    }
  }

  function downloadOnce(filename, text, mime) {
    // 不硬限制下载次数：环境可能只允许每页成功一次（浏览器限制）；这里只记录尝试并提醒。
    var already = !!(downloadUsed || (S.downloadState && S.downloadState.used));
    downloadUsed = true;
    if (S.downloadState) S.downloadState.used = true;
    updateDownloadState();
    var ok = false;
    try { ok = downloadText(filename, text, mime || 'application/octet-stream'); } catch (e) { ok = false; }
    if (already) {
      toast('已再次发起下载 ' + filename + '（本页此前已尝试过；此环境可能每页只成功一次，不保证成功，若未落盘请改用复制或重新生成）。', 'warn');
    } else if (ok) {
      toast('已发起下载 ' + filename + '（提醒：此环境每页可能只成功下载一次；批量文件请用文件树“选择”→“下载所选”打成一个 ZIP）。', 'ok');
    } else {
      toast('下载未成功：浏览器未触发保存；请改用复制 HTML/JSON 或重新生成，并检查下载权限。', 'error');
    }
    return ok;
  }

  async function copyHtmlSafe(html, label) {
    if (!html) { toast('还没有可复制的 HTML，请先“生成并校验”', 'warn'); return false; }
    var size = byteLen(html);
    if (size > HARD_LIMIT) {
      toast('HTML 超过 1MB 红线，不能复制粘贴；请改用 JSON 包下载 + 安装器导入', 'error');
      return false;
    }
    var ok = await copyText(html);
    if (ok) toast('已复制 ' + (label || 'HTML') + '（' + fmtSize(size) + '）到剪贴板；粘贴到宿主后点“启动”', 'ok');
    else toast('复制失败（可能超出剪贴板限制）：可尝试下载 HTML，或改用 JSON 包', 'error');
    return ok;
  }

  /* ================================================================== *
   * 4. 模块列表 / 选项
   * ================================================================== */

  async function reloadModules() {
    try {
      K.modules = await modulesList();
    } catch (e) {
      K.modules = [];
      toast('读取模块列表失败：' + errMsg(e), 'error');
    }
    // 初始化打包选项：小模块默认内置（启用且 <1MB）
    K.modules.forEach(function (m) {
      if (K.moduleChoice[m.id] === undefined) K.moduleChoice[m.id] = true;
    });
    renderModuleList();
    renderOptions();
    updateEstimateHint();
  }

  function updateEstimateHint() {
    if (!K.els.est) return;
    var selected = K.modules.filter(function (m) {
      return m.enabled !== false && (m.size || 0) < SMALL_MODULE_LIMIT && K.moduleChoice[m.id] !== false;
    });
    var bytes = selected.reduce(function (s, m) { return s + (m.size || 0); }, 0);
    K.els.est.textContent = '当前已启用且勾选的小模块：' + selected.length + ' 个，约 ' + fmtSize(bytes) + '（>1MB 模块不进入 HTML）';
  }

  function riskBadge(text, cls) {
    return h('span', 'dt-badge ' + (cls || ''), text);
  }

  function renderModuleList() {
    var el = K.els.modList;
    if (!el) return;
    el.textContent = '';
    if (!K.modules.length) {
      el.appendChild(h('div', 'dt-empty', '尚无模块。选择一个模块 JSON（或 devtool-package/1、devtool-workspace/1 文件）安装；旧 38 模块格式不承诺兼容。'));
      return;
    }
    K.modules.forEach(function (rec) {
      var big = (rec.size || 0) >= SMALL_MODULE_LIMIT;
      var card = h('div', 'dt-pack-mod' + (big ? ' is-big' : ''));
      var head = h('div', 'dt-pack-mod-head');
      head.appendChild(h('span', 'dt-pack-mod-name', rec.name || rec.id));
      head.appendChild(h('span', 'dt-pack-mod-ver', 'v' + (rec.version || '?')));
      head.appendChild(h('span', 'dt-pack-mod-id', rec.id));
      card.appendChild(head);
      var meta = h('div', 'dt-pack-mod-meta');
      meta.appendChild(riskBadge(fmtSize(rec.size || 0), big ? 'warn' : ''));
      meta.appendChild(riskBadge(rec.enabled === false ? '已停用' : '已启用', rec.enabled === false ? '' : 'ok'));
      if (big) meta.appendChild(riskBadge('仅 JSON 安装 · 不进 HTML', 'warn'));
      if (rec.installedAt) meta.appendChild(h('span', 'dt-faint', '安装于 ' + String(rec.installedAt).replace('T', ' ').slice(0, 19)));
      card.appendChild(meta);
      var actions = h('div', 'dt-pack-mod-actions');
      var selLabel = h('label', 'dt-pack-mod-sel');
      var sel = h('input');
      sel.type = 'checkbox';
      sel.checked = K.moduleChoice[rec.id] !== false;
      sel.disabled = big || rec.enabled === false;
      sel.addEventListener('change', function () {
        K.moduleChoice[rec.id] = !!sel.checked;
        updateEstimateHint();
      });
      selLabel.appendChild(sel);
      selLabel.appendChild(document.createTextNode(' 内置到 HTML'));
      if (big) selLabel.classList.add('is-disabled');
      actions.appendChild(selLabel);
      var toggle = h('button', 'dt-btn sm', rec.enabled === false ? '启用' : '停用');
      toggle.type = 'button';
      toggle.addEventListener('click', function () { toggleModule(rec); });
      actions.appendChild(toggle);
      var exp = h('button', 'dt-btn sm ghost', '导出 JSON');
      exp.type = 'button';
      exp.addEventListener('click', function () { exportModule(rec); });
      actions.appendChild(exp);
      var rem = h('button', 'dt-btn sm danger', '移除');
      rem.type = 'button';
      rem.addEventListener('click', function () { removeModule(rec); });
      actions.appendChild(rem);
      card.appendChild(actions);
      el.appendChild(card);
    });
  }

  async function toggleModule(rec) {
    try {
      var next = rec.enabled === false;
      if (DT.Modules && DT.Modules !== Modules && typeof DT.Modules.setEnabled === 'function') {
        try { await Promise.resolve(DT.Modules.setEnabled(rec.id, next)); } catch (e) { await S.dbPut('modules', rec.id, Object.assign({}, rec, { enabled: next })); }
      } else {
        await S.dbPut('modules', rec.id, Object.assign({}, rec, { enabled: next }));
      }
      toast((next ? '已启用模块 ' : '已停用模块 ') + rec.id, 'ok');
      await reloadModules();
    } catch (e) { toast('切换模块状态失败：' + errMsg(e), 'error'); }
  }

  async function removeModule(rec) {
    var ok = await confirmModal({
      title: '移除模块',
      message: '从 modules 存储移除模块“' + (rec.name || rec.id) + '”（' + fmtSize(rec.size || 0) + '）。不会删除工作区文件；不可恢复。',
      confirmText: '移除模块',
      danger: true
    });
    if (!ok) return;
    try {
      await moduleDel(rec.id);
      delete K.moduleChoice[rec.id];
      toast('已移除模块 ' + rec.id, 'ok');
      await reloadModules();
    } catch (e) { toast('移除模块失败：' + errMsg(e), 'error'); }
  }

  async function exportModule(rec) {
    var raw = typeof rec.source === 'string' ? rec.source : JSON.stringify(rec.manifest || rec, null, 2);
    var size = byteLen(raw);
    var fn = 'module-' + String(rec.id || 'module').replace(/[^\w.-]+/g, '_') + '.json';
    if (size <= 700 * 1024) {
      var ok = await copyText(raw);
      if (ok) { toast('已复制模块 JSON（' + fmtSize(size) + '）到剪贴板；可保存为 ' + fn, 'ok'); return; }
    }
    var go = await confirmModal({
      title: '下载模块 JSON',
      message: '模块 JSON ' + fmtSize(size) + '（' + fn + '）超过可直接复制的建议大小或复制失败。\n提醒：此环境每页可能只允许成功下载一次（浏览器限制）；确认尝试下载？失败可改用复制。',
      confirmText: '下载模块 JSON'
    });
    if (!go) return;
    downloadOnce(fn, raw, 'application/json');
  }

  /* ================================================================== *
   * 5. 结果渲染
   * ================================================================== */

  function sizeRow(label, bytes, note) {
    var row = h('div', 'dt-pack-sizerow');
    row.appendChild(h('span', 'dt-pack-sizelabel', label));
    if (note) row.appendChild(h('span', 'dt-pack-sizenote dt-faint', note));
    row.appendChild(h('span', 'dt-pack-sizeval', fmtSize(bytes) + '（' + (Number(bytes) || 0) + ' B）'));
    return row;
  }

  function renderResult() {
    var el = K.els.result;
    if (!el) return;
    if (K.mode !== 'self') { updateActionButtons(); return; }
    el.textContent = '';
    var r = K.result;
    var lg = K.lastGood;
    if (!r && !lg) {
      el.appendChild(h('div', 'dt-empty', '尚未生成封测包。点“生成并校验”：会读取 _self 内核源码 + 所选 extras，生成 HTML 自安装包并做回环校验；生成不会自动执行或覆盖当前运行 app。'));
      updateActionButtons();
      return;
    }
    if (r) {
      // 校验状态条
      var status = h('div', 'dt-pack-status ' + (r.ok ? 'is-ok' : 'is-err'));
      if (r.ok) {
        status.appendChild(h('div', 'dt-pack-status-title', '✓ 回环校验通过（HTML 已生成）'));
        status.appendChild(h('div', 'dt-pack-status-sub', 'verifyArtifact：解回 payload、逐文件比对源内容 + 重算 sourceHash/buildId + appOrder 检查；不执行代码。'));
      } else {
        status.appendChild(h('div', 'dt-pack-status-title', '✗ 未生成可用 HTML'));
        status.appendChild(h('div', 'dt-pack-status-sub', '超限或校验失败时会拒绝产出；可下载 JSON 大包并用安装器导入（不能复制粘贴超限 HTML）。'));
      }
      el.appendChild(status);

      // 身份
      var idCard = h('div', 'dt-pack-kv');
      var row1 = h('div', 'dt-pack-kvrow');
      row1.appendChild(h('span', 'dt-pack-k', 'buildId'));
      row1.appendChild(h('code', 'dt-pack-v dt-pack-buildid', r.buildId || '—'));
      idCard.appendChild(row1);
      var row2 = h('div', 'dt-pack-kvrow');
      row2.appendChild(h('span', 'dt-pack-k', 'sourceHash'));
      row2.appendChild(h('code', 'dt-pack-v dt-pack-hash', r.sourceHash || '—'));
      idCard.appendChild(row2);
      var row3 = h('div', 'dt-pack-kvrow');
      row3.appendChild(h('span', 'dt-pack-k', '打包范围'));
      row3.appendChild(h('span', 'dt-pack-v', (r.label || '—') + ' · 工作区: ' + r.extrasSummary.workspace + ' · 设置: ' + r.extrasSummary.settings + ' · 模块: ' + r.extrasSummary.modules));
      idCard.appendChild(row3);
      el.appendChild(idCard);

      // 体积拆分
      var p = r.parts || {};
      var split = h('div', 'dt-pack-split');
      split.appendChild(h('div', 'dt-pack-splittitle', '体积拆分（估算/实测）'));
      split.appendChild(sizeRow('内核源码（' + (p.fileCount || 0) + ' 个文件，JSON 源）', p.kernelSourceBytes || 0));
      split.appendChild(sizeRow('工作区 extras', p.workspaceBytes || 0));
      split.appendChild(sizeRow('设置 extras', p.settingsBytes || 0));
      split.appendChild(sizeRow('小模块 extras（' + (p.modulesCount || 0) + ' 个）', p.modulesBytes || 0));
      split.appendChild(sizeRow('HTML 壳模板', p.shellBytes || 0));
      split.appendChild(sizeRow('launcher 内联', p.launcherBytes || 0));
      split.appendChild(sizeRow('topBoot JSON（源码）', p.topBootBytes || 0));
      split.appendChild(sizeRow('payload JSON（含 source + extras）', p.payloadJsonBytes || 0));
      split.appendChild(sizeRow('HTML 自安装包合计', p.htmlBytes || 0, '目标 ≤900KB / 上限 950KB / 红线 1MB'));
      split.appendChild(sizeRow('JSON 大包（普通 JSON，不 base64）', p.jsonBytes || 0, '可 >1MB，走下载 + 安装器'));
      el.appendChild(split);

      // HTML 体积条
      var htmlSize = p.htmlBytes || 0;
      if (htmlSize) {
        var barWrap = h('div', 'dt-pack-barwrap');
        var ratioRaw = Math.min(1, htmlSize / HARD_LIMIT);
        var bar = h('div', 'dt-progress dt-pack-bar');
        var fill = h('i');
        fill.style.width = (ratioRaw * 100).toFixed(1) + '%';
        if (htmlSize > HTML_LIMIT) fill.style.background = 'var(--dt-danger)';
        else if (htmlSize > HTML_TARGET) fill.style.background = 'var(--dt-warn)';
        else fill.style.background = 'var(--dt-ok)';
        bar.appendChild(fill);
        barWrap.appendChild(bar);
        var label = 'HTML ' + fmtSize(htmlSize) + ' / 红线 1MB（' + (ratioRaw * 100).toFixed(1) + '%）';
        if (htmlSize > HTML_TARGET) label += ' · 已超过 900KB 目标，建议减少 extras';
        if (htmlSize > HTML_LIMIT) label += ' · 超过 950KB 上限';
        barWrap.appendChild(h('div', 'dt-pack-barlabel dt-muted', label));
        el.appendChild(barWrap);
      }

      // 错误与警告
      if (r.errors && r.errors.length) {
        var ebox = h('div', 'dt-pack-errors');
        ebox.appendChild(h('div', 'dt-pack-err-title', '错误 / 被拒绝原因'));
        r.errors.forEach(function (t) { ebox.appendChild(h('div', 'dt-pack-err-item', '• ' + t)); });
        el.appendChild(ebox);
      }
      if (r.warnings && r.warnings.length) {
        var wbox = h('div', 'dt-pack-warnings');
        wbox.appendChild(h('div', 'dt-pack-warn-title', '提示 / 警告'));
        r.warnings.forEach(function (t) { wbox.appendChild(h('div', 'dt-pack-warn-item', '• ' + t)); });
        el.appendChild(wbox);
      }
      if (!r.ok) {
        var note = h('div', 'dt-pack-note dt-warn', 'HTML 未生成（超限或校验失败）。请用“下载 JSON 包”并用本页安装器导入；超限 HTML 不能复制粘贴，也不会被当作可用产物。');
        el.appendChild(note);
      } else {
        var note2 = h('div', 'dt-pack-note', '生成后不会自动执行，也不会在生成时覆盖当前运行 app；需粘贴到宿主且点“启动”才会生效（buildId 不同时会覆盖旧运行版本）。');
        el.appendChild(note2);
      }
      if (r.jsonError) el.appendChild(h('div', 'dt-pack-note dt-danger', 'JSON 包生成失败：' + r.jsonError));
      if (r.jsonVerify && r.jsonVerify.ok === false) el.appendChild(h('div', 'dt-pack-note dt-danger', 'JSON 包校验失败：' + ((r.jsonVerify.errors || []).join('；'))));
    }

    // 上次成功包
    if (lg) {
      var last = h('div', 'dt-pack-lastgood');
      last.appendChild(h('div', 'dt-pack-lastgood-title', '上次成功包（lastGood，已存 meta.lastPack）'));
      last.appendChild(h('div', 'dt-pack-kvrow'));
      var l1 = h('div', 'dt-pack-kvrow');
      l1.appendChild(h('span', 'dt-pack-k', 'buildId'));
      l1.appendChild(h('code', 'dt-pack-v', lg.buildId || '—'));
      last.appendChild(l1);
      var l2 = h('div', 'dt-pack-kvrow');
      l2.appendChild(h('span', 'dt-pack-k', 'sourceHash'));
      l2.appendChild(h('code', 'dt-pack-v', lg.sourceHash || '—'));
      last.appendChild(l2);
      var l3 = h('div', 'dt-pack-kvrow');
      l3.appendChild(h('span', 'dt-pack-k', '大小 / 时间'));
      l3.appendChild(h('span', 'dt-pack-v', fmtSize(lg.size || 0) + ' · ' + String(lg.builtAt || '').replace('T', ' ').slice(0, 19)));
      last.appendChild(l3);
      if (lg !== r && r && r.ok && (r.buildId !== lg.buildId)) {
        last.appendChild(h('div', 'dt-pack-note dt-warn', '当前展示的新包与上次成功包 buildId 不同；下载/复制前请核对 buildId。'));
      }
      el.appendChild(last);
    }
    updateActionButtons();
    updateDownloadState();
  }

  function updateActionButtons() {
    var e = K.els;
    if (!e) return;
    var inSelf = K.mode === 'self';
    var r = K.result;
    var html = inSelf && r && r.ok ? r.html : null;
    var lgHtml = inSelf && K.lastGood ? K.lastGood.html : null;
    var htmlUsable = !!html && byteLen(html) <= HARD_LIMIT;
    if (e.btnBuild) e.btnBuild.disabled = !inSelf || K.busy || K.building;
    if (e.btnCopy) e.btnCopy.disabled = !htmlUsable;
    if (e.btnDlHtml) e.btnDlHtml.disabled = !htmlUsable;
    var jsonOk = !!(inSelf && r && r.json);
    if (e.btnDlJson) e.btnDlJson.disabled = !jsonOk;
    if (e.btnCopyLast) e.btnCopyLast.disabled = !lgHtml;
    if (e.btnDlLast) e.btnDlLast.disabled = !lgHtml;
    if (e.copyLastRow) e.copyLastRow.classList.toggle('dt-hidden', !inSelf || !K.lastGood);
  }

  function renderInstallStatus() {
    var el = K.els.installStatus;
    if (!el) return;
    var st = K.lastInstall;
    el.textContent = '';
    if (!st) return;
    if (st.ok) {
      el.appendChild(h('div', 'dt-pack-okmsg', '✓ ' + (st.message || '完成')));
      (st.warnings || []).forEach(function (w) { el.appendChild(h('div', 'dt-pack-warnmsg', '• ' + w)); });
    } else if (st.cancelled) {
      el.appendChild(h('div', 'dt-muted', '已取消安装/导入。'));
    } else {
      el.appendChild(h('div', 'dt-pack-errmsg', '✗ ' + (st.message || (st.errors || []).join('；') || '失败')));
      (st.warnings || []).forEach(function (w) { el.appendChild(h('div', 'dt-pack-warnmsg', '• ' + w)); });
    }
  }

  function renderOptions() {
    var e = K.els;
    if (!e) return;
    if (e.optWsLabel) {
      var wsName = '';
      try { wsName = (DT.workspace && DT.workspace.listWorkspaces ? null : null) || getWs(); } catch (err) { wsName = getWs(); }
      e.optWsLabel.textContent = '当前工作区（' + wsName + '）作为 extras';
    }
    if (e.optChkWs) e.optChkWs.checked = !!K.includeWs;
    if (e.optChkSettings) e.optChkSettings.checked = !!K.includeSettings;
    if (e.optChkModules) e.optChkModules.checked = !!K.includeModules;
    if (e.est) updateEstimateHint();
  }

  /* ================================================================== *
   * 6. 面板 DOM
   * ================================================================== */

  function buildDom(container) {
    var root = h('div', 'dt-pack dt-stack');
    container.appendChild(root);
    K.root = root;

    // 顶端提示
    var hint = h('div', 'dt-pack-hint dt-card');
    hint.appendChild(h('div', 'dt-pack-hint-title', '封测 = 自打包（开发工具自身升级）或打包其他文件（JSON 包）'));
    hint.appendChild(h('div', 'dt-pack-hint-text', '快捷入口：桌面按 Alt+Shift+P，手机长按悬浮球。生成/校验可反复点；生成时不会自动执行或覆盖当前运行 app。源文件逐字读取、不 minify/不改写。'));
    hint.appendChild(h('div', 'dt-pack-hint-text', '两种模式：① 开发工具自打包 = _self 内核源码必选 + 可选工作区/设置/小模块 -> HTML 自安装包 + JSON 大包；② 打包其他文件 = 选空间后多选文件 -> 只生成 JSON 包，不要求内核源码、不产出 HTML。'));
    hint.appendChild(h('div', 'dt-pack-hint-text', '下载提醒（环境/浏览器可能每页只成功一次，不是本工具硬限制）：HTML 优先“复制 HTML”粘贴到宿主；其他文件 JSON ≤1MB 优先“复制 JSON”，大包“下载 JSON”后走本页安装器导入；批量文件请用文件树“选择”→“下载所选”打成一个 ZIP。'));
    root.appendChild(hint);

    // 打包模式切换（self / files 互斥）
    var modeCard = h('div', 'dt-card dt-pack-modes');
    modeCard.appendChild(h('div', 'dt-pack-opt-title', '打包模式'));
    var modeSelfLabel = h('label', 'dt-pack-opt is-core');
    var modeSelf = h('input');
    modeSelf.type = 'radio';
    modeSelf.name = 'dt-pack-mode';
    modeSelf.value = 'self';
    modeSelf.checked = K.mode === 'self';
    modeSelf.addEventListener('change', function () { if (modeSelf.checked) setMode('self'); });
    modeSelfLabel.appendChild(modeSelf);
    modeSelfLabel.appendChild(document.createTextNode(' 开发工具自打包（_self 内核源码必选；生成 HTML 自安装包 + JSON 大包）'));
    modeCard.appendChild(modeSelfLabel);
    var modeFilesLabel = h('label', 'dt-pack-opt');
    var modeFiles = h('input');
    modeFiles.type = 'radio';
    modeFiles.name = 'dt-pack-mode';
    modeFiles.value = 'files';
    modeFiles.checked = K.mode === 'files';
    modeFiles.addEventListener('change', function () { if (modeFiles.checked) setMode('files'); });
    modeFilesLabel.appendChild(modeFiles);
    modeFilesLabel.appendChild(document.createTextNode(' 打包其他文件（多选文件，只生成 JSON 包；不要求内核源码）'));
    modeCard.appendChild(modeFilesLabel);
    modeCard.appendChild(h('div', 'dt-pack-note dt-faint', '自打包才需要 _self 内核源码；打包其他文件不读取/不显示 _self 必选，只按所选空间的文件多选生成 JSON 包。'));
    root.appendChild(modeCard);

    // 自打包
    var sec1 = h('section', 'dt-pack-sec');
    sec1.appendChild(h('h3', 'dt-pack-h3', '自打包（开发工具自身升级：HTML 自安装包 + JSON 大包）'));
    var optCard = h('div', 'dt-card dt-pack-opts');
    optCard.appendChild(h('div', 'dt-pack-opt-title', '打包内容'));
    var coreLabel = h('label', 'dt-pack-opt is-core');
    var coreChk = h('input');
    coreChk.type = 'checkbox'; coreChk.checked = true; coreChk.disabled = true;
    coreLabel.appendChild(coreChk);
    coreLabel.appendChild(document.createTextNode(' 内核源码（_self 全文件，必选）'));
    optCard.appendChild(coreLabel);

    var wsLabel = h('label', 'dt-pack-opt');
    var wsChk = h('input');
    wsChk.type = 'checkbox'; wsChk.checked = true;
    wsChk.addEventListener('change', function () { K.includeWs = !!wsChk.checked; });
    wsLabel.appendChild(wsChk);
    var wsText = h('span', 'dt-pack-opt-text', ' 当前工作区作为 extras');
    wsLabel.appendChild(wsText);
    optCard.appendChild(wsLabel);

    var setLabel = h('label', 'dt-pack-opt');
    var setChk = h('input');
    setChk.type = 'checkbox'; setChk.checked = true;
    setChk.addEventListener('change', function () { K.includeSettings = !!setChk.checked; });
    setLabel.appendChild(setChk);
    setLabel.appendChild(document.createTextNode(' 设置（appState.settings）作为 extras'));
    optCard.appendChild(setLabel);

    var modLabel = h('label', 'dt-pack-opt');
    var modChk = h('input');
    modChk.type = 'checkbox'; modChk.checked = true;
    modChk.addEventListener('change', function () { K.includeModules = !!modChk.checked; });
    modLabel.appendChild(modChk);
    modLabel.appendChild(document.createTextNode(' 已启用且勾选的小模块（<1MB）作为 extras；>1MB 模块只走 JSON 安装'));
    optCard.appendChild(modLabel);

    var est = h('div', 'dt-pack-est dt-muted');
    optCard.appendChild(est);
    optCard.appendChild(h('div', 'dt-pack-note dt-faint', '超限策略：先自动排除小模块；仍超限则仅打包内核源码；HTML 始终 ≤950KB（目标 ≤900KB），绝不产出超过 1MB 的 HTML。大内容走 JSON 包。'));
    sec1.appendChild(optCard);

    var actions = h('div', 'dt-pack-actions');
    var btnBuild = h('button', 'dt-btn primary', '生成并校验'); btnBuild.type = 'button';
    btnBuild.addEventListener('click', function () { doBuildClick(); });
    var btnCopy = h('button', 'dt-btn', '复制 HTML'); btnCopy.type = 'button'; btnCopy.disabled = true;
    btnCopy.addEventListener('click', function () { copyHtmlSafe(K.result && K.result.html, 'HTML'); });
    var btnDlHtml = h('button', 'dt-btn', '下载 HTML'); btnDlHtml.type = 'button'; btnDlHtml.disabled = true;
    btnDlHtml.addEventListener('click', function () {
      var r = K.result;
      if (!r || !r.html) return;
      if (byteLen(r.html) > HARD_LIMIT) { toast('HTML 超过 1MB，不能下载/粘贴；请改用 JSON 包', 'error'); return; }
      var ok = downloadOnce('devtool-' + (r.buildId || 'build') + '.html', r.html, 'text/html;charset=utf-8');
      if (ok) toast('HTML 已下载：' + (r.buildId || ''), 'ok');
    });
    var btnDlJson = h('button', 'dt-btn', '下载 JSON 包'); btnDlJson.type = 'button'; btnDlJson.disabled = true;
    btnDlJson.addEventListener('click', function () {
      var r = K.result;
      if (!r || !r.json) { toast('尚未生成 JSON 包，请先“生成并校验”', 'warn'); return; }
      var go = confirmModal({
        title: '下载 JSON 大包（提醒：可能消耗本页一次下载机会）',
        message: 'JSON 包约 ' + fmtSize(r.jsonSize || byteLen(r.json)) + '（普通 JSON，不 base64，可 >1MB）。\n提醒：此环境每页可能只允许成功下载一次（浏览器限制，不是本工具硬限制）；本次会尝试一次下载机会。\n下载后用本页“模块安装/JSON 安装器”选择该文件导入。',
        confirmText: '下载 JSON'
      }).then(function (ok) {
        if (!ok) return;
        downloadOnce('devtool-' + (r.buildId || 'build') + '.json', r.json, 'application/json');
      });
    });
    actions.appendChild(btnBuild); actions.appendChild(btnCopy); actions.appendChild(btnDlHtml); actions.appendChild(btnDlJson);
    sec1.appendChild(actions);
    var dlHint = h('div', 'dt-pack-dlhint dt-muted', downloadHintText());
    sec1.appendChild(dlHint);

    // 上次成功包按钮行
    var lastRow = h('div', 'dt-pack-lastrow dt-hidden');
    var btnCopyLast = h('button', 'dt-btn sm', '复制上次 HTML'); btnCopyLast.type = 'button';
    btnCopyLast.addEventListener('click', function () { copyHtmlSafe(K.lastGood && K.lastGood.html, '上次成功包 HTML'); });
    var btnDlLast = h('button', 'dt-btn sm', '下载上次 HTML'); btnDlLast.type = 'button';
    btnDlLast.addEventListener('click', function () {
      if (!K.lastGood || !K.lastGood.html) return;
      downloadOnce('devtool-' + (K.lastGood.buildId || 'lastgood') + '.html', K.lastGood.html, 'text/html;charset=utf-8');
    });
    lastRow.appendChild(btnCopyLast); lastRow.appendChild(btnDlLast);
    sec1.appendChild(lastRow);

    var resultEl = h('div', 'dt-pack-result');
    sec1.appendChild(resultEl);
    root.appendChild(sec1);

    // 打包其他文件（files 模式：JSON 包，不读取 _self 内核源码）
    var filesSec = h('section', 'dt-pack-sec dt-hidden');
    filesSec.appendChild(h('h3', 'dt-pack-h3', '打包其他文件（只生成 JSON 包，不要求内核源码）'));
    var filesCard = h('div', 'dt-card dt-pack-opts');
    var srcRow = h('div', 'dt-row wrap');
    srcRow.appendChild(h('span', 'dt-label', '选择空间', { style: 'margin: 0;' }));
    var filesWsSel = h('select', 'dt-select dt-ws-wssel');
    filesWsSel.setAttribute('aria-label', '选择要打包的空间');
    filesWsSel.style.flex = '1 1 160px';
    filesWsSel.style.width = 'auto';
    filesWsSel.style.minWidth = '0';
    filesWsSel.addEventListener('change', function () {
      var next = String(filesWsSel.value || '');
      if (!next || next === '_self') return;
      loadFilesMode({ ws: next, resetSelection: true });
    });
    srcRow.appendChild(filesWsSel);
    var filesRefreshBtn = h('button', 'dt-btn sm', '刷新文件列表'); filesRefreshBtn.type = 'button';
    filesRefreshBtn.addEventListener('click', function () { loadFilesMode({}); });
    srcRow.appendChild(filesRefreshBtn);
    filesCard.appendChild(srcRow);
    filesCard.appendChild(h('div', 'dt-pack-note dt-faint', '列出所选空间全部文件（递归 workspace.list，排除 _self）；不读取/不显示 _self 内核源码，也不要求选它。勾选要打包的文件。内容按 workspace.read 逐字读取：dataurl 保留原 data URL，文本原样（不 trim/minify）。'));

    var searchRow = h('div', 'dt-row wrap');
    var filesSearchInput = h('input', 'dt-input');
    filesSearchInput.type = 'search';
    filesSearchInput.placeholder = '搜索文件名/路径';
    filesSearchInput.setAttribute('aria-label', '搜索文件名或路径');
    filesSearchInput.style.flex = '1 1 160px';
    filesSearchInput.style.minWidth = '0';
    filesSearchInput.addEventListener('input', function () {
      K.files.search = String(filesSearchInput.value || '');
      renderFilesList();
    });
    searchRow.appendChild(filesSearchInput);
    var filesSelectAllBtn = h('button', 'dt-btn sm', '全选当前'); filesSelectAllBtn.type = 'button';
    filesSelectAllBtn.addEventListener('click', function () {
      var visible = filesVisible();
      for (var i = 0; i < visible.length; i++) K.files.selected[visible[i].key] = true;
      renderFilesList();
    });
    var filesSelectNoneBtn = h('button', 'dt-btn sm', '全不选'); filesSelectNoneBtn.type = 'button';
    filesSelectNoneBtn.addEventListener('click', function () {
      var visible = filesVisible();
      for (var i = 0; i < visible.length; i++) K.files.selected[visible[i].key] = false;
      renderFilesList();
    });
    searchRow.appendChild(filesSelectAllBtn);
    searchRow.appendChild(filesSelectNoneBtn);
    filesCard.appendChild(searchRow);
    filesCard.appendChild(h('div', 'dt-pack-note dt-faint', '搜索只过滤显示；有搜索时“全选当前/全不选”作用于匹配的文件，不影响其他已选。'));
    var filesSummary = h('div', 'dt-pack-est dt-muted');
    filesCard.appendChild(filesSummary);
    var filesStatus = h('div', 'dt-pack-est dt-muted');
    filesCard.appendChild(filesStatus);
    var filesListEl = h('div', 'dt-ws-tree', null, { style: 'flex: 0 0 auto; max-height: 280px;' });
    filesCard.appendChild(filesListEl);

    var pkgFields = h('div', 'dt-row wrap');
    var nameField = h('label', null, null, { style: 'flex: 1 1 150px; min-width: 0;' });
    nameField.appendChild(h('span', 'dt-label', '包名（name）'));
    var filesNameInput = h('input', 'dt-input');
    filesNameInput.type = 'text';
    filesNameInput.placeholder = '当前空间名';
    filesNameInput.value = K.files.name || '';
    filesNameInput.addEventListener('input', function () {
      K.files.name = String(filesNameInput.value || '');
      K.files.nameDirty = true;
    });
    nameField.appendChild(filesNameInput);
    pkgFields.appendChild(nameField);
    var verField = h('label', null, null, { style: 'flex: 0 1 110px; min-width: 90px;' });
    verField.appendChild(h('span', 'dt-label', '版本（version）'));
    var filesVersionInput = h('input', 'dt-input');
    filesVersionInput.type = 'text';
    filesVersionInput.placeholder = '1.0.0';
    filesVersionInput.value = K.files.version || '1.0.0';
    filesVersionInput.addEventListener('input', function () {
      K.files.version = String(filesVersionInput.value || '');
      K.files.versionDirty = true;
    });
    verField.appendChild(filesVersionInput);
    pkgFields.appendChild(verField);
    filesCard.appendChild(pkgFields);

    var filesActions = h('div', 'dt-pack-actions');
    var btnFilesBuild = h('button', 'dt-btn primary', '生成 JSON 包并校验'); btnFilesBuild.type = 'button';
    btnFilesBuild.addEventListener('click', function () { doFilesBuildClick(); });
    var btnFilesCopy = h('button', 'dt-btn', '复制 JSON'); btnFilesCopy.type = 'button'; btnFilesCopy.disabled = true;
    btnFilesCopy.addEventListener('click', function () { copyFilesJsonSafe(); });
    var btnFilesDl = h('button', 'dt-btn', '下载 JSON'); btnFilesDl.type = 'button'; btnFilesDl.disabled = true;
    btnFilesDl.addEventListener('click', function () { downloadFilesJson(); });
    filesActions.appendChild(btnFilesBuild); filesActions.appendChild(btnFilesCopy); filesActions.appendChild(btnFilesDl);
    filesCard.appendChild(filesActions);
    var filesDlHint = h('div', 'dt-pack-dlhint dt-muted', filesDownloadHintText());
    filesCard.appendChild(filesDlHint);
    filesCard.appendChild(h('div', 'dt-pack-note dt-faint', '说明：其他文件 JSON 用模块/工作区安装器导入，不需要内核源码；HTML 自安装仅用于开发工具自身升级。不产出 HTML、不写入空间、不污染 lastGood/selfHash。'));
    filesSec.appendChild(filesCard);
    var filesResultEl = h('div', 'dt-pack-result');
    filesSec.appendChild(filesResultEl);
    root.appendChild(filesSec);

    // 模块安装器
    var sec2 = h('section', 'dt-pack-sec');
    sec2.appendChild(h('h3', 'dt-pack-h3', '模块安装 / JSON 包导入'));
    var instCard = h('div', 'dt-card dt-pack-inst');
    var drop = h('div', 'dt-pack-drop');
    drop.appendChild(h('div', 'dt-pack-drop-title', '选择或拖放本地 JSON 文件'));
    drop.appendChild(h('div', 'dt-pack-drop-sub dt-muted', '支持：模块 manifest JSON（id/name/version）、devtool-package/1 JSON 大包、devtool-workspace/1 工作区导出；不依赖剪贴板，>1MB 模块可安装。'));
    var fileInput = h('input', 'dt-hidden');
    fileInput.type = 'file';
    fileInput.accept = '.json,application/json';
    fileInput.addEventListener('change', function (ev) {
      var f = ev.target && ev.target.files && ev.target.files[0];
      try { ev.target.value = ''; } catch (e) {}
      if (f) handleInstallerFile(f);
    });
    drop.addEventListener('click', function () { fileInput.click(); });
    drop.addEventListener('keydown', function (ev) { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); fileInput.click(); } });
    drop.setAttribute('role', 'button'); drop.setAttribute('tabindex', '0');
    drop.addEventListener('dragover', function (ev) { ev.preventDefault(); drop.classList.add('is-drag'); });
    drop.addEventListener('dragleave', function () { drop.classList.remove('is-drag'); });
    drop.addEventListener('drop', function (ev) {
      ev.preventDefault(); drop.classList.remove('is-drag');
      var f = ev.dataTransfer && ev.dataTransfer.files && ev.dataTransfer.files[0];
      if (f) handleInstallerFile(f);
    });
    instCard.appendChild(drop);
    instCard.appendChild(fileInput);
    var installStatus = h('div', 'dt-pack-inststatus');
    instCard.appendChild(installStatus);
    instCard.appendChild(h('div', 'dt-pack-note dt-faint', '说明：>1MB 模块走 JSON 安装、不塞进自安装 HTML；旧 38 模块格式不承诺兼容。安装在本地 modules 存储（不执行模块代码）；JSON 大包/工作区导入走文件选择器。'));
    sec2.appendChild(instCard);

    sec2.appendChild(h('div', 'dt-pack-modtitle', '已安装模块'));
    var modList = h('div', 'dt-pack-modlist');
    sec2.appendChild(modList);
    root.appendChild(sec2);

    K.els = {
      hint: hint, modeSelf: modeSelf, modeFiles: modeFiles, selfSec: sec1, filesSec: filesSec,
      optChkWs: wsChk, optChkSettings: setChk, optChkModules: modChk, optWsLabel: wsText,
      est: est, btnBuild: btnBuild, btnCopy: btnCopy, btnDlHtml: btnDlHtml, btnDlJson: btnDlJson,
      dlHint: dlHint, copyLastRow: lastRow, btnCopyLast: btnCopyLast, btnDlLast: btnDlLast,
      result: resultEl, drop: drop, fileInput: fileInput, installStatus: installStatus, modList: modList,
      filesWsSel: filesWsSel, filesRefreshBtn: filesRefreshBtn, filesSearchInput: filesSearchInput,
      filesSelectAllBtn: filesSelectAllBtn, filesSelectNoneBtn: filesSelectNoneBtn,
      filesSummary: filesSummary, filesStatus: filesStatus, filesList: filesListEl,
      filesNameInput: filesNameInput, filesVersionInput: filesVersionInput,
      btnFilesBuild: btnFilesBuild, btnFilesCopy: btnFilesCopy, btnFilesDl: btnFilesDl,
      filesDlHint: filesDlHint, filesResult: filesResultEl
    };
    K.els.copyLastRow = lastRow;
    syncModeUI();
    renderOptions();
    updateActionButtons();
    renderResult();
    renderFilesResult();
    renderInstallStatus();
  }

  async function doBuildClick() {
    if (K.mode !== 'self') { toast('当前为“打包其他文件”模式；自打包请切换回“开发工具自打包”', 'warn'); return; }
    if (K.busy || K.building) { toast('正在打包，请稍候…', 'info'); return; }
    K.busy = true;
    if (K.els.btnBuild) { K.els.btnBuild.disabled = true; K.els.btnBuild.textContent = '打包/校验中…'; }
    if (K.els.result) {
      K.els.result.textContent = '';
      K.els.result.appendChild(h('div', 'dt-pack-progress dt-muted', '正在读取 _self 源码并打包（逐文件读取、不 trim/minify），随后回环校验…'));
    }
    try { if (DT.UI && typeof DT.UI.setBusy === 'function') DT.UI.setBusy(true); } catch (e) {}
    try {
      var res = await buildSelfPack({ includeWorkspace: K.includeWs, includeSettings: K.includeSettings, includeModules: K.includeModules });
      renderResult();
      if (res.ok) toast('已生成并回环校验通过：' + res.buildId, 'ok');
      else toast('HTML 未生成（超限/校验失败）；可下载 JSON 包。详见结果。', 'warn');
    } catch (e) {
      K.result = { ok: false, buildId: '', sourceHash: '', errors: [errMsg(e)], warnings: [], parts: {}, extrasSummary: { workspace: '—', settings: '—', modules: '—' }, html: null, json: null };
      renderResult();
      toast('打包失败：' + errMsg(e), 'error');
    } finally {
      K.busy = false;
      if (K.els.btnBuild) K.els.btnBuild.textContent = '生成并校验';
      updateActionButtons();
      try { if (DT.UI && typeof DT.UI.setBusy === 'function') DT.UI.setBusy(false); } catch (e2) {}
    }
  }

  async function onShowPanel() {
    if (!K.root) return;
    ensurePackTools();
    await reloadModules();
    try {
      var lg = await S.metaGet('lastPack');
      if (lg && lg.buildId && lg.html) {
        K.lastGood = lg;
      }
    } catch (e) {}
    renderOptions();
    renderResult();
    if (K.mode === 'files') {
      if (!K.files.loaded && !K.files.loading) loadFilesMode({});
      else renderFilesList();
    }
    renderInstallStatus();
    updateDownloadState();
    updateFilesActionButtons();
  }

  function renderPanel(container) {
    if (!container) return;
    if (K.root && K.root.parentNode === container) return;
    K.modules = [];
    K.lastGood = null;
    K.result = null;
    K.lastInstall = null;
    K.mode = 'self';
    K.files = newFilesState();
    K.rendered = true;
    buildDom(container);
    ensurePackTools();
    reloadModules();
  }

  /* ================================================================== *
   * 7. 工具注册（pack.* / modules.*），先查 list 去重
   * ================================================================== */

  function toolList() {
    try {
      if (!DT.tools || typeof DT.tools.list !== 'function') return null;
      var l = DT.tools.list();
      if (Array.isArray(l)) return l;
      if (l && Array.isArray(l.tools)) return l.tools;
      return [];
    } catch (e) { return null; }
  }

  function registerToolOnce(def) {
    if (!DT.tools || typeof DT.tools.register !== 'function') return false;
    var list = toolList();
    if (list === null) return false;
    for (var i = 0; i < list.length; i++) if (list[i] && list[i].id === def.id) return false;
    try { DT.tools.register(def); return true; } catch (e) { return false; }
  }

  function ensurePackTools() {
    if (!DT.tools || typeof DT.tools.register !== 'function' || typeof DT.tools.list !== 'function') {
      if (K.toolTries++ < 15) setTimeout(ensurePackTools, 120);
      return;
    }
    registerToolOnce({
      id: 'pack.self',
      title: '自打包封测',
      group: 'pack',
      risk: 'advanced',
      description: '读取 _self 源码 + 可选当前工作区/设置/小模块，生成 HTML 自安装包并 verifyArtifact 回环校验；不自动执行。返回 buildId/sourceHash/校验结果与体积拆分；默认不返回完整 HTML（传 returnHtml:true 才返回）。',
      run: async function (args, ctx) {
        args = args || {};
        var res = await buildSelfPack({
          includeWorkspace: args.includeWorkspace !== false,
          includeSettings: args.includeSettings !== false,
          includeModules: args.includeModules !== false,
          modules: Array.isArray(args.modules) ? args.modules : undefined
        });
        var out = {
          ok: res.ok, buildId: res.buildId, sourceHash: res.sourceHash,
          verify: res.verify ? { ok: res.verify.ok, errors: res.verify.errors || [], warnings: res.verify.warnings || [] } : null,
          verifyOk: res.verifyOk, htmlSize: res.htmlSize, label: res.label,
          parts: res.parts, errors: res.errors, warnings: res.warnings,
          jsonSize: res.jsonSize, jsonBuildId: res.jsonBuildId, droppedModules: res.droppedModules, droppedExtras: res.droppedExtras
        };
        if (args.returnHtml && res.ok) out.html = res.html;
        if (args.returnJson && res.json) out.json = res.json;
        return out;
      }
    });
    registerToolOnce({
      id: 'pack.status',
      title: '封测状态',
      group: 'pack',
      risk: 'read',
      description: '读取上次成功封测包（meta.lastPack）的 buildId/sourceHash/大小/时间与校验状态。',
      run: async function (args, ctx) {
        var lg = K.lastGood;
        if (!lg) { try { lg = await S.metaGet('lastPack'); } catch (e) {} }
        if (!lg) return { ok: true, lastGood: null };
        return { ok: true, lastGood: { buildId: lg.buildId, sourceHash: lg.sourceHash, size: lg.size, builtAt: lg.builtAt, verifyOk: !!lg.verifyOk, label: lg.label || '' } };
      }
    });
    registerToolOnce({
      id: 'pack.json',
      title: '生成 JSON 大包',
      group: 'pack',
      risk: 'read',
      description: '把 _self 源码 + 当前工作区/设置/小模块打成普通 JSON 大包（不 base64，可 >1MB；不写数据、不执行）；默认只返回摘要，returnJson:true 时返回 JSON 文本（可能很大）。',
      run: async function (args, ctx) {
        args = args || {};
        if (!DT.Pack || typeof DT.Pack.buildJsonPackage !== 'function') throw mkErr('EIO', 'DT.Pack.buildJsonPackage 不可用');
        var self = await readSelfSource();
        var source = self.source;
        var manifest = null;
        try { manifest = JSON.parse(source['manifest.json']); } catch (e) { throw mkErr('EINVAL', '_self/manifest.json 非法：' + errMsg(e)); }
        var full = await buildExtras({
          includeWorkspace: args.includeWorkspace !== false,
          includeSettings: args.includeSettings !== false,
          includeModules: args.includeModules !== false,
          modules: Array.isArray(args.modules) ? args.modules : undefined
        });
        var jr = await buildJsonPkg(source, manifest, full);
        if (!jr || jr.error) throw mkErr('EIO', 'JSON 包生成失败：' + ((jr && jr.error) || '未知'));
        var out = {
          ok: true, buildId: jr.buildId, sourceHash: jr.sourceHash,
          kind: 'devtool-self', size: jr.built.size, checksum: jr.built.checksum,
          verify: jr.verify ? { ok: jr.verify.ok, errors: jr.verify.errors || [] } : null,
          warnings: jr.built.warnings || [], jsonSize: jr.built.size,
          json: args.returnJson ? jr.built.json : undefined
        };
        return out;
      }
    });
    registerToolOnce({
      id: 'modules.list',
      title: '模块列表',
      group: 'modules',
      risk: 'read',
      description: '列出 modules 存储中的模块（元数据：id/name/version/size/enabled/installedAt）。',
      run: async function (args, ctx) {
        var recs = await modulesList();
        return { ok: true, count: recs.length, modules: recs.map(publicModule) };
      }
    });
    registerToolOnce({
      id: 'modules.import',
      title: '安装模块（JSON）',
      group: 'modules',
      risk: 'advanced',
      description: '解析模块 manifest JSON（id/name/version）或 devtool-package/1（kind=module/agent）并安装进 modules 存储；不执行模块代码；>1MB 仅 JSON 安装。args: {json: string} 或 {data: object}。',
      run: async function (args, ctx) {
        args = args || {};
        var text = typeof args.json === 'string' ? args.json : (args.data != null ? JSON.stringify(args.data) : '');
        if (!text.trim()) throw mkErr('EINVAL', 'json 或 data 必填');
        var parsed = await parseInstallerInput(text, args.filename || '');
        if (!parsed.ok) throw mkErr('EINVAL', '模块 JSON 校验失败：' + (parsed.errors || []).join('；'));
        if (parsed.action !== 'module') throw mkErr('EINVAL', '该 JSON 不是模块包（action=' + parsed.action + '）；工作区/大包请用数据或安装器 UI 导入');
        var existing = await moduleGet(parsed.record.id);
        if (existing && args.overwrite !== true) throw mkErr('EEXIST', '模块 ' + parsed.record.id + ' 已存在；传 overwrite:true 覆盖');
        var rec = await modulePut(parsed.record);
        try { await reloadModules(); } catch (e) {}
        return { ok: true, module: publicModule(rec || parsed.record), warnings: parsed.warnings || [] };
      }
    });
    registerToolOnce({
      id: 'modules.setEnabled',
      title: '启停模块',
      group: 'modules',
      risk: 'write',
      description: '启用或停用已安装模块。args: {id, enabled}。',
      run: async function (args, ctx) {
        args = args || {};
        if (!args.id) throw mkErr('EINVAL', 'id 必填');
        var rec = await moduleGet(args.id);
        if (!rec) throw mkErr('ENOENT', '模块不存在：' + args.id);
        rec.enabled = args.enabled !== false;
        if (DT.Modules && DT.Modules !== Modules && typeof DT.Modules.setEnabled === 'function') {
          try { await Promise.resolve(DT.Modules.setEnabled(rec.id, rec.enabled)); } catch (e) { await S.dbPut('modules', rec.id, rec); }
        } else {
          await S.dbPut('modules', rec.id, rec);
        }
        try { await reloadModules(); } catch (e) {}
        return { ok: true, module: publicModule(rec) };
      }
    });
    registerToolOnce({
      id: 'modules.remove',
      title: '移除模块',
      group: 'modules',
      risk: 'danger',
      description: '从 modules 存储移除模块。args: {id}。',
      run: async function (args, ctx) {
        args = args || {};
        if (!args.id) throw mkErr('EINVAL', 'id 必填');
        var rec = await moduleGet(args.id);
        if (!rec) throw mkErr('ENOENT', '模块不存在：' + args.id);
        await moduleDel(args.id);
        try { await reloadModules(); } catch (e) {}
        return { ok: true, id: args.id };
      }
    });
    registerToolOnce({
      id: 'modules.export',
      title: '导出模块 JSON',
      group: 'modules',
      risk: 'read',
      description: '返回已安装模块的原始 JSON 文本（不下载、不写文件）。args: {id}。',
      run: async function (args, ctx) {
        args = args || {};
        if (!args.id) throw mkErr('EINVAL', 'id 必填');
        var rec = await moduleGet(args.id);
        if (!rec) throw mkErr('ENOENT', '模块不存在：' + args.id);
        var raw = typeof rec.source === 'string' ? rec.source : JSON.stringify(rec.manifest || rec, null, 2);
        return { ok: true, id: rec.id, name: rec.name, version: rec.version, size: byteLen(raw), json: raw };
      }
    });
  }

  /* ================================================================== *
   * 8. DT.Modules / DT.packUI + 注册面板
   * ================================================================== */

  var Modules = {
    list: async function () { return rawModuleList(); },
    get: async function (id) { try { return await S.dbGet('modules', id); } catch (e) { return null; } },
    install: async function (rec) {
      if (!rec || !rec.id) throw mkErr('EINVAL', '模块记录缺少 id');
      await S.dbPut('modules', rec.id, rec);
      return rec;
    },
    remove: async function (id) { await S.dbDel('modules', id); return true; },
    setEnabled: async function (id, enabled) {
      var rec = await S.dbGet('modules', id);
      if (!rec) throw mkErr('ENOENT', '模块不存在：' + id);
      rec.enabled = !!enabled;
      await S.dbPut('modules', id, rec);
      return rec;
    },
    exportRecord: function (rec) {
      return typeof rec.source === 'string' ? rec.source : JSON.stringify(rec.manifest || rec, null, 2);
    },
    parseText: parseInstallerInput
  };
  if (!DT.Modules) DT.Modules = Modules;

  DT.packUI = {
    build: async function (opts) { return buildSelfPack(opts || {}); },
    json: async function (opts) {
      opts = opts || {};
      var self = await readSelfSource();
      var source = self.source;
      var manifest = JSON.parse(source['manifest.json']);
      var full = await buildExtras(opts);
      var jr = await buildJsonPkg(source, manifest, full);
      if (!jr || jr.error) throw mkErr('EIO', 'JSON 包生成失败：' + ((jr && jr.error) || '未知'));
      return { buildId: jr.buildId, sourceHash: jr.sourceHash, size: jr.built.size, json: jr.built.json, verify: jr.verify, warnings: jr.built.warnings || [] };
    },
    filesJson: async function (opts) {
      opts = opts || {};
      if (opts.workspace && !opts.ws) opts = Object.assign({}, opts, { ws: opts.workspace });
      if (!(K.files.all && K.files.all.length) && (!Array.isArray(opts.files) || !opts.ws)) {
        await loadFilesMode({ ws: opts.ws || undefined });
      }
      return buildFilesJsonPack(opts);
    },
    lastGood: function () { return K.lastGood; },
    listModules: modulesList,
    downloadUsed: function () { return downloadUsed || !!(S.downloadState && S.downloadState.used); }
  };

  var panelRegistered = false;
  function registerPanel() {
    if (panelRegistered) return;
    if (!DT.UI || typeof DT.UI.registerPanel !== 'function') return;
    panelRegistered = true;
    try {
      DT.UI.registerPanel({
        id: 'pack',
        title: '封测',
        order: 30,
        render: renderPanel,
        onShow: onShowPanel
      });
    } catch (e) {
      panelRegistered = false;
      try { if (typeof console !== 'undefined' && console.error) console.error('[devtool] registerPanel(pack) failed', e); } catch (e2) {}
    }
  }
  registerPanel();
  if (!panelRegistered) setTimeout(registerPanel, 0);
  try { setTimeout(ensurePackTools, 0); } catch (e) {}
})(DT);
