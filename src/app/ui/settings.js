/* devtool UI · 设置：主题 / 打包阈值 / 审批策略 / 运行日志 / 快捷键 / wake 钩子 / 关于。（顶层执行已统一到工作区编辑器的“执行环境”，Provider/Agent 占位已移除） */
(function (DT) {
  'use strict';

  var S = DT.uiShared;
  if (!S) throw new Error('devtool ui/settings.js requires ui/workspace.js loaded first');
  var h = S.h;
  var toast = S.toast;
  var confirmModal = S.confirm;
  var errMsg = S.errMsg;
  var fmtSize = S.fmtSize;
  var byteLen = S.byteLen;

  var SET = {
    root: null,
    els: {},
    rendered: false,
    settings: {}
  };

  /* ---------- 本机能力（只读探测；DT.Capabilities 一次探测、多处复用） ---------- */

  var CAP = { cache: null, inflight: null, seq: 0, uiSeq: 0 };

  function capEnv() {
    try {
      if (typeof window !== 'undefined' && window) return window;
    } catch (_e1) {}
    try {
      if (typeof globalThis !== 'undefined' && globalThis) return globalThis;
    } catch (_e2) {}
    return {};
  }

  function capReason(e) {
    var text = e && e.message ? String(e.message) : String(e == null ? '未知错误' : e);
    text = text.replace(/\s+/g, ' ').trim();
    return text.length > 120 ? text.slice(0, 120) + '…' : text;
  }

  function capTimeout(promise, ms, label) {
    return new Promise(function (resolve, reject) {
      var done = false;
      var timer = setTimeout(function () {
        if (done) return;
        done = true;
        reject(new Error(label + ' 超时'));
      }, ms);
      Promise.resolve(promise).then(function (value) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(value);
      }, function (err) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  function capHtmlScreenshot(win) {
    var shot = null;
    try {
      if (DT.Screenshot && typeof DT.Screenshot.capabilities === 'function') shot = DT.Screenshot.capabilities();
    } catch (_e1) { shot = null; }
    if (shot && typeof shot === 'object') {
      return {
        supported: shot.supported === true,
        reason: shot.supported === true ? '' : String(shot.reason || '需要 Chrome 157+ 的 HTML-in-Canvas API（drawElementImage / requestPaint）'),
        required: shot.required || 'Chrome 157+',
        api: shot.api || null
      };
    }
    var api = { drawElementImage: false, requestPaint: false };
    try {
      if (win.CanvasRenderingContext2D && win.CanvasRenderingContext2D.prototype) {
        api.drawElementImage = typeof win.CanvasRenderingContext2D.prototype.drawElementImage === 'function';
      }
    } catch (_e2) {}
    try {
      if (win.HTMLCanvasElement && win.HTMLCanvasElement.prototype) {
        api.requestPaint = typeof win.HTMLCanvasElement.prototype.requestPaint === 'function';
      }
    } catch (_e3) {}
    var ok = api.drawElementImage === true && api.requestPaint === true;
    return {
      supported: ok,
      reason: ok ? '' : '需要 Chrome/Chromium 157+ 的 HTML-in-Canvas API（drawElementImage、requestPaint）；旧版 Chromium 可能需开启实验 flag，Firefox/Safari 暂无实现',
      required: 'Chrome 157+',
      api: api
    };
  }

  function capBaseProbe() {
    var win = capEnv();
    var nav = null;
    try { nav = win.navigator || null; } catch (_e1) {}
    var secure = null;
    try { if (typeof win.isSecureContext === 'boolean') secure = win.isSecureContext; } catch (_e2) {}
    var idbSupported = false;
    try { idbSupported = !!(win.indexedDB && typeof win.indexedDB.open === 'function'); } catch (_e3) {}
    var storage = null;
    try { storage = nav && nav.storage ? nav.storage : null; } catch (_e4) {}
    var persistedSupported = !!(storage && typeof storage.persisted === 'function');
    var persistSupported = !!(storage && typeof storage.persist === 'function');
    var estimateSupported = !!(storage && typeof storage.estimate === 'function');
    var anchorDownload = false;
    try {
      anchorDownload = !!(win.HTMLAnchorElement && win.HTMLAnchorElement.prototype && ('download' in win.HTMLAnchorElement.prototype));
    } catch (_e5) {}
    var pickerSupported = false;
    try { pickerSupported = typeof win.showSaveFilePicker === 'function'; } catch (_e6) {}
    var broadcastSupported = false;
    try { broadcastSupported = typeof win.BroadcastChannel === 'function'; } catch (_e7) {}
    var locksSupported = false;
    try { locksSupported = !!(nav && nav.locks && typeof nav.locks.request === 'function'); } catch (_e8) {}
    var noStorageReason = '当前浏览器不支持 Storage API（navigator.storage 缺失）';

    return {
      at: new Date().toISOString(),
      secureContext: secure,
      htmlScreenshot: capHtmlScreenshot(win),
      indexedDB: { supported: idbSupported, reason: idbSupported ? '' : '当前浏览器没有可用 IndexedDB' },
      storage: {
        supported: !!storage,
        persisted: {
          supported: persistedSupported,
          granted: null,
          reason: persistedSupported ? '' : (storage ? '浏览器不支持 navigator.storage.persisted()' : noStorageReason)
        },
        persist: {
          supported: persistSupported,
          reason: persistSupported ? '' : (storage ? '浏览器不支持 navigator.storage.persist()' : noStorageReason)
        },
        estimate: {
          supported: estimateSupported,
          usage: null,
          quota: null,
          ratio: null,
          approximate: true,
          reason: estimateSupported ? '' : (storage ? '浏览器不支持 navigator.storage.estimate()' : noStorageReason)
        }
      },
      downloads: { anchorDownload: anchorDownload, showSaveFilePicker: pickerSupported },
      broadcastChannel: broadcastSupported,
      webLocks: locksSupported
    };
  }

  function capFillStorage(info) {
    var win = capEnv();
    var nav = null;
    try { nav = win.navigator || null; } catch (_e1) {}
    var storage = null;
    try { storage = nav && nav.storage ? nav.storage : null; } catch (_e2) {}
    if (!storage) return Promise.resolve(info);
    var jobs = [];
    if (info.storage.persisted.supported) {
      jobs.push(capTimeout(Promise.resolve().then(function () { return storage.persisted(); }), 4000, 'persisted()').then(function (value) {
        if (typeof value === 'boolean') info.storage.persisted.granted = value;
        else info.storage.persisted.reason = 'persisted() 未返回布尔值';
      }, function (err) {
        info.storage.persisted.reason = '读取失败：' + capReason(err);
      }));
    }
    if (info.storage.estimate.supported) {
      jobs.push(capTimeout(Promise.resolve().then(function () { return storage.estimate(); }), 4000, 'estimate()').then(function (value) {
        if (!value || typeof value !== 'object') {
          info.storage.estimate.reason = 'estimate() 未返回数据';
          return;
        }
        var usage = Number(value.usage);
        var quota = Number(value.quota);
        if (isFinite(usage) && usage >= 0) info.storage.estimate.usage = usage;
        if (isFinite(quota) && quota > 0) info.storage.estimate.quota = quota;
        if (info.storage.estimate.usage !== null && info.storage.estimate.quota !== null) {
          info.storage.estimate.ratio = info.storage.estimate.usage / info.storage.estimate.quota;
        }
        if (info.storage.estimate.usage === null) info.storage.estimate.reason = 'estimate() 未返回 usage';
        else if (info.storage.estimate.quota === null) info.storage.estimate.reason = 'estimate() 未返回 quota';
      }, function (err) {
        info.storage.estimate.reason = '读取失败：' + capReason(err);
      }));
    }
    return Promise.all(jobs).then(function () { return info; });
  }

  var Capabilities = {
    probe: function (opts) {
      opts = opts && typeof opts === 'object' ? opts : {};
      if (CAP.cache && opts.force !== true) return Promise.resolve(CAP.cache);
      if (CAP.inflight && opts.force !== true) return CAP.inflight;
      var seq = ++CAP.seq;
      CAP.inflight = Promise.resolve().then(function () {
        return capBaseProbe();
      }).then(function (info) {
        return capFillStorage(info);
      }).then(function (info) {
        if (seq === CAP.seq) { CAP.cache = info; CAP.inflight = null; }
        return info;
      }, function (err) {
        if (seq === CAP.seq) CAP.inflight = null;
        var info = capBaseProbe();
        info.error = capReason(err);
        return info;
      });
      return CAP.inflight;
    },
    get: function () { return CAP.cache; },
    clear: function () { CAP.cache = null; },
    requestPersist: function () {
      var win = capEnv();
      var nav = null;
      try { nav = win.navigator || null; } catch (_e1) {}
      var storage = null;
      try { storage = nav && nav.storage ? nav.storage : null; } catch (_e2) {}
      if (!storage || typeof storage.persist !== 'function') {
        return Promise.resolve({
          ok: false,
          supported: false,
          granted: null,
          reason: storage ? '浏览器不支持 navigator.storage.persist()' : '当前浏览器不支持 Storage API（navigator.storage 缺失）'
        });
      }
      CAP.cache = null;
      return Promise.resolve().then(function () {
        return capTimeout(storage.persist(), 8000, 'persist()');
      }).then(function (granted) {
        var yes = granted === true;
        return {
          ok: true,
          supported: true,
          granted: yes,
          reason: yes ? '' : '浏览器未授予持久化（可能被拒绝或当前不满足条件）'
        };
      }, function (err) {
        return { ok: false, supported: true, granted: null, reason: '申请失败：' + capReason(err) };
      });
    }
  };
  DT.Capabilities = Capabilities;
  DT.capabilities = Capabilities;

  function apiInfo() {
    var api = (typeof window !== 'undefined' && window.__DEVTOOL_V2__) || null;
    var payload = (typeof window !== 'undefined' && window.__DEVTOOL_V2_PAYLOAD__) || null;
    return {
      hasApi: !!api,
      version: (api && api.version) || (payload && payload.version) || (DT.app && DT.app.version) || '0.1.0',
      buildId: (api && api.buildId) || (payload && payload.buildId) || (DT.app && DT.app.buildId) || '',
      sourceHash: (api && api.sourceHash) || (payload && payload.sourceHash) || (DT.app && DT.app.sourceHash) || '',
      hasWake: !!(api && typeof api.wake === 'function'),
      hasCallTool: !!(api && typeof api.callTool === 'function'),
      toolCount: (function () { try { var l = api && api.listTools ? api.listTools() : (DT.tools && DT.tools.list ? DT.tools.list() : []); return (l || []).length; } catch (e) { return 0; } })()
    };
  }

  function thresholds() {
    var P = DT.Pack || {};
    return {
      target: 900 * 1024,
      warn: Number(P.WARN_SIZE) || 800 * 1024,
      max: Number(P.DEFAULT_MAX) || 950 * 1024,
      hard: Number(P.HARD_MAX) || 1024 * 1024
    };
  }

  function currentTheme() {
    try { if (DT.UI && typeof DT.UI.getTheme === 'function') return DT.UI.getTheme() === 'light' ? 'light' : 'dark'; } catch (e) {}
    try { return localStorage.getItem('devtool.v2.theme') === 'light' ? 'light' : 'dark'; } catch (e2) {}
    return 'dark';
  }

  function updateThemeButtons() {
    var t = currentTheme();
    if (SET.els.btnDark) SET.els.btnDark.classList.toggle('active', t === 'dark');
    if (SET.els.btnLight) SET.els.btnLight.classList.toggle('active', t === 'light');
    if (SET.els.themeNow) SET.els.themeNow.textContent = t === 'light' ? '当前：亮色' : '当前：暗色';
  }

  async function applyTheme(t) {
    t = t === 'light' ? 'light' : 'dark';
    try {
      if (DT.UI && typeof DT.UI.setTheme === 'function') DT.UI.setTheme(t);
      else { try { localStorage.setItem('devtool.v2.theme', t); } catch (e) {} }
    } catch (e) { toast('切换主题失败：' + errMsg(e), 'error'); return; }
    updateThemeButtons();
    try { SET.settings = await S.saveSettings({ theme: t }); } catch (e2) {}
    toast(t === 'light' ? '已切换为亮色主题' : '已切换为暗色主题', 'ok');
  }

  /* ---------- 审批策略（审批门）：auto / confirm / readonly ---------- */

  var POLICY_FALLBACK_LABELS = { auto: '自动放行', confirm: '写与危险需确认', readonly: '只读（拒绝写）' };
  var POLICY_FALLBACK_DESCS = {
    auto: '所有工具调用自动放行，只记审计、不弹审批窗；适合信任的自动化/agent 场景。',
    confirm: '只读工具（risk=read）自动放行；写、删除、高级执行弹窗确认，超时自动拒绝。',
    readonly: '只读工具（risk=read）自动放行；写、删除、高级执行直接拒绝，不弹窗、不执行。'
  };

  function normPolicy(v) {
    if (DT.Policy && typeof DT.Policy.normalize === 'function') {
      try { return DT.Policy.normalize(v); } catch (e) {}
    }
    return (v === 'auto' || v === 'readonly') ? v : 'confirm';
  }

  function policyOfSettings() {
    if (DT.Policy && typeof DT.Policy.get === 'function') {
      try { return DT.Policy.get(DT.appState && DT.appState.settings); } catch (e) {}
    }
    var s = (DT.appState && DT.appState.settings) || {};
    return normPolicy(s.approvalPolicy);
  }

  function policyLabel(p) {
    p = normPolicy(p);
    if (DT.Policy && typeof DT.Policy.label === 'function') {
      try { return DT.Policy.label(p); } catch (e) {}
    }
    return POLICY_FALLBACK_LABELS[p] || POLICY_FALLBACK_LABELS.auto;
  }

  function policyDescOf(p) {
    p = normPolicy(p);
    if (DT.Policy && typeof DT.Policy.description === 'function') {
      try { return DT.Policy.description(p); } catch (e) {}
    }
    return POLICY_FALLBACK_DESCS[p] || POLICY_FALLBACK_DESCS.auto;
  }

  function policyTimeoutSec() {
    var ms = (DT.Policy && Number(DT.Policy.TIMEOUT_MS)) || 120000;
    return Math.max(1, Math.round(ms / 1000));
  }

  function updatePolicyUi() {
    var p = policyOfSettings();
    if (SET.els.policyBtns) {
      Object.keys(SET.els.policyBtns).forEach(function (k) {
        var b = SET.els.policyBtns[k];
        b.classList.toggle('active', k === p);
        b.setAttribute('aria-pressed', k === p ? 'true' : 'false');
      });
    }
    if (SET.els.policyNow) SET.els.policyNow.textContent = '当前策略：' + policyLabel(p) + '（' + p + '）';
    if (SET.els.policyDesc) SET.els.policyDesc.textContent = policyDescOf(p);
  }

  async function applyPolicy(p) {
    p = normPolicy(p);
    try {
      var at = Date.now();
      var next = await S.saveSettings({ approvalPolicy: p, approvalPolicyUpdatedAt: at });
      if (next && typeof next === 'object') SET.settings = next;
      try {
        if (DT.appState) {
          DT.appState.settings = (DT.appState.settings && typeof DT.appState.settings === 'object') ? DT.appState.settings : {};
          DT.appState.settings.approvalPolicy = p;
          DT.appState.settings.approvalPolicyUpdatedAt = at;
        }
      } catch (e1) {}
      // 刷新可能遇到 IDB 不可用/被清空：localStorage 保存最近一次策略（带时间戳），启动时按较新者恢复。
      try { localStorage.setItem('devtool.v2.approvalPolicy', JSON.stringify({ v: p, at: at })); } catch (e2) {}
      updatePolicyUi();
      try {
        var audit = (DT.app && DT.app.services && DT.app.services.audit) || (DT.services && DT.services.audit);
        if (typeof audit === 'function') {
          await Promise.resolve(audit({ actor: 'human', origin: 'settings.policy', tool: 'settings.approvalPolicy', risk: 'write', decision: 'approved', summary: '审批策略切换为 ' + p + '（' + policyLabel(p) + '）', ok: true }));
        }
      } catch (eA) {}
      toast('审批策略已切换：' + policyLabel(p), 'ok');
    } catch (e) {
      toast('切换审批策略失败：' + errMsg(e), 'error');
    }
  }

  /* ---------- 渲染 ---------- */

  function refreshInfo() {
    var info = apiInfo();
    if (SET.els.aboutBox) {
      SET.els.aboutBox.textContent = '';
      var add = function (k, v) {
        var r = h('div', 'dt-set-kvrow');
        r.appendChild(h('span', 'dt-set-k', k));
        r.appendChild(h('code', 'dt-set-v', v || '—'));
        SET.els.aboutBox.appendChild(r);
      };
      add('名称 / 版本', 'devtool v' + info.version);
      add('buildId', info.buildId || '（当前为开发/未封测版本）');
      add('sourceHash', info.sourceHash || '（未知）');
      add('窗口 API', info.hasApi ? ('window.__DEVTOOL_V2__ 存在' + (info.hasWake ? ' · wake 可用' : ' · wake 不可用') + ' · 工具 ' + info.toolCount + ' 个') : '未检测到（可能尚未启动完成）');
    }
    if (SET.els.wakeBox) {
      SET.els.wakeBox.textContent = info.hasWake
        ? 'window.__DEVTOOL_V2__.wake(reason) 可用：宿主可在用户手势/自身逻辑里调用它来打开或唤醒已运行的悬浮窗。'
        : '未检测到 window.__DEVTOOL_V2__.wake（可能尚未启动完成）。';
    }
    if (SET.els.wakeState) SET.els.wakeState.textContent = info.hasWake ? 'wake 钩子：可用' : 'wake 钩子：不可用/未就绪';
    updateThemeButtons();
  }

  async function refreshLogsInfo() {
    if (!SET.els.logsStatus) return;
    if (!DT.Logs || typeof DT.Logs.status !== 'function') {
      SET.els.logsStatus.textContent = '运行日志服务未就绪（DT.Logs 缺失）';
      return;
    }
    try {
      var st = await DT.Logs.status();
      if (!st || !st.ready) { SET.els.logsStatus.textContent = '运行日志服务未就绪'; return; }
      SET.els.logsStatus.textContent = '日志空间：' + (st.workspaceId || 'logs') + ' · 文件 ' + (st.fileCount || 0) + ' 个 · 占用 ' + fmtSize(st.bytes || 0) + ' / 上限 ' + fmtSize(st.maxBytes || 0) + ' · 保留 ' + (st.retentionDays || 7) + ' 天 · 待写缓冲 ' + (st.bufferCount || 0) + ' 条' + (st.sessionId ? ' · 会话 ' + st.sessionId : '');
      } catch (e) { SET.els.logsStatus.textContent = '读取日志状态失败：' + errMsg(e); }
  }

  function capAddRow(list, label, value, cls) {
    var row = h('div', 'dt-set-linerow');
    row.appendChild(h('span', 'dt-set-linek', label));
    row.appendChild(h('span', 'dt-set-linev ' + (cls || ''), value));
    list.appendChild(row);
  }

  function capGroup(rows, title) {
    var group = h('div', 'dt-cap-group');
    group.appendChild(h('div', 'dt-cap-grouptitle', title));
    var list = h('div', 'dt-set-list');
    group.appendChild(list);
    rows.appendChild(group);
    return list;
  }

  function capPersistedView(p) {
    if (!p || p.supported !== true) {
      return { text: '不支持：' + ((p && p.reason) || '浏览器不支持 navigator.storage.persisted()'), cls: 'is-warn' };
    }
    if (p.granted === true) return { text: '已授权（仍不保证永不清理）', cls: 'is-ok' };
    if (p.granted === false) return { text: '未授权（浏览器可在存储紧张时清理）', cls: 'is-warn' };
    return { text: '读取失败：' + (p.reason || '未知'), cls: 'is-warn' };
  }

  function capPersistApiView(p) {
    if (p && p.supported === true) return { text: '可用（需你点击“申请持久化”）', cls: 'is-ok' };
    return { text: '不支持：' + ((p && p.reason) || '浏览器不支持 navigator.storage.persist()'), cls: 'is-warn' };
  }

  function capEstimateView(est) {
    if (!est || est.supported !== true) {
      return { text: '不可用：' + ((est && est.reason) || '浏览器不支持 storage.estimate()'), cls: 'is-warn' };
    }
    var usage = (est.usage === null || est.usage === undefined) ? null : Number(est.usage);
    var quota = (est.quota === null || est.quota === undefined) ? null : Number(est.quota);
    if (usage === null && quota === null) {
      return { text: '不可用：' + (est.reason || 'estimate() 未返回数据'), cls: 'is-warn' };
    }
    var parts = [];
    parts.push(usage === null ? '已用未知' : ('已用 ' + fmtSize(usage)));
    parts.push(quota === null ? '配额未知' : ('配额约 ' + fmtSize(quota)));
    if (usage !== null && quota !== null && quota > 0) parts.push('约 ' + (usage / quota * 100).toFixed(1) + '%');
    if (est.approximate !== false) parts.push('近似');
    if (est.reason) parts.push(est.reason);
    return { text: parts.join(' · '), cls: '' };
  }

  function renderCapabilities(info) {
    if (!SET.els.capRows) return;
    var rows = SET.els.capRows;
    rows.textContent = '';
    if (!info) return;
    var shot = info.htmlScreenshot || {};
    var st = info.storage || {};
    var downloads = info.downloads || {};

    var g1 = capGroup(rows, '截图与显示');
    capAddRow(g1, '安全上下文',
      info.secureContext === true ? '安全上下文（HTTPS / localhost）'
        : (info.secureContext === false ? '非安全上下文（部分能力不可用）' : '未知'),
      info.secureContext === true ? 'is-ok' : (info.secureContext === false ? 'is-warn' : ''));
    capAddRow(g1, 'HTML 截图',
      shot.supported === true
        ? '可用（drawElementImage / requestPaint）'
        : ('不可用：' + (shot.reason || '需要 Chrome 157+ 的 HTML-in-Canvas API')),
      shot.supported === true ? 'is-ok' : 'is-warn');

    var g2 = capGroup(rows, '存储');
    capAddRow(g2, 'IndexedDB',
      info.indexedDB && info.indexedDB.supported === true
        ? '可用'
        : ('不可用：' + ((info.indexedDB && info.indexedDB.reason) || '当前浏览器没有可用 IndexedDB')),
      info.indexedDB && info.indexedDB.supported === true ? 'is-ok' : 'is-warn');
    var persisted = capPersistedView(st.persisted);
    capAddRow(g2, '持久化状态', persisted.text, persisted.cls);
    var persistApi = capPersistApiView(st.persist);
    capAddRow(g2, '申请持久化', persistApi.text, persistApi.cls);
    var estimate = capEstimateView(st.estimate);
    capAddRow(g2, '存储用量', estimate.text, estimate.cls);

    var g3 = capGroup(rows, '下载与通信');
    capAddRow(g3, '文件下载',
      downloads.anchorDownload === true ? '可用（a[download]）' : '不支持 a[download]',
      downloads.anchorDownload === true ? 'is-ok' : 'is-warn');
    capAddRow(g3, '另存为对话框',
      downloads.showSaveFilePicker === true ? '可用（可选）' : '不支持（可选，不影响文件下载）',
      downloads.showSaveFilePicker === true ? 'is-ok' : '');
    capAddRow(g3, 'BroadcastChannel',
      info.broadcastChannel === true ? '可用' : '不支持',
      info.broadcastChannel === true ? 'is-ok' : '');
    capAddRow(g3, 'Web Locks',
      info.webLocks === true ? '可用' : '不支持',
      info.webLocks === true ? 'is-ok' : '');
  }

  async function refreshCapabilities(force) {
    if (!SET.els.capStatus || !SET.els.capRows) return;
    var seq = ++CAP.uiSeq;
    if (!DT.Capabilities || typeof DT.Capabilities.probe !== 'function') {
      SET.els.capStatus.textContent = '能力探测服务未就绪';
      renderCapabilities(null);
      if (SET.els.btnCapPersist) SET.els.btnCapPersist.disabled = true;
      return;
    }
    if (!SET.els.capStatus.getAttribute('data-loaded')) {
      SET.els.capStatus.textContent = force === true ? '正在重新探测…' : '正在探测…';
    }
    try {
      var info = await DT.Capabilities.probe(force === true ? { force: true } : undefined);
      if (seq !== CAP.uiSeq) return;
      renderCapabilities(info);
      SET.els.capStatus.setAttribute('data-loaded', '1');
      SET.els.capStatus.textContent = '只读探测 · 不会自动申请持久化';
      SET.els.capStatus.setAttribute('title',
        info && info.at
          ? '最近探测：' + String(info.at).replace('T', ' ').replace(/\.\d+Z$/, ' UTC')
          : '最近探测时间未知');
      if (SET.els.btnCapPersist) {
        SET.els.btnCapPersist.disabled = !(info && info.storage && info.storage.persist && info.storage.persist.supported === true);
      }
    } catch (e) {
      if (seq !== CAP.uiSeq) return;
      SET.els.capStatus.textContent = '能力探测失败：' + errMsg(e);
      renderCapabilities(null);
      if (SET.els.btnCapPersist) SET.els.btnCapPersist.disabled = true;
    }
  }

  async function requestPersistFromUi() {
    var btn = SET.els.btnCapPersist;
    var msg = SET.els.capMsg;
    if (!DT.Capabilities || typeof DT.Capabilities.requestPersist !== 'function') {
      if (msg) { msg.className = 'dt-cap-msg is-warn'; msg.textContent = '能力探测服务未就绪，无法申请持久化。'; }
      return;
    }
    if (btn) { btn.disabled = true; btn.textContent = '申请中…'; }
    if (msg) { msg.className = 'dt-cap-msg dt-muted'; msg.textContent = '正在向浏览器申请持久化…'; }
    var res = null;
    try {
      res = await DT.Capabilities.requestPersist();
    } catch (e) {
      res = { ok: false, supported: true, granted: null, reason: errMsg(e) };
    }
    if (res && res.supported === true) {
      if (res.granted === true) {
        if (msg) { msg.className = 'dt-cap-msg is-ok'; msg.textContent = '已获得持久化授权；即使授权也不保证永不清理。'; }
        toast('已获得持久化授权', 'ok');
      } else {
        if (msg) { msg.className = 'dt-cap-msg is-warn'; msg.textContent = '未获得持久化授权：' + (res.reason || '浏览器未授予'); }
        toast('未获得持久化授权', 'warn');
      }
    } else {
      if (msg) { msg.className = 'dt-cap-msg is-warn'; msg.textContent = '当前浏览器不支持申请持久化：' + ((res && res.reason) || '不支持'); }
      toast('当前浏览器不支持申请持久化', 'warn');
    }
    if (btn) { btn.textContent = '申请持久化'; }
    try { await refreshCapabilities(true); } catch (_e) {}
  }

  function buildDom(container) {
    var root = h('div', 'dt-set dt-stack');
    container.appendChild(root);
    SET.root = root;

    // 主题
    var secTheme = h('section', 'dt-set-sec dt-card');
    secTheme.appendChild(h('h3', 'dt-set-h3', '外观 / 主题'));
    var themeRow = h('div', 'dt-set-row dt-row wrap');
    var btnDark = h('button', 'dt-chip', '暗色'); btnDark.type = 'button';
    btnDark.addEventListener('click', function () { applyTheme('dark'); });
    var btnLight = h('button', 'dt-chip', '亮色'); btnLight.type = 'button';
    btnLight.addEventListener('click', function () { applyTheme('light'); });
    var themeNow = h('span', 'dt-set-inline dt-muted', '');
    themeRow.appendChild(btnDark); themeRow.appendChild(btnLight); themeRow.appendChild(themeNow);
    secTheme.appendChild(themeRow);
    secTheme.appendChild(h('div', 'dt-faint dt-set-hint', '主题写入宿主 localStorage 的 devtool.v2.theme 并同步到设置；仅影响开发工具 UI，不改变宿主页面。'));
    root.appendChild(secTheme);

    // 本机能力（只读）
    var secCap = h('section', 'dt-set-sec dt-card');
    secCap.appendChild(h('h3', 'dt-set-h3', '本机能力'));
    var capStatus = h('div', 'dt-set-wakestate', '正在探测…');
    secCap.appendChild(capStatus);
    var capRows = h('div', 'dt-set-list');
    secCap.appendChild(capRows);
    var capActions = h('div', 'dt-set-row dt-row wrap');
    var btnCapRefresh = h('button', 'dt-btn sm', '刷新');
    btnCapRefresh.type = 'button';
    btnCapRefresh.addEventListener('click', function () { refreshCapabilities(true); });
    var btnCapPersist = h('button', 'dt-btn sm', '申请持久化');
    btnCapPersist.type = 'button';
    btnCapPersist.addEventListener('click', function () { requestPersistFromUi(); });
    capActions.appendChild(btnCapRefresh);
    capActions.appendChild(btnCapPersist);
    secCap.appendChild(capActions);
    var capMsg = h('div', 'dt-cap-msg dt-muted', '');
    secCap.appendChild(capMsg);
    secCap.appendChild(h('div', 'dt-faint dt-set-hint', '只读探测，启动时不会自动申请持久化；申请需你点击按钮。即使获得授权，浏览器仍可能在存储紧张或清理数据时移除内容，不保证永久保留。模型能否看图由 Agent 设置里的 Provider 图片输入开关单独决定；浏览器能截图不代表模型能看图。'));
    root.appendChild(secCap);

    // 打包阈值
    var th = thresholds();
    var secPack = h('section', 'dt-set-sec dt-card');
    secPack.appendChild(h('h3', 'dt-set-h3', '封测 / 打包阈值与下载限制'));
    var thList = h('div', 'dt-set-list');
    var addLine = function (label, value, cls) {
      var r = h('div', 'dt-set-linerow');
      r.appendChild(h('span', 'dt-set-linek', label));
      r.appendChild(h('span', 'dt-set-linev ' + (cls || ''), value));
      thList.appendChild(r);
    };
    addLine('HTML 目标体积', '≤ ' + fmtSize(900 * 1024) + '（' + (900 * 1024) + ' B）', 'is-ok');
    addLine('HTML 预警线', '> ' + fmtSize(th.warn), 'is-warn');
    addLine('HTML 自安装包上限（默认）', '≤ ' + fmtSize(th.max), '');
    addLine('HTML 绝对红线', '≤ ' + fmtSize(th.hard) + '（1MB）', 'is-danger');
    addLine('JSON 大包', '普通 JSON，不 base64；可 > 1MB，走下载 + 本地文件安装器', '');
    addLine('源文件保真', '_self 逐字读取；只在打包时做一次 JSON→base64；不 minify/不二次 escape', '');
    addLine('下载限制', '环境可能每页只成功下载一次（浏览器限制，不硬阻断）：优先复制；失败刷新重试', 'is-warn');
    secPack.appendChild(thList);
    secPack.appendChild(h('div', 'dt-faint dt-set-hint', '阈值来自 DT.Pack（WARN_SIZE/DEFAULT_MAX/HARD_MAX）；若与实际打包器不同以封测结果为准。'));
    root.appendChild(secPack);

    // 快捷键
    var secKeys = h('section', 'dt-set-sec dt-card');
    secKeys.appendChild(h('h3', 'dt-set-h3', '快捷键 / 手势'));
    var keys = h('div', 'dt-set-list');
    [
      ['Alt + Shift + P', '桌面：直接打开封测/打包面板'],
      ['长按悬浮球（约 0.6s）', '手机：进入封测/打包'],
      ['Ctrl / Cmd + S', '编辑器内保存当前文件（工作区面板有焦点时）'],
      ['Esc', '退出全屏预览 / 关闭弹窗 / 关闭面板'],
      ['↑ / ↓', '命令台：浏览内存历史命令'],
      ['Enter', '命令台：执行；控制台求值行：求值']
    ].forEach(function (kv) {
      var r = h('div', 'dt-set-linerow');
      r.appendChild(h('span', 'dt-set-linek', kv[0]));
      r.appendChild(h('span', 'dt-set-linev dt-muted', kv[1]));
      keys.appendChild(r);
    });
    secKeys.appendChild(keys);
    root.appendChild(secKeys);

    // 运行日志
    var secLogs = h('section', 'dt-set-sec dt-card');
    secLogs.appendChild(h('h3', 'dt-set-h3', '运行日志（logs 空间，落盘文件）'));
    var logsStatus = h('div', 'dt-set-wakestate', '读取中…');
    secLogs.appendChild(logsStatus);
    var logsHint = h('div', 'dt-faint dt-set-hint', '命令台输出、编辑器/预览控制台（含 headless 预览）、测试执行（tests）与顶层执行报告会批量写入独立“运行日志”空间（logs），供用户/agent 在文件树或 workspace 工具里按需读取；不计入开发工具源码（_self）也不进自打包。默认上限约 1MB、保留 7 天，启动/打开及每 24h 自动清理超期/最旧文件；audit 单独保留。清理只删 logs 空间文件，不动其他空间/旧业务数据。');
    secLogs.appendChild(logsHint);
    var logsRow = h('div', 'dt-row wrap');
    var btnLogsRefresh = h('button', 'dt-btn sm', '刷新日志状态'); btnLogsRefresh.type = 'button';
    btnLogsRefresh.addEventListener('click', function () { refreshLogsInfo(); });
    var btnLogsClear = h('button', 'dt-btn sm danger', '清理运行日志'); btnLogsClear.type = 'button';
    btnLogsClear.addEventListener('click', async function () {
      if (!DT.Logs || typeof DT.Logs.clear !== 'function') { toast('运行日志服务未就绪', 'warn'); return; }
      var ok = await confirmModal({
        title: '清理运行日志',
        message: '将删除“运行日志”空间里的全部日志文件（命令台/控制台/顶层执行记录），不可恢复；不影响代码工作区、_self、audit 与旧数据。继续？',
        confirmText: '清空运行日志',
        cancelText: '取消',
        danger: true
      });
      if (!ok) return;
      try {
        if (typeof DT.Logs.flush === 'function') { try { await DT.Logs.flush(); } catch (e0) {} }
        var r = await DT.Logs.clear();
        try {
          var audit = (DT.app && DT.app.services && DT.app.services.audit) || (DT.services && DT.services.audit);
          if (typeof audit === 'function') await Promise.resolve(audit({ actor: 'human', origin: 'settings.logs', tool: 'logs.clear', risk: 'write', decision: 'approved', summary: '清理运行日志空间（删除 ' + ((r && r.removed) || 0) + ' 个日志文件；保留 audit/工作区）', ok: true }));
        } catch (eA) {}
        await refreshLogsInfo();
        toast('已清理运行日志（' + ((r && r.removed) || 0) + ' 个文件）', 'ok');
      } catch (e) { toast('清理运行日志失败：' + errMsg(e), 'error'); }
    });
    logsRow.appendChild(btnLogsRefresh); logsRow.appendChild(btnLogsClear);
    secLogs.appendChild(logsRow);
    root.appendChild(secLogs);

    // 审批策略（审批门）
    var secPolicy = h('section', 'dt-set-sec dt-card');
    secPolicy.appendChild(h('h3', 'dt-set-h3', '审批策略（审批门）'));
    var policyNow = h('div', 'dt-set-wakestate', '');
    secPolicy.appendChild(policyNow);
    var policyDesc = h('div', 'dt-muted', '');
    policyDesc.style.whiteSpace = 'pre-wrap';
    secPolicy.appendChild(policyDesc);
    var policyRow = h('div', 'dt-set-row dt-row wrap');
    var policyBtns = {};
    [['confirm', '写与危险需确认'], ['auto', '自动放行'], ['readonly', '只读（拒绝写）']].forEach(function (pv) {
      var b = h('button', 'dt-chip', pv[1]);
      b.type = 'button';
      b.title = policyDescOf(pv[0]);
      b.addEventListener('click', function () { applyPolicy(pv[0]); });
      policyBtns[pv[0]] = b;
      policyRow.appendChild(b);
    });
    secPolicy.appendChild(policyRow);
    secPolicy.appendChild(h('div', 'dt-faint dt-set-hint', '写与危险需确认（默认）=只读工具放行，写/删除/高级执行弹窗确认；自动放行=所有工具调用自动放行、只记审计、不弹审批窗；只读（拒绝写）=只读工具放行，写/删除/高级执行直接拒绝、不弹窗。确认弹窗默认 ' + policyTimeoutSec() + ' 秒未处理自动拒绝（拒绝后 agent 不会永久挂起）。只读工具（risk=read）在任何策略下都放行；顶层 JS 执行仍由编辑器“执行环境：顶层”两次确认独立控制，不受此策略影响。'));
    root.appendChild(secPolicy);

    // wake 钩子
    var secWake = h('section', 'dt-set-sec dt-card');
    secWake.appendChild(h('h3', 'dt-set-h3', '唤醒钩子 / 启动行为'));
    var wakeState = h('div', 'dt-set-wakestate', '');
    secWake.appendChild(wakeState);
    var wakeBox = h('div', 'dt-set-wakebox dt-muted', '');
    secWake.appendChild(wakeBox);
    secWake.appendChild(h('div', 'dt-faint dt-set-hint', '启动入口：粘贴自安装 HTML → 气泡启动卡片 → 点“启动开发工具” → payload 写 top localStorage → top-boot 校验 sourceHash → 顶层执行 app → open Shadow DOM 挂 #devtool-v2-root。\n刷新页面不会自动复活 JS；不会自动安装/执行；只保留 window.__DEVTOOL_V2__.wake(reason) 钩子。首次仍需手动点启动或宿主调 wake（已运行态）。'));
    root.appendChild(secWake);

    // 关于
    var secAbout = h('section', 'dt-set-sec dt-card');
    secAbout.appendChild(h('h3', 'dt-set-h3', '关于 / 版本 / 构建'));
    var aboutBox = h('div', 'dt-set-aboutbox');
    secAbout.appendChild(aboutBox);
    secAbout.appendChild(h('div', 'dt-faint dt-set-hint', '开发工具 v0.1 重建：正文在顶层运行；用户/AI 代码只在预览 sandbox iframe 中运行（仅渲染/作用域隔离，不是安全沙箱）；工作区/命令台/未来 agent 共用同一工具协议（DT.workspace + DT.tools + 审批 + 审计）。不导入旧 38 模块、旧 host bundle、旧 ft_* 键。'));
    root.appendChild(secAbout);

    SET.els = {
      btnDark: btnDark, btnLight: btnLight, themeNow: themeNow,
      capStatus: capStatus, capRows: capRows, capMsg: capMsg,
      btnCapRefresh: btnCapRefresh, btnCapPersist: btnCapPersist,
      policyBtns: policyBtns, policyNow: policyNow, policyDesc: policyDesc,
      logsStatus: logsStatus, wakeBox: wakeBox, wakeState: wakeState, aboutBox: aboutBox
    };
    refreshInfo();
    refreshLogsInfo();
    refreshCapabilities(false);
    updatePolicyUi();
  }

  async function onShowPanel() {
    if (!SET.root) return;
    try { SET.settings = await S.getSettings(); } catch (e) { SET.settings = {}; }
    try {
      if (DT.appState && SET.settings && typeof SET.settings === 'object') DT.appState.settings = SET.settings;
    } catch (e1) {}
    refreshInfo();
    refreshLogsInfo();
    refreshCapabilities(false);
    updatePolicyUi();
  }

  function renderPanel(container) {
    if (!container) return;
    if (SET.root && SET.root.parentNode === container) return;
    SET.rendered = true;
    buildDom(container);
    refreshInfo();
  }

  var panelRegistered = false;
  function registerPanel() {
    if (panelRegistered) return;
    if (!DT.UI || typeof DT.UI.registerPanel !== 'function') return;
    panelRegistered = true;
    try {
      DT.UI.registerPanel({ id: 'settings', title: '设置', order: 50, render: renderPanel, onShow: onShowPanel });
    } catch (e) {
      panelRegistered = false;
      try { if (typeof console !== 'undefined' && console.error) console.error('[devtool] registerPanel(settings) failed', e); } catch (e2) {}
    }
  }
  registerPanel();
  if (!panelRegistered) setTimeout(registerPanel, 0);

  DT.settingsUI = { apiInfo: apiInfo };
})(DT);
