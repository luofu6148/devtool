(function (AG) {
  'use strict';

  /*
   * Agent 原生独立 UI（对话优先、手机优先）。
   * - 自己创建 document.body 下的 host + shadow root；不依赖 devtool 面板。
   * - host 的 z-index = 2147482000（低于 devtool 根 2147483000），
   *   这样 devtool 的审批/ask_user/删除确认模态始终浮在 agent UI 之上。
   * - 只通过 runtime.service / runtime.settings 快照 / host.api 公开接口工作；
   *   不读写 session IDB 原始 key，不把 API Key 回显到任何地方。
   * - 没有 import/export、没有 Node API；所有文件按 IIFE 挂在 globalThis.__DEVTOOL_AGENT__。
   *
   * 加载顺序：ui/styles.js、ui/helpers.js、ui/dom.js 先于本文件（本文件最后）；
   * 运行时通过 AG.agentUIHelpers / AG.agentUIDom / AG.AGENT_UI_STYLES 懒取，
   * 即使顺序不同，只要在 mountAgentUI 调用前都已加载即可。
   */

  var ERR = AG.ERR || { EINVAL: 'EINVAL', EIO: 'EIO', EPROVIDER: 'EPROVIDER' };
  var ACTIVE_KEY = 'devtool-agent.ui.activeSession';
  var Z_INDEX = 2147482000;
  var MAX_UPLOAD_BYTES = 4 * 1024 * 1024;
  var BASE_URL_PRESETS = [
    { name: 'DeepSeek', url: 'https://api.deepseek.com' },
    { name: 'OpenAI', url: 'https://api.openai.com/v1' },
    { name: 'OpenRouter', url: 'https://openrouter.ai/api/v1' },
    { name: 'Moonshot / Kimi', url: 'https://api.moonshot.cn/v1' },
    { name: 'SiliconFlow', url: 'https://api.siliconflow.cn/v1' },
    { name: '智谱 GLM', url: 'https://open.bigmodel.cn/api/paas/v4' },
    { name: 'xAI', url: 'https://api.x.ai/v1' },
    { name: 'Groq', url: 'https://api.groq.com/openai/v1' }
  ];

  function providerApiId(baseUrl) {
    var fn = AG.settingsDefaults && AG.settingsDefaults.providerApiId;
    if (typeof fn === 'function') {
      try { return fn(baseUrl); } catch (_e) {}
    }
    var s = baseUrl === null || baseUrl === undefined ? '' : String(baseUrl).trim();
    s = s.replace(/\/+$/, '');
    return s.replace(/\/chat\/completions$/i, '');
  }

  function readStoredActive() {
    try {
      if (typeof localStorage === 'undefined') return null;
      var v = localStorage.getItem(ACTIVE_KEY);
      return (typeof v === 'string' && v) ? v : null;
    } catch (_e) { return null; }
  }

  function writeStoredActive(id) {
    try {
      if (typeof localStorage === 'undefined') return;
      if (id) localStorage.setItem(ACTIVE_KEY, String(id));
      else localStorage.removeItem(ACTIVE_KEY);
    } catch (_e) { /* localStorage 不可用时忽略 */ }
  }

  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, Math.max(0, Number(ms) || 0)); });
  }

  function fallbackCopy(text) {
    try {
      var ta = document.createElement('textarea');
      ta.value = String(text == null ? '' : text);
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '-1000px';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (_e) { ok = false; }
      if (ta.parentNode) ta.parentNode.removeChild(ta);
      return ok;
    } catch (_e2) { return false; }
  }

  function scrubSecrets(text, secrets) {
    var out = String(text == null ? '' : text);
    if (!Array.isArray(secrets)) return out;
    for (var i = 0; i < secrets.length; i++) {
      var sec = String(secrets[i] == null ? '' : secrets[i]).trim();
      if (sec && sec.length >= 4) out = out.split(sec).join('[已隐藏]');
    }
    return out;
  }

  function copyText(text) {
    var s = String(text == null ? '' : text);
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        return navigator.clipboard.writeText(s).then(function () { return true; }, function () { return fallbackCopy(s); });
      }
    } catch (_e) {}
    return Promise.resolve(fallbackCopy(s));
  }

  function mountAgentUI(runtime) {
    if (!runtime || !runtime.service) {
      throw AG.makeError(ERR.EINVAL, 'mountAgentUI(runtime) 需要 runtime.service');
    }
    if (!AG.agentUIHelpers || !AG.agentUIDom || !AG.AGENT_UI_STYLES) {
      throw AG.makeError(ERR.EIO, 'agent UI 模块未加载完整（需要 ui/styles.js、ui/helpers.js、ui/dom.js，且 ui/index.js 最后加载）');
    }
    if (typeof document === 'undefined' || !document.body) {
      throw AG.makeError(ERR.EIO, 'agent UI 需要浏览器 DOM 环境（缺少 document.body）');
    }

    var service = runtime.service;
    var doc = document;
    var H = function () { return AG.agentUIHelpers; };
    var D = function () { return AG.agentUIDom; };

    var coarse = false;
    try {
      coarse = !!(typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
    } catch (_e) { coarse = false; }

    var destroyed = false;
    var nodes = {};
    var unsubs = [];
    var timers = new Set();
    var elapsedInterval = 0;
    var noticeSeq = 0;
    var bootInFlight = false;
    var booted = false;
    var composing = false;
    var projectionReloadTimer = 0;
    var sessionsReloadTimer = 0;
    var jobsRefreshTimer = 0;
    var bgJobsTick = 0;
    var streamTimer = 0;
    var historyTimer = 0;
    var noticeTimer = 0;
    var runSeq = 0;
    var thinkingMenuOpen = false;
    var thinkingSessionId = null;
    var teamBarExpanded = false;
    var teamBarSessionId = null;

    var state = {
      open: false,
      activeId: null,
      booting: true,
      bootInFlight: false,
      sessions: [],
      sessionsLoaded: false,
      sessionsLoading: false,
      sessionsError: null,
      sessionsToken: 0,
      showArchived: false,
      query: '',
      renamingId: null,
      renameDraft: '',
      sessionBusy: Object.create(null),
      titles: Object.create(null),
      projection: null,
      projectionLoading: false,
      projectionError: null,
      projectionToken: 0,
      runs: Object.create(null),
      queues: Object.create(null),
      usage: Object.create(null),
      context: Object.create(null),
      workspaceBindings: Object.create(null),
      teamMode: Object.create(null),
      teamModeBusy: false,
      teamRootCache: Object.create(null),
      teamRootLoading: Object.create(null),
      workspaceBrowser: null,
      subagentTodos: Object.create(null),
      lastFinish: Object.create(null),
      inboxes: Object.create(null),
      bgJobs: { sessionId: null, items: [], unavailable: false, error: null, loaded: false, loading: false, sig: '' },
      bgJobsToken: 0,
      cancellingJobs: Object.create(null),
      panel: null,
      settings: null,
      settingsLoaded: false,
      settingsLoading: false,
      settingsError: null,
      settingsToken: 0,
      settingsBusy: null,
      compactArmSession: null,
      compactArmTimer: 0,
      formDirty: false,
      instructionsDirty: false,
      instructionsStatus: null,
      instructionsRefreshing: false,
      infoExpanded: false,
      sessionMsg: null,
      subagentSettings: Object.create(null),
      subagentDraft: Object.create(null),
      subagentBusy: null,
      tasksTab: 'tasks',
      settingsMsg: null,
      testResult: null,
      modelCatalog: [],
      modelCatalogBaseUrl: '',
      modelDiscovery: { state: 'idle', message: '', error: null, latencyMs: null, count: 0 },
      modelDiscoveryToken: 0,
      modelSaving: false,
      pendingModelSelection: null,
      pendingFiles: [],
      imagePreviewCache: Object.create(null),
      uploadingFiles: false,
      uploadError: null,
      busyThinking: false,
      lastThinkingMode: 'auto',
      busySend: false,
      busyQueue: false,
      busyQueueRemove: false,
      busyNew: false,
      stick: true,
      inlineNotice: null,
      streamView: { sessionId: null, runId: null, root: null, textEl: null, reasonWrap: null, reasonPre: null, reasonCount: null }
    };

    /* ----------------------------- 基础工具 ----------------------------- */

    function later(fn, ms) {
      var id = setTimeout(function () {
        timers.delete(id);
        if (destroyed) return;
        try { fn(); } catch (e) { try { console.warn('[devtool-agent] ui timer', e); } catch (_e) {} }
      }, Math.max(0, Number(ms) || 0));
      timers.add(id);
      return id;
    }

    function cancelLater(id) {
      if (!id) return;
      try { clearTimeout(id); } catch (_e) {}
      timers.delete(id);
    }

    function el(tag, cls, text) {
      var node = doc.createElement(tag);
      if (cls) node.className = cls;
      if (text !== undefined && text !== null) node.textContent = String(text);
      return node;
    }

    function button(text, cls, action, aria) {
      var b = el('button', cls || 'ag-btn', text);
      b.type = 'button';
      if (action) b.setAttribute('data-ag-action', action);
      if (aria) b.setAttribute('aria-label', aria);
      return b;
    }

    function iconButton(text, action, aria) {
      var b = button(text, 'ag-btn icon', action, aria);
      return b;
    }

    function fmtError(e) { return H().formatError(e); }

    function notify(text, kind) {
      if (destroyed) return;
      var msg = String(text == null ? '' : text);
      var k = kind || 'info';
      var api = runtime.host && runtime.host.api;
      if (api && typeof api.toast === 'function') {
        try { api.toast(msg, k); return; } catch (_e) {}
      }
      if (!state.open) return;
      state.inlineNotice = { text: msg, kind: k };
      renderInlineNotice();
      if (noticeTimer) cancelLater(noticeTimer);
      var seq = ++noticeSeq;
      noticeTimer = later(function () {
        noticeTimer = 0;
        if (noticeSeq !== seq) return;
        state.inlineNotice = null;
        renderInlineNotice();
      }, k === 'error' ? 5200 : 3200);
    }

    function setDevtoolLauncher(visible) {
      try {
        var api = runtime.host && runtime.host.api;
        if (!api) return;
        if (typeof api.setLauncherVisible === 'function') api.setLauncherVisible(visible !== false);
      } catch (_e) {}
    }

    function renderInlineNotice() {
      if (!nodes.notice) return;
      var n = nodes.notice;
      n.textContent = '';
      if (!state.inlineNotice) { n.hidden = true; return; }
      n.hidden = false;
      n.className = 'ag-notice ' + (state.inlineNotice.kind || 'info');
      n.textContent = state.inlineNotice.text;
    }

    function hostModal(opts) {
      var api = runtime.host && runtime.host.api;
      if (!api || typeof api.modal !== 'function') {
        notify('无法弹出确认框（开发工具未提供 modal）', 'error');
        return Promise.resolve(false);
      }
      try {
        return Promise.resolve(api.modal(opts || {})).then(function (v) { return v === true; }, function (e) {
          notify('确认框失败：' + fmtError(e), 'error');
          return false;
        });
      } catch (e2) {
        notify('确认框失败：' + fmtError(e2), 'error');
        return Promise.resolve(false);
      }
    }

    function toolInfo(name) {
      try {
        var tools = runtime.tools;
        var entry = tools && typeof tools.resolve === 'function' ? tools.resolve(name) : null;
        if (entry) return { title: entry.title || entry.id || name, id: entry.id || null };
      } catch (_e) {}
      return { title: name || '工具', id: null };
    }

    function formatWorkspaceLabel(spaceId, rootPath) {
      var sid = (typeof spaceId === 'string' && spaceId) ? spaceId : '';
      if (!sid) return '';
      var root = (typeof rootPath === 'string' && rootPath) ? rootPath : '/';
      if (root.charAt(0) !== '/') root = '/' + root;
      return sid + ':' + root;
    }

    function finiteNumber(value) {
      if (value === null || value === undefined || value === '') return null;
      var n = Number(value);
      return (typeof n === 'number' && isFinite(n)) ? n : null;
    }

    /* --------------------- 只读圆环/占比（不新增状态，不参与计算写回） --------------------- */

    function clampPercent(value) {
      var n = Number(value);
      if (!isFinite(n)) return null;
      return Math.max(0, Math.min(100, n));
    }

    function createProgressRing(percent, opts) {
      var o = opts || {};
      var view = clampPercent(percent);
      if (view === null) return null;
      var size = o.size || 24;
      var stroke = o.stroke || 3;
      var r = (size - stroke) / 2;
      var circ = 2 * Math.PI * r;
      var cls = 'ag-ring' + (view >= 95 ? ' danger' : (view >= 80 ? ' warn' : ''));
      var wrap = el('span', cls);
      if (o.ring) wrap.setAttribute('data-ring', String(o.ring));
      wrap.setAttribute('data-pct', String(Math.round(view)));
      wrap.style.width = size + 'px';
      wrap.style.height = size + 'px';
      var NS = 'http://www.w3.org/2000/svg';
      var svg = doc.createElementNS(NS, 'svg');
      svg.setAttribute('viewBox', '0 0 ' + size + ' ' + size);
      svg.setAttribute('aria-hidden', 'true');
      svg.setAttribute('focusable', 'false');
      function circle(className, dash) {
        var c = doc.createElementNS(NS, 'circle');
        c.setAttribute('class', className);
        c.setAttribute('cx', String(size / 2));
        c.setAttribute('cy', String(size / 2));
        c.setAttribute('r', String(r));
        c.setAttribute('stroke-width', String(stroke));
        if (dash !== undefined) {
          c.setAttribute('stroke-dasharray', dash.toFixed(2));
          c.setAttribute('stroke-dashoffset', Math.max(0, dash * (1 - view / 100)).toFixed(2));
        }
        return c;
      }
      svg.appendChild(circle('ag-ring-track'));
      svg.appendChild(circle('ag-ring-value', circ));
      wrap.appendChild(svg);
      return wrap;
    }

    // 上下文占用：只读 service.getContext 的 context 字段；与 token 预算分开。
    function contextMeterFor(id) {
      if (!id) return null;
      var snapshot = state.context[id];
      var c = snapshot && snapshot.context;
      if (!c || typeof c !== 'object') return null;
      var used = finiteNumber(c.projectedTokens);
      if (used === null) used = finiteNumber(c.estimatedTokens);
      var win = finiteNumber(c.contextWindow);
      if (!(win !== null && win > 0)) win = null;
      var ratio = finiteNumber(c.pressureRatio);
      var pct = null;
      if (win !== null) {
        if (ratio !== null) pct = ratio * 100;
        else if (used !== null) pct = (used / win) * 100;
      }
      var cachePct = null;
      if (snapshot.cache && typeof snapshot.cache.hitRate === 'number' && isFinite(snapshot.cache.hitRate)) {
        cachePct = snapshot.cache.hitRate * 100;
      }
      // 没有窗口或没有可用占比时不画环；仅保留已用量供信息条显示。
      if (used === null && pct === null) return null;
      return { used: used, window: win, pct: (win !== null && used !== null) ? pct : null, cachePct: cachePct };
    }

    // 子代理 token 有效预算：只用 event 已落盘的 tokenBudget/tokensUsed/tokensRemaining/budgetBasis。
    function subagentBudgetInfo(sa) {
      if (!sa || typeof sa !== 'object') return null;
      var err = (sa.error && typeof sa.error === 'object') ? sa.error : null;
      var effective = sa.budgetBasis === 'effective' || !!(err && err.budgetBasis === 'effective');
      if (!effective) return null; // 旧口径不画“有效预算”环，避免误导。
      var budget = finiteNumber(sa.tokenBudget);
      if ((budget === null || budget <= 0) && err) {
        var budgetFromError = finiteNumber(err.budgetTokens);
        if (budgetFromError !== null && budgetFromError > 0) budget = budgetFromError;
      }
      var used = finiteNumber(sa.tokensUsed);
      if (used === null && err) used = finiteNumber(err.spentTokens);
      if (budget === null || budget <= 0 || used === null) return null;
      var remaining = finiteNumber(sa.tokensRemaining);
      if (remaining === null) remaining = Math.max(0, budget - used);
      return {
        budget: budget,
        used: used,
        remaining: remaining,
        pct: (used / budget) * 100
      };
    }

    function teamBudgetSummary(list) {
      if (!Array.isArray(list) || !list.length) return null;
      var used = 0;
      var budget = 0;
      var count = 0;
      for (var i = 0; i < list.length; i++) {
        var info = subagentBudgetInfo(list[i]);
        if (!info) continue;
        used += info.used;
        budget += info.budget;
        count++;
      }
      if (!count || !(budget > 0)) return null;
      return { count: count, used: used, budget: budget, pct: (used / budget) * 100 };
    }

    function readWorkspaceId() {
      try {
        var activeId = state.activeId;
        var bound = activeId ? state.workspaceBindings[activeId] : null;
        if (bound && typeof bound.spaceId === 'string' && bound.spaceId) {
          return formatWorkspaceLabel(bound.spaceId, bound.rootPath);
        }
        if (activeId) {
          var hasOwnBinding = Object.prototype.hasOwnProperty.call(state.workspaceBindings, activeId);
          if (!hasOwnBinding && typeof service.getWorkspaceBinding === 'function') {
            // 当前会话自己的绑定还没读到：先显示读取中，避免回退到宿主/其他会话的工作区造成串台。
            return '读取中…';
          }
          if (hasOwnBinding && typeof service.getWorkspaceBinding === 'function') return '—';
        }
        var viewing = null;
        if (runtime.host && typeof runtime.host.getWorkspace === 'function') {
          var w = runtime.host.getWorkspace();
          if (w && typeof w.activeWorkspaceId === 'string' && w.activeWorkspaceId) viewing = w.activeWorkspaceId;
        }
        if (runtime.host && typeof runtime.host.activeWorkspaceId === 'function') {
          var a = runtime.host.activeWorkspaceId();
          if (typeof a === 'string' && a) return (viewing && viewing !== a) ? (formatWorkspaceLabel(a, '/') + ' · 查看 ' + viewing) : formatWorkspaceLabel(a, '/');
        }
        if (viewing) return viewing;
      } catch (_e2) {}
      return '—';
    }

    /* ----------------------------- 静态外壳 ----------------------------- */

    function buildSettingsInput(type, placeholder, opts) {
      var o = opts || {};
      var inp = el('input');
      inp.type = type;
      if (placeholder) inp.placeholder = placeholder;
      inp.setAttribute('autocomplete', o.autocomplete || 'off');
      if (o.spellcheck !== false) inp.setAttribute('spellcheck', 'false');
      inp.setAttribute('autocapitalize', 'off');
      if (o.inputmode) inp.setAttribute('inputmode', o.inputmode);
      if (o.min !== undefined) inp.setAttribute('min', String(o.min));
      if (o.max !== undefined) inp.setAttribute('max', String(o.max));
      if (o.step !== undefined) inp.setAttribute('step', String(o.step));
      if (o.maxlength) inp.maxLength = o.maxlength;
      if (o.aria) inp.setAttribute('aria-label', o.aria);
      return inp;
    }

    function buildSettingsSelect(placeholder, aria) {
      var sel = el('select', 'ag-select');
      if (aria) sel.setAttribute('aria-label', aria);
      var ph = el('option', '', placeholder || '');
      ph.value = '';
      ph.disabled = true;
      ph.selected = true;
      sel.appendChild(ph);
      return sel;
    }

    function fieldWrap(labelText, content, hintText, isCheck) {
      var wrap = el(isCheck ? 'label' : 'div', 'ag-field');
      if (labelText) wrap.appendChild(el('span', isCheck ? 'ag-check-field' : 'ag-field-label', labelText));
      wrap.appendChild(content);
      if (hintText) wrap.appendChild(el('span', 'ag-field-hint', hintText));
      return wrap;
    }

    function buildSessionsSheet() {
      var sheet = el('aside', 'ag-sheet ag-sessions');
      sheet.hidden = true;
      sheet.setAttribute('role', 'dialog');
      sheet.setAttribute('aria-label', '会话列表');
      var head = el('div', 'ag-sheet-head');
      head.appendChild(el('div', 'ag-sheet-title', '会话'));
      head.appendChild(el('span', 'ag-scope-pill session', '会话级'));
      var actions = el('div', 'ag-sheet-actions');
      var newBtn = button('+ 新建', 'ag-btn primary', 'new-session');
      newBtn.style.minHeight = '32px';
      newBtn.style.fontSize = '12px';
      actions.appendChild(newBtn);
      actions.appendChild(iconButton('×', 'close-panel', '关闭会话列表'));
      head.appendChild(actions);

      var tools = el('div', 'ag-sheet-tools');
      var search = el('input', 'ag-search');
      search.type = 'search';
      search.placeholder = '搜索会话标题或 ID…';
      search.setAttribute('aria-label', '搜索会话');
      search.setAttribute('autocomplete', 'off');
      var archiveLabel = el('label', 'ag-check');
      var archiveCheck = el('input');
      archiveCheck.type = 'checkbox';
      archiveCheck.setAttribute('aria-label', '显示已归档会话');
      archiveLabel.appendChild(archiveCheck);
      archiveLabel.appendChild(el('span', '', '显示已归档'));
      tools.appendChild(search);
      tools.appendChild(archiveLabel);

      var list = el('div', 'ag-session-list');
      var note = el('div', 'ag-sheet-note', '会话保存在浏览器本地，不写入工作区文件；归档/删除会话不会删除工作区文件或 devtool 审计。');
      sheet.appendChild(head);
      sheet.appendChild(tools);
      sheet.appendChild(list);
      sheet.appendChild(note);

      nodes.sessionsSheet = sheet;
      nodes.sessionsList = list;
      nodes.searchInput = search;
      nodes.archiveCheck = archiveCheck;
      nodes.newSessionBtn = newBtn;

      search.addEventListener('input', function () {
        if (state.renamingId) {
          // 搜索条件变化时取消未完成的行内重命名，避免列表被冻结。
          state.renamingId = null;
          state.renameDraft = '';
        }
        state.query = search.value || '';
        renderSessionsList();
      });
      archiveCheck.addEventListener('change', function () {
        if (state.renamingId) {
          state.renamingId = null;
          state.renameDraft = '';
        }
        state.showArchived = archiveCheck.checked === true;
        renderSessionsList();
        loadSessions();
      });
      return sheet;
    }

    function buildTasksSheet() {
      var sheet = el('aside', 'ag-sheet ag-tasks');
      sheet.hidden = true;
      sheet.setAttribute('role', 'dialog');
      sheet.setAttribute('aria-label', '任务');
      var head = el('div', 'ag-sheet-head');
      head.appendChild(el('div', 'ag-sheet-title', '任务'));
      head.appendChild(el('span', 'ag-scope-pill session', '当前会话'));
      var actions = el('div', 'ag-sheet-actions');
      actions.appendChild(iconButton('×', 'close-panel', '关闭任务面板'));
      head.appendChild(actions);
      var body = el('div', 'ag-sheet-body');
      sheet.appendChild(head);
      sheet.appendChild(body);
      nodes.tasksSheet = sheet;
      nodes.tasksTabs = null;
      nodes.tasksBody = body;
      return sheet;
    }

    function buildSessionControlsSheet() {
      var sheet = el('aside', 'ag-sheet ag-controls');
      sheet.hidden = true;
      sheet.setAttribute('role', 'dialog');
      sheet.setAttribute('aria-label', '会话控制');
      var head = el('div', 'ag-sheet-head');
      head.appendChild(el('div', 'ag-sheet-title', '会话控制'));
      head.appendChild(el('span', 'ag-scope-pill session', '会话级 + 全局分区'));
      var actions = el('div', 'ag-sheet-actions');
      actions.appendChild(iconButton('×', 'close-panel', '关闭会话控制'));
      head.appendChild(actions);
      var body = el('div', 'ag-sheet-body');
      sheet.appendChild(head);
      sheet.appendChild(body);
      nodes.controlsSheet = sheet;
      nodes.controlsBody = body;
      return sheet;
    }

    function buildUsageSheet() {
      var sheet = el('aside', 'ag-sheet ag-usage');
      sheet.hidden = true;
      sheet.setAttribute('role', 'dialog');
      sheet.setAttribute('aria-label', '用量与缓存');
      var head = el('div', 'ag-sheet-head');
      head.appendChild(el('div', 'ag-sheet-title', '用量 / 缓存'));
      var actions = el('div', 'ag-sheet-actions');
      actions.appendChild(button('刷新', 'ag-btn mini', 'usage-refresh'));
      actions.appendChild(iconButton('×', 'close-panel', '关闭用量面板'));
      head.appendChild(actions);
      var body = el('div', 'ag-sheet-body');
      sheet.appendChild(head);
      sheet.appendChild(body);
      nodes.usageSheet = sheet;
      nodes.usageBody = body;
      return sheet;
    }

    function buildWorkspaceSheet() {
      var sheet = el('section', 'ag-sheet ag-workspace');
      sheet.hidden = true;
      sheet.setAttribute('role', 'dialog');
      sheet.setAttribute('aria-label', '会话工作区');
      var head = el('div', 'ag-sheet-head');
      head.appendChild(el('div', 'ag-sheet-title', '当前会话工作区'));
      head.appendChild(el('span', 'ag-scope-pill session', '仅当前会话'));
      var actions = el('div', 'ag-sheet-actions');
      actions.appendChild(iconButton('×', 'close-panel', '关闭工作区面板'));
      head.appendChild(actions);

      var tools = el('div', 'ag-sheet-tools');
      var spaceSelect = el('select', 'ag-select');
      spaceSelect.setAttribute('aria-label', '工作区所在空间');
      spaceSelect.addEventListener('change', function () {
        chooseWorkspaceSpace(spaceSelect.value);
      });
      tools.appendChild(fieldWrap('空间（Space）', spaceSelect, '空间是顶层存储；工作区是这个空间里的目录。特殊空间只能用于只读附加授权，不能设为普通工作区。'));
      var current = el('div', 'ag-ws-current');
      tools.appendChild(current);
      var actionsRow = el('div', 'ag-ws-actions');
      var useBtn = button('使用当前目录', 'ag-btn primary', null);
      var newDirBtn = button('新建文件夹', 'ag-btn', null);
      useBtn.addEventListener('click', useWorkspaceDirectory);
      newDirBtn.addEventListener('click', createWorkspaceFolder);
      actionsRow.appendChild(useBtn);
      actionsRow.appendChild(newDirBtn);
      tools.appendChild(actionsRow);
      var grantRow = el('div', 'ag-ws-actions');
      var grantReadBtn = button('授予当前目录只读', 'ag-btn', null);
      var grantRwBtn = button('授予当前目录读写', 'ag-btn', null);
      grantReadBtn.addEventListener('click', function () { addWorkspaceGrant('read'); });
      grantRwBtn.addEventListener('click', function () { addWorkspaceGrant('rw'); });
      grantRow.appendChild(grantReadBtn);
      grantRow.appendChild(grantRwBtn);
      tools.appendChild(el('div', 'ag-form-section-title', '附加目录授权（当前空间或其他空间）'));
      tools.appendChild(grantRow);

      var body = el('div', 'ag-sheet-body');
      var loading = el('div', 'ag-loading', '读取目录…');
      loading.hidden = true;
      var msg = el('div', 'ag-settings-msg');
      msg.hidden = true;
      var list = el('div', 'ag-ws-list');
      var grantsList = el('div', 'ag-ws-list');
      body.appendChild(loading);
      body.appendChild(msg);
      body.appendChild(list);
      body.appendChild(el('div', 'ag-form-section-title', '当前附加授权'));
      body.appendChild(grantsList);

      var note = el('div', 'ag-sheet-note', '工作区路径用空间内的逻辑路径；Agent 的读写路径必须留在工作区根或你授予的附加目录内。附加授权是叠加的；但“只读”授权会覆盖写权限（即使位于可写的工作区根内），要开放可写再改为读写。切换工作区只影响当前会话，子代理/队友继承队长的绑定。');
      sheet.appendChild(head);
      sheet.appendChild(tools);
      sheet.appendChild(body);
      sheet.appendChild(note);
      nodes.workspaceSheet = sheet;
      nodes.workspace = {
        sheet: sheet, spaceSelect: spaceSelect, current: current, useBtn: useBtn,
        newDirBtn: newDirBtn, grantReadBtn: grantReadBtn, grantRwBtn: grantRwBtn,
        loading: loading, msg: msg, list: list, grantsList: grantsList
      };
      return sheet;
    }

    function showWorkspaceError(err) {
      if (!nodes.workspace || !nodes.workspace.msg) return;
      var m = nodes.workspace.msg;
      if (!err) { m.hidden = true; m.textContent = ''; return; }
      m.hidden = false;
      m.className = 'ag-settings-msg error';
      m.textContent = '工作区操作失败：' + (fmtError(err) || String(err));
    }

    function renderWorkspaceBrowser() {
      if (!nodes.workspace || destroyed) return;
      var wb = state.workspaceBrowser;
      var f = nodes.workspace;
      if (!wb) return;
      var selectedSpace = null;
      for (var si = 0; si < wb.spaces.length; si++) {
        if (wb.spaces[si] && wb.spaces[si].id === wb.spaceId) { selectedSpace = wb.spaces[si]; break; }
      }
      var canUseMain = !!(selectedSpace && selectedSpace.selectable);
      f.loading.hidden = !wb.loading;
      f.useBtn.disabled = !!wb.loading || !wb.spaceId || !canUseMain;
      f.newDirBtn.disabled = !!wb.loading || !wb.spaceId || !canUseMain;
      f.grantReadBtn.disabled = !!wb.loading || !wb.spaceId;
      f.grantRwBtn.disabled = !!wb.loading || !wb.spaceId || !canUseMain;
      f.spaceSelect.disabled = !!wb.loading || !wb.spaces.length;
      f.list.textContent = '';
      f.grantsList.textContent = '';
      var grants = Array.isArray(wb.grants) ? wb.grants : [];
      if (!grants.length) {
        f.grantsList.appendChild(el('div', 'ag-form-note', '没有附加授权。需要访问当前空间或其他空间的额外目录时，在此手动授予。'));
      }
      for (var gi = 0; gi < grants.length; gi++) {
        (function (grant) {
          var row = el('div', 'ag-ws-grant');
          var text = formatWorkspaceLabel(grant.spaceId, grant.rootPath) +
            '（' + (grant.mode === 'rw' ? '读写' : '只读') + '）';
          row.appendChild(el('span', '', text));
          var rm = button('移除', 'ag-btn mini', null);
          rm.addEventListener('click', function () { removeWorkspaceGrant(grant); });
          row.appendChild(rm);
          f.grantsList.appendChild(row);
        })(grants[gi]);
      }
      if (wb.loading) {
        f.current.textContent = '空间：' + (wb.spaceId || '—') + ' · 目录：' + (wb.path || '/');
        return;
      }
      if (wb.error) {
        showWorkspaceError(wb.error);
        f.current.textContent = '空间：' + (wb.spaceId || '—') + ' · 目录：' + (wb.path || '/');
        return;
      }
      showWorkspaceError(null);
      f.current.textContent = '空间：' + (wb.spaceId || '—') + ' · 目录：' + (wb.path || '/');
      if (wb.path !== '/') {
        var up = button('.. 上一级', 'ag-ws-row', null);
        up.addEventListener('click', function () {
          var parts = String(wb.path || '/').split('/').filter(Boolean);
          parts.pop();
          loadWorkspaceDirectories(wb.spaceId, parts.length ? '/' + parts.join('/') : '/');
        });
        f.list.appendChild(up);
      }
      if (!wb.dirs.length) {
        f.list.appendChild(el('div', 'ag-form-note', '此目录下没有子目录；可以直接“使用当前目录”，或新建文件夹。'));
      }
      for (var i = 0; i < wb.dirs.length; i++) {
        (function (dir) {
          var row = button('📁 ' + (dir.name || dir.path), 'ag-ws-row', null);
          row.addEventListener('click', function () { loadWorkspaceDirectories(wb.spaceId, dir.path); });
          f.list.appendChild(row);
        })(wb.dirs[i]);
      }
    }

    async function loadWorkspaceDirectories(spaceId, path) {
      if (!state.workspaceBrowser || !spaceId) return;
      state.workspaceBrowser.spaceId = spaceId;
      state.workspaceBrowser.path = path || '/';
      state.workspaceBrowser.loading = true;
      state.workspaceBrowser.error = null;
      renderWorkspaceBrowser();
      try {
        var result = await runtime.listWorkspaceDirectories(spaceId, path || '/');
        if (destroyed || !state.workspaceBrowser) return;
        state.workspaceBrowser.spaceId = result.spaceId;
        state.workspaceBrowser.path = result.path || '/';
        state.workspaceBrowser.dirs = Array.isArray(result.dirs) ? result.dirs : [];
      } catch (err) {
        if (destroyed || !state.workspaceBrowser) return;
        state.workspaceBrowser.error = err;
      }
      state.workspaceBrowser.loading = false;
      renderWorkspaceBrowser();
    }

    async function chooseWorkspaceSpace(spaceId) {
      if (!state.workspaceBrowser || !spaceId) return;
      await loadWorkspaceDirectories(spaceId, '/');
    }

    async function openWorkspacePanel() {
      if (destroyed) return;
      if (!state.activeId) {
        notify('请先打开或新建一个会话', 'warn');
        return;
      }
      if (!runtime || typeof runtime.listWorkspaceOptions !== 'function') {
        notify('当前 Agent 不支持工作区选择', 'error');
        return;
      }
      var browser = {
        spaces: [], spaceId: '', path: '/', dirs: [], grants: [], loading: true, error: null
      };
      state.workspaceBrowser = browser;
      showPanel('workspace');
      renderWorkspaceBrowser();
      try {
        var binding = null;
        if (typeof runtime.getWorkspaceBinding === 'function') {
          try { binding = await runtime.getWorkspaceBinding(state.activeId); } catch (_eBind) { binding = null; }
        }
        var grants = [];
        if (typeof runtime.getWorkspaceGrants === 'function') {
          try { grants = await runtime.getWorkspaceGrants(state.activeId); } catch (_eGrants) { grants = []; }
        }
        if (destroyed || state.workspaceBrowser !== browser) return;
        browser.grants = Array.isArray(grants) ? grants : [];
        var spaces = await runtime.listWorkspaceOptions();
        if (destroyed || state.workspaceBrowser !== browser) return;
        browser.spaces = (Array.isArray(spaces) ? spaces : []).filter(function (s) { return s && s.id; });
        var selectedSpace = binding && browser.spaces.some(function (s) { return s.id === binding.spaceId; })
          ? browser.spaces.filter(function (s) { return s.id === binding.spaceId; })[0]
          : (browser.spaces.filter(function (s) { return s.selectable; })[0] || browser.spaces[0]);
        var selected = selectedSpace ? selectedSpace.id : '';
        browser.spaceId = selected;
        browser.path = binding && selected === binding.spaceId ? (binding.rootPath || '/') : '/';
        if (!selected) {
          browser.loading = false;
          browser.error = new Error('没有可用空间');
          renderWorkspaceBrowser();
          return;
        }
        var sel = nodes.workspace.spaceSelect;
        sel.textContent = '';
        for (var i = 0; i < browser.spaces.length; i++) {
          var sp = browser.spaces[i];
          var label = sp.name || sp.id;
          if (sp.special) label += '（只读）';
          var opt = el('option', '', label);
          opt.value = sp.id;
          sel.appendChild(opt);
        }
        sel.value = selected;
        await loadWorkspaceDirectories(selected, browser.path);
      } catch (err) {
        browser.loading = false;
        browser.error = err;
        renderWorkspaceBrowser();
      }
    }

    async function useWorkspaceDirectory() {
      var wb = state.workspaceBrowser;
      if (!wb || !wb.spaceId || !state.activeId) return;
      var before = readWorkspaceId();
      try {
        var binding = await runtime.setWorkspaceBinding(state.activeId, {
          spaceId: wb.spaceId, rootPath: wb.path || '/'
        });
        state.workspaceBindings[state.activeId] = binding;
        var after = formatWorkspaceLabel(binding.spaceId, binding.rootPath);
        notify('工作区已切换（仅当前会话）：' + before + ' → ' + after + '；队友继承队长绑定', 'ok');
        closePanel();
        await loadActiveProjection();
        updateSubInfo();
        refreshInstructionsStatus();
      } catch (err) {
        notify('切换工作区失败：' + fmtError(err), 'error');
      }
    }

    async function refreshWorkspaceGrants() {
      if (!state.workspaceBrowser || !state.activeId || typeof runtime.getWorkspaceGrants !== 'function') return;
      try {
        var grants = await runtime.getWorkspaceGrants(state.activeId);
        if (destroyed || !state.workspaceBrowser) return;
        state.workspaceBrowser.grants = Array.isArray(grants) ? grants : [];
        renderWorkspaceBrowser();
      } catch (err) {
        notify('读取附加授权失败：' + fmtError(err), 'error');
      }
    }

    async function addWorkspaceGrant(mode) {
      var wb = state.workspaceBrowser;
      if (!wb || !wb.spaceId || !state.activeId) return;
      try {
        await runtime.addWorkspaceGrant(state.activeId, {
          spaceId: wb.spaceId,
          rootPath: wb.path || '/',
          mode: mode === 'rw' ? 'rw' : 'read'
        });
        notify('已添加附加授权：' + formatWorkspaceLabel(wb.spaceId, wb.path) +
          '（' + (mode === 'rw' ? '读写' : '只读') + '）', 'ok');
        await refreshWorkspaceGrants();
      } catch (err) {
        notify('添加附加授权失败：' + fmtError(err), 'error');
      }
    }

    async function removeWorkspaceGrant(grant) {
      if (!grant || !state.activeId || !state.workspaceBrowser) return;
      try {
        await runtime.removeWorkspaceGrant(state.activeId, {
          spaceId: grant.spaceId, rootPath: grant.rootPath
        });
        notify('已移除附加授权', 'ok');
        await refreshWorkspaceGrants();
      } catch (err) {
        notify('移除附加授权失败：' + fmtError(err), 'error');
      }
    }

    async function createWorkspaceFolder() {
      var wb = state.workspaceBrowser;
      if (!wb || !wb.spaceId) return;
      var name = '';
      try {
        name = (typeof window !== 'undefined' && typeof window.prompt === 'function')
          ? String(window.prompt('新建文件夹名称', '') || '')
          : '';
      } catch (_ePrompt) { name = ''; }
      name = name.trim();
      if (!name) return;
      if (name === '.' || name === '..' || /[\\\\/]/.test(name) || name.indexOf('\u0000') !== -1) {
        notify('文件夹名称不能包含斜杠或 ..', 'error');
        return;
      }
      var next = (wb.path === '/' ? '' : wb.path) + '/' + name;
      try {
        await runtime.createWorkspaceDirectory(wb.spaceId, next);
        notify('已创建文件夹', 'ok');
        await loadWorkspaceDirectories(wb.spaceId, wb.path || '/');
      } catch (err) {
        notify('新建文件夹失败：' + fmtError(err), 'error');
      }
    }

    function buildSettingsSheet() {
      var sheet = el('section', 'ag-sheet ag-settings');
      sheet.hidden = true;
      sheet.setAttribute('role', 'dialog');
      sheet.setAttribute('aria-label', '全局设置（模型、Provider、指令）');
      var head = el('div', 'ag-sheet-head');
      head.appendChild(el('div', 'ag-sheet-title', '全局设置'));
      head.appendChild(el('span', 'ag-scope-pill global', '全局 · 所有会话'));
      var actions = el('div', 'ag-sheet-actions');
      actions.appendChild(iconButton('×', 'close-panel', '关闭设置'));
      head.appendChild(actions);

      var body = el('div', 'ag-sheet-body');
      var loading = el('div', 'ag-loading');
      loading.hidden = true;
      loading.appendChild(el('span', 'ag-spinner'));
      loading.appendChild(el('span', '', '正在读取设置…'));
      var loadError = el('div', 'ag-settings-msg error');
      loadError.hidden = true;
      var form = el('div', 'ag-form');
      form.appendChild(el('div', 'ag-scope-banner global',
        '全局 / 当前页面：模型 Provider、API Key、全局指令与思考模式会影响所有会话，不属于某一个会话。'));

      var missing = el('div', 'ag-field-hint warn');
      missing.hidden = true;
      var msg = el('div', 'ag-settings-msg');
      msg.hidden = true;
      form.appendChild(missing);
      form.appendChild(msg);

      var pn = buildSettingsInput('text', 'openai-compatible', { maxlength: 120 });
      var base = buildSettingsInput('url', 'https://api.deepseek.com', { inputmode: 'url', maxlength: 2000 });
      var model = buildSettingsInput('text', '例如 deepseek-chat', { maxlength: 300 });
      var baseSelect = buildSettingsSelect('选择常用 API 地址（手填见下方）', '常用 API 地址');
      BASE_URL_PRESETS.forEach(function (preset) {
        var opt = el('option', '', preset.name + ' · ' + preset.url);
        opt.value = preset.url;
        baseSelect.appendChild(opt);
      });
      var modelSelect = buildSettingsSelect('自动探测到的模型（手填见下方）', '自动探测到的模型');
      var modelDiscoveryHint = el('span', 'ag-field-hint', '保存 Base URL 与 API Key 后自动探测 /models；下方可手动填写。');
      var maxOut = buildSettingsInput('number', '自动（DeepSeek 256000）', { inputmode: 'numeric', min: 1, max: 1000000, step: 1 });
      var ctx = buildSettingsInput('number', '自动（DeepSeek 1048576）', { inputmode: 'numeric', min: 1, max: 100000000, step: 1 });
      var img = el('input');
      img.type = 'checkbox';
      img.setAttribute('aria-label', '模型是否支持图片输入');
      var imgLimit = buildSettingsInput('number', '默认 8（1–32）', { inputmode: 'numeric', min: 1, max: 32, step: 1 });
      var temp = buildSettingsInput('text', '留空使用默认', { inputmode: 'decimal', maxlength: 10 });
      var thinking = el('select', 'ag-select');
      thinking.setAttribute('aria-label', '思考模式');
      [
        ['auto', '自动（服务商默认）'],
        ['off', '关闭思考'],
        ['low', '开启 · 低'],
        ['high', '开启 · 高（默认）'],
        ['max', '开启 · 最高']
      ].forEach(function (pair) {
        var opt = el('option', '', pair[1]);
        opt.value = pair[0];
        thinking.appendChild(opt);
      });
      var priceCurrency = buildSettingsInput('text', '例如 USD / CNY', { maxlength: 12 });
      var priceInput = buildSettingsInput('text', '可选', { inputmode: 'decimal', maxlength: 16 });
      var priceOutput = buildSettingsInput('text', '可选', { inputmode: 'decimal', maxlength: 16 });
      var priceCacheRead = buildSettingsInput('text', '可选', { inputmode: 'decimal', maxlength: 16 });
      var priceCacheWrite = buildSettingsInput('text', '可选', { inputmode: 'decimal', maxlength: 16 });

      var keyInput = buildSettingsInput('password', '输入 Provider API Key', { autocomplete: 'new-password', maxlength: 4096 });
      var keyStatus = el('span', 'ag-key-status missing', '未配置');
      var keyClear = button('清除', 'ag-btn mini', 'settings-clear-key');
      keyClear.setAttribute('data-scope', 'provider');
      var webKeyInput = buildSettingsInput('password', '输入联网用 DeepSeek API Key', { autocomplete: 'new-password', maxlength: 4096 });
      var webKeyStatus = el('span', 'ag-key-status missing', '未配置');
      var webKeyClear = button('清除', 'ag-btn mini', 'settings-clear-key');
      webKeyClear.setAttribute('data-scope', 'web');

      form.appendChild(el('div', 'ag-form-section-title', '连接'));
      form.appendChild(fieldWrap('Provider 显示名', pn, '用于界面显示与诊断；默认 openai-compatible。'));
      var baseField = el('div', 'ag-field');
      baseField.appendChild(el('span', 'ag-field-label', 'Base URL（必填）'));
      baseField.appendChild(baseSelect);
      baseField.appendChild(base);
      baseField.appendChild(el('span', 'ag-field-hint', '常用地址只是快捷填充，不会自动探测；也可直接手填。'));
      form.appendChild(baseField);
      var modelField = el('div', 'ag-field');
      modelField.appendChild(el('span', 'ag-field-label', '模型名（必填）'));
      modelField.appendChild(modelSelect);
      modelField.appendChild(model);
      modelField.appendChild(modelDiscoveryHint);
      modelField.appendChild(el('span', 'ag-field-hint', '下拉选模型会立即保存选择；打字修改作为手动保底，点保存时写入。'));
      form.appendChild(modelField);
      var provKeyRow = el('div', 'ag-key-row');
      provKeyRow.appendChild(keyInput);
      provKeyRow.appendChild(keyStatus);
      provKeyRow.appendChild(keyClear);
      form.appendChild(fieldWrap('Provider API Key', provKeyRow, '按 Base URL 对应的 API 分别保存；只显示当前 API 是否已配置，不显示明文或前后缀；留空保存 = 保持当前 API 的 Key。'));

      form.appendChild(el('div', 'ag-form-section-title', '输出与上下文'));
      form.appendChild(fieldWrap('最大输出 token', maxOut, '留空=自动：DeepSeek（按 Provider 名/Base URL 识别）默认 256000；其他 Provider 不发送 max_tokens，用其默认。可手填 1..1000000 覆盖。'));
      form.appendChild(fieldWrap('上下文窗口', ctx, '留空=自动（DeepSeek 1048576）；用于显示与后续上下文治理。可手填正整数。'));
      var imgWrap = el('label', 'ag-check-field');
      imgWrap.appendChild(img);
      imgWrap.appendChild(el('span', '', '模型支持图片输入（开启后 read_image 才注入原生图片块；关闭时 read_image 报 MODEL_DOES_NOT_SUPPORT_IMAGES）'));
      form.appendChild(imgWrap);
      form.appendChild(el('span', 'ag-field-hint', '图片输入是模型/Provider 能力，与浏览器能否截图无关；浏览器 HTML 截图能力在开发工具“设置 → 本机能力”查看。模型不支持图片时，截图仍可保存，但 AI 看不到内容。'));
      form.appendChild(fieldWrap('每请求图片上限（可选）', imgLimit, '默认 8。只限制单次模型请求附加的最近图片数（含 screenshot_html 与 read_image），不限制截图调用次数；重型任务可调到 16/32。留空/清空=默认 8。'));
      form.appendChild(fieldWrap('温度（可选）', temp, '0..2；留空使用 Provider 默认值。'));
      form.appendChild(fieldWrap('思考模式（DeepSeek 系）', thinking, '自动=服务商默认（DeepSeek 默认开启思考、effort=high）；关闭=非思考；低/高/最高=开启并设置 reasoning_effort。仅对 DeepSeek 系 Provider 生效，切换后立即保存。'));

      form.appendChild(el('div', 'ag-form-section-title', '用量计价（可选）'));
      form.appendChild(el('div', 'ag-form-note', '用于「用量」页估算成本。填写“每百万 tokens”的单价；输入/输出/缓存读/缓存写四项都填才会计算，未收费填 0。币种只用于显示。'));
      form.appendChild(fieldWrap('币种（仅显示）', priceCurrency, '例如 USD、CNY。'));
      form.appendChild(fieldWrap('输入单价 / 百万 tokens', priceInput, '未缓存输入 token 的单价。'));
      form.appendChild(fieldWrap('输出单价 / 百万 tokens', priceOutput, '输出 token 的单价。'));
      form.appendChild(fieldWrap('缓存读单价 / 百万 tokens', priceCacheRead, 'Provider 报告的缓存命中 token 单价。'));
      form.appendChild(fieldWrap('缓存写单价 / 百万 tokens', priceCacheWrite, 'Provider 报告的缓存写 token 单价；没有该字段时填 0。'));

      form.appendChild(el('div', 'ag-form-section-title', '全局项目指令（AGENTS.md）'));
      var instrSection = el('div', 'ag-field');
      var instrStatus = el('div', 'ag-field-hint', '全局指令：读取中…');
      var instrInput = el('textarea', 'ag-input ag-instructions-input');
      instrInput.rows = 6;
      instrInput.placeholder = '全局 AGENTS.md（可选）：对所有会话和工作区生效；不会写入工作区文件。';
      instrInput.setAttribute('aria-label', '全局 AGENTS.md 指令');
      instrInput.setAttribute('autocomplete', 'off');
      var instrActions = el('div', 'ag-form-actions');
      var instrSave = button('保存全局指令', 'ag-btn', 'instructions-save');
      instrActions.appendChild(instrSave);
      instrSection.appendChild(instrStatus);
      instrSection.appendChild(instrInput);
      instrSection.appendChild(instrActions);
      instrSection.appendChild(el('span', 'ag-field-hint',
        '这里只编辑全局 AGENTS.md：对所有会话和工作区生效，不会写入工作区文件。工作区根 /AGENTS.md 由文件树编辑，并在下一次请求自动加载（不是 README）；README 需要显式 workspace_read。保存后下一次请求生效；不要写入 API Key 或其他密钥。'));
      form.appendChild(instrSection);
      form.appendChild(el('div', 'ag-form-note',
        '设置页只保留全局配置（影响所有会话）。压缩上下文在输入框上方快捷栏，也可在用量面板打开；当前会话 AGENTS.md 状态/来源/刷新与会话级开发者模式开关，在顶部信息条展开后的「会话控制」入口（都是会话级，不再是全局/当前页面开关）。信息条上的“开发者：开/关”芯片也会显示并切换当前会话的开发者模式。切换当前会话工作区/附加目录授权由用户在顶部信息条展开后的「工作区」入口或“更换工作区”按钮操作，仅影响当前会话（Agent 不能切换工作区）。'));

      form.appendChild(el('div', 'ag-form-section-title', '渲染 playbook（只读）'));
      var pbSection = el('div', 'ag-field');
      var pbStatus = el('div', 'ag-field-hint', '默认工作区 /docs/render-playbook.md：尚未读取');
      var pbText = el('textarea', 'ag-input ag-playbook-text');
      pbText.rows = 8;
      pbText.readOnly = true;
      pbText.setAttribute('aria-label', '渲染 playbook（只读）');
      pbText.setAttribute('spellcheck', 'false');
      pbText.placeholder = '点击“重新读取”查看默认工作区里的渲染 playbook（只读）。';
      var pbActions = el('div', 'ag-form-actions');
      var pbRefresh = button('重新读取', 'ag-btn mini', 'settings-playbook-refresh');
      var pbCopy = button('复制全文', 'ag-btn mini', 'settings-playbook-copy');
      pbCopy.disabled = true;
      var pbRestore = button('恢复内置 playbook', 'ag-btn mini', 'settings-playbook-restore');
      pbRestore.hidden = true;
      pbActions.appendChild(pbRefresh);
      pbActions.appendChild(pbCopy);
      pbActions.appendChild(pbRestore);
      pbSection.appendChild(pbStatus);
      pbSection.appendChild(pbText);
      pbSection.appendChild(pbActions);
      pbSection.appendChild(el('span', 'ag-field-hint',
        '只读；不会修改工作区文件。这里显示默认工作区的 playbook，AI 按需读取；用户改过的 playbook 不会被种子覆盖。示例文件（index.html/styles.css/app.js/README.md）只在首次安装生成，不会自动更新；playbook 未改动时才随版本升级。'));
      form.appendChild(pbSection);

      form.appendChild(el('div', 'ag-form-section-title', '联网（DeepSeek）'));
      var webKeyRow = el('div', 'ag-key-row');
      webKeyRow.appendChild(webKeyInput);
      webKeyRow.appendChild(webKeyStatus);
      webKeyRow.appendChild(webKeyClear);
      form.appendChild(fieldWrap('联网用 DeepSeek API Key', webKeyRow, '用于 web_search / web_fetch，与 Provider API Key 分开保存；留空保存 = 保持已有 Key。'));

      form.appendChild(el('div', 'ag-form-section-title', 'API 管理'));
      var apiManageHint = el('div', 'ag-form-note', '当前只激活一份 API 配置（Base URL/模型）；再次保存会覆盖它。不同 API 的 Provider Key 分开保存，可单独删除。');
      form.appendChild(apiManageHint);
      var savedApis = el('div', 'ag-api-list');
      form.appendChild(savedApis);
      var apiManageActions = el('div', 'ag-form-actions');
      var deleteApiBtn = button('删除当前 API（含 Key）', 'ag-btn danger', 'provider-api-delete');
      deleteApiBtn.disabled = true;
      apiManageActions.appendChild(deleteApiBtn);
      form.appendChild(apiManageActions);

      form.appendChild(el('div', 'ag-form-note', '测试连接使用已保存配置，只请求 /models，不生成文本，但可能产生一次网络请求/少量费用。修改配置后请先保存再测试。'));

      var testResult = el('div', 'ag-test-result');
      testResult.hidden = true;
      form.appendChild(testResult);

      var formActions = el('div', 'ag-form-actions');
      var testBtn = button('测试连接', 'ag-btn', 'settings-test');
      var saveBtn = button('保存', 'ag-btn primary', 'settings-save');
      var closeBtn = button('关闭', 'ag-btn', 'close-panel');
      formActions.appendChild(testBtn);
      formActions.appendChild(saveBtn);
      formActions.appendChild(closeBtn);
      form.appendChild(formActions);

      body.appendChild(loading);
      body.appendChild(loadError);
      body.appendChild(form);

      var note = el('div', 'ag-sheet-note', '不同 API（Base URL）的 Provider Key 分开保存；API Key 只作为密码输入传给运行时，保存后清空输入框；不回显、不导出。配置与密钥保存在 agent 自己的设置库。');
      sheet.appendChild(head);
      sheet.appendChild(body);
      sheet.appendChild(note);

      nodes.settingsSheet = sheet;
      nodes.settings = {
        sheet: sheet, body: body, loading: loading, loadError: loadError, form: form,
        missing: missing, msg: msg, testResult: testResult,
        pn: pn, base: base, baseSelect: baseSelect, model: model, modelSelect: modelSelect,
        modelDiscoveryHint: modelDiscoveryHint, maxOut: maxOut, ctx: ctx, img: img, imgLimit: imgLimit, temp: temp,
        thinking: thinking,
        priceCurrency: priceCurrency, priceInput: priceInput, priceOutput: priceOutput,
        priceCacheRead: priceCacheRead, priceCacheWrite: priceCacheWrite,
        keyInput: keyInput, keyStatus: keyStatus, keyClear: keyClear,
        webKeyInput: webKeyInput, webKeyStatus: webKeyStatus, webKeyClear: webKeyClear,
        savedApis: savedApis, deleteApiBtn: deleteApiBtn,
        instrStatus: instrStatus, instrInput: instrInput, instrSave: instrSave,
        playbookStatus: pbStatus, playbookText: pbText, playbookCopy: pbCopy, playbookRefresh: pbRefresh, playbookRestore: pbRestore,
        testBtn: testBtn, saveBtn: saveBtn, closeBtn: closeBtn
      };

      function onSettingsChanged() {
        if (state.settingsBusy === 'save') return;
        state.formDirty = true;
        if (state.open) syncSettingsStatus();
      }
      [pn, base, model, maxOut, ctx, temp, keyInput, webKeyInput,
        priceCurrency, priceInput, priceOutput, priceCacheRead, priceCacheWrite].forEach(function (inp) {
        inp.addEventListener('input', onSettingsChanged);
      });
      instrInput.addEventListener('input', function () {
        state.instructionsDirty = true;
        syncSettingsStatus();
      });
      baseSelect.addEventListener('change', function () {
        if (!baseSelect.value) return;
        base.value = baseSelect.value;
        onSettingsChanged();
        updateModelDiscoveryHint();
        renderModelOptions();
      });
      base.addEventListener('input', function () {
        syncBaseSelect();
        updateModelDiscoveryHint();
        renderModelOptions();
      });
      modelSelect.addEventListener('change', function () {
        if (!modelSelect.value) return;
        model.value = modelSelect.value;
        onSettingsChanged();
        persistModelSelection(model.value);
      });
      model.addEventListener('input', function () {
        renderModelOptions();
        updateModelDiscoveryHint();
      });
      model.addEventListener('change', function () {
        var id = String(model.value || '').trim();
        if (!id) return;
        if (!baseMatchesSaved()) return;
        persistModelSelection(id);
      });
      img.addEventListener('change', onSettingsChanged);
      thinking.addEventListener('change', function () {
        onSettingsChanged();
        setReasoningMode(thinking.value);
      });
      return sheet;
    }

    function buildShell() {
      var existing = doc.getElementById('devtool-agent-root');
      if (existing && existing.parentNode) existing.parentNode.removeChild(existing);

      var host = doc.createElement('div');
      host.id = 'devtool-agent-root';
      host.style.position = 'fixed';
      host.style.inset = '0';
      host.style.zIndex = String(Z_INDEX);
      host.style.pointerEvents = 'none';
      host.style.display = 'block';
      if (typeof host.attachShadow !== 'function') {
        throw AG.makeError(ERR.EIO, '当前浏览器不支持 Shadow DOM，无法挂载 agent UI');
      }
      var shadow = host.attachShadow({ mode: 'open' });
      var style = doc.createElement('style');
      style.textContent = String(AG.AGENT_UI_STYLES || '');
      shadow.appendChild(style);

      nodes.host = host;
      nodes.shadow = shadow;

      var app = el('div', 'ag-app');
      app.hidden = true;
      var panel = el('div', 'ag-panel');
      panel.tabIndex = -1;
      panel.setAttribute('role', 'dialog');
      panel.setAttribute('aria-modal', 'true');
      panel.setAttribute('aria-label', 'Agent 对话');

      // 顶栏
      var top = el('header', 'ag-top');
      var menuBtn = iconButton('☰', 'open-sessions', '打开会话列表');
      var titleWrap = el('div', 'ag-title-wrap');
      // 当前会话标题本身就是“切换会话”按钮（标题 + ▾），复用现有会话列表入口。
      var title = button('', 'ag-title', 'open-sessions', '切换会话');
      var titleText = el('span', 'ag-title-text', 'Agent');
      var titleCaret = el('span', 'ag-title-caret', '▾');
      titleCaret.setAttribute('aria-hidden', 'true');
      title.appendChild(titleText);
      title.appendChild(titleCaret);
      title.setAttribute('title', '切换会话');
      var statusPill = el('span', 'ag-status-pill');
      statusPill.hidden = true;
      titleWrap.appendChild(title);
      titleWrap.appendChild(statusPill);
      var topActions = el('div', 'ag-top-actions');
      var parentBtn = button('← 队长', 'ag-btn', 'subagent-back', '返回队长会话');
      parentBtn.hidden = true;
      var tasksBtn = button('', 'ag-btn', 'open-tasks');
      tasksBtn.appendChild(el('span', '', '任务'));
      var tasksBadge = el('span', 'ag-badge hidden', '0');
      tasksBtn.appendChild(tasksBadge);
      tasksBtn.setAttribute('aria-label', '打开当前会话任务面板');
      tasksBtn.setAttribute('title', '当前会话任务：目标、对话清单、队友与共享任务板');
      var settingsBtn = button('设置', 'ag-btn', 'open-settings', '打开全局设置（对所有会话生效）');
      settingsBtn.setAttribute('title', '全局设置：模型 Provider、接口、全局指令（影响所有会话）');
      var closeBtn = iconButton('×', 'close-ui', '收起 Agent 界面（会话保留）');
      topActions.appendChild(parentBtn);
      topActions.appendChild(tasksBtn);
      topActions.appendChild(settingsBtn);
      topActions.appendChild(closeBtn);
      top.appendChild(menuBtn);
      top.appendChild(titleWrap);
      top.appendChild(topActions);

      // 顶栏下方独立一行：当前会话上下文/队友预算圆环，避免和标题、设置按钮挤在一起。
      var metricRow = el('div', 'ag-metric-row');
      metricRow.hidden = true;
      var metricScope = el('span', 'ag-metric-scope', '当前会话');
      var topMeters = el('div', 'ag-top-meters');
      metricRow.appendChild(metricScope);
      metricRow.appendChild(topMeters);

      // 副信息条：默认只显示紧凑摘要，点“信息”才展开模型/工作区/Tokens/上下文/缓存详情。
      var sub = el('div', 'ag-sub');
      var devBadge = button('开发者：关', 'ag-dev-badge off', 'developer-mode-toggle',
        '当前会话开发者模式：关闭；点击切换');
      devBadge.setAttribute('title', '当前会话开发者模式：关闭；点击切换（仅影响当前会话）');
      var subSummary = el('span', 'ag-sub-summary', '模型加载中… · 工作区 —');
      var subToggle = button('信息', 'ag-sub-toggle', 'toggle-sub-info', '展开或收起会话信息');
      subToggle.setAttribute('aria-expanded', 'false');
      var subDetails = el('div', 'ag-sub-details');
      subDetails.hidden = true;
      var subModel = el('span', '', '模型：加载中…');
      var subWs = el('span', '', '工作区：—');
      subWs.className = 'ag-sub-ws';
      subWs.setAttribute('role', 'button');
      subWs.setAttribute('tabindex', '0');
      subWs.setAttribute('title', '选择当前会话的工作区');
      subWs.setAttribute('aria-label', '打开当前会话的工作区面板');
      subWs.addEventListener('click', function () { openWorkspacePanel(); });
      subWs.addEventListener('keydown', function (e) {
        if (!e) return;
        if (e.key === 'Enter' || e.key === ' ') {
          try { e.preventDefault(); } catch (_e) {}
          openWorkspacePanel();
        }
      });
      var subUsage = el('span', '', 'Tokens：输入 N/A / 输出 N/A');
      var subContext = el('span', '', '上下文：N/A · 缓存：N/A');
      var subControlsBtn = button('会话控制', 'ag-sub-control-btn', 'open-session-control', '打开当前会话控制（AGENTS.md、会话级开发者模式、上下文压缩等）');
      subControlsBtn.setAttribute('title', '当前会话的 AGENTS.md 状态、会话级开发者模式与上下文压缩');
      var subWsBtn = button('更换工作区', 'ag-sub-ws-btn', 'open-workspace-panel', '更换当前会话的工作区（仅影响当前会话；队友继承队长绑定）');
      subWsBtn.hidden = true;
      subDetails.appendChild(subModel);
      subDetails.appendChild(subWs);
      subDetails.appendChild(subUsage);
      subDetails.appendChild(subContext);
      subDetails.appendChild(subControlsBtn);
      sub.appendChild(devBadge);
      sub.appendChild(subSummary);
      sub.appendChild(subWsBtn);
      sub.appendChild(subToggle);
      sub.appendChild(subDetails);

      // 消息区 + 底部区域
      var main = el('main', 'ag-main');
      var messages = el('div', 'ag-messages');
      messages.tabIndex = 0;
      messages.setAttribute('role', 'log');
      messages.setAttribute('aria-live', 'polite');
      messages.setAttribute('aria-label', '对话消息');
      var history = el('div', 'ag-history');
      var stream = el('div', 'ag-stream');
      var banner = el('div', 'ag-banner');
      banner.hidden = true;
      var empty = el('div', 'ag-empty');
      empty.hidden = true;
      var loading = el('div', 'ag-loading');
      loading.hidden = true;
      var jump = button('↓ 回到底部', 'ag-jump', 'jump-bottom');
      jump.hidden = true;
      messages.appendChild(history);
      messages.appendChild(stream);
      messages.appendChild(banner);
      messages.appendChild(empty);
      messages.appendChild(loading);
      messages.appendChild(jump);

      var below = el('div', 'ag-below');
      var queueBox = el('div', 'ag-queue');
      queueBox.hidden = true;
      var runbar = el('div', 'ag-runbar');
      runbar.hidden = true;
      var inboxHint = el('button', 'ag-inbox-hint');
      inboxHint.type = 'button';
      inboxHint.hidden = true;
      inboxHint.setAttribute('data-ag-action', 'open-bg-jobs');
      inboxHint.setAttribute('aria-label', '查看待处理通知与后台任务');
      var inboxHintDot = el('span', 'ag-inbox-dot');
      inboxHintDot.setAttribute('aria-hidden', 'true');
      var inboxHintText = el('span', 'ag-inbox-text');
      var inboxHintArrow = el('span', 'ag-inbox-arrow', '›');
      inboxHintArrow.setAttribute('aria-hidden', 'true');
      inboxHint.appendChild(inboxHintDot);
      inboxHint.appendChild(inboxHintText);
      inboxHint.appendChild(inboxHintArrow);
      var providerWarn = el('div', 'ag-warn');
      providerWarn.hidden = true;
      var notice = el('div', 'ag-notice');
      notice.hidden = true;
      var fileStatus = el('div', 'ag-file-status');
      fileStatus.hidden = true;
      var pendingFilesBox = el('div', 'ag-pending');
      pendingFilesBox.hidden = true;
      var teamBar = el('div', 'ag-team-bar');
      teamBar.hidden = true;
      var teamHead = el('button', 'ag-team-head');
      teamHead.type = 'button';
      teamHead.setAttribute('data-ag-action', 'toggle-team-bar');
      teamHead.setAttribute('aria-expanded', 'false');
      teamHead.setAttribute('aria-label', '展开或收起当前会话队友');
      teamHead.setAttribute('title', '展开/收起当前会话队友列表');
      var teamBarTitle = el('span', 'ag-team-bar-title', '队友 (0)');
      var teamHeadArrow = el('span', 'ag-team-head-arrow', '▸');
      teamHeadArrow.setAttribute('aria-hidden', 'true');
      teamHead.appendChild(teamBarTitle);
      teamHead.appendChild(teamHeadArrow);
      var teamChips = el('div', 'ag-team-chips');
      teamChips.hidden = true;
      var teamTasksBtn = button('任务', 'ag-team-tasks-btn', 'open-tasks', '打开任务面板查看队友与任务');
      teamTasksBtn.setAttribute('title', '打开当前会话任务面板');
      teamBar.appendChild(teamHead);
      teamBar.appendChild(teamChips);
      teamBar.appendChild(teamTasksBtn);
      var quickbar = el('div', 'ag-quickbar');
      var attachBtn = button('＋ 文件', 'ag-quick-btn', 'attach-files', '上传文件到 agent-files 快照');
      var newQuickBtn = button('＋ 新会话', 'ag-quick-btn', 'new-session', '新建会话');
      var usageQuickBtn = button('用量', 'ag-quick-btn', 'open-usage', '打开当前会话的用量与缓存面板');
      var compactQuickBtn = button('压缩上下文', 'ag-quick-btn ag-compact-quick', 'context-compact', '压缩当前会话上下文');
      compactQuickBtn.setAttribute('data-compact-quick', '1');
      quickbar.appendChild(attachBtn);
      quickbar.appendChild(newQuickBtn);
      quickbar.appendChild(usageQuickBtn);
      var thinkingWrap = el('div', 'ag-thinking');
      var thinkingBtn = el('button', 'ag-thinking-btn');
      thinkingBtn.type = 'button';
      thinkingBtn.setAttribute('data-ag-action', 'toggle-thinking-menu');
      thinkingBtn.setAttribute('aria-haspopup', 'listbox');
      thinkingBtn.setAttribute('aria-expanded', 'false');
      thinkingBtn.setAttribute('aria-label', '思考模式（全局设置）');
      thinkingBtn.setAttribute('title', '思考模式是全局设置，影响所有会话');
      thinkingBtn.appendChild(el('span', 'ag-thinking-btn-label', '思考：自动'));
      thinkingBtn.appendChild(el('span', 'ag-thinking-scope', '全局'));
      thinkingBtn.appendChild(el('span', 'ag-thinking-caret', '▾'));
      var thinkingMenu = el('div', 'ag-thinking-menu');
      thinkingMenu.hidden = true;
      thinkingMenu.setAttribute('role', 'listbox');
      thinkingMenu.setAttribute('aria-label', '选择思考模式（全局）');
      thinkingMenu.appendChild(el('div', 'ag-thinking-menu-title', '思考模式 · 全局设置'));
      var thinkingOptions = [
        { mode: 'auto', label: '自动', hint: '跟随服务商默认' },
        { mode: 'off', label: '关闭', hint: '不开启思考' },
        { mode: 'low', label: '低', hint: '轻量思考' },
        { mode: 'high', label: '高', hint: '更深入思考' },
        { mode: 'max', label: '最高', hint: '最大思考预算' }
      ];
      for (var tmo = 0; tmo < thinkingOptions.length; tmo++) {
        var opt = thinkingOptions[tmo];
        var optBtn = el('button', 'ag-thinking-option');
        optBtn.type = 'button';
        optBtn.setAttribute('data-ag-action', 'thinking-select');
        optBtn.setAttribute('data-mode', opt.mode);
        optBtn.setAttribute('role', 'option');
        optBtn.setAttribute('aria-selected', 'false');
        optBtn.setAttribute('title', opt.hint + '（全局设置）');
        optBtn.appendChild(el('span', 'ag-thinking-option-label', opt.label));
        optBtn.appendChild(el('span', 'ag-thinking-option-hint', opt.hint));
        thinkingMenu.appendChild(optBtn);
      }
      thinkingWrap.appendChild(thinkingBtn);
      quickbar.appendChild(thinkingWrap);
      quickbar.appendChild(compactQuickBtn);
      var fileInput = el('input');
      fileInput.type = 'file';
      fileInput.multiple = true;
      fileInput.hidden = true;
      fileInput.className = 'ag-file-input';
      fileInput.setAttribute('aria-label', '选择上传文件');
      var composer = el('div', 'ag-composer');
      var input = el('textarea', 'ag-input');
      input.rows = 1;
      input.placeholder = '给 Agent 发消息…';
      input.setAttribute('aria-label', '消息输入框');
      input.setAttribute('autocomplete', 'off');
      input.setAttribute('autocapitalize', 'sentences');
      input.setAttribute('spellcheck', 'true');
      var actions = el('div', 'ag-actions');
      var queueBtn = button('排队', 'ag-btn', 'queue');
      queueBtn.hidden = true;
      var sendBtn = button('发送', 'ag-btn primary', 'composer-primary');
      actions.appendChild(queueBtn);
      actions.appendChild(sendBtn);
      composer.appendChild(input);
      composer.appendChild(actions);
      var hint = el('div', 'ag-hint');
      below.appendChild(queueBox);
      below.appendChild(runbar);
      below.appendChild(inboxHint);
      below.appendChild(providerWarn);
      below.appendChild(notice);
      below.appendChild(fileStatus);
      below.appendChild(pendingFilesBox);
      below.appendChild(teamBar);
      below.appendChild(quickbar);
      below.appendChild(thinkingMenu);
      below.appendChild(composer);
      below.appendChild(fileInput);
      below.appendChild(hint);
      main.appendChild(messages);
      main.appendChild(below);

      // 面板层
      var layer = el('div', 'ag-panel-layer');
      var backdrop = el('div', 'ag-backdrop');
      backdrop.hidden = true;
      backdrop.setAttribute('data-ag-action', 'close-panel');
      layer.appendChild(backdrop);
      layer.appendChild(buildSessionsSheet());
      layer.appendChild(buildTasksSheet());
      layer.appendChild(buildSessionControlsSheet());
      layer.appendChild(buildUsageSheet());
      layer.appendChild(buildWorkspaceSheet());
      layer.appendChild(buildSettingsSheet());

      panel.appendChild(top);
      panel.appendChild(metricRow);
      panel.appendChild(sub);
      panel.appendChild(main);
      panel.appendChild(layer);
      app.appendChild(panel);

      var fab = el('button', 'ag-fab');
      fab.type = 'button';
      fab.hidden = true;
      fab.setAttribute('data-ag-action', 'open-ui');
      fab.setAttribute('aria-label', '打开 Agent 对话');
      fab.appendChild(el('span', 'ag-fab-icon', '✦'));
      fab.appendChild(el('span', 'ag-fab-label', 'Agent'));

      shadow.appendChild(app);
      shadow.appendChild(fab);
      doc.body.appendChild(host);

      nodes.app = app;
      nodes.panel = panel;
      nodes.top = top;
      nodes.parentBtn = parentBtn;
      nodes.menuBtn = menuBtn;
      nodes.title = titleText;
      nodes.statusPill = statusPill;
      nodes.tasksBtn = tasksBtn;
      nodes.tasksBadge = tasksBadge;
      nodes.settingsBtn = settingsBtn;
      nodes.closeBtn = closeBtn;
      nodes.sub = sub;
      nodes.devBadge = devBadge;
      nodes.subSummary = subSummary;
      nodes.subToggle = subToggle;
      nodes.subDetails = subDetails;
      nodes.subModel = subModel;
      nodes.subWs = subWs;
      nodes.subUsage = subUsage;
      nodes.subContext = subContext;
      nodes.subControlsBtn = subControlsBtn;
      nodes.subWsBtn = subWsBtn;
      nodes.topMeters = topMeters;
      nodes.metricRow = metricRow;
      nodes.metricScope = metricScope;
      nodes.messages = messages;
      nodes.history = history;
      nodes.stream = stream;
      nodes.banner = banner;
      nodes.empty = empty;
      nodes.loading = loading;
      nodes.jump = jump;
      nodes.below = below;
      nodes.queueBox = queueBox;
      nodes.runbar = runbar;
      nodes.inboxHint = inboxHint;
      nodes.inboxHintText = inboxHintText;
      nodes.providerWarn = providerWarn;
      nodes.notice = notice;
      nodes.fileStatus = fileStatus;
      nodes.pendingFilesBox = pendingFilesBox;
      nodes.teamBar = teamBar;
      nodes.teamHead = teamHead;
      nodes.teamHeadArrow = teamHeadArrow;
      nodes.teamTasksBtn = teamTasksBtn;
      nodes.teamBarTitle = teamBarTitle;
      nodes.teamChips = teamChips;
      nodes.quickbar = quickbar;
      nodes.attachBtn = attachBtn;
      nodes.compactQuickBtn = compactQuickBtn;
      nodes.thinkingWrap = thinkingWrap;
      nodes.thinkingBtn = thinkingBtn;
      nodes.thinkingMenu = thinkingMenu;
      nodes.fileInput = fileInput;
      nodes.composer = composer;
      nodes.input = input;
      nodes.actions = actions;
      nodes.queueBtn = queueBtn;
      nodes.sendBtn = sendBtn;
      nodes.hint = hint;
      nodes.layer = layer;
      nodes.backdrop = backdrop;
      nodes.fab = fab;
    }

    /* ------------------------------- 会话 ------------------------------- */

    function findSession(id) {
      for (var i = 0; i < state.sessions.length; i++) {
        if (state.sessions[i] && state.sessions[i].id === id) return state.sessions[i];
      }
      return null;
    }

    function titleFor(id) {
      if (!id) return 'Agent';
      if (state.titles[id]) return state.titles[id];
      var s = findSession(id);
      if (s && s.title) return s.title;
      if (state.projection && state.projection.session && state.projection.session.id === id && state.projection.session.title) return state.projection.session.title;
      return '新会话';
    }

    function currentTitle() {
      return state.activeId ? titleFor(state.activeId) : 'Agent';
    }

    function updateTasksBadge() {
      if (!state.open || destroyed || !nodes.tasksBadge) return;
      var n = 0;
      if (state.activeId && state.projection && state.projection.session && state.projection.session.id === state.activeId) {
        var todos = Array.isArray(state.projection.todos) ? state.projection.todos : [];
        for (var i = 0; i < todos.length; i++) {
          if (todos[i] && todos[i].status !== 'completed') n++;
        }
        var goal = state.projection.goal;
        if (goal && goal.status && goal.status !== 'complete') n++;
        var subs = Array.isArray(state.projection.subagents) ? state.projection.subagents : [];
        for (var si = 0; si < subs.length; si++) {
          var sstate = subs[si] && subs[si].state;
          if (sstate === 'queued' || sstate === 'running') n++;
        }
      }
      nodes.tasksBadge.textContent = n > 99 ? '99+' : String(n);
      nodes.tasksBadge.classList.toggle('hidden', n === 0);
    }

    /* ---------------- 常驻队友快捷条（当前会话的子代理/队友；只做导航） ---------------- */

    function teamStatusInfo(sa) {
      var st = String((sa && sa.state) || 'queued');
      var err = sa && sa.error && typeof sa.error === 'object' ? sa.error : null;
      var interrupted = !!(err && err.reason === 'interrupted');
      var budget = !!(sa && (sa.budgetExceeded === true || (err && err.reason === 'token_budget')));
      var timeout = !!(sa && (sa.timeoutTriggered === true || sa.timedOut === true ||
        (err && err.reason === 'timeout')));
      if (st === 'done') return { key: 'done', label: '已完成' };
      if (st === 'error') {
        if (timeout) return { key: 'error', label: '执行超时' };
        if (interrupted) return { key: 'interrupted', label: '已中断' };
        if (budget) return { key: 'error', label: '预算耗尽（可唤醒继续）' };
        return { key: 'error', label: '失败' };
      }
      if (st === 'cancelled') return { key: 'cancelled', label: timeout ? '已停止（超时）' : '已取消' };
      if (st === 'running') return { key: 'running', label: '运行中' };
      return { key: 'queued', label: '排队中' };
    }

    function teamHue(seed) {
      var text = String(seed == null ? '' : seed);
      var n = 0;
      for (var i = 0; i < text.length; i++) n = (n * 31 + text.charCodeAt(i)) % 360;
      return n;
    }

    function teamFirstChar(text) {
      var s = String(text == null ? '' : text).trim();
      return s ? s.charAt(0).toUpperCase() : '队';
    }

    function ensureTeamRootCache(rootId) {
      if (!rootId || destroyed) return;
      if (state.teamRootLoading[rootId]) return;
      if (!service || typeof service.openSession !== 'function') return;
      state.teamRootLoading[rootId] = true;
      Promise.resolve().then(function () {
        return service.openSession(rootId);
      }).then(function (proj) {
        if (destroyed) return;
        state.teamRootCache[rootId] = {
          subagents: Array.isArray(proj && proj.subagents) ? proj.subagents : [],
          at: Date.now()
        };
      }, function (_eTeamRoot) {
        if (destroyed) return;
        if (!state.teamRootCache[rootId]) state.teamRootCache[rootId] = { subagents: [], at: 0 };
      }).then(function () {
        delete state.teamRootLoading[rootId];
        if (destroyed || !state.open) return;
        var activeSess = (state.projection && state.projection.session &&
          state.projection.session.id === state.activeId) ? state.projection.session : null;
        var activeRoot = activeSess && activeSess.parentSessionId
          ? String(activeSess.rootSessionId || activeSess.parentSessionId) : '';
        if (activeRoot && String(activeRoot) === String(rootId)) {
          updateHeader();
          if (state.panel === 'tasks') renderTasks();
        }
      });
    }

    function teamListForActive() {
      var id = state.activeId;
      if (!id) return [];
      var proj = state.projection;
      if (!proj || !proj.session || proj.session.id !== id) return [];
      var sess = proj.session;
      if (sess.parentSessionId) {
        var rootId = String(sess.rootSessionId || sess.parentSessionId);
        var cached = state.teamRootCache[rootId];
        if (cached) return Array.isArray(cached.subagents) ? cached.subagents : [];
        ensureTeamRootCache(rootId);
        return [];
      }
      var list = Array.isArray(proj.subagents) ? proj.subagents : [];
      state.teamRootCache[String(sess.id || id)] = { subagents: list, at: Date.now() };
      return list;
    }

    function renderTeamBar() {
      if (!state.open || destroyed || !nodes.teamBar || !nodes.teamChips) return;
      if (state.activeId !== teamBarSessionId) {
        teamBarSessionId = state.activeId || null;
        teamBarExpanded = false;
      }
      var list = teamListForActive();
      if (!list.length) {
        nodes.teamBar.hidden = true;
        nodes.teamChips.textContent = '';
        nodes.teamChips.hidden = true;
        teamBarExpanded = false;
        if (nodes.teamBarTitle) nodes.teamBarTitle.textContent = '队友 (0)';
        if (nodes.teamHead) {
          nodes.teamHead.setAttribute('aria-expanded', 'false');
          nodes.teamHead.setAttribute('title', '展开/收起当前会话队友列表');
        }
        if (nodes.teamHeadArrow) nodes.teamHeadArrow.textContent = '▸';
        return;
      }
      nodes.teamBar.hidden = false;
      if (nodes.teamBarTitle) nodes.teamBarTitle.textContent = '队友 (' + list.length + ')';
      if (nodes.teamHead) {
        nodes.teamHead.setAttribute('aria-expanded', teamBarExpanded ? 'true' : 'false');
        nodes.teamHead.setAttribute('title', teamBarExpanded ? '收起当前会话队友列表' : '展开当前会话队友列表');
      }
      if (nodes.teamHeadArrow) nodes.teamHeadArrow.textContent = teamBarExpanded ? '▾' : '▸';
      nodes.teamChips.hidden = !teamBarExpanded;
      nodes.teamChips.textContent = '';
      var max = 8;
      var shown = Math.min(list.length, max);
      for (var i = 0; i < shown; i++) {
        var sa = list[i] && typeof list[i] === 'object' ? list[i] : {};
        var st = teamStatusInfo(sa);
        var title = String(sa.title || sa.agentId || sa.jobId || '队友');
        var shortTitle = H().truncateChars(title, 48);
        var chip = el('button', 'ag-team-chip state-' + st.key +
          ((sa.sessionId && String(sa.sessionId) === String(state.activeId)) ? ' current' : ''));
        chip.type = 'button';
        if (sa.sessionId) {
          chip.setAttribute('data-ag-action', 'subagent-open-chat');
          chip.setAttribute('data-ag-id', String(sa.sessionId));
        } else {
          chip.setAttribute('data-ag-action', 'open-tasks');
        }
        chip.setAttribute('title', title + ' · ' + st.label + (sa.sessionId ? '（打开队友会话）' : '（打开任务面板）'));
        chip.setAttribute('aria-label', '队友 ' + title + '，' + st.label + (sa.sessionId ? '；打开队友会话' : '；打开任务面板'));
        var avatar = el('span', 'ag-team-avatar', teamFirstChar(title));
        avatar.setAttribute('aria-hidden', 'true');
        avatar.style.background = 'hsl(' + teamHue(sa.agentId || sa.sessionId || sa.jobId || title) + ' 46% 30%)';
        var nameEl = el('span', 'ag-team-name', shortTitle);
        var stateEl = el('span', 'ag-team-state', st.label);
        chip.appendChild(avatar);
        chip.appendChild(nameEl);
        chip.appendChild(stateEl);
        var budgetInfo = subagentBudgetInfo(sa);
        if (budgetInfo) {
          var budgetWrap = el('span', 'ag-team-budget');
          var budgetRing = createProgressRing(budgetInfo.pct, { size: 16, stroke: 2.4, ring: 'team-chip' });
          if (budgetRing) budgetWrap.appendChild(budgetRing);
          budgetWrap.appendChild(el('span', 'ag-team-budget-pct', Math.round(budgetInfo.pct) + '%'));
          budgetWrap.setAttribute('title', '有效预算已用 ' + H().formatTokens(budgetInfo.used) +
            ' / ' + H().formatTokens(budgetInfo.budget) +
            ' · 有效 tokens = 未命中缓存输入 + 输出');
          chip.appendChild(budgetWrap);
        }
        nodes.teamChips.appendChild(chip);
      }
      if (list.length > max) {
        var more = el('button', 'ag-team-chip ag-team-more', '+' + (list.length - max));
        more.type = 'button';
        more.setAttribute('data-ag-action', 'open-tasks');
        more.setAttribute('aria-label', '还有 ' + (list.length - max) + ' 个队友，打开任务面板查看全部');
        nodes.teamChips.appendChild(more);
      }
    }

    // 开发者模式是会话级状态（session.meta.developerMode）；UI 只读当前会话投影/列表。
    function sessionDeveloperModeOn(session) {
      try {
        if (H && typeof H().developerModeForSession === 'function') {
          return H().developerModeForSession(session) === true;
        }
      } catch (_eDevModeHelper) {}
      if (!session || session.archived === true) return false;
      if (session.parentSessionId || (Number(session.depth) || 0) > 0) return false;
      return !!(session.meta && session.meta.developerMode === true);
    }

    function activeSessionRecord() {
      var id = state.activeId;
      if (!id) return null;
      if (state.projection && state.projection.session && state.projection.session.id === id) {
        return state.projection.session;
      }
      return findSession(id);
    }

    function developerModeEnabled() {
      return sessionDeveloperModeOn(activeSessionRecord());
    }

    /* ---------------------- 子代理执行（超时/继承设置） ---------------------- */

    function isSubagentSessionRecord(session) {
      if (!session || typeof session !== 'object') return false;
      if (session.parentSessionId) return true;
      if ((Number(session.depth) || 0) > 0) return true;
      if (session.rootSessionId && session.id && String(session.rootSessionId) !== String(session.id)) return true;
      if (session.meta && session.meta.subagent) return true;
      return false;
    }

    function copyOwnFields(target, source) {
      var out = target || {};
      if (!source || typeof source !== 'object') return out;
      for (var k in source) {
        if (Object.prototype.hasOwnProperty.call(source, k)) out[k] = source[k];
      }
      return out;
    }

    function normalizeSubagentSettingsData(raw) {
      var o = (raw && typeof raw === 'object') ? raw : {};
      var ms = finiteNumber(o.timeLimitMs);
      return {
        timeLimitMs: ms !== null && ms >= 0 ? ms : 0,
        inheritTimeLimit: o.inheritTimeLimit === true,
        inheritDeveloperMode: o.inheritDeveloperMode === true,
        effectiveDeveloperMode: o.effectiveDeveloperMode === true,
        isSubagent: o.isSubagent === true,
        inherited: o.inherited === true
      };
    }

    // 加载当前会话的子代理执行设置；接口缺失/失败时降级为错误状态，不崩溃。
    function ensureSubagentSettings(sessionId, opts) {
      if (destroyed) return Promise.resolve(null);
      var sid = String(sessionId || '');
      if (!sid) return Promise.resolve(null);
      var force = !!(opts && opts.force);
      var cur = state.subagentSettings[sid];
      if (cur && cur.loading && cur.promise) return cur.promise;
      if (!force && cur && cur.loaded) return Promise.resolve(cur.data);
      if (typeof runtime.getSubagentSettings !== 'function') {
        var missing = {
          loading: false, loaded: false, data: null, promise: Promise.resolve(null),
          error: { message: '当前运行时未提供子代理执行设置接口' }
        };
        state.subagentSettings[sid] = missing;
        if (state.open && state.activeId === sid) {
          if (state.panel === 'controls') renderSessionControl();
          updateHeader();
        }
        return missing.promise;
      }
      var entry = {
        loading: true,
        loaded: !!(cur && cur.loaded),
        data: cur ? cur.data : null,
        error: null,
        promise: null
      };
      state.subagentSettings[sid] = entry;
      var promise = Promise.resolve().then(function () {
        return runtime.getSubagentSettings(sid);
      }).then(function (data) {
        if (destroyed) return null;
        if (state.subagentSettings[sid] !== entry) return data;
        entry.loading = false;
        entry.loaded = true;
        entry.error = null;
        entry.data = normalizeSubagentSettingsData(data);
        entry.promise = null;
        if (state.open && state.activeId === sid) {
          if (state.panel === 'controls') renderSessionControl();
          updateHeader();
        }
        return entry.data;
      }, function (err) {
        if (destroyed) return null;
        if (state.subagentSettings[sid] !== entry) return null;
        entry.loading = false;
        entry.loaded = false;
        entry.error = err || { message: '未知错误' };
        entry.promise = null;
        if (state.open && state.activeId === sid) {
          if (state.panel === 'controls') renderSessionControl();
          updateHeader();
        }
        return null;
      });
      entry.promise = promise;
      if (state.open && state.activeId === sid && state.panel === 'controls') renderSessionControl();
      return promise;
    }

    function applySessionMetaFromResult(sessionId, result) {
      if (!result || !result.session) return;
      var s = result.session;
      if (typeof s.title === 'string') state.titles[sessionId] = s.title;
      if (state.projection && state.projection.session && state.projection.session.id === sessionId) {
        if (s.meta !== undefined) state.projection.session.meta = s.meta;
        if (s.archived !== undefined) state.projection.session.archived = s.archived;
      }
      for (var i = 0; i < state.sessions.length; i++) {
        if (state.sessions[i] && String(state.sessions[i].id) === String(sessionId)) {
          if (s.meta !== undefined) state.sessions[i].meta = s.meta;
          if (s.archived !== undefined) state.sessions[i].archived = s.archived;
          break;
        }
      }
    }

    function applySubagentSettingsResult(sessionId, result, patch) {
      applySessionMetaFromResult(sessionId, result);
      var prev = state.subagentSettings[sessionId];
      var prevData = prev && prev.data ? prev.data : null;
      var nextData;
      if (result && result.settings && typeof result.settings === 'object') {
        nextData = normalizeSubagentSettingsData(result.settings);
      } else if (prevData) {
        nextData = copyOwnFields(normalizeSubagentSettingsData(prevData), patch || {});
      } else {
        nextData = normalizeSubagentSettingsData(copyOwnFields({ isSubagent: false }, patch || {}));
      }
      state.subagentSettings[sessionId] = {
        loading: false, loaded: true, error: null, data: nextData, promise: null
      };
    }

    function activeDevModeInfo() {
      var sess = activeSessionRecord();
      if (!sess) return { on: false, known: true, subagent: false };
      if (sessionDeveloperModeOn(sess)) return { on: true, known: true, subagent: false };
      if (isSubagentSessionRecord(sess)) {
        var sid = String(sess.id || state.activeId || '');
        var entry = sid ? state.subagentSettings[sid] : null;
        if (entry && entry.loaded && entry.data && typeof entry.data.effectiveDeveloperMode === 'boolean') {
          return { on: entry.data.effectiveDeveloperMode === true, known: true, subagent: true };
        }
        if (entry && entry.loading) return { on: false, known: false, subagent: true, loading: true };
        return { on: false, known: false, subagent: true, error: !!(entry && entry.error) };
      }
      return { on: false, known: true, subagent: false };
    }

    async function saveSubagentTimeLimit(sessionId, mode, customValue) {
      if (destroyed || state.subagentBusy) return;
      var sid = (sessionId === undefined || sessionId === null || sessionId === '')
        ? String(state.activeId || '') : String(sessionId);
      if (!sid) {
        notify('先选择会话，再保存子代理执行设置', 'warn');
        return;
      }
      var timeLimitMs;
      if (mode === 'custom') {
        var parsed = H().parseSubagentTimeLimitMinutes(customValue);
        if (!parsed.ok) {
          state.sessionMsg = { kind: 'error', text: parsed.error };
          notify(parsed.error, 'error');
          refreshSessionControlUI();
          return;
        }
        timeLimitMs = parsed.timeLimitMs;
      } else {
        var checked = H().validateSubagentTimeLimitMs(mode === '' ? NaN : Number(mode));
        if (!checked.ok || (checked.timeLimitMs !== 0 && checked.timeLimitMs % 60000 !== 0)) {
          var msg = checked.error || '请选择有效的时间上限（不限、5/15/30/60 分钟、2 小时或自定义分钟）';
          state.sessionMsg = { kind: 'error', text: msg };
          notify(msg, 'error');
          refreshSessionControlUI();
          return;
        }
        timeLimitMs = checked.timeLimitMs;
      }
      if (typeof runtime.setSubagentSettings !== 'function') {
        var noApi = '当前运行时没有子代理执行设置接口，无法保存';
        state.sessionMsg = { kind: 'error', text: noApi };
        notify(noApi, 'error');
        refreshSessionControlUI();
        return;
      }
      state.subagentBusy = 'time';
      state.sessionMsg = null;
      refreshSessionControlUI();
      try {
        var result = await runtime.setSubagentSettings(sid, { timeLimitMs: timeLimitMs });
        if (destroyed) return;
        applySubagentSettingsResult(sid, result, { timeLimitMs: timeLimitMs });
        delete state.subagentDraft[sid];
        var okText = '子代理执行时间上限已保存为“' + H().formatTimeLimit(timeLimitMs) + '”；新派生的子代理生效（已启动的子代理不受影响）。';
        state.sessionMsg = { kind: 'ok', text: okText };
        notify('子代理执行时间上限已保存：新派生的子代理生效', 'ok');
        if (state.open) updateHeader();
      } catch (err) {
        if (destroyed) return;
        state.sessionMsg = { kind: 'error', text: '保存子代理执行时间上限失败：' + fmtError(err) };
        notify('保存子代理执行时间上限失败：' + fmtError(err), 'error');
      } finally {
        state.subagentBusy = null;
        if (!destroyed && state.open) refreshSessionControlUI();
      }
    }

    async function setSubagentInheritOption(sessionId, key, next) {
      if (destroyed || state.subagentBusy) return;
      var sid = (sessionId === undefined || sessionId === null || sessionId === '')
        ? String(state.activeId || '') : String(sessionId);
      if (!sid) {
        notify('先选择会话，再修改子代理执行设置', 'warn');
        return;
      }
      if (key !== 'inheritTimeLimit' && key !== 'inheritDeveloperMode') return;
      if (typeof runtime.setSubagentSettings !== 'function') {
        var noApi = '当前运行时没有子代理执行设置接口，无法保存';
        state.sessionMsg = { kind: 'error', text: noApi };
        notify(noApi, 'error');
        refreshSessionControlUI();
        return;
      }
      state.subagentBusy = key;
      state.sessionMsg = null;
      refreshSessionControlUI();
      if (key === 'inheritDeveloperMode' && next === true) {
        var ok = await hostModal({
          title: '允许子代理继承开发者模式（高风险）',
          message: '这是高风险权限：开启后，只有在当前会话的开发者模式已开启时，子代理才会继承开发者模式（宿主顶层执行 runtime_topEval）。\n\n' +
            '子代理可访问宿主 DOM、localStorage、IndexedDB（含该 origin 的数据，可能包括 Provider Key），并可能改坏宿主 UI；同步死循环只能刷新。默认不继承。\n\n' +
            '继承后仍走 devtool 现有审批/审计策略；已存在但已结束的子代理不会自动重启，需队长或用户给它发消息唤醒，其下一轮 run 才生效；正在运行的一轮工具列表已固定，下一轮生效。子代理不能自行开启/修改。\n\n' +
            '注意：子代理不能替用户确认审批；审批策略为 confirm 时，子代理的 runtime_topEval 会被自动拒绝，需要把审批策略切为 auto 才能实际执行（readonly 也会拒绝）。确认开启继承？',
          confirmText: '确认允许子代理继承开发者模式',
          cancelText: '取消',
          danger: true
        });
        if (destroyed) return;
        if (!ok) {
          state.subagentBusy = null;
          refreshSessionControlUI();
          return;
        }
      }
      try {
        var patch = {};
        patch[key] = next === true;
        var result = await runtime.setSubagentSettings(sid, patch);
        if (destroyed) return;
        applySubagentSettingsResult(sid, result, patch);
        var text;
        if (key === 'inheritDeveloperMode') {
          text = next
            ? '允许子代理继承开发者模式已开启：仅当当前会话开发者模式开启时，子代理（已有/新派生）在下一轮 run 可使用宿主顶层执行；已结束的需先被消息唤醒（不会自动重启）。仍走审批/审计。'
            : '允许子代理继承开发者模式已关闭：子代理下一轮 run 不再继承宿主顶层执行（已结束的需唤醒后生效）。';
        } else {
          text = next
            ? '允许子代理继承此时间上限已开启（供子代理再派生子代理时沿用）；新派生的子代理生效。'
            : '允许子代理继承此时间上限已关闭；新派生的子代理生效。';
        }
        state.sessionMsg = { kind: 'ok', text: text };
        notify(key === 'inheritDeveloperMode'
          ? (next ? '允许子代理继承开发者模式已开启（高风险，下一轮 run 生效；已结束子代理需唤醒）' : '允许子代理继承开发者模式已关闭')
          : (next ? '允许子代理继承时间上限已开启' : '允许子代理继承时间上限已关闭'), 'ok');
        if (state.open) updateHeader();
      } catch (err) {
        if (destroyed) return;
        state.sessionMsg = { kind: 'error', text: '保存子代理执行设置失败：' + fmtError(err) };
        notify('保存子代理执行设置失败：' + fmtError(err), 'error');
      } finally {
        state.subagentBusy = null;
        if (!destroyed && state.open) refreshSessionControlUI();
      }
    }

    function updateSubInfo() {
      if (!state.open || destroyed) return;
      var devInfo = activeDevModeInfo();
      var devOn = devInfo.on;
      if (nodes.devBadge) {
        nodes.devBadge.hidden = false;
        nodes.devBadge.classList.toggle('on', devOn);
        nodes.devBadge.classList.toggle('off', !devOn);
        if (devInfo.subagent) {
          nodes.devBadge.textContent = devInfo.known
            ? (devOn ? '开发者：开' : '开发者：关')
            : '开发者：未知';
          nodes.devBadge.disabled = true;
          var subDevTitle = '子代理/队友会话：开发者模式默认不继承；队长会话开启开发者模式并勾选“允许子代理继承开发者模式”后才能使用；子代理不能自行开启/修改。' +
            (devInfo.known
              ? ('当前实际：' + (devOn ? '可用（宿主顶层执行）' : '不可用') + '。')
              : (devInfo.loading ? '当前实际：读取中…' : '当前实际：未知（读取失败）。'));
          nodes.devBadge.setAttribute('title', subDevTitle);
          nodes.devBadge.setAttribute('aria-label', subDevTitle);
        } else {
          nodes.devBadge.disabled = false;
          nodes.devBadge.textContent = devOn ? '开发者：开' : '开发者：关';
          var devTitle = '当前会话开发者模式：' + (devOn ? '开启' : '关闭') + '；点击切换（仅影响当前会话）';
          nodes.devBadge.setAttribute('title', devTitle);
          nodes.devBadge.setAttribute('aria-label', devTitle);
        }
      }
      var modelText;
      var modelShort;
      if (!state.settingsLoaded) {
        modelText = state.settingsError ? '模型：读取失败' : '模型：加载中…';
        modelShort = state.settingsError ? '模型读取失败' : '模型加载中';
      } else if (state.settings && state.settings.provider) {
        var p = state.settings.provider;
        var pn = p.providerName || state.settings.providerName || 'openai-compatible';
        modelText = '模型：' + ((p.baseUrl && p.model) ? (pn + ' / ' + p.model) : '未配置');
        modelShort = (p.baseUrl && p.model) ? p.model : '模型未配置';
      } else {
        modelText = '模型：未配置';
        modelShort = '模型未配置';
      }
      nodes.subModel.textContent = modelText;
      var wsText = readWorkspaceId();
      nodes.subWs.textContent = '工作区：' + wsText;
      var id = state.activeId;
      var ctx = id ? state.context[id] : null;
      var cumulative = (ctx && ctx.usage && ctx.usage.session) ? ctx.usage.session : null;
      var tokPrompt;
      var tokCompletion;
      if (cumulative && (cumulative.promptTokens !== null || cumulative.outputTokens !== null)) {
        tokPrompt = H().formatTokens(cumulative.promptTokens);
        tokCompletion = H().formatTokens(cumulative.outputTokens);
        nodes.subUsage.textContent = 'Tokens（累计）：输入 ' + H().formatTokens(cumulative.promptTokens) +
          ' / 输出 ' + H().formatTokens(cumulative.outputTokens);
      } else {
        var tok = H().usageTokens(id ? state.usage[id] : null);
        tokPrompt = tok.prompt;
        tokCompletion = tok.completion;
        nodes.subUsage.textContent = 'Tokens：输入 ' + tok.prompt + ' / 输出 ' + tok.completion;
      }
      var ctxText = '上下文：N/A · 缓存：N/A';
      var ctxShort = '上下文 N/A';
      var ctxMeter = contextMeterFor(id);
      if (ctxMeter) {
        if (ctxMeter.used !== null && ctxMeter.window !== null && ctxMeter.pct !== null) {
          ctxText = '上下文：' + H().formatTokens(ctxMeter.used) + ' / ' + H().formatTokens(ctxMeter.window) +
            '（' + Math.round(ctxMeter.pct) + '%）';
          ctxShort = '上下文 ' + H().formatTokens(ctxMeter.used) + '/' + H().formatTokens(ctxMeter.window) +
            '（' + Math.round(ctxMeter.pct) + '%）';
        } else if (ctxMeter.used !== null) {
          ctxText = '上下文：' + H().formatTokens(ctxMeter.used) + '（窗口未知）';
          ctxShort = '上下文 ' + H().formatTokens(ctxMeter.used) + '（窗口未知）';
        }
        if (ctxMeter.cachePct !== null) {
          var cachePct = Math.round(ctxMeter.cachePct);
          ctxText += ' · 缓存：' + cachePct + '%';
          ctxShort += ' · 缓存 ' + cachePct + '%';
        } else {
          ctxText += ' · 缓存：N/A';
        }
      }
      if (nodes.subContext) nodes.subContext.textContent = ctxText;

      // 折叠摘要：模型 · 工作区 · Tokens · 上下文/缓存；子代理会话额外标注。
      var isSubSession = !!(id && state.projection && state.projection.session &&
        state.projection.session.id === id && state.projection.session.parentSessionId);
      var hasMessages = !!(id && state.projection && state.projection.session &&
        state.projection.session.id === id &&
        Array.isArray(state.projection.messages) && state.projection.messages.length > 0);
      var summaryParts = [];
      if (isSubSession) summaryParts.push('队友');
      summaryParts.push(modelShort);
      var summaryWs = '工作区 ' + (wsText === 'default:/' ? '默认工作区' : wsText);
      var hideWsInSummary = !!(id && !hasMessages);
      if (!hideWsInSummary) summaryParts.push(summaryWs);
      if (nodes.subSummary) {
        nodes.subSummary.textContent = '';
        nodes.subSummary.appendChild(doc.createTextNode(summaryParts.join(' · ')));
        if (hideWsInSummary) {
          // 空会话把工作区切换交给空态卡；保留文本在隐藏节点供详情/旧断言读取，视觉上不重复堆叠。
          nodes.subSummary.appendChild(el('span', 'ag-sub-summary-ws-hidden', ' · ' + summaryWs));
        }
        // 工程化字段（Tok/上下文）收进“信息”；保留带 class 的节点供测试/详情读取，不占折叠行宽度。
        nodes.subSummary.appendChild(el('span', 'ag-sub-summary-tech',
          ' · Tok ' + tokPrompt + '/' + tokCompletion + ' · ' + ctxShort));
      }
      // 没有会话时把技术摘要收进“信息”；文本仍保留在 DOM 中供详情读取。
      if (nodes.sub) nodes.sub.classList.toggle('ag-sub-empty', !id);
      // 空会话已有醒目的“切换工作区”入口，信息条只对有消息的会话显示快捷入口，避免重复按钮。
      if (nodes.subWsBtn) {
        nodes.subWsBtn.hidden = !hasMessages;
      }
      var expanded = state.infoExpanded === true;
      if (nodes.subDetails) nodes.subDetails.hidden = !expanded;
      if (nodes.sub) nodes.sub.classList.toggle('expanded', expanded);
      if (nodes.subToggle) {
        nodes.subToggle.textContent = expanded ? '收起' : '信息';
        nodes.subToggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
        nodes.subToggle.classList.toggle('active', expanded);
      }
    }

    // 顶栏只读圆环：上下文（context meter）与队友 token 有效预算分别标注，不混为一个量。
    function renderTopMeters() {
      if (!nodes.topMeters) return;
      nodes.topMeters.textContent = '';
      var id = state.activeId;
      if (!id) {
        if (nodes.metricRow) nodes.metricRow.hidden = true;
        return;
      }
      var sess = (state.projection && state.projection.session && state.projection.session.id === id)
        ? state.projection.session : null;
      var isSub = !!(sess && (sess.parentSessionId ||
        String(sess.rootSessionId || sess.id || '') !== String(sess.id || '')));
      var role = isSub ? '队友会话' : '根会话';

      var ctxMeter = contextMeterFor(id);
      if (ctxMeter && ctxMeter.pct !== null && ctxMeter.used !== null && ctxMeter.window !== null) {
        var ctxPct = Math.round(ctxMeter.pct);
        var ctxBtn = el('button', 'ag-top-meter');
        ctxBtn.type = 'button';
        ctxBtn.setAttribute('data-ag-action', 'open-context-usage');
        ctxBtn.setAttribute('aria-label', role + ' 上下文占用 ' + ctxPct + '%，点击查看用量与缓存');
        var ctxRing = createProgressRing(ctxMeter.pct, { size: 22, stroke: 3, ring: 'context' });
        if (ctxRing) ctxBtn.appendChild(ctxRing);
        var ctxTextWrap = el('span', 'ag-top-meter-text');
        ctxTextWrap.appendChild(el('span', 'ag-top-meter-label', '上下文'));
        ctxTextWrap.appendChild(el('span', 'ag-top-meter-value', ctxPct + '%'));
        ctxBtn.appendChild(ctxTextWrap);
        var ctxTitle = role + ' · 上下文占用 ' + ctxPct + '% · ' +
          H().formatTokens(ctxMeter.used) + ' / ' + H().formatTokens(ctxMeter.window);
        if (ctxMeter.cachePct !== null) ctxTitle += ' · 缓存命中 ' + Math.round(ctxMeter.cachePct) + '%';
        ctxTitle += ' · 点击查看用量与缓存';
        ctxBtn.title = ctxTitle;
        nodes.topMeters.appendChild(ctxBtn);
      }

      var sum = teamBudgetSummary(teamListForActive());
      if (sum) {
        var teamPct = Math.round(sum.pct);
        var teamBtn = el('button', 'ag-top-meter ag-top-meter-team');
        teamBtn.type = 'button';
        teamBtn.setAttribute('data-ag-action', 'open-team-budget');
        teamBtn.setAttribute('aria-label', role + ' 队友有效预算 ' + teamPct + '%，点击查看任务面板');
        var teamRing = createProgressRing(sum.pct, { size: 22, stroke: 3, ring: 'team' });
        if (teamRing) teamBtn.appendChild(teamRing);
        var teamTextWrap = el('span', 'ag-top-meter-text');
        teamTextWrap.appendChild(el('span', 'ag-top-meter-label', isSub ? '团队预算' : '队友预算'));
        teamTextWrap.appendChild(el('span', 'ag-top-meter-value', teamPct + '%'));
        teamBtn.appendChild(teamTextWrap);
        teamBtn.title = role + ' · 当前会话队友 ' + sum.count + ' 个 · 有效预算已用 ' +
          H().formatTokens(sum.used) + ' / ' + H().formatTokens(sum.budget) +
          '（' + teamPct + '%）· 有效 tokens = 未命中缓存输入 + 输出 · 点击查看任务面板';
        nodes.topMeters.appendChild(teamBtn);
      }
      if (nodes.metricRow) nodes.metricRow.hidden = nodes.topMeters.childNodes.length === 0;
    }

    function updateHeader() {
      if (!state.open || destroyed) return;
      nodes.title.textContent = currentTitle();
      if (nodes.parentBtn) {
        var projParent = (state.projection && state.projection.session && state.projection.session.id === state.activeId)
          ? state.projection.session.parentSessionId : null;
        nodes.parentBtn.hidden = !(state.activeId && projParent);
        nodes.parentBtn.setAttribute('data-ag-id', projParent ? String(projParent) : '');
      }
      updateSubInfo();
      renderTopMeters();
      updateTasksBadge();
      renderTeamBar();
      updateStatusPill();
      renderInboxHint();
    }

    function bannerInfo() {
      var id = state.activeId;
      if (!id) return null;
      if (isRunning(id)) return null;
      var lf = state.lastFinish[id];
      if (lf) {
        if (lf.status === 'error') {
          var err = lf.error || null;
          return {
            kind: 'error', status: 'error', title: '运行失败',
            text: (err && err.message) ? String(err.message) : (fmtError(err) || '运行出错'),
            codeLine: (err && err.code) ? ('错误码：' + String(err.code) + (err.status ? ' · HTTP ' + err.status : '') + (err.category ? ' · ' + err.category : '')) : ''
          };
        }
        if (lf.status === 'cancelled') return { kind: 'warn', status: 'cancelled', title: '已停止', text: '本轮运行已停止；已生成的内容与已完成的工具结果已保留。', codeLine: '' };
        if (lf.status === 'interrupted') return { kind: 'warn', status: 'interrupted', title: '上次运行已中断', text: '页面刷新或关闭导致运行中断；不会自动重试。', codeLine: '' };
        return null;
      }
      var proj = state.projection;
      if (!proj || !proj.session || proj.session.id !== id) return null;
      var runs = Array.isArray(proj.runs) ? proj.runs : [];
      if (!runs.length) return null;
      var last = runs[runs.length - 1];
      if (!last || !last.status) return null;
      if (last.status === 'error') {
        var e2 = last.error || null;
        return {
          kind: 'error', status: 'error', title: '运行失败',
          text: (e2 && e2.message) ? String(e2.message) : (fmtError(e2) || '运行出错'),
          codeLine: (e2 && e2.code) ? ('错误码：' + String(e2.code) + (e2.status ? ' · HTTP ' + e2.status : '') + (e2.category ? ' · ' + e2.category : '')) : ''
        };
      }
      if (last.status === 'cancelled') return { kind: 'warn', status: 'cancelled', title: '已停止', text: '本轮运行已停止；已生成的内容与已完成的工具结果已保留。', codeLine: '' };
      if (last.status === 'interrupted') return { kind: 'warn', status: 'interrupted', title: '上次运行已中断', text: '页面刷新或关闭导致运行中断；不会自动重试。', codeLine: '' };
      return null;
    }

    function updateStatusPill() {
      if (!state.open || destroyed) return;
      var pill = nodes.statusPill;
      if (!state.activeId) { pill.hidden = true; return; }
      pill.hidden = false;
      var text = '空闲';
      var cls = '';
      var entry = state.runs[state.activeId];
      if (isRunning(state.activeId)) {
        if (entry && entry.stopping) { text = '停止中'; cls = 'warn'; }
        else if (entry && entry.retry) { text = '重试中'; cls = 'warn'; }
        else if (entry && entry.phase === 'starting') { text = '启动中'; cls = 'run'; }
        else if (entry && entry.phase === 'tool') { text = '工具中'; cls = 'run'; }
        else { text = '运行中'; cls = 'run'; }
      } else {
        var info = bannerInfo();
        if (info && info.kind === 'error') { text = '失败'; cls = 'error'; }
        else if (info && info.status === 'cancelled') { text = '已停止'; cls = 'warn'; }
        else if (info && info.status === 'interrupted') { text = '已中断'; cls = 'warn'; }
      }
      pill.className = 'ag-status-pill' + (cls ? ' ' + cls : '');
      pill.textContent = text;
    }

    function isServiceActive(id) {
      try { return !!(id && service.isActive(id)); } catch (_e) { return false; }
    }

    function isRunning(id) {
      if (!id) return false;
      var entry = state.runs[id];
      if (entry) return entry.active === true;
      return isServiceActive(id);
    }

    function makeRunEntry(runId, phase, startedAt) {
      return {
        runId: runId || ('run_' + (++runSeq)),
        active: true,
        phase: phase || 'starting',
        toolName: '',
        activeCallId: null,
        startedAt: startedAt || Date.now(),
        text: '',
        reasoning: '',
        retry: null,
        continuation: null,
        stopping: false,
        finalizing: false
      };
    }

    function ensureRunEntryForSession(id) {
      if (!id) return null;
      if (state.runs[id]) return state.runs[id];
      if (!isServiceActive(id)) return null;
      var ar = null;
      try { ar = service.getActiveRun(id); } catch (_e) {}
      var entry = makeRunEntry(ar && ar.runId, (ar && ar.status === 'starting') ? 'starting' : 'running', (ar && ar.startedAt) || Date.now());
      state.runs[id] = entry;
      return entry;
    }

    function runEntryFor(sid) {
      var r = state.runs[sid];
      if (!r) {
        r = makeRunEntry('live', 'running', Date.now());
        state.runs[sid] = r;
      }
      return r;
    }

    function syncQueue(id) {
      if (!id) return [];
      var q = [];
      try { q = service.getQueue(id) || []; } catch (_e) { q = []; }
      if (!Array.isArray(q)) q = [];
      state.queues[id] = q;
      return q;
    }

    function deriveUsage(messages) {
      if (!Array.isArray(messages)) return null;
      for (var i = messages.length - 1; i >= 0; i--) {
        var m = messages[i];
        if (m && m.role === 'assistant' && m.usage && typeof m.usage === 'object') return m.usage;
      }
      return null;
    }

    async function loadSessions() {
      var token = ++state.sessionsToken;
      state.sessionsLoading = true;
      if (!state.sessionsLoaded && state.open) renderSessionsList();
      try {
        var list = await service.listSessions({ includeArchived: state.showArchived === true });
        if (destroyed || token !== state.sessionsToken) return;
        state.sessions = Array.isArray(list) ? list : [];
        state.sessionsLoaded = true;
        state.sessionsError = null;
        for (var i = 0; i < state.sessions.length; i++) {
          var s = state.sessions[i];
          if (s && s.id && typeof s.title === 'string') state.titles[s.id] = s.title;
        }
      } catch (e) {
        if (destroyed || token !== state.sessionsToken) return;
        state.sessionsError = e;
      }
      state.sessionsLoading = false;
      if (destroyed) return;
      if (state.open) {
        renderSessionsList();
        updateHeader();
      }
      syncNewSessionButtons();
    }

    function syncNewSessionButtons() {
      if (!state.open || destroyed) return;
      if (nodes.newSessionBtn) nodes.newSessionBtn.disabled = state.busyNew;
      var ctas = nodes.empty ? nodes.empty.querySelectorAll('[data-ag-action="new-session"]') : [];
      for (var i = 0; i < ctas.length; i++) ctas[i].disabled = state.busyNew;
    }

    async function loadActiveProjection(opts) {
      var id = state.activeId;
      if (!id) { return; }
      var token = ++state.projectionToken;
      var switching = !(state.projection && state.projection.session && state.projection.session.id === id);
      if (switching) state.projection = null;
      state.projectionLoading = true;
      if (opts && opts.resetError) state.projectionError = null;
      if (switching) {
        clearStream();
        if (state.open) { renderMessages(); renderStreaming(); }
      }
      try {
        var proj = await service.openSession(id);
        if (destroyed || token !== state.projectionToken || state.activeId !== id) return;
        if (!proj) { await handleSessionMissing(id); return; }
        state.projection = proj;
        if (proj.session && proj.session.id) ensureSubagentSettings(proj.session.id);
        if (proj.session && proj.session.parentSessionId) {
          var teamRootId = String(proj.session.rootSessionId || proj.session.parentSessionId);
          if (teamRootId) ensureTeamRootCache(teamRootId);
        }
        state.projectionLoading = false;
        state.projectionError = null;
        if (typeof service.getContext === 'function') {
          try {
            var ctxSnapshot = await service.getContext(id);
            if (destroyed || token !== state.projectionToken || state.activeId !== id) return;
            state.context[id] = ctxSnapshot || null;
          } catch (_eCtx) {
            if (destroyed || token !== state.projectionToken || state.activeId !== id) return;
            state.context[id] = null;
          }
        }
        if (typeof service.getWorkspaceBinding === 'function') {
          try {
            var wsBinding = await service.getWorkspaceBinding(id);
            if (destroyed || token !== state.projectionToken || state.activeId !== id) return;
            state.workspaceBindings[id] = wsBinding || null;
          } catch (_eWsBinding) {
            if (destroyed || token !== state.projectionToken || state.activeId !== id) return;
            state.workspaceBindings[id] = null;
          }
        }
        if (typeof service.getTeamMode === 'function') {
          try {
            var teamInfo = await service.getTeamMode(id);
            if (destroyed || token !== state.projectionToken || state.activeId !== id) return;
            state.teamMode[id] = teamInfo || null;
          } catch (_eTeamInfo) {
            if (destroyed || token !== state.projectionToken || state.activeId !== id) return;
            state.teamMode[id] = null;
          }
        }
        if (proj.session && proj.session.id) {
          if (typeof proj.session.title === 'string') state.titles[proj.session.id] = proj.session.title;
        }
        var derived = deriveUsage(proj.messages);
        if (derived) state.usage[id] = derived;
        else if (!state.usage[id]) state.usage[id] = null;
        var entry = state.runs[id];
        if (entry && entry.active === false) {
          entry.text = '';
          entry.reasoning = '';
          entry.finalizing = false;
          if (state.streamView.sessionId === id) {
            resetStreamView();
            if (nodes.stream) nodes.stream.textContent = '';
          }
        }
        if (state.open) renderAllUI();
        if (opts && opts.scrollBottom) scrollToBottom(true);
      } catch (e) {
        if (destroyed || token !== state.projectionToken || state.activeId !== id) return;
        state.projectionLoading = false;
        state.projectionError = e;
        if (!Object.prototype.hasOwnProperty.call(state.workspaceBindings, id)) state.workspaceBindings[id] = null;
        if (state.open) renderAllUI();
      }
    }

    async function handleSessionMissing(id) {
      if (destroyed || state.activeId !== id) return;
      state.activeId = null;
      writeStoredActive(null);
      state.projection = null;
      state.projectionLoading = false;
      state.projectionError = null;
      if (id) delete state.context[id];
      if (id) delete state.workspaceBindings[id];
      if (id) delete state.inboxes[id];
      state.bgJobs = emptyBgJobs(null);
      state.cancellingJobs = Object.create(null);
      state.infoExpanded = false;
      state.sessionMsg = null;
      state.instructionsStatus = null;
      state.booting = false;
      clearStream();
      notify('会话不存在或已被删除', 'warn');
      if (state.open) renderAllUI();
      await loadSessions();
      if (destroyed) return;
      if (!state.activeId && state.sessions.length) {
        await setActiveSession(state.sessions[0].id, { force: true });
      } else if (state.open) renderAllUI();
    }

    async function setActiveSession(id, opts) {
      if (destroyed) return;
      if (!id) { clearActive(); return; }
      if (state.activeId === id && !(opts && opts.force)) return;
      state.activeId = id;
      if (!(opts && opts.transient)) writeStoredActive(id);
      state.projection = null;
      state.projectionError = null;
      state.projectionLoading = true;
      state.renamingId = null;
      state.renameDraft = '';
      state.stick = true;
      state.infoExpanded = false;
      state.sessionMsg = null;
      state.instructionsStatus = null;
      if (!state.usage[id]) state.usage[id] = null;
      if (!state.context[id]) state.context[id] = null;
      if (state.teamMode[id] === undefined) state.teamMode[id] = null;
      ensureRunEntryForSession(id);
      syncQueue(id);
      clearStream();
      state.bgJobs = emptyBgJobs(id);
      state.cancellingJobs = Object.create(null);
      refreshInboxForActive();
      refreshBackgroundJobs({ fromRender: true });
      if (state.open) {
        renderSessionsList();
        renderAllUI();
      }
      ensureSubagentSettings(id, { force: true });
      await loadActiveProjection({ scrollBottom: true });
    }

    function clearActive() {
      if (destroyed) return;
      var leaving = state.activeId;
      state.activeId = null;
      writeStoredActive(null);
      state.projection = null;
      state.projectionLoading = false;
      state.projectionError = null;
      if (leaving) delete state.context[leaving];
      if (leaving) delete state.teamMode[leaving];
      if (leaving) delete state.inboxes[leaving];
      state.bgJobs = emptyBgJobs(null);
      state.cancellingJobs = Object.create(null);
      state.infoExpanded = false;
      state.sessionMsg = null;
      state.instructionsStatus = null;
      state.booting = false;
      clearStream();
      if (state.open) {
        renderSessionsList();
        renderAllUI();
      }
    }

    function onSessionOpen(id) {
      if (destroyed || !id) return;
      if (state.sessionBusy[id]) return;
      closePanel();
      if (id !== state.activeId) setActiveSession(id);
    }

    async function createNewSession() {
      if (destroyed || state.busyNew) return;
      state.busyNew = true;
      syncNewSessionButtons();
      if (state.open) renderMessages();
      try {
        var s = await service.createSession({});
        if (destroyed) return;
        state.renamingId = null;
        state.renameDraft = '';
        closePanel();
        await loadSessions();
        if (destroyed) return;
        if (s && s.id) {
          state.titles[s.id] = s.title || '新会话';
          await setActiveSession(s.id, { force: true });
          state.stick = true;
          if (state.open) scrollToBottom(true);
        }
      } catch (e) {
        if (!destroyed) notify('新建会话失败：' + fmtError(e), 'error');
      } finally {
        state.busyNew = false;
        if (!destroyed && state.open) {
          syncNewSessionButtons();
          updateComposer();
        }
      }
    }

    /* ---------------------------- 会话操作 ---------------------------- */

    function startRename(id) {
      if (destroyed || state.sessionBusy[id]) return;
      var s = findSession(id);
      if (!s) return;
      state.renamingId = id;
      state.renameDraft = s.title || '';
      renderSessionsList(true);
    }

    function cancelRename() {
      if (state.renamingId === null) return;
      state.renamingId = null;
      state.renameDraft = '';
      renderSessionsList();
    }

    async function saveRename(id) {
      if (destroyed || state.sessionBusy[id]) return;
      var title = String(state.renameDraft === null || state.renameDraft === undefined ? '' : state.renameDraft).trim();
      if (!title) { notify('标题不能为空', 'warn'); return; }
      var s = findSession(id);
      if (!s) { cancelRename(); return; }
      if (title === (s.title || '')) { cancelRename(); return; }
      state.sessionBusy[id] = 'rename';
      try {
        await service.updateSession(id, { title: title });
        if (destroyed) return;
        state.titles[id] = title;
        state.renamingId = null;
        state.renameDraft = '';
        delete state.sessionBusy[id];
        if (state.projection && state.projection.session && state.projection.session.id === id) {
          state.projection.session.title = title;
        }
        await loadSessions();
        if (!destroyed && state.open) updateHeader();
      } catch (e) {
        delete state.sessionBusy[id];
        if (!destroyed) {
          notify('重命名失败：' + fmtError(e), 'error');
          renderSessionsList(true);
        }
      }
    }

    async function togglePin(id) {
      if (destroyed || state.sessionBusy[id]) return;
      var s = findSession(id);
      if (!s) return;
      state.sessionBusy[id] = 'pin';
      renderSessionsList();
      try {
        await service.updateSession(id, { pinned: s.pinned !== true });
        if (destroyed) return;
        delete state.sessionBusy[id];
        await loadSessions();
        if (!destroyed && state.open) renderSessionsList();
      } catch (e) {
        delete state.sessionBusy[id];
        if (!destroyed) {
          notify('操作失败：' + fmtError(e), 'error');
          renderSessionsList();
        }
      }
    }

    async function waitForIdle(id, timeoutMs) {
      var start = Date.now();
      while (!destroyed && (isServiceActive(id) || isRunning(id)) && (Date.now() - start) < timeoutMs) {
        await sleep(80);
      }
      return !isServiceActive(id) && !isRunning(id);
    }

    async function switchAwayFrom(id) {
      if (destroyed) return;
      await loadSessions();
      if (destroyed) return;
      var next = null;
      for (var i = 0; i < state.sessions.length; i++) {
        var s = state.sessions[i];
        if (s && s.id !== id && s.archived !== true) { next = s.id; break; }
      }
      if (!next) {
        for (var j = 0; j < state.sessions.length; j++) {
          var s2 = state.sessions[j];
          if (s2 && s2.id !== id) { next = s2.id; break; }
        }
      }
      if (next) await setActiveSession(next, { force: true });
      else clearActive();
    }

    async function toggleArchive(id) {
      if (destroyed || state.sessionBusy[id]) return;
      var s = findSession(id);
      if (!s) return;
      var nextArchived = s.archived !== true;
      state.sessionBusy[id] = 'archive';
      renderSessionsList();
      var aborted = false;
      if (nextArchived && (isRunning(id) || isServiceActive(id))) {
        var ok = await hostModal({
          title: '归档会话',
          message: '该会话正在运行；归档前会先停止当前运行。是否继续？',
          confirmText: '停止并归档',
          cancelText: '取消',
          danger: true
        });
        if (destroyed) return;
        if (!ok) aborted = true;
        else {
          try { service.stop(id); } catch (_e) {}
          var idle = await waitForIdle(id, 5000);
          if (destroyed) return;
          if (!idle) {
            delete state.sessionBusy[id];
            renderSessionsList();
            notify('会话仍在停止中，请稍后再试', 'warn');
            return;
          }
        }
      }
      if (aborted) {
        delete state.sessionBusy[id];
        if (!destroyed && state.open) renderSessionsList();
        return;
      }
      try {
        await service.updateSession(id, { archived: nextArchived });
        if (destroyed) return;
        delete state.sessionBusy[id];
        state.renamingId = state.renamingId === id ? null : state.renamingId;
        await loadSessions();
        if (destroyed) return;
        if (nextArchived && state.activeId === id) {
          await switchAwayFrom(id);
        } else if (state.open) {
          renderSessionsList();
        }
        if (!destroyed) notify(nextArchived ? '会话已归档' : '已取消归档', 'ok');
      } catch (e) {
        delete state.sessionBusy[id];
        if (!destroyed) {
          notify('归档操作失败：' + fmtError(e), 'error');
          renderSessionsList();
        }
      }
    }

    async function deleteSessionFlow(id) {
      if (destroyed || state.sessionBusy[id]) return;
      var s = findSession(id);
      if (!s) return;
      var wasActive = state.activeId === id;
      var running = isRunning(id) || isServiceActive(id);
      state.sessionBusy[id] = 'delete';
      renderSessionsList();
      var ok = await hostModal({
        title: '删除会话',
        message: '将永久删除会话「' + (s.title || '新会话') + '」及其级联子会话（队友）的消息、工具记录、会话级设置（含开发者模式）与待处理状态；并取消/移除这棵会话树在当前页面的后台 job（含 job 结果与 owner）和内存子代理任务，删除后不再补发 job/子代理完成通知。\n不会删除开发工具工作区文件、agent-files 里的附件/截图共享文件，也不会删除审计记录。' +
          (running ? '\n\n该会话正在运行，确认后将先停止运行再删除。' : ''),
        confirmText: running ? '停止并删除' : '删除',
        cancelText: '取消',
        danger: true
      });
      if (destroyed) return;
      if (!ok) {
        delete state.sessionBusy[id];
        if (state.open) renderSessionsList();
        return;
      }
      try {
        await service.deleteSession(id);
        if (destroyed) return;
        delete state.sessionBusy[id];
        delete state.runs[id];
        delete state.queues[id];
        delete state.lastFinish[id];
        delete state.usage[id];
        delete state.context[id];
        delete state.workspaceBindings[id];
        delete state.titles[id];
        if (state.renamingId === id) { state.renamingId = null; state.renameDraft = ''; }
        await loadSessions();
        if (destroyed) return;
        if (wasActive && !state.activeId) await switchAwayFrom(id);
        else if (wasActive && state.activeId === id) await switchAwayFrom(id);
        if (!destroyed) {
          notify('会话已删除', 'ok');
          if (state.open) renderSessionsList();
        }
      } catch (e) {
        delete state.sessionBusy[id];
        if (!destroyed) {
          notify('删除失败：' + fmtError(e), 'error');
          renderSessionsList();
        }
      }
    }

    function buildSessionRow(s) {
      var row = el('div', 'ag-session-row' + (s.id === state.activeId ? ' active' : '') + (s.archived ? ' archived' : ''));
      var busy = state.sessionBusy[s.id] || null;

      if (state.renamingId === s.id) {
        var rw = el('div', 'ag-rename');
        var input = el('input', 'ag-input ag-rename-input');
        input.type = 'text';
        input.value = state.renameDraft;
        input.maxLength = 120;
        input.setAttribute('aria-label', '会话标题');
        input.disabled = !!busy;
        var row2 = el('div', 'ag-rename-row');
        var saveBtn = button('保存', 'ag-btn mini primary', 'session-rename-save');
        saveBtn.setAttribute('data-ag-id', s.id);
        saveBtn.disabled = !!busy;
        var cancelBtn = button('取消', 'ag-btn mini', 'session-rename-cancel');
        cancelBtn.setAttribute('data-ag-id', s.id);
        cancelBtn.disabled = !!busy;
        row2.appendChild(input);
        row2.appendChild(saveBtn);
        row2.appendChild(cancelBtn);
        rw.appendChild(row2);
        input.addEventListener('input', function () { state.renameDraft = input.value; });
        input.addEventListener('keydown', function (e) {
          if (!e) return;
          if (e.isComposing || e.keyCode === 229) return;
          if (e.key === 'Enter') {
            e.preventDefault();
            e.stopPropagation();
            saveRename(s.id);
          } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            cancelRename();
          }
        });
        row.appendChild(rw);
        later(function () {
          if (destroyed || state.renamingId !== s.id) return;
          if (input.isConnected) {
            try { input.focus(); input.select(); } catch (_e) {}
          }
        }, 0);
        return row;
      }

      var main = el('button', 'ag-session-main');
      main.type = 'button';
      main.setAttribute('data-ag-action', 'session-open');
      main.setAttribute('data-ag-id', s.id);
      main.setAttribute('aria-label', '打开会话：' + (s.title || '新会话'));
      main.disabled = !!busy;
      var titleLine = el('div', 'ag-session-title-line');
      if (s.pinned === true) titleLine.appendChild(el('span', 'ag-badge pin', '置顶'));
      titleLine.appendChild(el('span', 'ag-session-title', s.title || '新会话'));
      main.appendChild(titleLine);
      var meta = el('div', 'ag-session-meta');
      var updated = H().formatRelativeTime(s.updatedAt || s.createdAt || '');
      if (updated) meta.appendChild(el('span', '', '更新于 ' + updated));
      var running = isRunning(s.id);
      var entry = state.runs[s.id];
      if (running) {
        if (entry && entry.stopping) meta.appendChild(el('span', 'ag-pill warn', '停止中'));
        else if (entry && entry.retry) meta.appendChild(el('span', 'ag-pill warn', '重试中'));
        else if (entry && entry.phase === 'tool') meta.appendChild(el('span', 'ag-pill run', '工具中'));
        else meta.appendChild(el('span', 'ag-pill run', '运行中'));
      } else {
        if (s.status === 'error') meta.appendChild(el('span', 'ag-pill error', '上次失败'));
        else if (s.status === 'interrupted') meta.appendChild(el('span', 'ag-pill warn', '已中断'));
      }
      var qlen = 0;
      try { qlen = (service.getQueue(s.id) || []).length; } catch (_e2) { qlen = 0; }
      if (qlen > 0) meta.appendChild(el('span', 'ag-pill warn', '排队 ' + qlen));
      if (s.archived === true) meta.appendChild(el('span', 'ag-pill', '已归档'));
      main.appendChild(meta);
      row.appendChild(main);

      var acts = el('div', 'ag-session-actions');
      var renameBtn = button('重命名', 'ag-btn mini', 'session-rename');
      renameBtn.setAttribute('data-ag-id', s.id);
      var pinBtn = button(s.pinned === true ? '取消置顶' : '置顶', 'ag-btn mini', 'session-pin');
      pinBtn.setAttribute('data-ag-id', s.id);
      var archiveBtn = button(s.archived === true ? '取消归档' : '归档', 'ag-btn mini', 'session-archive');
      archiveBtn.setAttribute('data-ag-id', s.id);
      var delBtn = button('删除', 'ag-btn mini danger', 'session-delete');
      delBtn.setAttribute('data-ag-id', s.id);
      [renameBtn, pinBtn, archiveBtn, delBtn].forEach(function (b) {
        b.disabled = !!busy;
        acts.appendChild(b);
      });
      if (busy) acts.appendChild(el('span', 'ag-muted', '处理中…'));
      row.appendChild(acts);
      return row;
    }

    function renderSessionsList(force) {
      if (!state.open || destroyed || !nodes.sessionsList) return;
      if (state.renamingId) {
        var exists = false;
        for (var i = 0; i < state.sessions.length; i++) {
          if (state.sessions[i] && state.sessions[i].id === state.renamingId) { exists = true; break; }
        }
        if (exists && !force) return;
        if (!exists) {
          state.renamingId = null;
          state.renameDraft = '';
        }
      }
      var list = nodes.sessionsList;
      var prevTop = list.scrollTop;
      list.textContent = '';

      if (!state.sessionsLoaded && !state.sessionsError) {
        list.appendChild(el('div', 'ag-session-list-msg', '正在加载会话…'));
        return;
      }
      if (!state.sessionsLoaded && state.sessionsError) {
        var errWrap = el('div', 'ag-session-list-msg');
        errWrap.appendChild(el('div', '', '会话列表加载失败：' + fmtError(state.sessionsError)));
        var retryBtn = button('重试', 'ag-btn mini', 'retry-boot');
        errWrap.appendChild(retryBtn);
        list.appendChild(errWrap);
        return;
      }
      if (state.sessionsError) {
        list.appendChild(el('div', 'ag-session-list-msg', '刷新会话列表失败：' + fmtError(state.sessionsError)));
      }

      var q = String(state.query || '').trim().toLowerCase();
      var filtered = [];
      for (var k = 0; k < state.sessions.length; k++) {
        var s = state.sessions[k];
        if (!s) continue;
        if (!q) { filtered.push(s); continue; }
        var t = String(s.title || '').toLowerCase();
        if (t.indexOf(q) >= 0 || String(s.id || '').toLowerCase().indexOf(q) >= 0) filtered.push(s);
      }
      if (!filtered.length) {
        list.appendChild(el('div', 'ag-session-list-msg', q ? '没有匹配的会话' : '还没有会话，点“+ 新建”开始。'));
      } else {
        var frag = doc.createDocumentFragment();
        for (var m = 0; m < filtered.length; m++) frag.appendChild(buildSessionRow(filtered[m]));
        list.appendChild(frag);
      }
      list.scrollTop = prevTop;
    }

    /* ------------------------------- 设置 ------------------------------- */

    function modelIdOf(item) {
      if (item && typeof item === 'object') {
        if (item.id !== undefined && item.id !== null) return String(item.id);
        if (item.name !== undefined && item.name !== null) return String(item.name);
      }
      return (item === undefined || item === null) ? '' : String(item);
    }

    function baseMatchesSaved() {
      if (!state.settings || !state.settings.provider || !nodes.settings) return false;
      var base = providerApiId(nodes.settings.base.value);
      if (!base) return false;
      return base === providerApiId(state.settings.provider.baseUrl);
    }

    function visibleModelCatalog() {
      if (!state.modelCatalog || !state.modelCatalog.length || !nodes.settings) return [];
      var currentBase = providerApiId(nodes.settings.base.value);
      if (!currentBase || currentBase !== providerApiId(state.modelCatalogBaseUrl)) return [];
      return state.modelCatalog;
    }

    function syncBaseSelect() {
      if (!nodes.settings) return;
      var current = providerApiId(nodes.settings.base.value);
      var matched = '';
      for (var i = 0; i < BASE_URL_PRESETS.length; i++) {
        if (current && providerApiId(BASE_URL_PRESETS[i].url) === current) { matched = BASE_URL_PRESETS[i].url; break; }
      }
      nodes.settings.baseSelect.value = matched;
    }

    function renderModelOptions() {
      if (!nodes.settings) return;
      var f = nodes.settings;
      var sel = f.modelSelect;
      var current = String(f.model.value || '').trim();
      while (sel.options.length > 1) sel.remove(sel.options.length - 1);
      var catalog = visibleModelCatalog();
      var seen = Object.create(null);
      var found = false;
      for (var i = 0; i < catalog.length; i++) {
        var id = modelIdOf(catalog[i]);
        if (!id || seen[id]) continue;
        seen[id] = true;
        var opt = el('option', '', id);
        opt.value = id;
        sel.appendChild(opt);
        if (id === current) found = true;
      }
      if (current && !seen[current]) {
        var custom = el('option', '', current + '（已保存/手填）');
        custom.value = current;
        sel.appendChild(custom);
        found = true;
      }
      if (sel.options.length > 0) {
        sel.options[0].textContent = catalog.length
          ? '选择自动探测到的模型（手填见下方）'
          : '自动探测到的模型（手填见下方）';
      }
      sel.value = found ? current : '';
    }

    function updateModelDiscoveryHint() {
      if (!nodes.settings || !nodes.settings.modelDiscoveryHint) return;
      var hint = nodes.settings.modelDiscoveryHint;
      var baseRaw = String(nodes.settings.base.value || '').trim();
      var savedBase = (state.settings && state.settings.provider) ? state.settings.provider.baseUrl : '';
      var d = state.modelDiscovery || {};
      var text = '保存 Base URL 与 API Key 后自动探测 /models；下方可手动填写。';
      var cls = 'ag-field-hint';
      if (!baseRaw) {
        text = '填写 Base URL 后会自动探测模型；也可手动填写。';
      } else if (providerApiId(baseRaw) !== providerApiId(savedBase)) {
        text = 'Base URL 已修改；保存后会重新探测模型（当前列表不可用），也可手动填写。';
      } else if (d.state === 'loading') {
        text = '正在自动探测模型…（也可先手动填写）';
      } else if (d.state === 'ok') {
        if (providerApiId(state.modelCatalogBaseUrl) !== providerApiId(savedBase)) {
          text = '模型列表属于旧的 Base URL；保存或重新打开设置后会重新探测，也可手动填写。';
        } else {
          text = '自动探测到 ' + (d.count || (state.modelCatalog ? state.modelCatalog.length : 0) || 0) + ' 个模型（下拉可选）；也可手动填写。';
          cls = 'ag-field-hint ok';
        }
      } else if (d.state === 'error') {
        text = '自动探测失败：' + fmtError(d.error || d.message || '未知错误') + '；可直接手动填写模型名。';
        cls = 'ag-field-hint warn';
      }
      hint.textContent = text;
      hint.className = cls;
    }

    function renderModelDiscovery() {
      updateModelDiscoveryHint();
      renderModelOptions();
    }

    async function autoDiscoverModels() {
      if (destroyed || !nodes.settings) return;
      var saved = state.settings && state.settings.provider ? String(state.settings.provider.baseUrl || '') : '';
      if (!saved) {
        state.modelDiscovery = { state: 'idle', message: '', error: null, latencyMs: null, count: 0 };
        renderModelDiscovery();
        return;
      }
      var token = ++state.modelDiscoveryToken;
      state.modelDiscovery = { state: 'loading', message: '', error: null, latencyMs: null, count: 0 };
      renderModelDiscovery();
      if (typeof runtime.discoverModels !== 'function') {
        state.modelDiscovery = { state: 'error', message: '', error: { code: ERR.EPROVIDER, message: '当前运行时不支持自动探测' }, latencyMs: null, count: 0 };
        renderModelDiscovery();
        return;
      }
      try {
        var r = await runtime.discoverModels();
        if (destroyed || token !== state.modelDiscoveryToken) return;
        if (r && r.ok) {
          var models = Array.isArray(r.models) ? r.models : [];
          state.modelCatalog = models;
          state.modelCatalogBaseUrl = saved;
          state.modelDiscovery = { state: 'ok', message: '', error: null, latencyMs: r.latencyMs, count: models.length };
        } else {
          state.modelDiscovery = {
            state: 'error', message: '', latencyMs: (r && r.latencyMs) || null, count: 0,
            error: (r && r.error) || { code: ERR.EPROVIDER, message: '自动探测失败' }
          };
        }
      } catch (e) {
        if (destroyed || token !== state.modelDiscoveryToken) return;
        state.modelDiscovery = {
          state: 'error', message: '', latencyMs: null, count: 0,
          error: { code: e && e.code ? e.code : ERR.EPROVIDER, message: e && e.message ? e.message : String(e) }
        };
      }
      renderModelDiscovery();
    }

    function maybeAutoDiscoverModels() {
      if (destroyed || !state.open || state.panel !== 'settings') return;
      if (!state.settings || !state.settings.provider || !state.settings.provider.baseUrl) {
        state.modelDiscovery = { state: 'idle', message: '', error: null, latencyMs: null, count: 0 };
        renderModelDiscovery();
        return;
      }
      autoDiscoverModels();
    }

    function renderProviderApiList() {
      if (!nodes.settings || !nodes.settings.savedApis) return;
      var box = nodes.settings.savedApis;
      box.textContent = '';
      var secrets = (state.settings && state.settings.secrets) || {};
      var map = (secrets.providerApis && typeof secrets.providerApis === 'object') ? secrets.providerApis : {};
      var currentId = state.settings && state.settings.provider ? providerApiId(state.settings.provider.baseUrl) : '';
      var ids = Object.keys(map).filter(function (id) {
        return map[id] && map[id].configured === true;
      }).sort();
      if (!ids.length) {
        box.appendChild(el('div', 'ag-form-note', '还没有保存的 API Key。填好当前 API 的 Key 并保存后会出现在这里。'));
      } else {
        ids.forEach(function (id) {
          var row = el('div', 'ag-api-row');
          var info = el('div', 'ag-api-info');
          info.appendChild(el('div', 'ag-api-id', id));
          if (id === currentId) info.appendChild(el('span', 'ag-api-current', '当前 API'));
          var del = button('删除 Key', 'ag-btn mini danger', 'provider-api-key-delete');
          del.setAttribute('data-api-id', id);
          row.appendChild(info);
          row.appendChild(del);
          box.appendChild(row);
        });
      }
      if (nodes.settings.deleteApiBtn) {
        var savedBase = state.settings && state.settings.provider ? state.settings.provider.baseUrl : '';
        nodes.settings.deleteApiBtn.disabled = !!state.settingsBusy || !savedBase;
      }
    }

    function fillSettingsForm(snap) {
      if (!nodes.settings || !snap) return;
      var f = nodes.settings;
      var p = snap.provider || {};
      f.pn.value = p.providerName || '';
      f.base.value = p.baseUrl || '';
      f.model.value = p.model || '';
      f.maxOut.value = (p.maxOutputTokens !== undefined && p.maxOutputTokens !== null) ? String(p.maxOutputTokens) : '';
      f.ctx.value = (p.contextWindow !== undefined && p.contextWindow !== null) ? String(p.contextWindow) : '';
      f.img.checked = p.supportsImages === true;
      f.imgLimit.value = (p.maxImagesPerRequest === null || p.maxImagesPerRequest === undefined) ? '' : String(p.maxImagesPerRequest);
      f.temp.value = (p.temperature === null || p.temperature === undefined) ? '' : String(p.temperature);
      f.thinking.value = p.reasoningMode || 'auto';
      if (!f.thinking.value) f.thinking.value = 'auto';
      var pr = (p.pricing && typeof p.pricing === 'object') ? p.pricing : {};
      f.priceCurrency.value = pr.currency || '';
      f.priceInput.value = (pr.inputPerM === null || pr.inputPerM === undefined) ? '' : String(pr.inputPerM);
      f.priceOutput.value = (pr.outputPerM === null || pr.outputPerM === undefined) ? '' : String(pr.outputPerM);
      f.priceCacheRead.value = (pr.cacheReadPerM === null || pr.cacheReadPerM === undefined) ? '' : String(pr.cacheReadPerM);
      f.priceCacheWrite.value = (pr.cacheWritePerM === null || pr.cacheWritePerM === undefined) ? '' : String(pr.cacheWritePerM);
      if (!state.instructionsDirty) f.instrInput.value = typeof snap.instructions === 'string' ? snap.instructions : '';
      f.keyInput.value = '';
      f.webKeyInput.value = '';
      state.formDirty = false;
      syncBaseSelect();
      updateModelDiscoveryHint();
      renderModelOptions();
      renderProviderApiList();
      syncSettingsStatus();
    }

    function renderSettingsMessage() {
      if (!nodes.settings) return;
      var m = nodes.settings.msg;
      var msg = state.settingsMsg;
      if (!msg && state.settingsError && state.settingsLoaded) {
        msg = { kind: 'warn', text: '刷新设置失败：' + fmtError(state.settingsError) };
      }
      if (!msg) { m.hidden = true; m.textContent = ''; return; }
      m.hidden = false;
      m.className = 'ag-settings-msg ' + (msg.kind || 'warn');
      m.textContent = msg.text;
    }

    function syncSettingsStatus() {
      if (!nodes.settings || destroyed) return;
      var f = nodes.settings;
      var loaded = state.settingsLoaded === true;
      f.loading.hidden = !(state.settingsLoading && !loaded);
      var showLoadError = !!(state.settingsError && !loaded);
      f.loadError.hidden = !showLoadError;
      if (showLoadError) {
        f.loadError.textContent = '';
        f.loadError.appendChild(el('div', '', '读取设置失败：' + fmtError(state.settingsError)));
        f.loadError.appendChild(button('重试', 'ag-btn mini', 'settings-retry'));
      }
      f.form.hidden = !loaded;

      var secrets = (state.settings && state.settings.secrets) || {};
      var apiId = providerApiId(f.base.value);
      var providerApis = secrets.providerApis;
      var provConfigured;
      if (providerApis && typeof providerApis === 'object') {
        provConfigured = !!(apiId && providerApis[apiId] && providerApis[apiId].configured === true);
      } else {
        provConfigured = !!(apiId && secrets.provider && secrets.provider.configured === true);
      }
      var webConfigured = !!(secrets.web && secrets.web.configured === true);
      f.keyStatus.textContent = provConfigured ? '已配置' : '未配置';
      f.keyStatus.className = 'ag-key-status ' + (provConfigured ? 'configured' : 'missing');
      f.keyInput.placeholder = provConfigured
        ? '已配置（留空保持不变）'
        : (apiId ? '输入该 API 的 API Key' : '先填 Base URL，再填 API Key');
      f.webKeyStatus.textContent = webConfigured ? '已配置' : '未配置';
      f.webKeyStatus.className = 'ag-key-status ' + (webConfigured ? 'configured' : 'missing');
      f.webKeyInput.placeholder = webConfigured ? '已配置（留空保持不变）' : '输入联网用 DeepSeek API Key';

      var busy = !!state.settingsBusy;
      f.keyClear.disabled = busy || !provConfigured;
      f.webKeyClear.disabled = busy || !webConfigured;
      if (f.deleteApiBtn) {
        var savedBase = state.settings && state.settings.provider ? state.settings.provider.baseUrl : '';
        f.deleteApiBtn.disabled = busy || !savedBase;
      }
      f.saveBtn.disabled = busy;
      f.testBtn.disabled = busy;
      f.saveBtn.textContent = state.settingsBusy === 'save' ? '保存中…' : '保存';
      f.testBtn.textContent = state.settingsBusy === 'test' ? '测试中…' : '测试连接';
      if (f.instrStatus && f.instrInput) {
        var maxInstr = (AG && AG.GLOBAL_INSTRUCTIONS_MAX_BYTES) ? AG.GLOBAL_INSTRUCTIONS_MAX_BYTES : 65536;
        var instrRaw = String(f.instrInput.value || '');
        var trimmedInstr = instrRaw.trim();
        var instrBytes = (AG && typeof AG.byteLength === 'function') ? AG.byteLength(trimmedInstr) : trimmedInstr.length;
        var instrParts = ['全局指令：' + instrBytes + ' B / ' + maxInstr + ' B' + (instrBytes > 0 ? '' : '（未设置）')];
        if (state.instructionsDirty) instrParts.push('有未保存修改');
        instrParts.push('保存后下一次请求生效');
        if (instrBytes > maxInstr) instrParts.push('超出上限，无法保存');
        f.instrStatus.textContent = instrParts.join(' · ');
        f.instrStatus.className = 'ag-field-hint' + (instrBytes > maxInstr ? ' warn' : '');
        if (f.instrInput) f.instrInput.disabled = busy || !loaded;
        if (f.instrSave) f.instrSave.disabled = busy || !loaded || !state.instructionsDirty;
      }
      var disableInputs = state.settingsBusy === 'save' || !loaded;
      [f.pn, f.base, f.baseSelect, f.model, f.modelSelect, f.maxOut, f.ctx, f.temp, f.img, f.thinking, f.keyInput, f.webKeyInput].forEach(function (inp) {
        inp.disabled = disableInputs;
      });

      if (!loaded) {
        f.missing.hidden = true;
      } else {
        f.missing.hidden = false;
        var miss = [];
        if (!String(f.base.value || '').trim()) miss.push('Base URL');
        if (!String(f.model.value || '').trim()) miss.push('模型名');
        var parts = [];
        if (miss.length) parts.push('必填缺失：' + miss.join('、'));
        if (!provConfigured) parts.push(apiId ? '该 API 的 API Key 未配置（部分服务需要）' : 'API Key 未配置（部分服务需要）');
        if (!parts.length) {
          f.missing.textContent = '必填项已填写';
          f.missing.className = 'ag-field-hint ok';
        } else {
          f.missing.textContent = parts.join('；');
          f.missing.className = 'ag-field-hint warn';
        }
      }
      renderSettingsMessage();
    }

    function renderTestResult() {
      if (!nodes.settings || destroyed) return;
      var box = nodes.settings.testResult;
      box.textContent = '';
      box.hidden = true;
      box.className = 'ag-test-result';
      var tr = state.testResult;
      if (!tr) return;
      box.hidden = false;
      var latency = (typeof tr.latencyMs === 'number' && isFinite(tr.latencyMs)) ? (tr.latencyMs + ' ms') : 'N/A';
      if (tr.ok) {
        box.className = 'ag-test-result ok';
        var models = Array.isArray(tr.models) ? tr.models : [];
        box.appendChild(el('div', '', '连接成功 · 延迟 ' + latency + ' · 返回模型 ' + models.length + ' 个'));
        if (tr._wasDirty) box.appendChild(el('div', 'ag-form-note', '测试使用的是已保存配置；当前表单有未保存的改动。'));
        if (models.length) {
          var list = el('div', 'ag-model-list');
          var shown = Math.min(models.length, 30);
          for (var i = 0; i < shown; i++) {
            var m = models[i];
            var mid = m && typeof m === 'object' ? (m.id !== undefined ? m.id : m.name) : m;
            if (mid === undefined || mid === null || mid === '') continue;
            var b = el('button', 'ag-model-btn', String(mid));
            b.type = 'button';
            b.setAttribute('data-ag-action', 'model-pick');
            b.setAttribute('data-model-id', String(mid));
            b.title = '填入模型名';
            list.appendChild(b);
          }
          box.appendChild(list);
          if (models.length > shown) box.appendChild(el('div', 'ag-model-more', '还有 ' + (models.length - shown) + ' 个模型未显示'));
        } else {
          box.appendChild(el('div', 'ag-form-note', '未返回模型列表（可手动填写模型名）。'));
        }
      } else {
        box.className = 'ag-test-result error';
        var err = tr.error || {};
        box.appendChild(el('div', '', '连接失败 · 延迟 ' + latency));
        box.appendChild(el('div', '', fmtError(err) || '未知错误'));
      }
    }

    async function refreshPlaybookPreview() {
      var S = nodes.settings;
      if (!S || !S.playbookText) return;
      var statusEl = S.playbookStatus;
      var textEl = S.playbookText;
      var copyEl = S.playbookCopy;
      var restoreEl = S.playbookRestore;
      if (restoreEl) restoreEl.hidden = true;
      if (statusEl) statusEl.textContent = '正在读取默认工作区 playbook…';
      if (copyEl) copyEl.disabled = true;
      var services = null;
      try {
        services = (runtime.host && typeof runtime.host.getServices === 'function') ? runtime.host.getServices() : null;
      } catch (_ePbs) { services = null; }
      var ws = services && services.workspace;
      if (!ws || typeof ws.read !== 'function') {
        textEl.value = '';
        if (statusEl) statusEl.textContent = '无法读取工作区服务；playbook 仍可由 AI 通过 workspace_read 读取。';
        return;
      }
      try {
        var r = await ws.read('default', '/docs/render-playbook.md');
        var content = String((r && r.content) || '');
        textEl.value = content;
        if (copyEl) copyEl.disabled = !content;
        var when = (r && r.updatedAt) ? String(r.updatedAt) : '';
        if (statusEl) statusEl.textContent = content
          ? '默认工作区 /docs/render-playbook.md · 只读 · ' + content.length + ' 字符' + (when ? ' · 更新 ' + when : '')
          : '默认工作区 /docs/render-playbook.md 为空；AI 会用 prompt 内置规则。';
      } catch (e) {
        textEl.value = '';
        if (statusEl) statusEl.textContent = '默认工作区没有 /docs/render-playbook.md（AI 会用 prompt 内置规则；其他工作区可能也没有）。';
        if (restoreEl) restoreEl.hidden = false;
      }
    }

    async function restorePlaybookFile() {
      var api = runtime.host && runtime.host.api;
      var services = null;
      try { services = (runtime.host && typeof runtime.host.getServices === 'function') ? runtime.host.getServices() : null; } catch (_ePbr) { services = null; }
      var ws = services && services.workspace;
      if (!ws || typeof ws.write !== 'function' || typeof ws.write !== 'function') {
        notify('工作区服务不可用，无法恢复 playbook', 'error');
        return;
      }
      if (!api || typeof api.getRenderPlaybook !== 'function') {
        notify('当前开发工具没有提供内置 playbook，无法恢复', 'error');
        return;
      }
      var ok = await hostModal({ title: '恢复内置渲染 playbook', message: '将默认工作区 /docs/render-playbook.md 恢复为内置版本；当前文件会被覆盖。', 'confirm': '恢复', danger: false });
      if (!ok) return;
      try {
        await ws.write('default', '/docs/render-playbook.md', String(api.getRenderPlaybook()), { mime: 'text/markdown' });
        notify('已恢复内置渲染 playbook', 'ok');
        refreshPlaybookPreview();
      } catch (e) {
        notify('恢复 playbook 失败：' + fmtError(e), 'error');
      }
    }

    async function copyPlaybookText() {
      var S = nodes.settings;
      if (!S || !S.playbookText) return;
      var text = String(S.playbookText.value || '');
      if (!text) { notify('没有可复制的 playbook 内容', 'warn'); return; }
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(text);
          notify('已复制渲染 playbook 全文', 'ok');
          return;
        }
      } catch (_ePbCopy) {}
      try {
        S.playbookText.focus();
        S.playbookText.select();
        if (typeof document !== 'undefined' && typeof document.execCommand === 'function' && document.execCommand('copy')) {
          notify('已复制渲染 playbook 全文', 'ok');
          return;
        }
      } catch (_ePbCopy2) {}
      notify('复制失败；请在文本框中手动全选复制', 'warn');
    }

    function openSettingsPanel() {
      if (!state.open || destroyed) return;
      state.settingsMsg = null;
      state.testResult = null;
      state.formDirty = false;
      state.instructionsDirty = false;
      state.settingsError = null;
      showPanel('settings');
      if (state.settings) fillSettingsForm(state.settings);
      else { nodes.settings.form.hidden = true; nodes.settings.missing.hidden = true; }
      syncSettingsStatus();
      renderTestResult();
      refreshInstructionsStatus();
      refreshPlaybookPreview();
      refreshSettings().then(function () {
        if (destroyed || !state.open || state.panel !== 'settings') return;
        maybeAutoDiscoverModels();
      });
    }

    function applySettingsSnapshot(snap) {
      if (!snap || destroyed) return;
      state.settings = snap;
      state.settingsLoaded = true;
      state.settingsLoading = false;
      state.settingsError = null;
      if (!state.open) return;
      updateHeader();
      updateProviderArea();
      if (state.panel === 'settings') {
        if (state.settingsBusy === 'save') syncSettingsStatus();
        else if (state.formDirty) syncSettingsStatus();
        else fillSettingsForm(snap);
      }
      if (state.activeId) loadActiveProjection({ scrollBottom: false });
    }

    async function refreshSettings() {
      var token = ++state.settingsToken;
      state.settingsLoading = true;
      state.settingsError = null;
      if (state.open && state.panel === 'settings') syncSettingsStatus();
      try {
        if (typeof runtime.getSettingsSnapshot !== 'function') throw AG.makeError(ERR.EIO, '运行时未提供 getSettingsSnapshot');
        var snap = await runtime.getSettingsSnapshot();
        if (destroyed || token !== state.settingsToken) return;
        state.settings = snap || null;
        state.settingsLoaded = !!snap;
        state.settingsError = null;
      } catch (e) {
        if (destroyed || token !== state.settingsToken) return;
        state.settingsError = e;
      }
      state.settingsLoading = false;
      if (destroyed || !state.open) return;
      updateHeader();
      updateProviderArea();
      if (state.panel === 'settings') {
        if (state.settingsLoaded && !state.formDirty && state.settingsBusy !== 'save') fillSettingsForm(state.settings);
        else syncSettingsStatus();
      }
    }

    function onSettingsUpdate(snap) {
      if (!snap) return;
      applySettingsSnapshot(snap);
    }

    function readIntField(input, label, maxValue, allowEmpty) {
      var raw = String(input.value === undefined || input.value === null ? '' : input.value).trim();
      if (raw === '') {
        if (allowEmpty) return null;
        throw new Error(label + ' 必须是正整数');
      }
      if (!/^\d+$/.test(raw)) throw new Error(label + ' 必须是正整数');
      var n = Number(raw);
      if (!isFinite(n) || Math.floor(n) !== n || n < 1 || n > maxValue) {
        throw new Error(label + ' 必须在 1..' + maxValue + ' 之间');
      }
      return n;
    }

    function readPriceField(input, label) {
      var raw = String(input.value === undefined || input.value === null ? '' : input.value).trim();
      if (raw === '') return null;
      if (!/^\d+(\.\d+)?$/.test(raw)) throw new Error(label + ' 必须是非负数字，或留空');
      var n = Number(raw);
      if (!isFinite(n) || n < 0 || n > 1000000) throw new Error(label + ' 必须在 0..1000000 之间');
      return n;
    }

    // 手动压缩的可用性（会话级只读判断；会话控制与用量/圆环面板共用同一套，不在两处各写一遍）。
    function compactAvailability(id) {
      if (!id) return { disabled: true, reason: '还没有选择会话' };
      if (state.settingsBusy) return { disabled: true, reason: '正在执行其他设置/压缩操作' };
      if (state.settingsLoaded !== true) return { disabled: true, reason: '设置尚未加载完成' };
      if (isRunning(id)) return { disabled: true, reason: '当前会话正在运行；请先停止或等待本轮结束' };
      if (syncQueue(id).length) return { disabled: true, reason: '当前会话有排队消息；请先等待或移除排队消息' };
      if (!(state.settings && state.settings.providerReady === true)) return { disabled: true, reason: '尚未配置模型 Provider' };
      if (typeof runtime.compactContext !== 'function') return { disabled: true, reason: '当前运行时没有手动压缩接口' };
      return { disabled: false, reason: '' };
    }

    function clearCompactArm() {
      if (state.compactArmTimer) {
        try { cancelLater(state.compactArmTimer); } catch (_eCar) {}
        state.compactArmTimer = 0;
      }
      state.compactArmSession = null;
    }

    function armCompactQuick() {
      var id = state.activeId;
      if (!id || state.settingsBusy) return false;
      var avail = compactAvailability(id);
      if (avail.disabled) return false;
      if (state.compactArmSession === id && state.compactArmTimer) {
        clearCompactArm();
        renderQuickbar();
        return false;
      }
      clearCompactArm();
      state.compactArmSession = id;
      state.compactArmTimer = later(function () {
        state.compactArmTimer = 0;
        state.compactArmSession = null;
        if (!destroyed) renderQuickbar();
      }, 3000);
      renderQuickbar();
      notify('再点一次“压缩上下文”确认（3 秒内有效）', 'info');
      return true;
    }

    async function compactContext() {
      clearCompactArm();
      if (destroyed || state.settingsBusy) return;
      var id = state.activeId;
      if (!id) {
        notify('请先选择会话', 'warn');
        return;
      }
      if (isRunning(id)) {
        notify('运行中不能压缩上下文；请先停止或等待本轮结束', 'warn');
        return;
      }
      if (syncQueue(id).length) {
        notify('会话有排队中的消息，不能手动压缩上下文；请先等待或移除排队消息', 'warn');
        return;
      }
      if (state.settingsLoaded && state.settings && state.settings.providerReady !== true) {
        notify('请先在设置中配置模型 Provider，再手动压缩上下文', 'warn');
        return;
      }
      if (typeof runtime.compactContext !== 'function') {
        notify('当前运行时没有手动压缩接口', 'error');
        return;
      }
      state.settingsBusy = 'compact';
      state.sessionMsg = { kind: 'info', text: '正在压缩当前会话上下文…' };
      refreshSessionControlUI();
      try {
        var r = await runtime.compactContext(id, {});
        if (destroyed) return;
        if (r && r.compacted === true) {
          state.sessionMsg = {
            kind: 'ok',
            text: '上下文已压缩：约节省 ' + H().formatTokens(r.savedTokens) + ' tokens；原始日志保留。'
          };
          notify('上下文已压缩', 'ok');
        } else if (r && r.pruned === true) {
          state.sessionMsg = { kind: 'ok', text: '已修剪旧工具结果；本次未调用摘要模型。' };
          notify('已修剪旧工具结果', 'ok');
        } else {
          var reason = (r && r.error && r.error.message)
            ? String(r.error.message)
            : ((r && r.reason) ? String(r.reason) : '没有可安全压缩的历史');
          state.sessionMsg = { kind: 'warn', text: '未压缩：' + reason };
          notify('未压缩：' + reason, 'warn');
        }
        await loadActiveProjection({ resetError: false });
      } catch (e) {
        if (destroyed) return;
        state.sessionMsg = { kind: 'error', text: '压缩失败：' + fmtError(e) };
        notify('压缩失败：' + fmtError(e), 'error');
      } finally {
        state.settingsBusy = null;
        if (!destroyed && state.open) refreshSessionControlUI();
      }
    }

    async function refreshTeamModeForActive() {
      var id = state.activeId;
      if (!id || typeof service.getTeamMode !== 'function') return null;
      try {
        var info = await service.getTeamMode(id);
        if (destroyed || state.activeId !== id) return null;
        state.teamMode[id] = info || null;
        return state.teamMode[id];
      } catch (_eTeamInfo) {
        return null;
      }
    }

    async function toggleTeamMode() {
      if (destroyed || state.teamModeBusy) return;
      var id = state.activeId;
      if (!id) {
        notify('请先选择会话', 'warn');
        return;
      }
      var proj = (state.projection && state.projection.session && state.projection.session.id === id)
        ? state.projection : null;
      var sess = proj ? proj.session : null;
      var isRoot = !!(sess && String(sess.rootSessionId || sess.id) === String(sess.id));
      if (!isRoot) {
        notify('只有根会话可以切换团队模式；队友会话跟随队长', 'warn');
        return;
      }
      var info = state.teamMode[id] || null;
      var editable = info ? info.editable === true : (sess && sess.archived !== true);
      if (!editable) {
        notify((info && info.rootArchived === true) || (sess && sess.archived === true)
          ? '会话已归档，不能修改团队模式'
          : '当前不能修改团队模式', 'warn');
        return;
      }
      if (typeof service.setTeamMode !== 'function') {
        notify('当前运行时不支持团队模式', 'error');
        return;
      }
      var runActiveAtToggle = isRunning(id) || syncQueue(id).length > 0;
      var next = !(info && info.enabled === true);
      state.teamModeBusy = true;
      if (state.open && state.panel === 'tasks') renderTasks();
      try {
        var res = await service.setTeamMode(id, next);
        if (destroyed) return;
        state.teamMode[id] = res || null;
        if (runActiveAtToggle) {
          notify(res && res.enabled
            ? '团队模式已开启：将在下一轮生效（当前运行中的轮次仍使用切换前的 Team 设置）'
            : '团队模式已关闭：将在下一轮生效（当前运行中的轮次仍使用切换前的 Team 设置）', 'ok');
        } else {
          notify(res && res.enabled
            ? '团队模式已开启：根代理和队友将看到共享任务板工具与说明'
            : '团队模式已关闭：Team 工具与说明已隐藏；任务板保留但不影响模型', 'ok');
        }
      } catch (e) {
        if (destroyed) return;
        notify('切换团队模式失败：' + fmtError(e), 'error');
      } finally {
        state.teamModeBusy = false;
        if (!destroyed && state.open && state.panel === 'tasks') renderTasks();
      }
    }

    function instructionHash(text) {
      try {
        if (AG && AG.instructionDefaults && typeof AG.instructionDefaults.hashText === 'function') {
          return AG.instructionDefaults.hashText(String(text || '').trim());
        }
      } catch (_eHash) {}
      return null;
    }

    async function refreshInstructionsStatus() {
      if (destroyed) return;
      var status = { sessionId: state.activeId || null, workspace: null, loaded: null };
      try {
        if (state.activeId && typeof runtime.getInstructions === 'function') {
          status.loaded = runtime.getInstructions(state.activeId) || null;
        }
      } catch (_eLoaded) {}
      try {
        var host = runtime.host;
        var binding = null;
        if (state.activeId && typeof runtime.getWorkspaceBinding === 'function') {
          try { binding = await runtime.getWorkspaceBinding(state.activeId); } catch (_eBinding) { binding = null; }
        }
        var wsId = (binding && binding.spaceId) || (host && typeof host.activeWorkspaceId === 'function' ? host.activeWorkspaceId() : '');
        var rootPath = (binding && binding.rootPath) || '/';
        var agentPath = rootPath === '/' ? '/AGENTS.md' : rootPath + '/AGENTS.md';
        var services = host && typeof host.getServices === 'function' ? host.getServices() : null;
        var wsService = services && services.workspace;
        if (wsId && wsService && typeof wsService.read === 'function') {
          try {
            var raw = await wsService.read(wsId, agentPath);
            var hasContent = !!(raw && typeof raw.content === 'string');
            var encoding = (raw && raw.encoding) ? String(raw.encoding) : 'utf8';
            var textEncoding = encoding === 'utf8' || encoding === 'utf-8' || encoding === 'text';
            var trimmed = hasContent ? raw.content.trim() : '';
            var bytes = (AG && typeof AG.byteLength === 'function') ? AG.byteLength(trimmed) : trimmed.length;
            status.workspace = {
              present: hasContent && bytes > 0,
              empty: hasContent && textEncoding && bytes === 0,
              bytes: bytes,
              encoding: encoding,
              hash: (hasContent && bytes > 0) ? instructionHash(trimmed) : null
            };
          } catch (readErr) {
            var code = (readErr && readErr.code) ? String(readErr.code) : '';
            if (code === 'ENOENT' || code === 'NOT_FOUND' || code === '404') {
              status.workspace = { present: false, empty: false, bytes: 0, hash: null };
            } else {
              status.workspace = { present: false, error: code || 'EIO' };
            }
          }
          status.workspace.workspaceId = wsId;
          status.workspace.workspaceRoot = rootPath;
          status.workspace.path = agentPath;
        } else {
          status.workspace = {
            present: false, error: 'WORKSPACE_UNAVAILABLE', workspaceId: wsId || '',
            workspaceRoot: rootPath, path: agentPath
          };
        }
      } catch (_eWs) {}
      if (destroyed || state.activeId !== status.sessionId) return;
      state.instructionsStatus = status;
      refreshSessionControlUI();
      if (state.panel === 'settings') syncSettingsStatus();
    }

    async function refreshSessionInstructions() {
      if (destroyed || state.instructionsRefreshing) return;
      state.instructionsRefreshing = true;
      state.sessionMsg = { kind: 'info', text: '正在刷新当前会话 AGENTS.md 状态…' };
      refreshSessionControlUI();
      try {
        await refreshInstructionsStatus();
        if (!destroyed) state.sessionMsg = { kind: 'ok', text: '已刷新当前会话 AGENTS.md 状态。' };
      } catch (e) {
        if (!destroyed) state.sessionMsg = { kind: 'error', text: '刷新 AGENTS.md 状态失败：' + fmtError(e) };
      } finally {
        state.instructionsRefreshing = false;
        if (!destroyed && state.open) refreshSessionControlUI();
      }
    }

    async function saveGlobalInstructionsFromSettings() {
      if (destroyed || state.settingsBusy) return;
      if (typeof runtime.saveGlobalInstructions !== 'function') {
        notify('当前运行时不支持全局指令', 'error');
        return;
      }
      var text = nodes.settings && nodes.settings.instrInput ? nodes.settings.instrInput.value : '';
      state.settingsBusy = 'instructions';
      state.settingsMsg = null;
      syncSettingsStatus();
      try {
        var snap = await runtime.saveGlobalInstructions(text);
        if (destroyed) return;
        state.instructionsDirty = false;
        if (snap) state.settings = snap;
        state.settingsMsg = { kind: 'ok', text: '全局指令已保存；下一次请求生效。' };
        await refreshInstructionsStatus();
      } catch (e) {
        if (!destroyed) state.settingsMsg = { kind: 'error', text: '保存全局指令失败：' + fmtError(e) };
      } finally {
        state.settingsBusy = null;
        if (!destroyed && state.open) syncSettingsStatus();
      }
    }

    function draftAgentsMd() {
      if (destroyed) return;
      if (!state.activeId) {
        notify('先选择会话', 'warn');
        return;
      }
      if (!nodes.input) return;
      nodes.input.value = '请先读取当前项目的关键文件，然后根据实际约定起草或更新工作区根 /AGENTS.md，内容包含项目结构、构建/测试命令、代码风格、边界和验证方式。写之前先读取现有 /AGENTS.md（如果存在）；不要写入 API Key 或其他密钥。';
      if (typeof autoGrow === 'function') autoGrow();
      closePanel();
      nodes.input.focus();
      notify('已填入起草 /AGENTS.md 的提示，可修改后发送', 'info');
    }

    async function toggleDeveloperMode() {
      if (destroyed || state.settingsBusy) return;
      var sessionId = state.activeId;
      if (!sessionId) {
        notify('先选择会话，再切换当前会话的开发者模式', 'warn');
        return;
      }
      var activeSession = activeSessionRecord();
      if (activeSession && isSubagentSessionRecord(activeSession)) {
        notify('子代理/队友会话不能自行切换开发者模式：默认不继承，需由队长会话开启开发者模式并勾选“允许子代理继承开发者模式”', 'warn');
        return;
      }
      if (activeSession && activeSession.archived === true) {
        notify('归档会话不能开启开发者模式，请先恢复会话', 'warn');
        return;
      }
      if (typeof runtime.setDeveloperMode !== 'function') {
        notify('当前运行时没有开发者模式接口', 'error');
        return;
      }
      var on = developerModeEnabled();
      var next = !on;
      state.settingsBusy = 'devmode';
      state.sessionMsg = null;
      refreshSessionControlUI();
      var ok = await hostModal({
        title: next ? '开启当前会话的开发者模式' : '关闭当前会话的开发者模式',
        message: next
          ? '开启后，仅当前这一个会话生效（会话级持久化，刷新后恢复；其他会话不受影响）：当前会话的根/普通 Agent 的工具列表会出现“宿主顶层执行”。子代理/队友默认不继承；只有在队长会话开启开发者模式并勾选“允许子代理继承开发者模式”后，子代理才能使用（已有子代理在下一轮 run 生效，已结束的需先被消息唤醒；仍走现有审批/审计），子代理不能自行开启/修改。它会执行 Agent 生成的 JS 在宿主页顶层 window，可直接访问/修改宿主 DOM、localStorage、IndexedDB、同源 iframe，并且可能读到该 origin 的 Provider Key、改坏宿主 UI；同步死循环只能刷新。默认的隐藏 sandbox 仍然保留。\n\n每轮 run 在开始时固定工具/执行白名单，运行中切换从下一轮 run 生效；顶层执行仍需经过 devtool 现有审批/审计策略（confirm 弹窗、readonly 拒绝、auto 自动放行）。只在确实需要探测宿主或控制宿主 UI 时开启；可随时在当前会话的信息条芯片或会话控制里关闭。'
          : '关闭后，仅当前会话生效：当前会话的 Agent 将不能再宿主顶层执行，下一次 run 的工具列表不再包含“宿主顶层执行”；其他会话的开关不受影响。子代理默认不继承，仅在队长会话开启开发者模式并勾选允许继承后才可用；关闭本会话开发者模式后子代理也不可用。后续代码回到默认隐藏 sandbox。',
        confirmText: next ? '确认开启当前会话开发者模式' : '关闭当前会话开发者模式',
        cancelText: '取消',
        danger: true
      });
      if (destroyed) { return; }
      if (!ok) {
        state.settingsBusy = null;
        refreshSessionControlUI();
        return;
      }
      try {
        var result = await runtime.setDeveloperMode(sessionId, next);
        if (destroyed) return;
        if (result && result.snapshot) {
          state.settings = result.snapshot;
          state.settingsLoaded = true;
          state.settingsError = null;
        }
        if (result && result.session) {
          if (typeof result.session.title === 'string') state.titles[sessionId] = result.session.title;
          if (state.projection && state.projection.session && state.projection.session.id === sessionId) {
            state.projection.session.meta = result.session.meta;
            state.projection.session.archived = result.session.archived;
          }
          for (var i = 0; i < state.sessions.length; i++) {
            if (state.sessions[i] && state.sessions[i].id === sessionId) {
              state.sessions[i].meta = result.session.meta;
              state.sessions[i].archived = result.session.archived;
              break;
            }
          }
        }
        state.sessionMsg = {
          kind: 'ok',
          text: next
            ? '当前会话的开发者模式已开启（仅当前会话；刷新后恢复）。'
            : '当前会话的开发者模式已关闭（仅当前会话）。'
        };
        // 开发者模式变化会影响子代理继承的 effectiveDeveloperMode，刷新会话控制显示。
        ensureSubagentSettings(sessionId, { force: true });
        notify(next ? '当前会话的开发者模式已开启' : '当前会话的开发者模式已关闭', 'ok');
        if (state.open) updateHeader();
      } catch (e) {
        if (destroyed) return;
        state.sessionMsg = { kind: 'error', text: '切换开发者模式失败：' + fmtError(e) };
        notify('切换开发者模式失败：' + fmtError(e), 'error');
      } finally {
        state.settingsBusy = null;
        if (!destroyed && state.open) {
          refreshSessionControlUI();
        }
      }
    }

    async function saveSettings() {
      if (destroyed || state.settingsBusy) return;
      var f = nodes.settings;
      var providerKey = String(f.keyInput.value || '').trim();
      var webKey = String(f.webKeyInput.value || '').trim();
      var patch;
      try {
        var baseUrl = String(f.base.value || '').trim();
        if (baseUrl && !/^https?:\/\//i.test(baseUrl)) throw new Error('Base URL 必须以 http:// 或 https:// 开头');
        var maxOut = readIntField(f.maxOut, '最大输出 token', 1000000, true);
        var ctx = readIntField(f.ctx, '上下文窗口', 100000000, true);
        var maxImages = readIntField(f.imgLimit, '每请求图片上限', 32, true);
        var tempRaw = String(f.temp.value || '').trim();
        var temp;
        if (tempRaw === '') temp = null;
        else {
          temp = Number(tempRaw);
          if (!isFinite(temp) || temp < 0 || temp > 2) throw new Error('温度必须在 0..2 之间，或留空使用默认');
        }
        var pricing = {
          currency: String(f.priceCurrency.value || '').trim(),
          inputPerM: readPriceField(f.priceInput, '输入单价'),
          outputPerM: readPriceField(f.priceOutput, '输出单价'),
          cacheReadPerM: readPriceField(f.priceCacheRead, '缓存读单价'),
          cacheWritePerM: readPriceField(f.priceCacheWrite, '缓存写单价')
        };
        var pricingEmpty = pricing.inputPerM === null && pricing.outputPerM === null &&
          pricing.cacheReadPerM === null && pricing.cacheWritePerM === null;
        patch = {
          providerName: String(f.pn.value || '').trim(),
          baseUrl: baseUrl,
          model: String(f.model.value || '').trim(),
          maxOutputTokens: maxOut,
          contextWindow: ctx,
          supportsImages: f.img.checked === true,
          maxImagesPerRequest: maxImages,
          temperature: temp,
          reasoningMode: f.thinking.value,
          pricing: pricingEmpty ? null : pricing
        };
      } catch (e) {
        state.settingsMsg = { kind: 'error', text: '保存失败：' + (e && e.message ? e.message : String(e)) };
        syncSettingsStatus();
        return;
      }

      state.settingsBusy = 'save';
      state.settingsMsg = null;
      state.testResult = null;
      renderTestResult();
      syncSettingsStatus();
      try {
        if (typeof runtime.saveProviderConfig !== 'function') throw AG.makeError(ERR.EIO, '运行时未提供 saveProviderConfig');
        var snap = await runtime.saveProviderConfig(patch);
        if (providerKey) {
          if (typeof runtime.setApiKey !== 'function') throw AG.makeError(ERR.EIO, '运行时未提供 setApiKey');
          snap = await runtime.setApiKey('provider', providerKey, baseUrl);
        }
        if (webKey) {
          if (typeof runtime.setApiKey !== 'function') throw AG.makeError(ERR.EIO, '运行时未提供 setApiKey');
          snap = await runtime.setApiKey('web', webKey);
        }
        if (destroyed) return;
        f.keyInput.value = '';
        f.webKeyInput.value = '';
        state.formDirty = false;
        if (snap) {
          state.settings = snap;
          state.settingsLoaded = true;
          state.settingsError = null;
        }
        state.settingsMsg = { kind: 'ok', text: '已保存。' };
        updateHeader();
        updateProviderArea();
        fillSettingsForm(state.settings);
        notify('Provider 设置已保存', 'ok');
        maybeAutoDiscoverModels();
      } catch (e) {
        if (destroyed) return;
        var safeErr = scrubSecrets(fmtError(e), [providerKey, webKey]);
        state.settingsMsg = { kind: 'error', text: '保存失败：' + safeErr };
        notify('保存失败：' + safeErr, 'error');
      } finally {
        state.settingsBusy = null;
        if (!destroyed && state.open) {
          syncSettingsStatus();
        }
      }
    }

    async function testConnection() {
      if (destroyed || state.settingsBusy) return;
      var wasDirty = state.formDirty === true;
      state.settingsBusy = 'test';
      state.testResult = null;
      state.settingsMsg = null;
      syncSettingsStatus();
      renderTestResult();
      try {
        if (typeof runtime.testProvider !== 'function') throw AG.makeError(ERR.EIO, '运行时未提供 testProvider');
        var r = await runtime.testProvider();
        if (destroyed) return;
        var res = (r && typeof r === 'object') ? r : { ok: false, error: { code: ERR.EIO, message: '测试没有返回结果' } };
        res._wasDirty = wasDirty;
        state.testResult = res;
        if (res.ok && Array.isArray(res.models) && state.settings && state.settings.provider && state.settings.provider.baseUrl) {
          state.modelCatalog = res.models;
          state.modelCatalogBaseUrl = state.settings.provider.baseUrl;
          state.modelDiscovery = { state: 'ok', message: '', error: null, latencyMs: res.latencyMs || null, count: res.models.length };
          renderModelDiscovery();
        }
      } catch (e) {
        if (destroyed) return;
        state.testResult = {
          ok: false, latencyMs: null, _wasDirty: wasDirty,
          error: { code: (e && e.code) ? e.code : ERR.EIO, message: (e && e.message) ? e.message : String(e) }
        };
      } finally {
        state.settingsBusy = null;
        if (!destroyed && state.open) {
          syncSettingsStatus();
          renderTestResult();
        }
      }
    }

    async function clearKey(scope) {
      if (destroyed || state.settingsBusy) return;
      var baseUrl = '';
      if (scope === 'provider' && nodes.settings) baseUrl = String(nodes.settings.base.value || '').trim();
      var apiId = scope === 'provider' ? providerApiId(baseUrl) : '';
      var label = scope === 'web' ? '联网（DeepSeek）API Key' : ('Provider API Key' + (apiId ? '（' + apiId + '）' : ''));
      state.settingsBusy = 'clear-' + scope;
      syncSettingsStatus();
      var ok = await hostModal({
        title: '清除 API Key',
        message: '将清除已保存的' + label + '。清除后需要重新填写才能使用。',
        confirmText: '清除',
        cancelText: '取消',
        danger: true
      });
      if (destroyed) return;
      if (!ok) {
        state.settingsBusy = null;
        syncSettingsStatus();
        return;
      }
      try {
        if (typeof runtime.clearApiKey !== 'function') throw AG.makeError(ERR.EIO, '运行时未提供 clearApiKey');
        var snap = scope === 'provider'
          ? await runtime.clearApiKey(scope, baseUrl)
          : await runtime.clearApiKey(scope);
        if (destroyed) return;
        if (snap) {
          state.settings = snap;
          state.settingsLoaded = true;
          state.settingsError = null;
        }
        if (scope === 'web') nodes.settings.webKeyInput.value = '';
        else nodes.settings.keyInput.value = '';
        state.settingsMsg = { kind: 'ok', text: label + ' 已清除。' };
        updateHeader();
        updateProviderArea();
        if (!state.formDirty) fillSettingsForm(state.settings);
        else syncSettingsStatus();
        notify(label + ' 已清除', 'ok');
      } catch (e) {
        if (destroyed) return;
        state.settingsMsg = { kind: 'error', text: '清除失败：' + fmtError(e) };
        notify('清除失败：' + fmtError(e), 'error');
      } finally {
        state.settingsBusy = null;
        if (!destroyed && state.open) {
          if (scope === 'provider') renderProviderApiList();
          syncSettingsStatus();
        }
      }
    }

    async function clearProviderApiKey(apiId) {
      if (destroyed || state.settingsBusy) return;
      var id = providerApiId(apiId);
      if (!id) return;
      state.settingsBusy = 'clear-api-key';
      syncSettingsStatus();
      var ok = await hostModal({
        title: '删除 API Key',
        message: '将删除已保存的 API Key：\n' + id + '\n只删除这个 API 的 Key；当前 Base URL/模型和其他 API 的 Key 不受影响。',
        confirmText: '删除 Key',
        cancelText: '取消',
        danger: true
      });
      if (destroyed) return;
      if (!ok) {
        state.settingsBusy = null;
        syncSettingsStatus();
        return;
      }
      try {
        if (typeof runtime.clearApiKey !== 'function') throw AG.makeError(ERR.EIO, '运行时未提供 clearApiKey');
        var snap = await runtime.clearApiKey('provider', id);
        if (destroyed) return;
        if (snap) {
          state.settings = snap;
          state.settingsLoaded = true;
          state.settingsError = null;
        }
        if (nodes.settings && providerApiId(nodes.settings.base.value) === id) nodes.settings.keyInput.value = '';
        state.settingsMsg = { kind: 'ok', text: 'API Key 已删除：' + id };
        updateHeader();
        updateProviderArea();
        if (!state.formDirty) fillSettingsForm(state.settings);
        else renderProviderApiList();
        notify('API Key 已删除', 'ok');
      } catch (e) {
        if (destroyed) return;
        state.settingsMsg = { kind: 'error', text: '删除 API Key 失败：' + fmtError(e) };
        notify('删除 API Key 失败：' + fmtError(e), 'error');
      } finally {
        state.settingsBusy = null;
        if (!destroyed && state.open) {
          renderProviderApiList();
          syncSettingsStatus();
        }
      }
    }

    async function deleteCurrentProviderApi() {
      if (destroyed || state.settingsBusy || state.modelSaving) return;
      var savedBase = state.settings && state.settings.provider ? state.settings.provider.baseUrl : '';
      if (!savedBase) return;
      state.settingsBusy = 'remove-api';
      syncSettingsStatus();
      var ok = await hostModal({
        title: '删除当前 API',
        message: '将清空当前 API 配置（Base URL、模型、输出/上下文等）并删除该 API 的 Key：\n' + savedBase + '\n联网用 DeepSeek API Key 和其他 API 的 Key 不受影响。',
        confirmText: '删除当前 API',
        cancelText: '取消',
        danger: true
      });
      if (destroyed) return;
      if (!ok) {
        state.settingsBusy = null;
        syncSettingsStatus();
        return;
      }
      try {
        if (typeof runtime.removeProviderApi !== 'function') throw AG.makeError(ERR.EIO, '运行时未提供 removeProviderApi');
        var snap = await runtime.removeProviderApi(savedBase);
        if (destroyed) return;
        state.modelDiscoveryToken++;
        state.modelCatalog = [];
        state.modelCatalogBaseUrl = '';
        state.modelDiscovery = { state: 'idle', message: '', error: null, latencyMs: null, count: 0 };
        state.testResult = null;
        state.settingsMsg = { kind: 'ok', text: '当前 API 已删除。' };
        if (snap) {
          state.settings = snap;
          state.settingsLoaded = true;
          state.settingsError = null;
        }
        state.formDirty = false;
        if (nodes.settings) {
          nodes.settings.keyInput.value = '';
          nodes.settings.webKeyInput.value = '';
        }
        updateHeader();
        updateProviderArea();
        fillSettingsForm(state.settings);
        renderTestResult();
        maybeAutoDiscoverModels();
        notify('当前 API 已删除', 'ok');
      } catch (e) {
        if (destroyed) return;
        state.settingsMsg = { kind: 'error', text: '删除当前 API 失败：' + fmtError(e) };
        notify('删除当前 API 失败：' + fmtError(e), 'error');
      } finally {
        state.settingsBusy = null;
        if (!destroyed && state.open) {
          renderProviderApiList();
          syncSettingsStatus();
        }
      }
    }

    function pickModel(modelId) {
      if (destroyed || !modelId || state.settingsBusy === 'save') return;
      var f = nodes.settings;
      if (!f) return;
      f.model.value = String(modelId);
      state.formDirty = true;
      renderModelOptions();
      syncSettingsStatus();
      f.model.focus();
      persistModelSelection(f.model.value);
    }

    async function persistModelSelection(modelId) {
      var id = String(modelId === undefined || modelId === null ? '' : modelId).trim();
      if (destroyed || !id || typeof runtime.saveProviderConfig !== 'function') return;
      if (state.modelSaving) {
        state.pendingModelSelection = id;
        return;
      }
      state.modelSaving = true;
      var savedAny = false;
      try {
        var next = id;
        while (next) {
          state.pendingModelSelection = null;
          if (!baseMatchesSaved()) break;
          var savedModel = (state.settings && state.settings.provider) ? String(state.settings.provider.model || '') : '';
          if (savedModel !== next) {
            var snap = await runtime.saveProviderConfig({ model: next });
            if (destroyed) return;
            if (snap) {
              state.settings = snap;
              state.settingsLoaded = true;
              state.settingsError = null;
            }
            savedAny = true;
            updateHeader();
            updateProviderArea();
            renderModelOptions();
            updateModelDiscoveryHint();
            syncSettingsStatus();
          }
          next = state.pendingModelSelection;
        }
      } catch (e) {
        if (!destroyed) {
          state.settingsMsg = { kind: 'error', text: '保存模型选择失败：' + fmtError(e) };
          notify('保存模型选择失败：' + fmtError(e), 'error');
          syncSettingsStatus();
        }
      } finally {
        state.modelSaving = false;
        if (savedAny && !destroyed) notify('模型选择已保存', 'ok');
      }
    }

    /* ----------------------------- 面板控制 ----------------------------- */

    function showPanel(name) {
      state.panel = name || null;
      if (!nodes.layer) return;
      nodes.backdrop.hidden = !state.panel;
      nodes.sessionsSheet.hidden = state.panel !== 'sessions';
      nodes.tasksSheet.hidden = state.panel !== 'tasks';
      nodes.controlsSheet.hidden = state.panel !== 'controls';
      nodes.usageSheet.hidden = state.panel !== 'usage';
      nodes.workspaceSheet.hidden = state.panel !== 'workspace';
      nodes.settingsSheet.hidden = state.panel !== 'settings';
      if (!state.open) return;
      if (state.panel === 'sessions') renderSessionsList();
      else if (state.panel === 'tasks') renderTasks();
      else if (state.panel === 'controls') renderSessionControl();
      else if (state.panel === 'usage') renderUsage();
      else if (state.panel === 'workspace') renderWorkspaceBrowser();
    }

    function closePanel() {
      if (!state.panel) return;
      showPanel(null);
    }

    /* ----------------------------- 渲染函数 ----------------------------- */

    function isNearBottom() {
      var box = nodes.messages;
      if (!box) return true;
      return (box.scrollHeight - box.scrollTop - box.clientHeight) < 80;
    }

    function updateJump() {
      if (!nodes.jump) return;
      if (!state.open || destroyed) { nodes.jump.hidden = true; return; }
      var box = nodes.messages;
      var scrollable = box.scrollHeight > box.clientHeight + 30;
      nodes.jump.hidden = state.stick || !scrollable;
    }

    function scrollToBottom(force) {
      if (!state.open || destroyed) return;
      if (force) state.stick = true;
      var box = nodes.messages;
      if (state.stick) box.scrollTop = box.scrollHeight;
      updateJump();
    }

    function onMessagesScroll() {
      if (!state.open || destroyed) return;
      state.stick = isNearBottom();
      updateJump();
    }

    function showLoadingState(text) {
      var loading = nodes.loading;
      loading.textContent = '';
      loading.hidden = false;
      loading.appendChild(el('span', 'ag-spinner'));
      loading.appendChild(el('span', '', text || '加载中…'));
    }

    function showEmptyState(icon, title, text, actions, opts) {
      var o = opts || {};
      var empty = nodes.empty;
      empty.textContent = '';
      empty.hidden = false;
      empty.className = 'ag-empty' + (o.variant ? ' ag-empty-' + o.variant : '');
      if (o.brand) {
        var brand = el('div', 'ag-empty-brand');
        brand.appendChild(el('span', 'ag-empty-brand-mark', o.brandMark || '✦'));
        brand.appendChild(el('span', 'ag-empty-brand-name', o.brand));
        empty.appendChild(brand);
      } else if (icon) {
        empty.appendChild(el('div', 'ag-empty-icon', icon));
      }
      empty.appendChild(el('div', 'ag-empty-title', title));
      if (text) empty.appendChild(el('div', 'ag-empty-text', text));
      if (Array.isArray(o.chips) && o.chips.length) {
        var chips = el('div', 'ag-empty-chips');
        for (var ci = 0; ci < o.chips.length; ci++) chips.appendChild(el('span', 'ag-empty-chip', o.chips[ci]));
        empty.appendChild(chips);
      }
      if (actions && actions.length) {
        var wrap = el('div', 'ag-empty-actions');
        actions.forEach(function (a) {
          var b = button(a.label, 'ag-btn' + (a.primary ? ' primary' : ''), a.action, a.aria);
          if (a.disabled) b.disabled = true;
          wrap.appendChild(b);
        });
        empty.appendChild(wrap);
      }
    }

    function buildEmptyWorkspaceEntry() {
      if (!state.activeId) return null;
      var wrap = el('div', 'ag-empty-workspace');
      var label = el('span', 'ag-empty-ws-label');
      label.appendChild(el('span', 'ag-empty-ws-key', '当前工作区：'));
      var value = el('span', 'ag-empty-ws-value', readWorkspaceId());
      value.setAttribute('title', '当前会话工作区（spaceId:/rootPath）');
      label.appendChild(value);
      wrap.appendChild(label);
      wrap.appendChild(button('切换工作区', 'ag-btn mini', 'open-workspace-panel', '打开当前会话的工作区面板'));
      return wrap;
    }

    function renderMessages() {
      if (!state.open || destroyed) return;
      var box = nodes.messages;
      var prevTop = box.scrollTop;
      var wasStick = state.stick || isNearBottom();
      nodes.history.textContent = '';
      nodes.empty.textContent = '';
      nodes.empty.hidden = true;
      nodes.loading.textContent = '';
      nodes.loading.hidden = true;

      var id = state.activeId;
      if (!id) {
        if (state.booting || state.bootInFlight || bootInFlight) showLoadingState('正在加载会话…');
        else if (state.sessionsError && !state.sessionsLoaded) {
          showEmptyState('!', '无法读取会话', fmtError(state.sessionsError), [{ label: '重试', action: 'retry-boot', primary: true }]);
        } else {
          showEmptyState('✦', '开始新的对话',
            '新建一个会话，用一句话说明需求；Agent 会读代码、改文件、开预览，并把结果交给你。',
            [{ label: '新建会话', action: 'new-session', primary: true, disabled: state.busyNew }],
            { brand: 'Devtool Agent', variant: 'landing', chips: ['读代码', '改文件', '看预览', '跟进度'] });
        }
        clearStream();
        renderBanner();
        updateJump();
        return;
      }

      var proj = (state.projection && state.projection.session && state.projection.session.id === id) ? state.projection : null;
      if (!proj) {
        if (state.projectionError) showEmptyState('!', '加载会话失败', fmtError(state.projectionError), [{ label: '重试', action: 'retry-projection', primary: true }]);
        else showLoadingState('正在加载会话…');
        renderBanner();
        updateJump();
        return;
      }

      var entry = state.runs[id];
      var active = isRunning(id) || !!(entry && entry.finalizing);
      var count = D().renderHistory(nodes.history, {
        messages: proj.messages,
        sessionActive: active,
        activeCallId: (entry && entry.active) ? entry.activeCallId : null,
        toolInfo: toolInfo,
        resolveImage: resolveImageForUi
      });
      renderBanner();
      if (count === 0 && !active && nodes.banner.hidden) {
        showEmptyState('💬', '还没有消息', '在下方输入你的需求开始对话；可先确认或切换当前工作区。', [], {
          brand: 'Devtool Agent', variant: 'session'
        });
        var wsEntry = buildEmptyWorkspaceEntry();
        if (wsEntry) nodes.empty.appendChild(wsEntry);
      }
      if (wasStick) { box.scrollTop = box.scrollHeight; state.stick = true; }
      else box.scrollTop = prevTop;
      updateJump();
    }

    function renderBanner() {
      if (!state.open || destroyed) return;
      var b = nodes.banner;
      b.textContent = '';
      b.hidden = true;
      b.className = 'ag-banner';
      if (!state.activeId) return;
      if (state.projectionError && state.projection) {
        b.hidden = false;
        b.className = 'ag-banner error';
        b.appendChild(el('div', 'ag-banner-title', '刷新会话失败'));
        b.appendChild(el('div', 'ag-banner-text', fmtError(state.projectionError)));
        var acts = el('div', 'ag-banner-actions');
        acts.appendChild(button('重试', 'ag-btn mini', 'retry-projection'));
        b.appendChild(acts);
        return;
      }
      var info = bannerInfo();
      if (!info) return;
      b.hidden = false;
      b.className = 'ag-banner ' + (info.kind || 'info');
      b.appendChild(el('div', 'ag-banner-title', info.title || '提示'));
      if (info.text) b.appendChild(el('div', 'ag-banner-text', info.text));
      if (info.codeLine) b.appendChild(el('div', 'ag-banner-code', info.codeLine));
    }

    function resetStreamView() {
      state.streamView = { sessionId: null, runId: null, root: null, textEl: null, reasonWrap: null, reasonPre: null, reasonCount: null };
    }

    function clearStream() {
      resetStreamView();
      if (nodes.stream) nodes.stream.textContent = '';
    }

    function ensureStreamView(entry) {
      var sv = state.streamView;
      var sid = state.activeId;
      if (sv.sessionId === sid && sv.runId === entry.runId && sv.root && sv.root.isConnected) return;
      clearStream();
      var root = el('div', 'ag-stream-bubble');
      var bubble = el('div', 'ag-bubble assistant');
      var reasonWrap = el('details', 'ag-think');
      reasonWrap.hidden = true;
      var reasonSum = el('summary');
      reasonSum.appendChild(doc.createTextNode('思考 · '));
      var reasonCount = el('span', '', '0');
      reasonSum.appendChild(reasonCount);
      reasonSum.appendChild(doc.createTextNode(' 字符'));
      var reasonPre = el('pre');
      reasonWrap.appendChild(reasonSum);
      reasonWrap.appendChild(reasonPre);
      var textEl = el('pre', 'ag-stream-text');
      textEl.hidden = true;
      bubble.appendChild(reasonWrap);
      bubble.appendChild(textEl);
      root.appendChild(bubble);
      nodes.stream.appendChild(root);
      state.streamView = {
        sessionId: sid, runId: entry.runId, root: root, textEl: textEl,
        reasonWrap: reasonWrap, reasonPre: reasonPre, reasonCount: reasonCount
      };
    }

    function updateStreamView(entry) {
      var sv = state.streamView;
      if (!sv || !sv.root) return;
      if (entry.reasoning) {
        sv.reasonWrap.hidden = false;
        sv.reasonPre.textContent = entry.reasoning;
        sv.reasonCount.textContent = String(Array.from(entry.reasoning).length);
      } else {
        sv.reasonWrap.hidden = true;
        sv.reasonPre.textContent = '';
      }
      if (entry.text) {
        sv.textEl.hidden = false;
        sv.textEl.textContent = entry.text;
      } else {
        sv.textEl.hidden = true;
        sv.textEl.textContent = '';
      }
    }

    function renderStreaming() {
      if (!state.open || destroyed) return;
      var id = state.activeId;
      var entry = id ? state.runs[id] : null;
      var visible = !!(entry && (entry.active || entry.finalizing) && (entry.text || entry.reasoning));
      if (!visible) {
        clearStream();
        return;
      }
      ensureStreamView(entry);
      updateStreamView(entry);
    }

    function updateStreaming() {
      if (!state.open || destroyed) return;
      var id = state.activeId;
      var entry = id ? state.runs[id] : null;
      if (!entry || !(entry.active || entry.finalizing)) {
        if (state.streamView.sessionId === id) clearStream();
        return;
      }
      if (!entry.text && !entry.reasoning) {
        if (state.streamView.sessionId === id) clearStream();
        return;
      }
      ensureStreamView(entry);
      updateStreamView(entry);
      maybeAutoScroll();
    }

    function scheduleStreamUpdate() {
      if (!state.open || destroyed || streamTimer) return;
      streamTimer = later(function () {
        streamTimer = 0;
        if (destroyed || !state.open) return;
        updateStreaming();
      }, 16);
    }

    function scheduleHistoryRender() {
      if (!state.open || destroyed || historyTimer) return;
      historyTimer = later(function () {
        historyTimer = 0;
        if (destroyed || !state.open) return;
        renderMessages();
      }, 20);
    }

    function maybeAutoScroll() {
      if (!state.open || destroyed) return;
      if (!state.stick) return;
      var box = nodes.messages;
      box.scrollTop = box.scrollHeight;
      updateJump();
    }

    function renderRunbar() {
      if (!state.open || destroyed) return;
      var bar = nodes.runbar;
      bar.textContent = '';
      bar.hidden = true;
      var id = state.activeId;
      if (!id) return;
      var entry = state.runs[id];
      if (!entry || !entry.active) return;
      bar.hidden = false;
      bar.appendChild(el('span', 'ag-spinner'));
      var textWrap = el('div', 'ag-runbar-text');
      var mainText = '运行中…';
      var subText = '';
      if (entry.stopping) {
        mainText = '正在停止…';
      } else if (entry.retry) {
        var kind = entry.retry.kind === 'empty' ? '空响应'
          : (entry.retry.kind === 'resource' ? '资源不足'
            : (entry.retry.kind === 'context' ? '上下文压缩' : '错误'));
        mainText = '重试中（' + kind + ' ' + entry.retry.attempt + '/' + entry.retry.maxRetries + '）';
        var bits = [];
        if (entry.retry.delayMs) bits.push('延迟 ' + entry.retry.delayMs + 'ms 后重试');
        if (entry.retry.code) bits.push(String(entry.retry.code));
        subText = bits.join(' · ');
      } else if (entry.phase === 'tool') {
        mainText = '工具运行中：' + (entry.toolName || '…');
        subText = '如需审批，请在开发工具弹窗中确认。';
      } else if (entry.phase === 'starting') {
        mainText = '正在启动…';
      } else if (entry.phase === 'generating') {
        mainText = '生成中…';
      } else if (entry.phase === 'running') {
        mainText = '正在运行…';
      }
      if (entry.continuation && !entry.retry) {
        subText += (subText ? ' · ' : '') + '已续传 ' + entry.continuation.attempt + '/' + entry.continuation.max;
      }
      textWrap.appendChild(el('strong', '', mainText));
      if (subText) textWrap.appendChild(el('span', 'ag-runbar-sub', subText));
      bar.appendChild(textWrap);
      bar.appendChild(el('span', 'ag-runbar-time', H().formatClock(Date.now() - (entry.startedAt || Date.now()))));
    }

    function renderQueue() {
      if (!state.open || destroyed || !nodes.queueBox) return;
      var box = nodes.queueBox;
      box.textContent = '';
      box.hidden = true;
      var id = state.activeId;
      if (!id) return;
      var q = state.queues[id];
      if (!Array.isArray(q)) q = syncQueue(id);
      if (!q.length) return;
      box.hidden = false;
      var head = el('div', 'ag-queue-head');
      head.appendChild(el('span', '', '待发送队列（' + q.length + '）'));
      head.appendChild(el('span', '', '当前轮结束后自动发送'));
      box.appendChild(head);
      for (var i = 0; i < q.length; i++) {
        var item = q[i] || {};
        var row = el('div', 'ag-queue-item');
        row.appendChild(el('span', 'ag-muted', (i + 1) + '.'));
        row.appendChild(el('div', 'ag-queue-text', item.content === undefined || item.content === null ? '' : String(item.content)));
        var rm = button('移除', 'ag-btn mini', 'queue-remove', '移除排队消息 ' + (i + 1));
        rm.setAttribute('data-queue-id', String(item.id || ''));
        rm.disabled = state.busyQueueRemove === true;
        row.appendChild(rm);
        box.appendChild(row);
      }
    }

    /* -------------------- 未结清 inbox / 后台任务（2.3 UI） -------------------- */

    function nonNegInt(value, fallback) {
      var n = Number(value);
      if (!isFinite(n) || n < 0) return fallback === undefined ? 0 : fallback;
      return Math.round(n);
    }

    function emptyInboxState() {
      return {
        pending: 0,
        jobCount: 0,
        subagentCount: 0,
        agentMessageCount: 0,
        jobIds: [],
        subagentJobIds: [],
        agentIds: [],
        fromAgentIds: [],
        wakeCount: 0,
        maxConsecutiveWakes: 0,
        wakeCapped: false,
        wakeScheduled: false,
        wakeInFlight: false
      };
    }

    function idList(value) {
      return Array.isArray(value) ? value.slice() : [];
    }

    function normalizeInboxState(raw) {
      var out = emptyInboxState();
      if (!raw || typeof raw !== 'object') return out;
      out.pending = nonNegInt(raw.pending, 0);
      out.jobCount = nonNegInt(raw.jobCount, 0);
      out.subagentCount = nonNegInt(raw.subagentCount, 0);
      out.agentMessageCount = nonNegInt(raw.agentMessageCount, 0);
      out.jobIds = idList(raw.jobIds);
      out.subagentJobIds = idList(raw.subagentJobIds);
      out.agentIds = idList(raw.agentIds);
      out.fromAgentIds = idList(raw.fromAgentIds);
      out.wakeCount = nonNegInt(raw.wakeCount, 0);
      out.maxConsecutiveWakes = nonNegInt(raw.maxConsecutiveWakes, 0);
      out.wakeCapped = raw.wakeCapped === true;
      out.wakeScheduled = raw.wakeScheduled === true;
      out.wakeInFlight = raw.wakeInFlight === true;
      return out;
    }

    function cloneInboxState(src) {
      return normalizeInboxState(src);
    }

    function mergeInboxPayload(base, payload) {
      var out = cloneInboxState(base);
      if (!payload || typeof payload !== 'object') return out;
      if (payload.pending !== undefined) out.pending = nonNegInt(payload.pending, 0);
      if (payload.jobCount !== undefined) out.jobCount = nonNegInt(payload.jobCount, 0);
      if (payload.subagentCount !== undefined) out.subagentCount = nonNegInt(payload.subagentCount, 0);
      if (payload.agentMessageCount !== undefined) out.agentMessageCount = nonNegInt(payload.agentMessageCount, 0);
      if (payload.jobIds !== undefined) out.jobIds = idList(payload.jobIds);
      if (payload.subagentJobIds !== undefined) out.subagentJobIds = idList(payload.subagentJobIds);
      if (payload.agentIds !== undefined) out.agentIds = idList(payload.agentIds);
      if (payload.fromAgentIds !== undefined) out.fromAgentIds = idList(payload.fromAgentIds);
      if (payload.wakeCount !== undefined) out.wakeCount = nonNegInt(payload.wakeCount, 0);
      if (payload.maxConsecutiveWakes !== undefined) out.maxConsecutiveWakes = nonNegInt(payload.maxConsecutiveWakes, 0);
      if (payload.wakeCapped !== undefined) out.wakeCapped = payload.wakeCapped === true;
      if (payload.wakeScheduled !== undefined) out.wakeScheduled = payload.wakeScheduled === true;
      if (payload.wakeInFlight !== undefined) out.wakeInFlight = payload.wakeInFlight === true;
      return out;
    }

    function zeroInboxPending(src) {
      var out = cloneInboxState(src);
      out.pending = 0;
      out.jobCount = 0;
      out.subagentCount = 0;
      out.agentMessageCount = 0;
      out.jobIds = [];
      out.subagentJobIds = [];
      out.agentIds = [];
      out.fromAgentIds = [];
      return out;
    }

    function fetchInboxState(sessionId) {
      try {
        if (typeof service.getInbox !== 'function') return null;
        var raw = service.getInbox(sessionId);
        if (!raw || typeof raw !== 'object') return null;
        return normalizeInboxState(raw);
      } catch (_e) { return null; }
    }

    function refreshInboxForActive() {
      var id = state.activeId;
      if (!id) return;
      var fetched = fetchInboxState(id);
      state.inboxes[id] = fetched || state.inboxes[id] || emptyInboxState();
      if (state.open) renderInboxHint();
    }

    function inboxBreakdownParts(inbox) {
      var parts = [];
      if (nonNegInt(inbox && inbox.jobCount, 0) > 0) parts.push('后台任务 ' + nonNegInt(inbox.jobCount, 0));
      if (nonNegInt(inbox && inbox.subagentCount, 0) > 0) parts.push('队友 ' + nonNegInt(inbox.subagentCount, 0));
      if (nonNegInt(inbox && inbox.agentMessageCount, 0) > 0) parts.push('队友消息 ' + nonNegInt(inbox.agentMessageCount, 0));
      return parts;
    }

    function activeBgJobCount(sessionId) {
      if (!sessionId || !state.bgJobs || state.bgJobs.sessionId !== sessionId || state.bgJobs.unavailable) return 0;
      var list = Array.isArray(state.bgJobs.items) ? state.bgJobs.items : [];
      var n = 0;
      for (var i = 0; i < list.length; i++) {
        var st = list[i] && list[i].state;
        if (st === 'queued' || st === 'running') n++;
      }
      return n;
    }

    function activeSubagentCount(sessionId) {
      if (!sessionId || !state.projection || !state.projection.session || state.projection.session.id !== sessionId) return 0;
      var subs = Array.isArray(state.projection.subagents) ? state.projection.subagents : [];
      var n = 0;
      for (var i = 0; i < subs.length; i++) {
        var st = subs[i] && subs[i].state;
        if (st === 'queued' || st === 'running') n++;
      }
      return n;
    }

    function inboxHintModel() {
      var id = state.activeId;
      if (!id) return null;
      var inbox = state.inboxes[id] || emptyInboxState();
      var pending = nonNegInt(inbox.pending, 0);
      var capped = inbox.wakeCapped === true;
      var running = isRunning(id);
      var activeJobs = activeBgJobCount(id);
      var activeSubagents = activeSubagentCount(id);
      var active = activeJobs + activeSubagents;
      var parts = inboxBreakdownParts(inbox);
      var pendingText = pending > 0
        ? ('待处理通知 ' + pending + (parts.length ? '（' + parts.join(' / ') + '）' : ''))
        : '';
      var activeText = active > 0 ? ('仍有 ' + active + ' 个任务在运行') : '';
      if (capped) {
        var cappedBits = ['已达到自动唤醒上限，待你发消息处理'];
        if (pendingText) cappedBits.push(pendingText);
        if (!running && activeText) cappedBits.push(activeText);
        return { text: cappedBits.join(' · '), kind: 'warn' };
      }
      if (pending > 0) {
        var pendingBits = [pendingText];
        if (!running && activeText) pendingBits.push(activeText);
        return { text: pendingBits.join(' · '), kind: (!running && active > 0) ? 'warn' : 'info' };
      }
      if (!running && active > 0) {
        return { text: '本轮结束，仍有 ' + active + ' 个任务在运行；完成后会通知', kind: 'warn' };
      }
      return null;
    }

    function renderInboxHint() {
      if (!nodes.inboxHint || !nodes.inboxHintText) return;
      var model = (state.open && !destroyed) ? inboxHintModel() : null;
      if (!model) {
        nodes.inboxHint.hidden = true;
        nodes.inboxHint.className = 'ag-inbox-hint';
        nodes.inboxHintText.textContent = '';
        nodes.inboxHint.setAttribute('aria-label', '查看待处理通知与后台任务');
        return;
      }
      nodes.inboxHint.hidden = false;
      nodes.inboxHint.className = 'ag-inbox-hint ' + (model.kind || 'info');
      nodes.inboxHintText.textContent = model.text;
      nodes.inboxHint.setAttribute('aria-label', model.text + '；点击查看任务面板与后台任务');
    }

    function onInboxEvent(name, p) {
      if (destroyed || !p) return;
      var sid = p.sessionId === undefined || p.sessionId === null ? '' : String(p.sessionId);
      if (!sid) return;
      var cur = state.inboxes[sid] || emptyInboxState();
      var next = null;
      if (name === 'inbox:queued' || name === 'inbox:wake-capped') {
        next = mergeInboxPayload(cur, p);
      } else if (name === 'inbox:wake-reset') {
        next = cloneInboxState(cur);
        next.wakeCapped = false;
        next.wakeCount = 0;
        if (p.pending !== undefined) next.pending = nonNegInt(p.pending, 0);
        if (next.pending === 0) next = zeroInboxPending(next);
      } else if (name === 'inbox:delivered') {
        var remaining = p.pending === undefined ? 0 : nonNegInt(p.pending, 0);
        if (remaining > 0) {
          var fetched = fetchInboxState(sid);
          if (fetched && fetched.pending === remaining) {
            next = fetched;
          } else {
            next = zeroInboxPending(mergeInboxPayload(cur, p));
            next.pending = remaining;
            next.wakeCapped = false;
            next.wakeScheduled = false;
            next.wakeInFlight = false;
          }
        } else {
          next = zeroInboxPending(mergeInboxPayload(cur, p));
          next.wakeCapped = false;
          next.wakeScheduled = false;
          next.wakeInFlight = false;
        }
      } else if (name === 'inbox:dropped') {
        var droppedState = fetchInboxState(sid);
        next = droppedState || zeroInboxPending(cur);
        next.wakeCapped = false;
      } else if (name === 'inbox:error') {
        var errorState = fetchInboxState(sid);
        if (errorState) {
          next = errorState;
        } else {
          next = mergeInboxPayload(cur, p);
          var failedCount = nonNegInt(p.count, 0);
          if (failedCount > 0 && !(next.pending > 0)) {
            next.pending = failedCount;
            next.jobCount = nonNegInt(p.jobCount, 0);
            next.subagentCount = nonNegInt(p.subagentCount, 0);
            next.agentMessageCount = nonNegInt(p.agentMessageCount, 0);
          }
          next.wakeCapped = cur.wakeCapped === true;
        }
      } else {
        return;
      }
      state.inboxes[sid] = next;
      if (sid === state.activeId) {
        if (state.open) renderInboxHint();
        scheduleBackgroundJobsRefresh();
      }
    }

    function emptyBgJobs(sessionId) {
      return { sessionId: sessionId || null, items: [], unavailable: false, error: null, loaded: false, loading: false, sig: '' };
    }

    function bgJobLabel(job) {
      var j = job && typeof job === 'object' ? job : {};
      var owner = j.owner && typeof j.owner === 'object' ? j.owner : null;
      if (typeof j.label === 'string' && j.label.trim()) return j.label.trim();
      if (owner && typeof owner.label === 'string' && owner.label.trim()) return owner.label.trim();
      if (owner && typeof owner.toolId === 'string' && owner.toolId.trim()) return owner.toolId.trim();
      return 'N/A';
    }

    function bgJobKind(job) {
      var j = job && typeof job === 'object' ? job : {};
      var owner = j.owner && typeof j.owner === 'object' ? j.owner : null;
      if (j.kind !== undefined && j.kind !== null && String(j.kind).trim()) return String(j.kind).trim();
      if (owner && owner.kind !== undefined && owner.kind !== null && String(owner.kind).trim()) return String(owner.kind).trim();
      return 'N/A';
    }

    function bgJobState(job) {
      var st = job && job.state;
      return st === undefined || st === null || st === '' ? 'unknown' : String(st);
    }

    function bgJobStateLabel(job) {
      var st = bgJobState(job);
      if (st === 'queued') return '排队中';
      if (st === 'running') return '运行中';
      if (st === 'done') return '已完成';
      if (st === 'error') return (job && job.timedOut === true) ? '失败/超时' : '失败';
      if (st === 'cancelled') return '已取消';
      return st === 'unknown' ? '未知' : st.slice(0, 20);
    }

    function bgJobStatePill(job) {
      var st = bgJobState(job);
      if (st === 'running') return 'run';
      if (st === 'done') return 'ok';
      if (st === 'error') return 'error';
      if (st === 'cancelled') return 'warn';
      return '';
    }

    function bgJobErrorText(job) {
      var j = job && typeof job === 'object' ? job : {};
      if (j.error !== undefined && j.error !== null && j.error !== '') {
        try {
          return String(typeof j.error === 'string' ? j.error : fmtError(j.error));
        } catch (_e) {
          return String(j.error);
        }
      }
      if (j.timedOut === true) return '超时';
      return '';
    }

    function shortText(value, max) {
      var s = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
      if (!s) return '';
      var chars = Array.from(s);
      if (chars.length <= max) return s;
      return chars.slice(0, max).join('') + '…';
    }

    function bgJobResultText(job) {
      var j = job && typeof job === 'object' ? job : {};
      if (j.resultSummary !== undefined && j.resultSummary !== null) {
        var rs = shortText(j.resultSummary, 200);
        if (rs) return rs;
      }
      if (j.result === undefined || j.result === null) return '';
      var res = j.result;
      var text = '';
      try {
        if (typeof res === 'string') {
          text = res;
        } else if (res && typeof res === 'object') {
          if (typeof res.result === 'string') text = res.result;
          else if (typeof res.text === 'string') text = res.text;
          else if (typeof res.summary === 'string') text = res.summary;
          else if (res.content !== undefined) text = H().contentToText(res.content);
          else text = H().contentToText(res);
        } else {
          text = String(res);
        }
      } catch (_e) {
        text = '';
      }
      return shortText(text, 200);
    }

    function bgJobDurationMs(job, now) {
      var j = job && typeof job === 'object' ? job : {};
      var st = bgJobState(j);
      var duration = finiteNumber(j.durationMs);
      if (st === 'queued') return null;
      if (st === 'running') {
        var started = j.startedAt ? Date.parse(j.startedAt) : NaN;
        if (isFinite(started)) return Math.max(0, (now || Date.now()) - started);
        if (duration !== null && duration > 0) return duration;
        return null;
      }
      if (duration !== null && (duration > 0 || st === 'done' || st === 'error' || st === 'cancelled')) return Math.max(0, duration);
      var startIso = j.startedAt ? Date.parse(j.startedAt) : NaN;
      var endIso = j.finishedAt ? Date.parse(j.finishedAt) : NaN;
      if (isFinite(startIso) && isFinite(endIso)) return Math.max(0, endIso - startIso);
      return duration;
    }

    function jobsRenderSig(items) {
      var list = Array.isArray(items) ? items : [];
      var out = [];
      for (var i = 0; i < list.length; i++) {
        var j = list[i] && typeof list[i] === 'object' ? list[i] : {};
        var owner = j.owner && typeof j.owner === 'object' ? j.owner : null;
        out.push([
          j.jobId === undefined || j.jobId === null ? '' : String(j.jobId),
          bgJobState(j),
          bgJobKind(j),
          bgJobLabel(j),
          j.error === undefined || j.error === null ? '' : String(j.error),
          j.errorCode === undefined || j.errorCode === null ? '' : String(j.errorCode),
          j.finishedAt === undefined || j.finishedAt === null ? '' : String(j.finishedAt),
          j.cancelRequested === true ? '1' : '0',
          owner ? String(owner.sessionId || '') : ''
        ].join('|'));
      }
      return out.join(';;');
    }

    function applyBgJobsResult(sessionId, result, opts) {
      opts = opts && typeof opts === 'object' ? opts : {};
      var prev = state.bgJobs && state.bgJobs.sessionId === sessionId ? state.bgJobs : null;
      var items = Array.isArray(result && result.items) ? result.items : [];
      var unavailable = !!(result && result.unavailable);
      var err = result && result.error ? result.error : null;
      var sig = unavailable ? ('unavailable|' + (err ? fmtError(err) : '')) : jobsRenderSig(items);
      state.bgJobs = {
        sessionId: sessionId,
        items: items,
        unavailable: unavailable,
        error: err,
        loaded: true,
        loading: false,
        sig: sig
      };
      renderInboxHint();
      if (!state.open) return;
      if (state.panel !== 'tasks' || state.tasksTab !== 'tasks') return;
      if (opts.fromRender === true) return;
      if (opts.forceRender === true || !prev || prev.sig !== sig) renderTasks();
    }

    function refreshBackgroundJobs(opts) {
      opts = opts && typeof opts === 'object' ? opts : {};
      var sid = state.activeId;
      var token = ++state.bgJobsToken;
      if (!sid) {
        state.bgJobs = emptyBgJobs(null);
        renderInboxHint();
        return;
      }
      var jm = null;
      try { jm = runtime && runtime.jobManager ? runtime.jobManager : null; } catch (_eJm) { jm = null; }
      if (!jm || typeof jm.listJobs !== 'function') {
        applyBgJobsResult(sid, { items: [], unavailable: true, error: null }, opts);
        return;
      }
      try {
        if (typeof jm.available === 'function' && jm.available() === false) {
          applyBgJobsResult(sid, { items: [], unavailable: true, error: null }, opts);
          return;
        }
      } catch (_eAvail) {
        applyBgJobsResult(sid, { items: [], unavailable: true, error: null }, opts);
        return;
      }
      var res;
      try {
        res = jm.listJobs({ sessionId: sid });
      } catch (eList) {
        applyBgJobsResult(sid, { items: [], unavailable: true, error: eList }, opts);
        return;
      }
      if (res && typeof res.then === 'function') {
        state.bgJobs = { sessionId: sid, items: [], unavailable: false, error: null, loaded: false, loading: true, sig: 'loading' };
        if (state.open) {
          renderInboxHint();
          if (opts.fromRender !== true && state.panel === 'tasks' && state.tasksTab === 'tasks') renderTasks();
        }
        Promise.resolve(res).then(function (list) {
          if (destroyed || token !== state.bgJobsToken || state.activeId !== sid) return;
          applyBgJobsResult(sid, { items: Array.isArray(list) ? list : [], unavailable: false, error: null }, { fromRender: false, forceRender: true });
        }, function (eAsync) {
          if (destroyed || token !== state.bgJobsToken || state.activeId !== sid) return;
          applyBgJobsResult(sid, { items: [], unavailable: true, error: eAsync }, { fromRender: false, forceRender: true });
        });
        return;
      }
      applyBgJobsResult(sid, { items: Array.isArray(res) ? res : [], unavailable: false, error: null }, opts);
    }

    function scheduleBackgroundJobsRefresh(delay) {
      if (destroyed || !state.open || jobsRefreshTimer) return;
      jobsRefreshTimer = later(function () {
        jobsRefreshTimer = 0;
        if (destroyed || !state.open) return;
        refreshBackgroundJobs();
      }, typeof delay === 'number' ? delay : 30);
    }

    function updateBgJobTimes() {
      if (!state.open || !nodes.tasksBody) return;
      var els = nodes.tasksBody.querySelectorAll('.ag-bg-job.state-running [data-job-started-ms]');
      var now = Date.now();
      for (var i = 0; i < els.length; i++) {
        var started = Number(els[i].getAttribute('data-job-started-ms'));
        if (!isFinite(started)) continue;
        els[i].textContent = '耗时 ' + H().formatDuration(Math.max(0, now - started));
      }
    }

    async function cancelBackgroundJobFlow(jobId) {
      var jid = jobId === undefined || jobId === null ? '' : String(jobId);
      if (destroyed || !jid) return;
      var sid = state.activeId;
      if (!sid) return;
      if (state.cancellingJobs[jid]) return;
      var jm = null;
      try { jm = runtime && runtime.jobManager ? runtime.jobManager : null; } catch (_eJm) { jm = null; }
      if (!jm || typeof jm.cancelJob !== 'function') {
        notify('后台任务管理器不可用，无法停止任务', 'error');
        return;
      }
      var label = jid;
      var list = (state.bgJobs && state.bgJobs.sessionId === sid && Array.isArray(state.bgJobs.items)) ? state.bgJobs.items : [];
      for (var i = 0; i < list.length; i++) {
        if (list[i] && String(list[i].jobId) === jid) {
          label = bgJobLabel(list[i]);
          break;
        }
      }
      state.cancellingJobs[jid] = true;
      if (state.open && state.panel === 'tasks') renderTasks();
      try {
        var ret = jm.cancelJob(jid, { sessionId: sid, byModel: false, reason: 'user_ui' });
        if (ret && typeof ret.then === 'function') await ret;
        if (destroyed) return;
        delete state.cancellingJobs[jid];
        var cancelled = !!(ret && ret.state === 'cancelled');
        notify((cancelled ? '已停止后台任务：' : '已请求停止后台任务：') + label, 'info');
        refreshBackgroundJobs({ forceRender: true });
      } catch (e) {
        if (destroyed) return;
        delete state.cancellingJobs[jid];
        notify('停止后台任务失败：' + fmtError(e), 'error');
        refreshBackgroundJobs({ forceRender: true });
      }
    }

    function renderBackgroundJobsSection(body, id) {
      var sec = el('div', 'ag-task-section ag-task-card ag-bg-jobs-section');
      var head = el('div', 'ag-task-head');
      head.appendChild(el('span', '', '后台任务（当前会话）'));
      var bg = (state.bgJobs && state.bgJobs.sessionId === id) ? state.bgJobs : emptyBgJobs(id);
      if (bg.loaded && !bg.unavailable) head.appendChild(el('span', 'ag-task-count', bg.items.length + ' 个'));
      var refreshBtn = button('刷新', 'ag-btn mini', 'jobs-refresh', '刷新后台任务列表');
      refreshBtn.disabled = bg.loading === true;
      head.appendChild(refreshBtn);
      sec.appendChild(head);
      if (bg.unavailable) {
        sec.appendChild(el('div', 'ag-muted', '后台任务管理器不可用'));
        if (bg.error) sec.appendChild(el('div', 'ag-bg-jobs-note', '读取失败：' + fmtError(bg.error)));
        body.appendChild(sec);
        return;
      }
      if (bg.loading && !bg.loaded) {
        var load = el('div', 'ag-loading');
        load.appendChild(el('span', 'ag-spinner'));
        load.appendChild(el('span', '', '正在读取后台任务…'));
        sec.appendChild(load);
        body.appendChild(sec);
        return;
      }
      if (!bg.loaded) {
        sec.appendChild(el('div', 'ag-muted', '正在读取后台任务…'));
        body.appendChild(sec);
        return;
      }
      var items = Array.isArray(bg.items) ? bg.items : [];
      if (!items.length) {
        sec.appendChild(el('div', 'ag-muted', '当前会话没有后台任务。Agent 用支持 run_in_background 的工具提交的页内任务会显示在这里；仅当前页面有效，刷新/关页即失。'));
        body.appendChild(sec);
        return;
      }
      var now = Date.now();
      for (var i = 0; i < items.length; i++) {
        var job = items[i] && typeof items[i] === 'object' ? items[i] : {};
        var jid = job.jobId === undefined || job.jobId === null ? '' : String(job.jobId);
        var st = bgJobState(job);
        var activeJob = st === 'queued' || st === 'running';
        var row = el('div', 'ag-bg-job state-' + st);
        if (jid) row.setAttribute('data-job-id', jid);
        var rhead = el('div', 'ag-task-head');
        rhead.appendChild(el('span', 'ag-bg-job-label', bgJobLabel(job)));
        rhead.appendChild(el('span', 'ag-pill ' + bgJobStatePill(job), bgJobStateLabel(job)));
        row.appendChild(rhead);
        var meta = el('div', 'ag-goal-meta');
        meta.appendChild(el('span', 'ag-pill', 'kind ' + bgJobKind(job)));
        var durMs = bgJobDurationMs(job, now);
        var timePill = el('span', 'ag-pill ag-bg-job-time', '耗时 ' + (durMs === null ? 'N/A' : H().formatDuration(durMs)));
        if (st === 'running' && job.startedAt) {
          var startedMs = Date.parse(job.startedAt);
          if (isFinite(startedMs)) timePill.setAttribute('data-job-started-ms', String(startedMs));
        }
        meta.appendChild(timePill);
        if (jid) meta.appendChild(el('span', 'ag-pill', 'job ' + jid));
        row.appendChild(meta);
        var summary = el('div', 'ag-bg-job-summary');
        if (st === 'error') {
          summary.className += ' error';
          var errText = bgJobErrorText(job);
          var errCode = job.errorCode ? '（' + String(job.errorCode) + '）' : '';
          summary.textContent = '错误：' + (errText || 'N/A') + errCode;
        } else if (st === 'cancelled') {
          var cancelErr = bgJobErrorText(job);
          summary.textContent = '结果：已取消' + (cancelErr && cancelErr !== '已取消' ? '（' + cancelErr + '）' : '');
        } else if (st === 'done') {
          var doneText = bgJobResultText(job);
          summary.className += ' ok';
          summary.textContent = '结果：' + (doneText || 'N/A');
        } else {
          var extraText = bgJobErrorText(job) || bgJobResultText(job);
          summary.textContent = extraText ? ('结果：' + extraText) : '结果：N/A';
        }
        row.appendChild(summary);
        if (activeJob) {
          var acts = el('div', 'ag-bg-job-actions');
          var cancelling = !!(jid && state.cancellingJobs[jid]);
          var stopBtn = button(cancelling ? '停止中…' : '停止', 'ag-btn mini danger', 'job-cancel', '停止后台任务 ' + bgJobLabel(job));
          stopBtn.setAttribute('data-job-id', jid);
          stopBtn.disabled = cancelling || !jid;
          acts.appendChild(stopBtn);
          row.appendChild(acts);
        }
        sec.appendChild(row);
      }
      sec.appendChild(el('div', 'ag-bg-jobs-note', '只显示当前会话自己的后台任务；停止由用户在界面触发（reason=user_ui）；页内任务仅当前页面有效。'));
      body.appendChild(sec);
    }

    function updateProviderArea() {
      if (!state.open || destroyed) return;
      var warn = nodes.providerWarn;
      warn.textContent = '';
      warn.hidden = true;
      warn.className = 'ag-warn';
      var show = false;
      var isError = false;
      var text = '';
      if (!state.settingsLoaded) {
        if (state.settingsError) {
          show = true;
          isError = true;
          text = '无法读取 Provider 设置：' + fmtError(state.settingsError);
        }
      } else if (!state.settings || state.settings.providerReady !== true) {
        show = true;
        var miss = '';
        if (state.settings && Array.isArray(state.settings.missing)) {
          miss = state.settings.missing.map(function (k) {
            if (k === 'baseUrl') return 'Base URL';
            if (k === 'model') return '模型名';
            return String(k);
          }).join('、');
        }
        text = '尚未配置模型 Provider' + (miss ? '（缺少：' + miss + '）' : '') + '，无法发送消息。';
      }
      if (show) {
        warn.hidden = false;
        if (isError) warn.className = 'ag-warn error';
        warn.appendChild(el('span', 'ag-warn-icon', isError ? '!' : '⚙'));
        var warnBody = el('div', 'ag-warn-body');
        var warnTitle = el('div', 'ag-warn-title', isError ? '无法读取模型设置' : '先连接一个模型服务');
        warnBody.appendChild(warnTitle);
        warnBody.appendChild(el('div', 'ag-warn-text', text));
        if (!isError) {
          warnBody.appendChild(el('div', 'ag-warn-hint', '这是全局设置，会影响所有会话；请点右上角“设置”配置后开始对话。'));
        }
        warn.appendChild(warnBody);
      }
      updateComposer();
    }

    function updateComposer() {
      if (!state.open || destroyed) return;
      var id = state.activeId;
      var hasSession = !!id;
      nodes.composer.hidden = !hasSession;
      nodes.hint.hidden = !hasSession;
      if (nodes.quickbar) nodes.quickbar.hidden = !hasSession;
      renderQuickbar();
      if (!hasSession) {
        thinkingMenuOpen = false;
        if (nodes.pendingFilesBox) nodes.pendingFilesBox.hidden = true;
        if (nodes.fileStatus) nodes.fileStatus.hidden = true;
        return;
      }
      var running = isRunning(id);
      var entry = state.runs[id];
      var stopping = !!(running && entry && entry.stopping);
      var hasText = !!String(nodes.input.value || '').trim();
      var hasFiles = pendingFilesForActive().length > 0;
      var hasPayload = hasText || hasFiles;
      var sendBtn = nodes.sendBtn;
      var queueBtn = nodes.queueBtn;
      if (stopping) {
        sendBtn.disabled = true;
        sendBtn.textContent = '停止中…';
        sendBtn.className = 'ag-btn danger';
      } else if (running) {
        sendBtn.disabled = false;
        sendBtn.textContent = '停止';
        sendBtn.className = 'ag-btn danger';
      } else {
        sendBtn.disabled = !hasPayload || state.busySend || state.uploadingFiles === true;
        sendBtn.textContent = '发送';
        sendBtn.className = 'ag-btn primary';
      }
      if (running && hasPayload && !stopping) {
        queueBtn.hidden = false;
        queueBtn.disabled = state.busyQueue === true || state.uploadingFiles === true;
      } else {
        queueBtn.hidden = true;
        queueBtn.disabled = true;
      }
      if (running) {
        if (stopping) nodes.hint.textContent = '正在停止当前运行…';
        else if (coarse) nodes.hint.textContent = '运行中：有文字时可点“排队”加入下一轮；点“停止”中止当前运行。';
        else nodes.hint.textContent = '运行中：Enter 或“排队”把输入加入队列；Shift+Enter 换行；“停止”中止当前运行。';
      } else {
        nodes.hint.textContent = coarse ? 'Enter 换行；点“发送”提交。' : 'Enter 发送 · Shift+Enter 换行';
      }
    }

    function autoGrow() {
      var ta = nodes.input;
      if (!ta) return;
      try {
        ta.style.height = 'auto';
        var h = Math.min(Math.max(ta.scrollHeight, 38), 120);
        ta.style.height = h + 'px';
      } catch (_e) {}
    }

    async function loadSubagentTrace(container, sessionId) {
      if (destroyed || !container || !sessionId) return;
      if (container.getAttribute('data-trace-loaded') === '1') return;
      container.setAttribute('data-trace-loaded', '1');
      container.textContent = '';
      container.appendChild(el('div', 'ag-muted', '正在加载只读 trace…'));
      try {
        var proj = await service.openSession(sessionId);
        if (destroyed || !container || !container.isConnected) return;
        container.textContent = '';
        if (!proj || !Array.isArray(proj.messages) || !proj.messages.length) {
          container.appendChild(el('div', 'ag-muted', '（子代理还没有消息）'));
          return;
        }
        var hist = el('div', 'ag-history');
        container.appendChild(hist);
        if (AG.agentUIDom && typeof AG.agentUIDom.renderHistory === 'function') {
          AG.agentUIDom.renderHistory(hist, {
            messages: proj.messages,
            sessionActive: false,
            activeCallId: null,
            toolInfo: toolInfo,
            resolveImage: resolveImageForUi
          });
        } else {
          container.appendChild(el('div', 'ag-muted', 'trace 渲染器未加载'));
        }
      } catch (e) {
        if (destroyed || !container || !container.isConnected) return;
        container.textContent = '';
        container.appendChild(el('div', 'ag-subagent-error', '加载 trace 失败：' + fmtError(e)));
      }
    }

    function renderSubagentTodos(container, entry) {
      if (!container) return;
      container.textContent = '';
      if (!entry || !Array.isArray(entry.todos)) return;
      if (!entry.todos.length) {
        container.appendChild(el('div', 'ag-muted', '队友任务清单：暂无'));
        return;
      }
      container.appendChild(el('div', 'ag-subagent-todos-title', '队友任务清单（' + entry.todos.length + '）'));
      var list = el('div', 'ag-todo-list');
      for (var i = 0; i < entry.todos.length; i++) {
        var todo = entry.todos[i] || {};
        var st = (todo.status === 'completed' || todo.status === 'in_progress') ? todo.status : 'pending';
        var row = el('div', 'ag-todo ' + st);
        var icon = st === 'completed' ? '✓' : (st === 'in_progress' ? '◐' : '○');
        row.appendChild(el('span', 'ag-todo-icon', icon));
        row.appendChild(el('span', 'ag-todo-text', todo.content === undefined || todo.content === null ? '' : String(todo.content)));
        row.appendChild(el('span', 'ag-todo-status', st === 'completed' ? '已完成' : (st === 'in_progress' ? '进行中' : '待办')));
        list.appendChild(row);
      }
      container.appendChild(list);
    }

    async function loadSubagentTodos(container, sessionId) {
      if (destroyed || !container || !sessionId) return;
      var cached = state.subagentTodos[sessionId];
      if (cached) {
        renderSubagentTodos(container, cached);
        return;
      }
      if (container.getAttribute('data-todos-loading') === '1') return;
      container.setAttribute('data-todos-loading', '1');
      try {
        var proj = await service.openSession(sessionId);
        if (destroyed) return;
        var entry = {
          todos: Array.isArray(proj && proj.todos) ? proj.todos : [],
          at: Date.now()
        };
        state.subagentTodos[sessionId] = entry;
        if (container.isConnected) renderSubagentTodos(container, entry);
      } catch (_eTodos) {
        if (container.isConnected) {
          container.textContent = '';
          container.appendChild(el('div', 'ag-muted', '队友任务清单读取失败'));
        }
      } finally {
        container.removeAttribute('data-todos-loading');
      }
    }

    async function cancelSubagentFlow(jobId) {
      if (destroyed || !jobId) return;
      if (typeof runtime.cancelSubagent !== 'function') {
        notify('当前运行时不支持取消子代理', 'error');
        return;
      }
      try {
        await runtime.cancelSubagent(jobId, { reason: 'user' });
        if (destroyed) return;
        notify('已请求取消子代理', 'info');
        if (state.panel === 'tasks' && state.activeId) await loadActiveProjection();
      } catch (e) {
        if (!destroyed) notify('取消子代理失败：' + fmtError(e), 'error');
      }
    }


    async function refreshUsage() {
      if (destroyed) return;
      try { await refreshSettings(); } catch (_eRefresh) {}
      try { if (state.activeId) await loadActiveProjection({ scrollBottom: false }); } catch (_eProj) {}
      if (!destroyed && state.panel === 'usage') renderUsage();
    }

    function resolveImageForUi(ref) {
      if (!ref || typeof ref !== 'object' || !ref.path) return Promise.resolve(null);
      var wsId = String(ref.ws || '');
      if (!wsId) return Promise.resolve(null);
      var key = wsId + '|' + String(ref.path) + '|' + String(ref.version === undefined || ref.version === null ? '' : ref.version);
      if (state.imagePreviewCache[key]) return Promise.resolve(state.imagePreviewCache[key]);
      try {
        var host = runtime.host;
        var services = host && typeof host.getServices === 'function' ? host.getServices() : null;
        var wsService = services && services.workspace;
        if (!wsService || typeof wsService.read !== 'function') return Promise.resolve(null);
        return wsService.read(wsId, ref.path).then(function (raw) {
          if (!raw || raw.encoding !== 'dataurl' || typeof raw.content !== 'string' || !/^data:/i.test(raw.content)) return null;
          state.imagePreviewCache[key] = raw.content;
          return raw.content;
        }).catch(function () { return null; });
      } catch (_e) {
        return Promise.resolve(null);
      }
    }

    function usageCostValue(usage, pricing) {
      if (!usage || !pricing) return null;
      function price(v) {
        if (v === null || v === undefined || v === '') return null;
        var n = Number(v);
        return isFinite(n) && n >= 0 ? n : null;
      }
      var pIn = price(pricing.inputPerM);
      var pOut = price(pricing.outputPerM);
      var pRead = price(pricing.cacheReadPerM);
      var pWrite = price(pricing.cacheWritePerM);
      if (pIn === null || pOut === null || pRead === null || pWrite === null) return null;
      var prompt = (typeof usage.promptTokens === 'number' && isFinite(usage.promptTokens)) ? usage.promptTokens : 0;
      var cached = (typeof usage.cacheReadTokens === 'number' && isFinite(usage.cacheReadTokens)) ? usage.cacheReadTokens : 0;
      var uncached = (typeof usage.uncachedInputTokens === 'number' && isFinite(usage.uncachedInputTokens))
        ? usage.uncachedInputTokens : Math.max(0, prompt - cached);
      var write = (typeof usage.cacheWriteTokens === 'number' && isFinite(usage.cacheWriteTokens)) ? usage.cacheWriteTokens : 0;
      var output = (typeof usage.outputTokens === 'number' && isFinite(usage.outputTokens)) ? usage.outputTokens : 0;
      return (uncached * pIn + cached * pRead + write * pWrite + output * pOut) / 1000000;
    }

    function formatCost(value) {
      if (value === null || value === undefined || !isFinite(value)) return 'N/A';
      if (value === 0) return '0';
      if (value < 0.0001) return '<0.0001';
      return value.toFixed(value < 1 ? 4 : 2);
    }

    function usageResetLabel(reason) {
      var map = {
        'baseline': '首次请求/基线',
        'provider': 'Provider 变化',
        'model': '模型变化',
        'system-prompt': '系统提示变化',
        'tool-schema': '工具 schema 变化',
        'request-config': '请求配置变化',
        'tool-prune': '工具结果修剪',
        'compaction': '上下文压缩',
        'unknown': '未知原因'
      };
      var key = String(reason == null ? '' : reason);
      return map[key] || key || '未知原因';
    }

    function usageResetDetail(reset) {
      if (!reset || !reset.from || !reset.to) return '';
      var f = reset.from;
      var t = reset.to;
      if (typeof f !== 'object' || typeof t !== 'object') {
        return (typeof f === 'string' || typeof f === 'number' ? String(f) : '') +
          (typeof t === 'string' || typeof t === 'number' ? ' → ' + String(t) : '');
      }
      if (reset.reason === 'model' && (f.model || t.model)) return String(f.model || '?') + ' → ' + String(t.model || '?');
      if (reset.reason === 'provider' && (f.provider || t.provider)) return String(f.provider || '?') + ' → ' + String(t.provider || '?');
      if (reset.reason === 'tool-schema') {
        return '工具数 ' + (f.toolsCount === undefined ? '?' : f.toolsCount) + ' → ' + (t.toolsCount === undefined ? '?' : t.toolsCount);
      }
      if (reset.reason === 'system-prompt') return 'systemHash 变化';
      return '';
    }

    function buildUsageCompactSection(id) {
      var section = el('div', 'ag-usage-section ag-compact-section');
      section.appendChild(el('div', 'ag-usage-section-title', '手动压缩上下文'));
      var sess = (state.projection && state.projection.session && state.projection.session.id === id)
        ? state.projection.session : null;
      var isSub = !!(sess && (sess.parentSessionId ||
        String(sess.rootSessionId || sess.id || '') !== String(sess.id || '')));
      section.appendChild(el('div', 'ag-field-hint',
        (isSub ? '队友会话' : '根会话') + ' · 仅影响当前会话' +
        (isSub ? '；子代理/队友会话可独立手动压缩，父会话历史不受影响' : '')));
      var avail = compactAvailability(id);
      var row = el('div', 'ag-compact-actions');
      var btn = button(state.settingsBusy === 'compact' ? '压缩中…' : '压缩上下文', 'ag-btn primary', 'context-compact');
      btn.disabled = avail.disabled;
      if (avail.reason) btn.title = avail.reason;
      row.appendChild(btn);
      section.appendChild(row);
      section.appendChild(el('div', 'ag-field-hint' + (avail.disabled ? ' warn' : ''),
        avail.disabled
          ? ('不可用：' + avail.reason)
          : '可用：当前会话空闲、无排队消息且 Provider 已配置。原始事件日志保留。'));
      if (state.sessionMsg && state.sessionMsg.text &&
          (String(state.sessionMsg.text).indexOf('压缩') >= 0 || String(state.sessionMsg.text).indexOf('修剪') >= 0)) {
        section.appendChild(el('div', 'ag-settings-msg ' + (state.sessionMsg.kind || 'info'), state.sessionMsg.text));
      }
      return section;
    }

    function renderUsage() {
      if (!state.open || destroyed || !nodes.usageBody) return;
      var body = nodes.usageBody;
      var prevTop = body.scrollTop;
      body.textContent = '';
      var id = state.activeId;
      if (!id) {
        body.appendChild(el('div', 'ag-muted', '还没有选择会话。先新建或打开一个会话。'));
        body.scrollTop = prevTop;
        return;
      }
      var ctxView = state.context && state.context[id];
      var sessionTitle = state.projection && state.projection.session ? state.projection.session.title : id;
      body.appendChild(el('div', 'ag-form-section-title', '当前会话 · ' + (sessionTitle || id)));
      body.appendChild(buildUsageCompactSection(id));
      if (!ctxView) {
        body.appendChild(el('div', 'ag-muted', state.projectionLoading ? '正在加载用量…' : '尚无用量数据。先发送一条消息，再打开这里。'));
        body.scrollTop = prevTop;
        return;
      }
      var usage = (ctxView && ctxView.usage && typeof ctxView.usage === 'object') ? ctxView.usage : {};
      var usg = usage.session || {};
      var cache = ctxView.cache || {};
      var ctxInfo = ctxView.context || {};
      var compaction = ctxView.compaction || {};
      var pricing = state.settings && state.settings.provider && state.settings.provider.pricing;
      var cost = usageCostValue(usg, pricing);
      var costCurrency = pricing && pricing.currency ? ' ' + pricing.currency : '';
      function stat(label, value, sub, tone) {
        var cell = el('div', 'ag-usage-stat' + (tone ? ' ' + tone : ''));
        cell.appendChild(el('div', 'ag-usage-stat-label', label));
        cell.appendChild(el('div', 'ag-usage-stat-value', value));
        if (sub) cell.appendChild(el('div', 'ag-usage-stat-sub', sub));
        grid.appendChild(cell);
      }
      var grid = el('div', 'ag-usage-stat-grid');
      stat('请求 / 压缩尝试', H().formatTokens(usg.requestCount), '已报告 usage ' + H().formatTokens(usg.usageCount), usg.complete === false ? 'warn' : '');
      stat('输入 tokens', H().formatTokens(usg.promptTokens), '缓存读 ' + H().formatTokens(usg.cacheReadTokens));
      stat('输出 tokens', H().formatTokens(usg.outputTokens), '推理 ' + H().formatTokens(usg.reasoningTokens));
      stat('缓存命中', typeof usg.cacheHitRate === 'number' && isFinite(usg.cacheHitRate) ? Math.round(usg.cacheHitRate * 100) + '%' : 'N/A',
        usg.cacheReadAvailable === true ? '按 Provider 报告' : 'Provider 未报告');
      stat('估算成本', cost === null ? 'N/A' : formatCost(cost) + costCurrency, cost === null ? '未配置或缺少单价' : '按设置页每百万 token 单价');
      stat('缓存失效', H().formatTokens(cache.resetCount), cache.lastReset && cache.lastReset.reason ? usageResetLabel(cache.lastReset.reason) : '尚无记录');
      body.appendChild(grid);

      if (usg.complete === false) {
        body.appendChild(el('div', 'ag-field-hint warn', '部分请求没有 Provider usage/cache 字段；N/A 表示未知，不是 0。'));
      }

      var contextSection = el('div', 'ag-usage-section');
      contextSection.appendChild(el('div', 'ag-usage-section-title', '上下文压力'));
      var used = (typeof ctxInfo.projectedTokens === 'number' && isFinite(ctxInfo.projectedTokens))
        ? ctxInfo.projectedTokens
        : ((typeof ctxInfo.estimatedTokens === 'number' && isFinite(ctxInfo.estimatedTokens)) ? ctxInfo.estimatedTokens : null);
      var win = (typeof ctxInfo.contextWindow === 'number' && isFinite(ctxInfo.contextWindow)) ? ctxInfo.contextWindow : null;
      contextSection.appendChild(el('div', 'ag-usage-kv',
        '占用 ' + H().formatTokens(used) + ' / ' + H().formatTokens(win) +
        (used !== null && win ? '（' + Math.round(used / win * 100) + '%）' : '') +
        ' · 阈值 ' + H().formatTokens(ctxInfo.thresholdTokens) +
        ' · 保留 ' + H().formatTokens(ctxInfo.retainTokens)));
      contextSection.appendChild(el('div', 'ag-usage-kv',
        '构成估算：system ' + H().formatTokens(ctxInfo.breakdown && ctxInfo.breakdown.systemTokens) +
        ' · tools ' + H().formatTokens(ctxInfo.breakdown && ctxInfo.breakdown.toolsTokens) +
        ' · messages ' + H().formatTokens(ctxInfo.breakdown && ctxInfo.breakdown.messageTokens)));
      body.appendChild(contextSection);

      var requests = Array.isArray(usage.requests) ? usage.requests : [];
      var regular = requests.filter(function (r) { return r && r.purpose !== 'compaction'; });
      var trendSection = el('div', 'ag-usage-section');
      trendSection.appendChild(el('div', 'ag-usage-section-title', '请求趋势 · 最近 ' + Math.min(20, regular.length) + ' 次常规请求'));
      if (!regular.length) {
        trendSection.appendChild(el('div', 'ag-muted', '还没有常规请求样本。'));
      } else {
        trendSection.appendChild(el('div', 'ag-usage-legend',
          '柱高=输入 tokens；蓝色=缓存读，浅色=未缓存输入。'));
        var trend = regular.slice(-20);
        var maxPrompt = 1;
        for (var ti = 0; ti < trend.length; ti++) {
          var tr = trend[ti] || {};
          var tu = tr.usage || {};
          var tp = (typeof tu.promptTokens === 'number' && isFinite(tu.promptTokens)) ? tu.promptTokens : (Number(tr.estimatedPromptTokens) || 0);
          if (tp > maxPrompt) maxPrompt = tp;
        }
        var chart = el('div', 'ag-usage-chart');
        var base = el('div', 'ag-usage-chart-base');
        for (var bi = 0; bi < trend.length; bi++) {
          var item = trend[bi] || {};
          var iu = item.usage || {};
          var promptTokens = (typeof iu.promptTokens === 'number' && isFinite(iu.promptTokens))
            ? iu.promptTokens : (Number(item.estimatedPromptTokens) || 0);
          var cachedTokens = (typeof iu.cacheReadTokens === 'number' && isFinite(iu.cacheReadTokens)) ? iu.cacheReadTokens : 0;
          var uncachedTokens = (typeof iu.uncachedInputTokens === 'number' && isFinite(iu.uncachedInputTokens))
            ? iu.uncachedInputTokens : Math.max(0, promptTokens - cachedTokens);
          var col = el('div', 'ag-usage-bar-col');
          var track = el('div', 'ag-usage-bar-track');
          var bar = el('div', 'ag-usage-bar');
          bar.style.height = Math.max(2, Math.round(promptTokens / maxPrompt * 100)) + '%';
          var cseg = el('div', 'ag-usage-bar-cached');
          cseg.style.height = promptTokens > 0 ? (cachedTokens / promptTokens * 100) + '%' : '0%';
          var useg = el('div', 'ag-usage-bar-uncached');
          useg.style.height = promptTokens > 0 ? (Math.max(0, uncachedTokens) / promptTokens * 100) + '%' : '100%';
          bar.appendChild(cseg);
          bar.appendChild(useg);
          track.appendChild(bar);
          col.appendChild(track);
          col.setAttribute('title',
            '#' + (item.seq === null || item.seq === undefined ? '?' : item.seq) +
            ' · ' + (item.agentId || 'root') +
            ' · 输入 ' + H().formatTokens(promptTokens) +
            ' · 缓存读 ' + H().formatTokens(cachedTokens) +
            ' · 输出 ' + H().formatTokens(iu.outputTokens) +
            (item.purpose ? ' · ' + item.purpose : ''));
          chart.appendChild(col);
        }
        chart.appendChild(base);
        trendSection.appendChild(chart);
        trendSection.appendChild(el('div', 'ag-usage-legend', '纵轴上限 ' + H().formatTokens(maxPrompt) + ' tokens'));

        var recent = regular.slice(-10).reverse();
        var reqList = el('div', 'ag-usage-req-list');
        for (var ri = 0; ri < recent.length; ri++) {
          var rq = recent[ri] || {};
          var ru = rq.usage || {};
          var row = el('div', 'ag-usage-req-row');
          var head = el('div', 'ag-usage-req-head');
          head.appendChild(el('span', 'ag-usage-req-time', rq.at ? H().formatRelativeTime(rq.at, Date.now()) : ('#' + (rq.seq === null || rq.seq === undefined ? '?' : rq.seq))));
          head.appendChild(el('span', 'ag-pill', rq.agentId || 'root'));
          if (rq.purpose && rq.purpose !== 'assistant') head.appendChild(el('span', 'ag-pill', String(rq.purpose)));
          var hit = (typeof ru.cacheHitRate === 'number' && isFinite(ru.cacheHitRate)) ? Math.round(ru.cacheHitRate * 100) + '%' : 'N/A';
          head.appendChild(el('span', 'ag-usage-req-meta',
            '输入 ' + H().formatTokens(ru.promptTokens !== null && ru.promptTokens !== undefined ? ru.promptTokens : rq.estimatedPromptTokens) +
            ' · 缓存 ' + hit +
            ' · 输出 ' + H().formatTokens(ru.outputTokens)));
          row.appendChild(head);
          reqList.appendChild(row);
        }
        trendSection.appendChild(el('div', 'ag-usage-section-title', '最近请求（新→旧）'));
        trendSection.appendChild(reqList);
        if (usage.requestsTotal !== undefined && usage.requestsTotal > requests.length) {
          trendSection.appendChild(el('div', 'ag-muted', '仅保留最近 ' + requests.length + ' / ' + usage.requestsTotal + ' 个请求样本。'));
        }
      }
      body.appendChild(trendSection);

      var resetSection = el('div', 'ag-usage-section');
      resetSection.appendChild(el('div', 'ag-usage-section-title', '缓存失效记录 · 共 ' + H().formatTokens(cache.resetCount) + ' 次'));
      var resets = Array.isArray(cache.resets) ? cache.resets : [];
      if (!resets.length) {
        resetSection.appendChild(el('div', 'ag-muted', '尚无缓存失效记录。'));
      } else {
        var resetList = el('div', 'ag-usage-reset-list');
        var shown = resets.slice(-20).reverse();
        for (var xi = 0; xi < shown.length; xi++) {
          var rr = shown[xi] || {};
          var rrow = el('div', 'ag-usage-reset-row');
          rrow.appendChild(el('span', 'ag-usage-reset-time', rr.at ? H().formatRelativeTime(rr.at, Date.now()) : ('#' + (rr.seq === null || rr.seq === undefined ? '?' : rr.seq))));
          rrow.appendChild(el('span', 'ag-pill warn', usageResetLabel(rr.reason)));
          if (rr.trigger && rr.trigger !== rr.reason) rrow.appendChild(el('span', 'ag-pill', String(rr.trigger)));
          var resetDetail = usageResetDetail(rr);
          if (resetDetail) rrow.appendChild(el('span', 'ag-usage-reset-meta', resetDetail));
          resetList.appendChild(rrow);
        }
        resetSection.appendChild(resetList);
        if (cache.resetsTotal !== undefined && cache.resetsTotal > resets.length) {
          resetSection.appendChild(el('div', 'ag-muted', '仅显示最近 ' + resets.length + ' / ' + cache.resetsTotal + ' 条失效记录。'));
        }
      }
      body.appendChild(resetSection);

      var agentSection = el('div', 'ag-usage-section');
      agentSection.appendChild(el('div', 'ag-usage-section-title', '按 Agent'));
      var agents = Array.isArray(usage.agents) ? usage.agents : [];
      if (!agents.length) {
        agentSection.appendChild(el('div', 'ag-muted', '尚无按 Agent 的 usage 样本。'));
      } else {
        for (var ai = 0; ai < agents.length; ai++) {
          var ag = agents[ai] || {};
          var arow = el('div', 'ag-usage-agent-row');
          arow.appendChild(el('span', 'ag-pill', ag.depth ? '子代理' : '根代理'));
          arow.appendChild(el('span', 'ag-usage-agent-id', ag.agentId || 'root'));
          var ahit = (typeof ag.cacheHitRate === 'number' && isFinite(ag.cacheHitRate)) ? Math.round(ag.cacheHitRate * 100) + '%' : 'N/A';
          arow.appendChild(el('span', 'ag-usage-agent-meta',
            '请求 ' + H().formatTokens(ag.requestCount) +
            ' · 输入 ' + H().formatTokens(ag.promptTokens) +
            ' · 缓存 ' + ahit +
            ' · 输出 ' + H().formatTokens(ag.outputTokens)));
          agentSection.appendChild(arow);
        }
      }
      body.appendChild(agentSection);

      var compSection = el('div', 'ag-usage-section');
      compSection.appendChild(el('div', 'ag-usage-section-title', '压缩'));
      compSection.appendChild(el('div', 'ag-usage-kv',
        '摘要 ' + H().formatTokens(compaction.summaryCount) +
        ' 次 · 修剪 ' + H().formatTokens(compaction.pruneCount) +
        ' 次 · 共节省 ' + H().formatTokens(compaction.totalSavedTokens) + ' tokens'));
      if (compaction.last) {
        compSection.appendChild(el('div', 'ag-usage-kv',
          '上次压缩' + (compaction.last.trigger ? '（' + String(compaction.last.trigger) + '）' : '') +
          '：节省 ' + H().formatTokens(compaction.last.savedTokens) + ' tokens'));
      }
      body.appendChild(compSection);

      body.appendChild(el('div', 'ag-muted', '数字来自会话事件日志与 Provider 报告；缺失字段显示 N/A，不做猜测。成本按设置页填写的每百万 token 单价估算；未配置计价时显示 N/A。'));
      body.scrollTop = prevTop;
    }

    function refreshSessionControlUI() {
      if (destroyed || !state.open) return;
      if (state.panel === 'tasks') renderTasks();
      else if (state.panel === 'usage') renderUsage();
      else if (state.panel === 'controls') renderSessionControl();
      renderQuickbar();
    }

    function contextStatusInfo(ctxId) {
      var ctxView = ctxId ? state.context[ctxId] : null;
      var lines = [];
      var warn = false;
      var ratioValue = null;
      if (!ctxId) {
        lines.push('上下文：未选择会话');
      } else if (!ctxView || !ctxView.context) {
        lines.push('上下文：N/A（尚无模型请求或读取失败）');
        lines.push('缓存：N/A');
        lines.push('尚无压缩记录');
      } else {
        var cv = ctxView.context;
        var usedTokens = (typeof cv.projectedTokens === 'number' && isFinite(cv.projectedTokens))
          ? cv.projectedTokens
          : ((typeof cv.estimatedTokens === 'number' && isFinite(cv.estimatedTokens)) ? cv.estimatedTokens : null);
        var windowTokens = (typeof cv.contextWindow === 'number' && isFinite(cv.contextWindow) && cv.contextWindow > 0)
          ? cv.contextWindow : null;
        if (usedTokens !== null && windowTokens !== null) {
          ratioValue = usedTokens / windowTokens;
          lines.push('上下文：' + H().formatTokens(usedTokens) + ' / ' + H().formatTokens(windowTokens) + '（' + Math.round(ratioValue * 100) + '%）');
        } else if (usedTokens !== null) {
          lines.push('上下文：' + H().formatTokens(usedTokens) + '（窗口未知）');
        } else {
          lines.push('上下文：N/A');
        }
        var bd = cv.breakdown || {};
        lines.push('构成估算：system ' + H().formatTokens(bd.systemTokens) +
          ' · tools ' + H().formatTokens(bd.toolsTokens) +
          ' · messages ' + H().formatTokens(bd.messageTokens));
        lines.push('预算：输出预留 ' + H().formatTokens(cv.reservedOutputTokens) +
          ' · 阈值 ' + H().formatTokens(cv.thresholdTokens) +
          ' · 保留 ' + H().formatTokens(cv.retainTokens));
        var cache = ctxView.cache || {};
        if (typeof cache.hitRate === 'number' && isFinite(cache.hitRate)) {
          lines.push('缓存命中：' + Math.round(cache.hitRate * 100) + '%（' +
            (cache.complete === false ? '部分请求未提供 cache 字段' : 'Provider 报告') + '）');
        } else {
          lines.push('缓存命中：N/A');
        }
        if (cache.lastReset && cache.lastReset.reason) {
          lines.push('最近缓存失效：' + String(cache.lastReset.reason));
        }
        var usage = (ctxView.usage && ctxView.usage.session) ? ctxView.usage.session : null;
        if (usage && (usage.usageCount > 0 || usage.requestCount > 0)) {
          lines.push('用量（累计/已报告）：请求/压缩尝试 ' + H().formatTokens(usage.requestCount) +
            ' · 输入 ' + H().formatTokens(usage.promptTokens) +
            ' · 输出 ' + H().formatTokens(usage.outputTokens));
          lines.push('缓存 token：读 ' + H().formatTokens(usage.cacheReadTokens) +
            ' · 未缓存 ' + H().formatTokens(usage.uncachedInputTokens) +
            ' · 写 ' + H().formatTokens(usage.cacheWriteTokens));
        }
        var comp = ctxView.compaction || {};
        if (comp.last && typeof comp.last.savedTokens === 'number') {
          lines.push('上次压缩：节省 ' + H().formatTokens(comp.last.savedTokens) + ' tokens' +
            (comp.last.trigger ? '（' + String(comp.last.trigger) + '）' : ''));
        } else {
          lines.push('尚无压缩记录');
        }
        if (usedTokens !== null && windowTokens !== null) {
          if (typeof cv.thresholdTokens === 'number' && isFinite(cv.thresholdTokens)) {
            warn = usedTokens >= cv.thresholdTokens;
          } else if (typeof cv.thresholdRatio === 'number' && isFinite(cv.thresholdRatio)) {
            warn = ratioValue !== null && ratioValue >= cv.thresholdRatio;
          }
        }
      }
      if (ctxId) {
        var queueLen = (state.queues[ctxId] || []).length;
        if (state.settingsBusy === 'compact') lines.push('正在压缩上下文…');
        else if (isRunning(ctxId)) lines.push('手动压缩：会话运行中，停止或等待本轮结束后可用');
        else if (queueLen > 0) lines.push('手动压缩：有排队中的消息，不能压缩');
        else if (state.settingsLoaded && state.settings && state.settings.providerReady !== true) lines.push('手动压缩：需先在「设置」配置模型 Provider');
      }
      return { lines: lines, warn: warn };
    }

    function buildSessionAgentsStatus() {
      var wst = state.instructionsStatus && state.instructionsStatus.workspace;
      var loaded = state.instructionsStatus ? state.instructionsStatus.loaded : null;
      var maxInstr = (AG && AG.GLOBAL_INSTRUCTIONS_MAX_BYTES) ? AG.GLOBAL_INSTRUCTIONS_MAX_BYTES : 65536;
      var globalText = (state.settings && typeof state.settings.instructions === 'string') ? state.settings.instructions.trim() : '';
      var globalBytes = (AG && typeof AG.byteLength === 'function') ? AG.byteLength(globalText) : globalText.length;
      var hasGlobal = globalBytes > 0;
      var lines = [];
      var warn = false;
      lines.push('全局指令：' + (hasGlobal ? (globalBytes + ' B / ' + maxInstr + ' B') : '未设置') + '（在「设置」编辑）');
      if (globalBytes > maxInstr) warn = true;
      var wsUsable = false;
      var wsError = false;
      if (wst) {
        var sourceId = formatWorkspaceLabel(wst.workspaceId, wst.workspaceRoot) || '?';
        lines.push('当前工作区：' + sourceId + '（' + (wst.path || '/AGENTS.md') + '）');
        var enc = wst.encoding ? String(wst.encoding) : 'utf8';
        var textEncoding = enc === 'utf8' || enc === 'utf-8' || enc === 'text';
        if (wst.error) {
          wsError = true;
          warn = true;
          lines.push('工作区 /AGENTS.md：读取失败/暂不可用（' + wst.error + '）');
        } else if (wst.empty) {
          lines.push('工作区 /AGENTS.md：已存在但为空（不会注入）');
        } else if (!wst.present) {
          lines.push('工作区 /AGENTS.md：未找到（不是 README）');
        } else if (!textEncoding) {
          warn = true;
          lines.push('工作区 /AGENTS.md：非文本文件（将忽略）');
        } else {
          wsUsable = true;
          lines.push('工作区 /AGENTS.md：已存在（' + (wst.bytes ? wst.bytes + ' B' : '0 B') + '）');
        }
      } else {
        lines.push('当前工作区 /AGENTS.md：正在检查…');
      }
      if (wst && !wst.error) {
        if (!hasGlobal && !wsUsable) lines.push('项目指令：当前无（没有全局指令，也没有工作区 /AGENTS.md）');
        else if (hasGlobal && !wsUsable) lines.push('项目指令：仅全局指令');
        else if (!hasGlobal && wsUsable) lines.push('项目指令：仅工作区 /AGENTS.md');
        else lines.push('项目指令：全局指令 + 工作区 /AGENTS.md');
      } else if (wst && wst.error) {
        lines.push('项目指令：工作区读取失败，保留旧基线直到恢复');
      }

      var loadedHashes = (loaded && loaded.hashes && typeof loaded.hashes === 'object') ? loaded.hashes : {};
      var loadedSources = (loaded && Array.isArray(loaded.sources)) ? loaded.sources : [];
      function loadedSourceHash(key) {
        if (loadedHashes[key]) return loadedHashes[key];
        for (var k = 0; k < loadedSources.length; k++) {
          var s = loadedSources[k];
          if (s && s.key === key && s.present === true && s.hash) return s.hash;
        }
        return null;
      }
      if (loaded) {
        if (loaded.injected === true) lines.push('上一次请求：已注入' + (loaded.mode ? '（' + loaded.mode + '）' : ''));
        else if (loaded.reason === 'unchanged') lines.push('上一次请求：已是最新');
        else if (loaded.reason === 'error') {
          warn = true;
          lines.push('上一次检查失败，保留旧基线直到恢复');
        } else if (loaded.reason === 'loader_unavailable' || loaded.reason === 'planner_unavailable') {
          warn = true;
          lines.push('指令加载器暂不可用，下一次请求再试');
        } else if (loaded.reason === 'session_missing') {
          lines.push('会话尚未就绪');
        } else {
          lines.push('上一次请求：未注入');
        }
      } else {
        lines.push('尚未有模型请求，下一次请求时加载项目指令');
      }
      var comparable = !!(loaded && loaded.reason !== 'error' && loaded.reason !== 'loader_unavailable' &&
        loaded.reason !== 'planner_unavailable' && loaded.reason !== 'session_missing');
      if (comparable) {
        var pending = [];
        var loadedGlobalHash = loadedSourceHash('global');
        var loadedWsHash = loadedSourceHash('workspace');
        var globalHash = hasGlobal ? instructionHash(globalText) : null;
        var wsHash = wsUsable ? (wst && wst.hash ? wst.hash : null) : null;
        if (!wsError && wst) {
          if (wsUsable) {
            if (loadedWsHash && wsHash && loadedWsHash !== wsHash) pending.push('工作区 /AGENTS.md 有更新，下一次请求生效');
            else if (!loadedWsHash) pending.push('工作区 /AGENTS.md 新增内容，下一次请求生效');
            else if (loadedWsHash && !wsHash) pending.push('下一次请求核对工作区 /AGENTS.md');
          } else if (loadedWsHash) {
            pending.push('工作区 /AGENTS.md 已移除，下一次请求移除旧规则');
          }
        }
        if (globalHash && loadedGlobalHash && globalHash !== loadedGlobalHash) pending.push('全局指令有更新，下一次请求生效');
        else if (globalHash && !loadedGlobalHash) pending.push('全局指令新增内容，下一次请求生效');
        else if (!globalHash && loadedGlobalHash) pending.push('全局指令已移除，下一次请求生效');
        if (pending.length) lines.push('待生效：' + pending.join('；'));
      }
      return { lines: lines, warn: warn };
    }

    function appendSessionControl(body, proj) {
      var id = state.activeId;
      var busy = !!state.settingsBusy;
      var loaded = state.settingsLoaded === true;
      var sess = (proj && proj.session) ? proj.session : null;
      var isSubSession = !!(sess && (sess.parentSessionId ||
        String(sess.rootSessionId || sess.id || '') !== String(sess.id || '')));
      var subSid = String((sess && sess.id) || id || '');
      var subEntry = subSid ? state.subagentSettings[subSid] : null;
      var subData = (subEntry && subEntry.loaded && subEntry.data) ? subEntry.data : null;
      var sc = el('div', 'ag-task-section ag-session-control');
      var sh = el('div', 'ag-task-head');
      sh.appendChild(el('span', '', '会话控制'));
      sh.appendChild(el('span', 'ag-pill', isSubSession ? '队友会话' : '当前会话'));
      sc.appendChild(sh);
      sc.appendChild(el('div', 'ag-scope-banner session',
        '会话级：以下上下文压缩、项目指令状态、子代理执行与开发者模式只作用于当前会话。开发者模式默认不继承：根/普通会话可开启；子代理需由队长会话开启开发者模式并勾选允许继承，且子代理不能自行开启/修改；工作区绑定也只影响当前会话。'));
      if (state.sessionMsg && state.sessionMsg.text) {
        sc.appendChild(el('div', 'ag-settings-msg ' + (state.sessionMsg.kind || 'warn'), state.sessionMsg.text));
      }

      // 上下文 / 手动压缩
      var ctxBlock = el('div', 'ag-field ag-session-block');
      ctxBlock.appendChild(el('span', 'ag-field-label', '手动压缩（当前会话）'));
      var ctxInfo = contextStatusInfo(id);
      var ctxStatus = el('div', 'ag-field-hint', ctxInfo.lines.join('\n'));
      ctxStatus.style.whiteSpace = 'pre-line';
      if (ctxInfo.warn) ctxStatus.className = 'ag-field-hint warn';
      ctxBlock.appendChild(ctxStatus);
      ctxBlock.appendChild(el('span', 'ag-field-hint',
        '这里只显示当前会话的上下文压缩状态；“压缩上下文”按钮在输入框上方快捷栏，也可从用量面板打开。手动压缩只影响当前会话，原始事件日志保留；自动压缩仍按阈值/保留比例触发。'));
      sc.appendChild(ctxBlock);

      // 当前会话 AGENTS.md 状态/来源/刷新
      var agBlock = el('div', 'ag-field ag-session-block');
      agBlock.appendChild(el('span', 'ag-field-label', '当前会话 AGENTS.md（来源 / 状态）'));
      var agInfo = buildSessionAgentsStatus();
      var agStatus = el('div', 'ag-field-hint', agInfo.lines.join('\n'));
      agStatus.style.whiteSpace = 'pre-line';
      if (agInfo.warn) agStatus.className = 'ag-field-hint warn';
      agBlock.appendChild(agStatus);
      var agActions = el('div', 'ag-ws-actions');
      var agRefresh = button(state.instructionsRefreshing ? '刷新中…' : '刷新状态', 'ag-btn mini', 'session-instructions-refresh');
      agRefresh.disabled = state.instructionsRefreshing === true;
      var agDraft = button('让 Agent 起草 /AGENTS.md', 'ag-btn mini', 'draft-agents');
      agDraft.disabled = !state.activeId || busy || !loaded;
      agActions.appendChild(agRefresh);
      agActions.appendChild(agDraft);
      agBlock.appendChild(agActions);
      agBlock.appendChild(el('span', 'ag-field-hint', '工作区根 /AGENTS.md 由文件树编辑；全局 AGENTS.md 在「设置」编辑。工作区文件变化会在下一次请求自动生效；「刷新状态」只重新检查，不改文件。'));
      sc.appendChild(agBlock);

      // 开发者模式（会话级，session.meta.developerMode；仅当前会话有效；子代理默认不继承，需队长显式允许）
      var devBlock = el('div', 'ag-field ag-session-block');
      devBlock.appendChild(el('span', 'ag-field-label', '开发者模式（当前会话）'));
      var devOn = sessionDeveloperModeOn(proj.session);
      var devStatusText;
      if (isSubSession) {
        var effDevText = subData
          ? ('当前实际：' + (subData.effectiveDeveloperMode ? '可用（宿主顶层执行）' : '不可用'))
          : (subEntry && subEntry.loading ? '当前实际：读取中…' : '当前实际：未知（读取失败）');
        devStatusText = '这是子代理/队友会话：开发者模式默认不继承；队长会话开启开发者模式并勾选“允许子代理继承开发者模式”后，本会话才能使用宿主顶层执行（仍走现有审批/审计）；子代理不能自行开启/修改。' + effDevText + '。';
      } else {
        devStatusText = devOn
          ? '当前会话的开发者模式已开启：仅这个会话的根/普通 Agent 可在宿主页顶层执行 JS（每轮 run 固定工具/执行白名单），其他会话互不影响；子代理默认不继承，只有下方勾选“允许子代理继承开发者模式”后子代理才能使用（已结束的需唤醒后下一轮生效）；默认 sandbox 仍保留。关闭后下一轮 run 撤回顶层执行工具；AI 不能自行关闭。'
          : '当前会话的开发者模式未开启（仅影响当前会话，其他会话互不影响）；默认生成代码只在隔离的预览环境中运行。子代理默认不继承开发者模式；如要子代理使用，需先开启当前会话开发者模式，并在下方“子代理执行”里勾选允许继承。';
      }
      var devStatus = el('div', 'ag-field-hint' + (devOn ? ' warn' : ''), devStatusText);
      devBlock.appendChild(devStatus);
      var devBtn = button(state.settingsBusy === 'devmode' ? '切换中…' : (devOn ? '关闭当前会话的开发者模式' : '启用当前会话的开发者模式'), 'ag-btn', 'developer-mode-toggle');
      if (!devOn) devBtn.classList.add('danger');
      devBtn.disabled = isSubSession || busy || !!state.subagentBusy || !loaded || state.settingsBusy === 'devmode';
      devBtn.setAttribute('title', isSubSession ? '子代理/队友会话不能自行切换（开发者模式默认不继承，由队长会话控制）' : '仅作用于当前会话（会话级持久化）');
      devBlock.appendChild(devBtn);
      devBlock.appendChild(el('span', 'ag-field-hint', '会话级、可撤销（仅影响当前会话，不是全局/当前页面开关；刷新后按会话 meta 恢复）。开启后当前会话的 Agent 会出现“宿主顶层执行”工具：可执行 JS 操作当前宿主页顶层 DOM、localStorage、IndexedDB（包括该 origin 的 Provider Key），并可能改坏 UI；同步死循环只能刷新。每轮 run 开始时固定工具/执行白名单，运行中切换从下一轮生效；顶层执行仍需经过 devtool 现有审批/审计策略。仅当确实需要宿主探测或控制宿主 UI 时开启；用完请用户在当前会话的信息条芯片或会话控制里关闭。子代理默认不继承：需队长会话开启开发者模式并勾选“允许子代理继承开发者模式”，且子代理不能自行开启/修改；开启前会二次确认（高风险）。'));
      sc.appendChild(devBlock);

      // 子代理执行：可选超时上限 + 继承开关；子代理会话只读显示由队长会话控制的生效值。
      var execBlock = el('div', 'ag-field ag-session-block ag-subagent-exec-block');
      execBlock.appendChild(el('span', 'ag-field-label', '子代理执行'));
      if (isSubSession) {
        execBlock.appendChild(el('div', 'ag-field-hint', '子代理执行：由队长会话控制（只读）；子代理不能自行开启/修改。'));
        if (subData) {
          execBlock.appendChild(el('div', 'ag-subagent-exec-values',
            '生效超时上限：' + H().formatTimeLimit(subData.timeLimitMs) +
            ' · 允许继承此上限：' + (subData.inheritTimeLimit ? '是' : '否') +
            ' · 允许继承开发者模式：' + (subData.inheritDeveloperMode ? '是' : '否') +
            ' · 当前开发者模式：' + (subData.effectiveDeveloperMode ? '可用' : '不可用')));
        } else if (subEntry && subEntry.loading) {
          execBlock.appendChild(el('div', 'ag-field-hint', '正在读取子代理执行设置…'));
        } else {
          execBlock.appendChild(el('div', 'ag-field-hint warn',
            '子代理执行设置读取失败/未知' + (subEntry && subEntry.error ? '：' + fmtError(subEntry.error) : '') + '（不影响当前会话使用）'));
        }
        if (!subData && !(subEntry && subEntry.loading)) {
          var retryExec = button('重试读取', 'ag-btn mini', 'subagent-settings-retry');
          retryExec.setAttribute('data-ag-id', subSid);
          execBlock.appendChild(retryExec);
        }
      } else if (!subEntry) {
        execBlock.appendChild(el('div', 'ag-field-hint', '正在读取子代理执行设置…'));
        later(function () {
          if (!destroyed) ensureSubagentSettings(subSid);
        }, 0);
      } else if (!subData) {
        if (subEntry.error) {
          execBlock.appendChild(el('div', 'ag-field-hint warn',
            '读取子代理执行设置失败：' + fmtError(subEntry.error)));
          var retryExec2 = button('重试读取', 'ag-btn mini', 'subagent-settings-retry');
          retryExec2.setAttribute('data-ag-id', subSid);
          execBlock.appendChild(retryExec2);
        } else {
          execBlock.appendChild(el('div', 'ag-field-hint', '正在读取子代理执行设置…'));
        }
      } else {
        var subInfo = subData;
        var curMs = finiteNumber(subInfo.timeLimitMs);
        if (curMs === null || curMs < 0) curMs = 0;
        var presetMs = [0, 300000, 900000, 1800000, 3600000, 7200000];
        var subDraft = state.subagentDraft[subSid] || null;
        var mode = subDraft
          ? String(subDraft.mode)
          : (presetMs.indexOf(curMs) >= 0 ? String(curMs) : 'custom');
        var customVal = subDraft
          ? String(subDraft.custom == null ? '' : subDraft.custom)
          : (curMs > 0 ? String(Math.round(curMs / 60000)) : '0');
        execBlock.appendChild(el('div', 'ag-subagent-exec-current',
          '当前生效：超时上限 ' + H().formatTimeLimit(curMs) +
          ' · 允许继承此上限：' + (subInfo.inheritTimeLimit ? '是' : '否') +
          ' · 允许继承开发者模式：' + (subInfo.inheritDeveloperMode ? '是' : '否') +
          ' · 当前会话开发者模式：' + (subInfo.effectiveDeveloperMode ? '开' : '关') +
          (subEntry && subEntry.loading ? '（正在刷新…）' : '')));
        execBlock.appendChild(el('span', 'ag-field-hint',
          '时间上限影响当前会话后续新派生的子代理；开发者模式继承对已有子代理在其下一轮 run 生效（已结束的需先唤醒；不会自动重启）。默认不设超时、不继承开发者模式；token 用量默认只统计、不设硬上限（不会因超过 120k 自动停止）；若显式配置 token 预算并耗尽，用户/队长发消息可唤醒并豁免该任务预算。'));

        var timeField = el('div', 'ag-field');
        timeField.appendChild(el('span', 'ag-field-label', '子代理时间上限（可选；0 = 不限）'));
        var timeSelect = el('select', 'ag-select ag-subagent-time-select');
        timeSelect.setAttribute('aria-label', '子代理执行时间上限');
        [
          ['0', '不限（默认）'],
          ['300000', '5 分钟'],
          ['900000', '15 分钟'],
          ['1800000', '30 分钟'],
          ['3600000', '60 分钟'],
          ['7200000', '2 小时'],
          ['custom', '自定义分钟…']
        ].forEach(function (pair) {
          var opt = el('option', '', pair[1]);
          opt.value = pair[0];
          timeSelect.appendChild(opt);
        });
        timeSelect.value = mode;
        if (timeSelect.value !== mode) timeSelect.value = 'custom';
        timeField.appendChild(timeSelect);
        var customWrap = el('div', 'ag-subagent-time-custom-wrap');
        customWrap.hidden = timeSelect.value !== 'custom';
        var customInput = buildSettingsInput('number', '自定义分钟（0 = 不限，最大 1440）', { inputmode: 'numeric', min: 0, max: 1440, step: 1 });
        customInput.className = 'ag-subagent-time-custom';
        customInput.setAttribute('aria-label', '自定义子代理超时分钟');
        customInput.value = customVal;
        customWrap.appendChild(customInput);
        customWrap.appendChild(el('span', 'ag-field-hint', '整数分钟 0..1440；0 = 不限，24 小时 = 1440 分钟。'));
        timeField.appendChild(customWrap);
        var timeActions = el('div', 'ag-ws-actions');
        var timeSave = button(state.subagentBusy === 'time' ? '保存中…' : '保存时间上限', 'ag-btn mini primary', 'subagent-time-save');
        timeSave.setAttribute('data-ag-id', subSid);
        timeSave.disabled = !!state.subagentBusy || busy;
        timeActions.appendChild(timeSave);
        timeField.appendChild(timeActions);
        timeField.appendChild(el('span', 'ag-field-hint', '保存后对新派生的子代理生效；已启动的子代理不受影响。生产默认不设超时，最大 24 小时。'));
        timeSelect.addEventListener('change', function () {
          state.subagentDraft[subSid] = { mode: timeSelect.value, custom: customInput.value };
          customWrap.hidden = timeSelect.value !== 'custom';
        });
        customInput.addEventListener('input', function () {
          state.subagentDraft[subSid] = { mode: timeSelect.value, custom: customInput.value };
        });
        execBlock.appendChild(timeField);

        var inheritTimeRow = el('label', 'ag-check-field');
        var inheritTimeInput = el('input');
        inheritTimeInput.type = 'checkbox';
        inheritTimeInput.checked = subInfo.inheritTimeLimit === true;
        inheritTimeInput.disabled = !!state.subagentBusy || busy;
        inheritTimeInput.setAttribute('aria-label', '允许子代理继承此上限');
        inheritTimeInput.addEventListener('change', function () {
          setSubagentInheritOption(subSid, 'inheritTimeLimit', inheritTimeInput.checked);
        });
        inheritTimeRow.appendChild(inheritTimeInput);
        inheritTimeRow.appendChild(el('span', '', '允许子代理继承此上限（供子代理再派生子代理）'));
        execBlock.appendChild(inheritTimeRow);
        execBlock.appendChild(el('span', 'ag-field-hint',
          '默认关；切换即保存。说明：当前 maxDepth=1 时子代理通常不能再派生子代理，通常用不到，但设置保留供后续层级使用。'));

        var inheritDevRow = el('label', 'ag-check-field ag-check-danger');
        var inheritDevInput = el('input');
        inheritDevInput.type = 'checkbox';
        inheritDevInput.checked = subInfo.inheritDeveloperMode === true;
        inheritDevInput.disabled = !!state.subagentBusy || busy;
        inheritDevInput.setAttribute('aria-label', '允许子代理继承开发者模式');
        inheritDevInput.addEventListener('change', function () {
          setSubagentInheritOption(subSid, 'inheritDeveloperMode', inheritDevInput.checked);
        });
        inheritDevRow.appendChild(inheritDevInput);
        inheritDevRow.appendChild(el('span', '', '允许子代理继承开发者模式（宿主顶层执行）'));
        execBlock.appendChild(inheritDevRow);
        execBlock.appendChild(el('span', 'ag-field-hint warn',
          '这是高风险权限：子代理可访问宿主 DOM / localStorage / IndexedDB（含该 origin 的数据，可能包括 Provider Key），并可能改坏宿主 UI；默认不继承。仅当当前会话开发者模式开启时有效；开启后子代理会获得 runtime_topEval，且仍走现有审批/审计；开启前会二次确认，切换即保存。注意：子代理不能替用户确认审批；审批策略为 confirm 时，子代理的 runtime_topEval 会被自动拒绝，需要把审批策略切为 auto 才能实际执行（readonly 也会拒绝）。'));
      }
      sc.appendChild(execBlock);

      // 工作区由用户唯一控制：会话控制里只做只读指引，不提供“允许 Agent 切换工作区”的入口。
      sc.appendChild(el('div', 'ag-field-hint',
        '切换当前会话的工作区 / 附加目录授权：由用户展开顶部信息条后点“工作区”操作，也可直接点信息条上的“更换工作区”按钮（仅影响当前会话，队友继承队长绑定）；Agent 不能切换工作区。'));

      body.appendChild(sc);
    }

    function syncTasksTabs() {
      if (!nodes.tasksTabs) return;
      var active = state.tasksTab === 'session' ? 'session' : 'tasks';
      var tabs = nodes.tasksTabs.querySelectorAll('.ag-tab');
      for (var i = 0; i < tabs.length; i++) {
        var on = tabs[i].getAttribute('data-tab') === active;
        tabs[i].classList.toggle('active', on);
        tabs[i].setAttribute('aria-selected', on ? 'true' : 'false');
      }
    }

    function renderSessionControl() {
      if (!state.open || destroyed || !nodes.controlsBody) return;
      var body = nodes.controlsBody;
      var prevTop = body.scrollTop;
      body.textContent = '';
      var id = state.activeId;
      if (!id) {
        body.appendChild(el('div', 'ag-muted', '还没有选择会话。先新建或打开一个会话。'));
        body.scrollTop = prevTop;
        return;
      }
      var proj = (state.projection && state.projection.session && state.projection.session.id === id)
        ? state.projection : null;
      if (!proj) {
        if (state.projectionError) {
          body.appendChild(el('div', 'ag-muted', '加载会话失败：' + fmtError(state.projectionError)));
          body.appendChild(button('重试', 'ag-btn mini', 'retry-projection'));
        } else {
          var load = el('div', 'ag-loading');
          load.appendChild(el('span', 'ag-spinner'));
          load.appendChild(el('span', '', '正在加载会话控制…'));
          body.appendChild(load);
        }
        body.scrollTop = prevTop;
        return;
      }
      appendSessionControl(body, proj);
      body.scrollTop = prevTop;
    }

    function renderTasks() {
      if (!state.open || destroyed || !nodes.tasksBody) return;
      var body = nodes.tasksBody;
      var prevTop = body.scrollTop;
      body.textContent = '';
      syncTasksTabs();
      var id = state.activeId;
      if (!id) {
        var emptyCard = el('div', 'ag-task-empty');
        emptyCard.appendChild(el('div', 'ag-task-empty-icon', '📋'));
        emptyCard.appendChild(el('div', 'ag-task-empty-title', '还没有选择会话'));
        emptyCard.appendChild(el('div', 'ag-task-empty-text',
          '任务面板会显示当前会话的目标、任务清单、队友与共享任务板。先新建一个会话开始。'));
        var emptyActions = el('div', 'ag-task-empty-actions');
        var newBtn = button('新建会话', 'ag-btn primary', 'new-session');
        newBtn.disabled = state.busyNew === true;
        emptyActions.appendChild(newBtn);
        emptyActions.appendChild(button('返回对话', 'ag-btn', 'close-panel'));
        emptyCard.appendChild(emptyActions);
        body.appendChild(emptyCard);
        body.scrollTop = prevTop;
        return;
      }
      refreshBackgroundJobs({ fromRender: true });
      var proj = (state.projection && state.projection.session && state.projection.session.id === id) ? state.projection : null;
      if (!proj) {
        if (state.projectionError) {
          var eWrap = el('div', 'ag-muted', '加载会话失败：' + fmtError(state.projectionError));
          body.appendChild(eWrap);
          var retry = button('重试', 'ag-btn mini', 'retry-projection');
          body.appendChild(retry);
        } else {
          var load = el('div', 'ag-loading');
          load.appendChild(el('span', 'ag-spinner'));
          load.appendChild(el('span', '', '正在加载任务…'));
          body.appendChild(load);
        }
        renderBackgroundJobsSection(body, id);
        body.scrollTop = prevTop;
        return;
      }

      var goal = proj.goal;
      var todos = Array.isArray(proj.todos) ? proj.todos : [];
      var completed = 0;
      for (var i = 0; i < todos.length; i++) {
        if (todos[i] && todos[i].status === 'completed') completed++;
      }

      function goalStatusLabel(status) {
        if (status === 'active') return '进行中';
        if (status === 'paused') return '已暂停';
        if (status === 'blocked') return '受阻';
        if (status === 'complete') return '已完成';
        if (status === 'idle') return '未运行';
        return status ? String(status).slice(0, 20) : '未知';
      }
      function goalPillClass(status) {
        if (status === 'active') return 'run';
        if (status === 'paused') return 'warn';
        if (status === 'blocked') return 'error';
        if (status === 'complete') return 'ok';
        return '';
      }

      var gs = el('div', 'ag-task-section ag-task-card ag-goal-card');
      var gh = el('div', 'ag-task-head');
      gh.appendChild(el('span', '', '目标'));
      if (goal && goal.status) gh.appendChild(el('span', 'ag-pill ' + goalPillClass(goal.status), goalStatusLabel(goal.status)));
      gs.appendChild(gh);
      if (!goal) {
        gs.appendChild(el('div', 'ag-muted', '当前会话还没有目标。agent 可以用 create_goal / update_goal 创建和更新目标；M1 任务面板只读，不提供新建、清除或自动续跑。'));
      } else {
        if (goal.objective) gs.appendChild(el('div', 'ag-task-objective', String(goal.objective)));
        else gs.appendChild(el('div', 'ag-muted', '（未记录目标描述）'));
        var meta = el('div', 'ag-goal-meta');
        meta.appendChild(el('span', 'ag-pill', 'revision ' + (goal.revision !== undefined && goal.revision !== null ? String(goal.revision) : '?')));
        if (goal.max_goal_rounds !== undefined && goal.max_goal_rounds !== null) {
          meta.appendChild(el('span', 'ag-pill', '轮次 ' + (goal.rounds !== undefined && goal.rounds !== null ? String(goal.rounds) : '0') + ' / ' + String(goal.max_goal_rounds)));
        }
        gs.appendChild(meta);
        if (goal.blocked_reason) gs.appendChild(el('div', 'ag-blocked', '受阻原因：' + String(goal.blocked_reason)));
      }
      body.appendChild(gs);

      var teamTasks = Array.isArray(proj.teamTasks) ? proj.teamTasks : [];
      var teamSess = proj.session || {};
      var teamIsRoot = String(teamSess.rootSessionId || teamSess.id || '') === String(teamSess.id || '');
      var teamInfo = state.teamMode[id] || null;
      var teamEnabled = teamInfo ? teamInfo.enabled === true : proj.teamMode === true;
      var teamRootArchived = teamInfo ? teamInfo.rootArchived === true : teamSess.archived === true;
      var teamEditable = teamInfo ? teamInfo.editable === true : (teamIsRoot && teamSess.archived !== true);
      var teamRunActive = isRunning(id) || syncQueue(id).length > 0;
      var tb = el('div', 'ag-task-section ag-task-card ag-team-board');
      var tbh = el('div', 'ag-task-head');
      tbh.appendChild(el('span', '', '共享任务板（Team）'));
      if (teamIsRoot) tbh.appendChild(el('span', 'ag-pill ' + (teamEnabled ? 'ok' : ''), teamEnabled ? '已开启' : '未开启'));
      else tbh.appendChild(el('span', 'ag-pill ' + (teamEnabled ? 'ok' : ''), '跟随队长：' + (teamEnabled ? '开启' : '关闭')));
      if (teamRunActive) tbh.appendChild(el('span', 'ag-pill warn', '切换下一轮生效'));
      if (teamEnabled && teamIsRoot) tbh.appendChild(el('span', 'ag-task-count', teamTasks.length + ' 个'));
      if (teamIsRoot) {
        var teamBtn = button(teamEnabled ? '团队模式：开' : '团队模式：关', 'ag-btn mini ag-team-mode-toggle', 'team-mode-toggle', '切换团队模式');
        teamBtn.setAttribute('title', '会话级开关：只影响当前根会话（下一轮生效），不会改变其他会话或 AI 工具之外的东西');
        teamBtn.disabled = teamEditable !== true || state.teamModeBusy === true;
        tbh.appendChild(teamBtn);
      }
      tb.appendChild(tbh);
      if (teamRunActive) {
        tb.appendChild(el('div', 'ag-team-hint', teamIsRoot
          ? '当前会话正在运行或有排队消息：切换团队模式将在下一轮生效，当前轮次仍使用本轮开始时的设置。'
          : '当前队友会话正在运行或有排队消息：队长的团队模式变更将在下一轮生效。'));
      }
      if (!teamEnabled) {
        tb.appendChild(el('div', 'ag-muted', teamRootArchived
          ? (teamIsRoot ? '根会话已归档，团队模式不可用；解除归档后可重新开启。'
            : '队长会话已归档，团队模式不可用；当前队友会话不加载 Team 工具与说明。')
          : (teamIsRoot ? '团队模式未开启。开启后根代理和队友才会看到 team_task_* 工具与共享任务板说明；当前不展示任务。'
            : '队长未开启团队模式；当前队友会话跟随关闭，不加载 Team 工具与说明。')));
      } else if (!teamIsRoot) {
        tb.appendChild(el('div', 'ag-muted', '任务板在队长会话的任务面板中展示；当前队友会话只读跟随队长模式（已开启）。'));
      } else if (!teamTasks.length) {
        tb.appendChild(el('div', 'ag-muted', '共享任务板为空。根代理和队友可用 team_task_create / team_task_list / team_task_get / team_task_update 协作。'));
      } else {
        var doneMap = Object.create(null);
        for (var di = 0; di < teamTasks.length; di++) {
          var doneTask = teamTasks[di] || {};
          if (doneTask.taskId && doneTask.status === 'completed') doneMap[String(doneTask.taskId)] = true;
        }
        for (var ti = 0; ti < teamTasks.length; ti++) {
          var tt2 = teamTasks[ti] || {};
          var trow = el('div', 'ag-team-task');
          var tline = el('div', 'ag-team-task-line');
          tline.appendChild(el('span', 'ag-team-task-subject', tt2.subject || tt2.taskId || '（无标题）'));
          var tstatus = tt2.status === 'completed' ? 'ok' : (tt2.status === 'in_progress' ? 'run' : '');
          tline.appendChild(el('span', 'ag-pill ' + tstatus, tt2.status === 'completed' ? '已完成' : (tt2.status === 'in_progress' ? '进行中' : '待办')));
          var depsDone = true;
          if (Array.isArray(tt2.blockedBy)) {
            for (var bi = 0; bi < tt2.blockedBy.length; bi++) {
              if (!doneMap[String(tt2.blockedBy[bi])]) { depsDone = false; break; }
            }
          }
          if (tt2.status === 'pending' && !(tt2.ownerId || tt2.ownerName) && depsDone) {
            tline.appendChild(el('span', 'ag-pill ok', 'ready'));
          }
          trow.appendChild(tline);
          var tmeta2 = el('div', 'ag-goal-meta');
          tmeta2.appendChild(el('span', 'ag-pill', 'owner ' + (tt2.ownerName || tt2.ownerId || '未认领')));
          tmeta2.appendChild(el('span', 'ag-pill', 'revision ' + (tt2.revision !== undefined ? String(tt2.revision) : '?')));
          var blockedIds = Array.isArray(tt2.blockedBy) ? tt2.blockedBy : [];
          if (blockedIds.length) tmeta2.appendChild(el('span', 'ag-pill', '依赖 ' + blockedIds.length));
          trow.appendChild(tmeta2);
          if (blockedIds.length) {
            var depRow = el('div', 'ag-team-task-deps');
            depRow.appendChild(el('span', 'ag-team-task-label', '依赖'));
            var shownDeps = Math.min(blockedIds.length, 5);
            for (var bdi = 0; bdi < shownDeps; bdi++) {
              var depId = String(blockedIds[bdi]);
              var depDone = !!doneMap[depId];
              depRow.appendChild(el('span', 'ag-pill ' + (depDone ? 'ok' : ''), (depDone ? '✓ ' : '⏳ ') + depId));
            }
            if (blockedIds.length > shownDeps) depRow.appendChild(el('span', 'ag-pill', '+' + (blockedIds.length - shownDeps)));
            trow.appendChild(depRow);
          }
          var scopes = Array.isArray(tt2.writeScopes) ? tt2.writeScopes : [];
          var scopeRow = el('div', 'ag-team-task-scopes');
          scopeRow.appendChild(el('span', 'ag-team-task-label', '写作用域'));
          if (scopes.length) {
            for (var wsi = 0; wsi < scopes.length; wsi++) {
              var scopeText = String(scopes[wsi]);
              var scopeEl = el('span', 'ag-scope-code', scopeText);
              scopeEl.setAttribute('title', 'write_scopes: ' + scopeText);
              scopeRow.appendChild(scopeEl);
            }
          } else {
            scopeRow.appendChild(el('span', 'ag-muted', '未限定'));
          }
          trow.appendChild(scopeRow);
          if (tt2.description) trow.appendChild(el('div', 'ag-subagent-brief', H().truncateChars(String(tt2.description), 260)));
          tb.appendChild(trow);
        }
      }
      body.appendChild(tb);

      var subagents = Array.isArray(proj.subagents) ? proj.subagents : [];
      var ss = el('div', 'ag-task-section ag-task-card ag-subagent-section');
      var sh = el('div', 'ag-task-head');
      sh.appendChild(el('span', '', '子代理 / 队友任务'));
      sh.appendChild(el('span', 'ag-task-count', subagents.length + ' 个'));
      ss.appendChild(sh);
      if (!subagents.length) {
        ss.appendChild(el('div', 'ag-muted', '当前会话还没有子代理/队友任务。父代理可以用 subagent_spawn / subagent_fork 委派。'));
      } else {
        for (var sbi = 0; sbi < subagents.length; sbi++) {
          var sa = subagents[sbi] || {};
          var saState = String(sa.state || 'queued');
          var saActive = saState === 'running' || saState === 'queued';
          var saError = (sa.error && typeof sa.error === 'object') ? sa.error : null;
          var saInterrupted = !!(saError && saError.reason === 'interrupted');
          var saBudgetExceeded = sa.budgetExceeded === true || !!(saError && saError.reason === 'token_budget');
          var saTimeout = sa.timeoutTriggered === true || sa.timedOut === true || !!(saError && saError.reason === 'timeout');
          var saTimeBudget = finiteNumber(sa.timeBudgetMs);
          if (saTimeBudget === null) saTimeBudget = 0; // 旧事件没有该字段，等价于未设超时（不限）
          var saHasResult = sa.hasResult === true || !!(sa.resultSummary && String(sa.resultSummary).trim());
          var saBudgetWithResult = saBudgetExceeded && saHasResult;
          var stateLabel = saState === 'done' ? '已完成'
            : (saState === 'error' ? (saTimeout ? '执行超时' : (saInterrupted ? '已中断' : (saBudgetExceeded ? (saBudgetWithResult ? '预算耗尽（有结果，可唤醒继续）' : '预算耗尽（可唤醒继续）') : '失败')))
              : (saState === 'cancelled' ? (saTimeout ? '已停止（超时）' : '已取消')
                : (saState === 'running' ? '运行中' : '排队中')));
          var statePill = saState === 'done' ? 'ok'
            : (saState === 'error' ? (saInterrupted || saBudgetWithResult ? 'warn' : 'error')
              : (saState === 'cancelled' ? 'warn'
                : (saState === 'running' ? 'run' : '')));
          var card = el('div', 'ag-subagent-card state-' + saState +
            (saBudgetWithResult || (saTimeout && saState === 'cancelled') ? ' state-warn' : ''));
          var chead = el('div', 'ag-task-head');
          chead.appendChild(el('span', 'ag-subagent-title', sa.title || sa.agentId || sa.jobId || '子代理'));
          chead.appendChild(el('span', 'ag-pill ' + statePill, stateLabel));
          card.appendChild(chead);
          var smeta = el('div', 'ag-subagent-meta');
          smeta.appendChild(el('span', 'ag-pill', (sa.mode || 'spawn') === 'fork' ? 'fork' : 'spawn'));
          if (sa.agentId) smeta.appendChild(el('span', 'ag-pill', String(sa.agentId).slice(0, 28)));
          var timeLimitPill = el('span', 'ag-pill',
            '时间上限 ' + (saTimeBudget > 0 ? H().formatTimeLimit(saTimeBudget) : '不限'));
          timeLimitPill.title = '子代理执行时间上限（timeBudgetMs）；0 = 不限，未设置超时';
          smeta.appendChild(timeLimitPill);
          var turns = finiteNumber(sa.turns);
          var susage = sa.usage && sa.usage.session ? sa.usage.session : sa.usage;
          var usageInfo = (susage && typeof susage === 'object' && typeof AG.usageBudgetBreakdown === 'function')
            ? AG.usageBudgetBreakdown(susage)
            : null;
          var turnsPill = el('span', 'ag-pill', turns !== null
            ? 'turns ' + String(Math.max(0, Math.round(turns))) + ' (run)'
            : 'turns N/A');
          turnsPill.title = 'turns 是子代理 run/activation 次数，不是模型请求步数';
          smeta.appendChild(turnsPill);
          var requests = (susage && typeof susage === 'object') ? finiteNumber(susage.requestCount) : null;
          if (requests === null && susage && typeof susage === 'object') requests = finiteNumber(susage.requests);
          var requestsPill = el('span', 'ag-pill', 'requests ' + (requests !== null ? String(Math.max(0, Math.round(requests))) : 'N/A'));
          requestsPill.title = '模型请求数（含重试/压缩尝试；来自 usage.requestCount）';
          smeta.appendChild(requestsPill);
          var createdMs = sa.createdAt ? Date.parse(sa.createdAt) : NaN;
          var startedMs = sa.startedAt ? Date.parse(sa.startedAt) : NaN;
          var finishedMs = sa.finishedAt ? Date.parse(sa.finishedAt) : NaN;
          var nowMs = Date.now();
          // 最后 run：优先 lastRunDurationMs（未跑完为 0，不能当成 0ms 展示）；旧事件回退 durationMs/时间戳。
          var lastRunMs = finiteNumber(sa.lastRunDurationMs);
          if (saActive && lastRunMs === 0) lastRunMs = null;
          if (lastRunMs === null && !saActive) lastRunMs = finiteNumber(sa.durationMs);
          if (lastRunMs === null) {
            if (isFinite(startedMs) && isFinite(finishedMs)) lastRunMs = finishedMs - startedMs;
            else if (saActive && isFinite(startedMs)) lastRunMs = nowMs - startedMs;
          }
          if (lastRunMs !== null && lastRunMs < 0) lastRunMs = null;
          // 总耗时：优先 totalDurationMs；旧事件回退 createdAt/startedAt 到 finishedAt（运行中到当前时间）。
          var totalMs = finiteNumber(sa.totalDurationMs);
          if (totalMs === null) {
            var totalStart = isFinite(createdMs) ? createdMs : startedMs;
            var totalEnd = isFinite(finishedMs) ? finishedMs : (saActive ? nowMs : NaN);
            if (isFinite(totalStart) && isFinite(totalEnd)) totalMs = totalEnd - totalStart;
          }
          if (totalMs !== null && totalMs < 0) totalMs = null;
          smeta.appendChild(el('span', 'ag-pill', '最后 run ' + (lastRunMs !== null ? H().formatDuration(lastRunMs) : 'N/A')));
          smeta.appendChild(el('span', 'ag-pill', '总耗时 ' + (totalMs !== null ? H().formatDuration(totalMs) : 'N/A')));
          card.appendChild(smeta);
          var saBudgetInfo = subagentBudgetInfo(sa);
          if (saBudgetInfo) {
            var budgetRingRow = el('div', 'ag-budget-ring-row');
            var saRing = createProgressRing(saBudgetInfo.pct, { size: 30, stroke: 3.6, ring: 'subagent' });
            if (saRing) budgetRingRow.appendChild(saRing);
            var budgetRingText = el('div', 'ag-budget-ring-text');
            budgetRingText.appendChild(el('span', 'ag-budget-ring-pct', Math.round(saBudgetInfo.pct) + '%'));
            budgetRingText.appendChild(el('span', 'ag-budget-ring-caption', '有效预算使用'));
            budgetRingRow.appendChild(budgetRingText);
            budgetRingRow.setAttribute('title', '有效 tokens = 未命中缓存输入 + 输出；已用 ' +
              H().formatTokens(saBudgetInfo.used) + ' / ' + H().formatTokens(saBudgetInfo.budget));
            card.appendChild(budgetRingRow);
          }
          // 累计 tokens 拆分：输入（含缓存）/缓存命中/未命中/输出/合计；旧事件缺字段时只显示已知项。
          var sumeta = el('div', 'ag-subagent-meta ag-subagent-usage-meta');
          if (usageInfo) {
            if (usageInfo.promptTokens !== null && usageInfo.promptTokens !== undefined) {
              sumeta.appendChild(el('span', 'ag-pill', '输入(含缓存) ' + H().formatTokens(usageInfo.promptTokens)));
            }
            if (usageInfo.cacheReadTokens !== null && usageInfo.cacheReadTokens !== undefined) {
              sumeta.appendChild(el('span', 'ag-pill', '缓存命中 ' + H().formatTokens(usageInfo.cacheReadTokens)));
            }
            if (usageInfo.uncachedInputTokens !== null && usageInfo.uncachedInputTokens !== undefined) {
              sumeta.appendChild(el('span', 'ag-pill', '未命中 ' + H().formatTokens(usageInfo.uncachedInputTokens)));
            }
            if (usageInfo.outputTokens !== null && usageInfo.outputTokens !== undefined) {
              sumeta.appendChild(el('span', 'ag-pill', '输出 ' + H().formatTokens(usageInfo.outputTokens)));
            }
            if (usageInfo.rawTokens !== null && usageInfo.rawTokens !== undefined &&
                (usageInfo.rawTokens > 0 || usageInfo.promptTokens !== null || usageInfo.outputTokens !== null)) {
              var totalPill = el('span', 'ag-pill', '合计 ' + H().formatTokens(usageInfo.rawTokens));
              totalPill.title = '原始输入（含缓存命中）+ 输出；预算按有效口径计算';
              sumeta.appendChild(totalPill);
            }
          }
          // 预算/剩余：新事件按有效口径（未命中缓存输入 + 输出）展示；旧事件兼容缺少新字段/旧 error 字段。
          var budgetEffective = sa.budgetBasis === 'effective' || !!(saError && saError.budgetBasis === 'effective');
          var budget = finiteNumber(sa.tokenBudget);
          if ((budget === null || budget <= 0) && saError) {
            var errBudget = finiteNumber(saError.budgetTokens);
            if (errBudget !== null && errBudget > 0) budget = errBudget;
          }
          var tokensUsed = finiteNumber(sa.tokensUsed);
          if (tokensUsed === null && saError) tokensUsed = finiteNumber(saError.spentTokens);
          var tokensRemaining = finiteNumber(sa.tokensRemaining);
          if (tokensRemaining === null && budget !== null && budget > 0 && tokensUsed !== null) {
            tokensRemaining = Math.max(0, budget - tokensUsed);
          }
          if (budget !== null && budget > 0) {
            sumeta.appendChild(el('span', 'ag-pill', (budgetEffective ? '有效预算 ' : '预算 ') + H().formatTokens(budget)));
            if (tokensUsed !== null) {
              sumeta.appendChild(el('span', 'ag-pill', (budgetEffective ? '有效已用 ' : '已用 ') + H().formatTokens(tokensUsed)));
            }
            if (tokensRemaining !== null) {
              sumeta.appendChild(el('span', 'ag-pill ' + (tokensRemaining <= 0 ? 'warn' : ''), (budgetEffective ? '有效剩余 ' : '剩余 ') + H().formatTokens(tokensRemaining)));
            }
          }
          if (sumeta.childNodes.length) card.appendChild(sumeta);
          if (budget !== null && budget > 0 && budgetEffective) {
            card.appendChild(el('div', 'ag-muted ag-subagent-budget-hint', '预算口径：有效 tokens = 未命中缓存输入 + 输出（缓存命中不占预算）'));
          }
          if (sa.brief) card.appendChild(el('div', 'ag-subagent-brief', H().truncateChars(String(sa.brief), 260)));
          if (saBudgetWithResult) {
            var budgetWarn = '预算耗尽（有结果，可唤醒继续）：已保留本次生成结果。';
            if (budgetEffective) budgetWarn += ' 预算按有效口径（未命中缓存输入 + 输出）计算。';
            if (saError && saError.message) budgetWarn += ' ' + String(saError.message);
            card.appendChild(el('div', 'ag-subagent-warn', budgetWarn));
          } else if (saTimeout) {
            var timeoutWarn = '执行超时：超过时间上限 ' +
              (saTimeBudget !== null && saTimeBudget > 0 ? H().formatTimeLimit(saTimeBudget) : '（未设置/不限）') +
              '，子代理已停止。';
            if (saError && saError.message) timeoutWarn += ' ' + String(saError.message);
            card.appendChild(el('div', 'ag-subagent-warn', timeoutWarn));
          } else if (sa.error) {
            card.appendChild(el('div', 'ag-subagent-error', fmtError(sa.error)));
          }
          if (sa.resultSummary) card.appendChild(el('div', 'ag-subagent-result', String(sa.resultSummary)));
          if (sa.sessionId) {
            var subTodosWrap = el('div', 'ag-subagent-todos');
            card.appendChild(subTodosWrap);
            loadSubagentTodos(subTodosWrap, String(sa.sessionId));
          }
          var sactions = el('div', 'ag-subagent-actions');
          if (saState === 'queued' || saState === 'running') {
            var cancelSub = button('取消', 'ag-btn mini danger', 'subagent-cancel');
            cancelSub.setAttribute('data-ag-id', String(sa.jobId || ''));
            sactions.appendChild(cancelSub);
          }
          if (sa.sessionId) {
            var chatSub = button('对话', 'ag-btn mini', 'subagent-open-chat');
            chatSub.setAttribute('data-ag-id', String(sa.sessionId));
            sactions.appendChild(chatSub);
            var traceDetails = el('details', 'ag-subagent-trace-wrap');
            traceDetails.appendChild(el('summary', '', '只读 trace'));
            var traceBox = el('div', 'ag-subagent-trace');
            traceDetails.appendChild(traceBox);
            (function (details, box, childId) {
              details.addEventListener('toggle', function () {
                if (!details.open) return;
                loadSubagentTrace(box, childId);
              });
            })(traceDetails, traceBox, String(sa.sessionId));
            sactions.appendChild(traceDetails);
          }
          if (sactions.childNodes.length) card.appendChild(sactions);
          ss.appendChild(card);
        }
      }
      body.appendChild(ss);

      renderBackgroundJobsSection(body, id);

      var ts = el('div', 'ag-task-section ag-task-card ag-todo-section');
      var th = el('div', 'ag-task-head');
      th.appendChild(el('span', '', '任务清单'));
      th.appendChild(el('span', 'ag-task-count', completed + ' / ' + todos.length + ' 已完成'));
      ts.appendChild(th);
      if (!todos.length) {
        ts.appendChild(el('div', 'ag-muted', '当前会话还没有任务清单。agent 可以用 todo_write 更新。'));
      } else {
        var list = el('div', 'ag-todo-list');
        for (var t = 0; t < todos.length; t++) {
          var todo = todos[t] || {};
          var st = (todo.status === 'completed' || todo.status === 'in_progress') ? todo.status : 'pending';
          var row = el('div', 'ag-todo ' + st);
          var icon = st === 'completed' ? '✓' : (st === 'in_progress' ? '◐' : '○');
          row.appendChild(el('span', 'ag-todo-icon', icon));
          row.appendChild(el('span', 'ag-todo-text', todo.content === undefined || todo.content === null ? '' : String(todo.content)));
          row.appendChild(el('span', 'ag-todo-status', st === 'completed' ? '已完成' : (st === 'in_progress' ? '进行中' : '待办')));
          list.appendChild(row);
        }
        ts.appendChild(list);
      }
      body.appendChild(ts);
      body.appendChild(el('div', 'ag-muted', '任务状态随会话保存；可从队友卡片“对话”打开队友会话继续交流（只读 trace 仅供查看）；运行中可由用户取消。刷新页面后，已完成队友任务会重建，运行中任务会标记为中断，不会自动续跑。'));
      body.scrollTop = prevTop;
    }

    function renderAllUI() {
      if (!state.open || destroyed) return;
      updateHeader();
      updateProviderArea();
      renderQuickbar();
      renderPendingFiles();
      renderFileStatus();
      renderMessages();
      renderStreaming();
      renderQueue();
      renderRunbar();
      updateComposer();
      renderInlineNotice();
      if (state.panel === 'sessions') renderSessionsList();
      else if (state.panel === 'tasks') renderTasks();
      else if (state.panel === 'controls') renderSessionControl();
      else if (state.panel === 'usage') renderUsage();
      else if (state.panel === 'settings') syncSettingsStatus();
    }

    function renderStatusUI() {
      if (!state.open || destroyed) return;
      updateHeader();
      renderRunbar();
      updateComposer();
    }

    function scheduleProjectionReload() {
      if (destroyed) return;
      if (!state.open) return;
      if (!state.activeId) return;
      if (projectionReloadTimer) return;
      projectionReloadTimer = later(function () {
        projectionReloadTimer = 0;
        if (destroyed || !state.open) return;
        if (state.activeId) loadActiveProjection();
      }, 25);
    }

    function scheduleSessionsReload() {
      if (destroyed || !state.open) return;
      if (sessionsReloadTimer) return;
      sessionsReloadTimer = later(function () {
        sessionsReloadTimer = 0;
        if (destroyed || !state.open) return;
        loadSessions();
      }, 45);
    }

    /* ----------------------------- 事件处理 ----------------------------- */

    function onRunStart(p) {
      var sid = p && p.sessionId;
      if (!sid) return;
      var old = state.runs[sid];
      var entry = makeRunEntry(p.runId, 'starting', Date.now());
      if (old && old.text && old.active) {
        entry.text = '';
      }
      state.runs[sid] = entry;
      delete state.lastFinish[sid];
      syncQueue(sid);
      if (sid === state.activeId) {
        clearStream();
        scheduleProjectionReload();
        if (state.open) {
          renderAllUI();
        }
      }
      scheduleSessionsReload();
    }

    function onStreamReset(p) {
      var sid = p && p.sessionId;
      if (!sid) return;
      var r = state.runs[sid];
      if (!r) return;
      r.text = '';
      r.reasoning = '';
      if (sid === state.activeId && state.open) {
        clearStream();
        renderRunbar();
        updateComposer();
      }
    }

    function onPhase(p) {
      var sid = p && p.sessionId;
      if (!sid) return;
      var r = state.runs[sid];
      if (!r) return;
      r.phase = p.phase || 'running';
      r.retry = null;
      if (r.phase === 'tool') {
        r.toolName = p.tool || r.toolName || '';
      } else {
        r.toolName = '';
        r.activeCallId = null;
      }
      if (sid === state.activeId && state.open) {
        renderStatusUI();
        if (r.phase === 'tool') scheduleHistoryRender();
      }
    }

    function onRunDelta(p) {
      var sid = p && p.sessionId;
      if (!sid) return;
      var r = state.runs[sid];
      if (!r) return;
      var text = typeof p.text === 'string' ? p.text : '';
      if (!text) return;
      if (p.channel === 'reasoning') r.reasoning += text;
      else r.text += text;
      if (sid === state.activeId && state.open) scheduleStreamUpdate();
    }

    function onRunRetry(p) {
      var sid = p && p.sessionId;
      if (!sid) return;
      var r = state.runs[sid];
      if (!r) return;
      r.retry = {
        kind: p.kind || 'error',
        attempt: p.attempt,
        maxRetries: p.maxRetries,
        delayMs: p.delayMs,
        code: p.code,
        message: p.message
      };
      if (sid === state.activeId && state.open) renderStatusUI();
    }

    function onRunContinuation(p) {
      var sid = p && p.sessionId;
      if (!sid) return;
      var r = state.runs[sid];
      if (!r) return;
      r.continuation = { attempt: p.attempt, max: p.max };
      if (sid === state.activeId && state.open) renderStatusUI();
    }

    function onRunToolStart(p) {
      var sid = p && p.sessionId;
      if (!sid) return;
      var r = runEntryFor(sid);
      r.phase = 'tool';
      r.toolName = p.name || r.toolName || '';
      r.activeCallId = p.callId || null;
      r.retry = null;
      if (sid === state.activeId && state.open) {
        renderStatusUI();
        scheduleHistoryRender();
      }
    }

    function onRunToolEnd(p) {
      var sid = p && p.sessionId;
      if (!sid) return;
      var r = state.runs[sid];
      if (!r) return;
      if (r.activeCallId && p.callId && String(r.activeCallId) === String(p.callId)) {
        r.activeCallId = null;
        r.phase = 'running';
        r.toolName = '';
      }
      if (sid === state.activeId && state.open) {
        renderStatusUI();
        scheduleHistoryRender();
        scheduleProjectionReload();
        scheduleBackgroundJobsRefresh();
      }
    }

    function onRunUsage(p) {
      var sid = p && p.sessionId;
      if (!sid) return;
      state.usage[sid] = p.usage || null;
      if (sid === state.activeId && state.open) updateHeader();
    }

    function onRunFinish(p) {
      var sid = p && p.sessionId;
      if (!sid) return;
      var r = state.runs[sid];
      if (!r) r = runEntryFor(sid);
      r.active = false;
      r.stopping = false;
      r.retry = null;
      r.continuation = null;
      state.lastFinish[sid] = { status: p.status || 'done', error: p.error || null };
      var isCurrentOpen = state.open && sid === state.activeId;
      if (isCurrentOpen) {
        r.finalizing = true;
        scheduleProjectionReload();
        renderStatusUI();
        renderQueue();
      } else {
        r.text = '';
        r.reasoning = '';
        r.finalizing = false;
      }
      syncQueue(sid);
      scheduleSessionsReload();
      if (sid === state.activeId && state.open) {
        updateHeader();
        renderQueue();
        updateComposer();
      }
      if (sid === state.activeId) scheduleBackgroundJobsRefresh();
    }

    function onJobFinished(p) {
      if (destroyed || !state.open || !p) return;
      if (p.sessionId && state.activeId && p.sessionId !== state.activeId) return;
      var label = p.label || p.kind || p.toolId || '后台任务';
      var stateText = p.state === 'done' ? '完成'
        : (p.state === 'cancelled' ? '已取消'
          : ((p.timedOut || p.state === 'timedOut' || p.state === 'error') ? '失败/超时' : String(p.state || '结束')));
      notify('后台任务' + stateText + '：' + label, (stateText === '失败/超时') ? 'warn' : 'info');
      renderInboxHint();
      scheduleBackgroundJobsRefresh();
    }

    function onSubagentFinished(p) {
      if (destroyed || !p) return;
      if (p.parentSessionId && state.activeId && p.parentSessionId !== state.activeId) return;
      var title = p.title || p.agentId || '子代理';
      var ok = p.ok === true || p.state === 'done';
      var budgetWithResult = !!(p.error && p.error.reason === 'token_budget') &&
        (p.hasResult === true || !!(p.resultSummary && String(p.resultSummary).trim()));
      if (budgetWithResult) notify('子代理预算耗尽（有结果，可唤醒继续）：' + title, 'warn');
      else notify('子代理' + (ok ? '完成' : '结束') + '：' + title, ok ? 'info' : 'warn');
    }

    function onSessionEvent(p) {
      var sid = p && p.sessionId;
      if (!sid) return;
      var ev = p && p.event;
      var isTeamModeEvent = !!(ev && ev.type === 'team.mode');
      if (sid === state.activeId) {
        if (state.open) scheduleProjectionReload();
      } else if (isTeamModeEvent) {
        // 队友会话的投影不含根会话事件；根切换模式时刷新“跟随队长”状态。
        refreshTeamModeForActive().then(function () {
          if (!destroyed && state.open && state.panel === 'tasks') renderTasks();
        });
      }
    }

    function onSessionUpdate(p) {
      var sid = p && p.sessionId;
      if (!sid) return;
      var sess = p.session;
      if (sess) {
        if (typeof sess.title === 'string') state.titles[sid] = sess.title;
        if (state.projection && state.projection.session && state.projection.session.id === sid) {
          var ps = state.projection.session;
          ['title', 'pinned', 'archived', 'status', 'updatedAt', 'runId', 'model', 'provider', 'meta'].forEach(function (k) {
            if (sess[k] !== undefined) ps[k] = sess[k];
          });
        }
        for (var i = 0; i < state.sessions.length; i++) {
          if (state.sessions[i] && state.sessions[i].id === sid) {
            Object.assign(state.sessions[i], sess);
            break;
          }
        }
      }
      if (sid === state.activeId && state.open) updateHeader();
      scheduleSessionsReload();
    }

    function onSessionRepaired(p) {
      var sid = p && p.sessionId;
      if (!sid) return;
      if (sid === state.activeId) {
        if (state.open) {
          if (p.actions && p.actions.length) notify('会话历史已自动修复', 'info');
          scheduleProjectionReload();
        }
      }
      scheduleSessionsReload();
    }

    function onSessionDeleted(p) {
      var sid = p && p.sessionId;
      if (!sid) return;
      delete state.runs[sid];
      delete state.queues[sid];
      delete state.lastFinish[sid];
      delete state.usage[sid];
      delete state.context[sid];
      delete state.workspaceBindings[sid];
      delete state.teamMode[sid];
      delete state.sessionBusy[sid];
      delete state.titles[sid];
      delete state.inboxes[sid];
      if (state.bgJobs && state.bgJobs.sessionId === sid) state.bgJobs = emptyBgJobs(null);
      state.pendingFiles = state.pendingFiles.filter(function (f) { return f.sessionId !== sid; });
      if (state.renamingId === sid) { state.renamingId = null; state.renameDraft = ''; }
      if (sid === state.activeId) {
        state.activeId = null;
        writeStoredActive(null);
        state.projection = null;
        state.projectionLoading = false;
        state.projectionError = null;
        state.infoExpanded = false;
        state.sessionMsg = null;
        state.instructionsStatus = null;
        state.bgJobs = emptyBgJobs(null);
        state.cancellingJobs = Object.create(null);
        clearStream();
        if (state.open) renderAllUI();
        var busyHere = !!state.sessionBusy[sid];
        if (!busyHere) {
          loadSessions().then(function () {
            if (destroyed || state.activeId) return;
            if (state.sessions.length) setActiveSession(state.sessions[0].id, { force: true });
            else if (state.open) renderAllUI();
          }, function () {});
        }
      } else if (state.renamingId === sid) {
        if (state.open) renderSessionsList();
      }
      scheduleSessionsReload();
    }

    function onQueueEvent(p) {
      var sid = p && p.sessionId;
      if (!sid) return;
      syncQueue(sid);
      if (!state.open) return;
      if (sid === state.activeId) {
        renderQueue();
        updateComposer();
        if (state.panel === 'tasks') renderTasks();
      }
      scheduleSessionsReload();
    }

    function onQueueError(p) {
      var sid = p && p.sessionId;
      var msg = p && p.message ? String(p.message) : '未知错误';
      notify('队列消息启动失败：' + msg, 'error');
      if (sid) {
        syncQueue(sid);
        if (state.open && sid === state.activeId) { renderQueue(); updateComposer(); }
      }
      scheduleSessionsReload();
    }

    function bindEvents() {
      function sub(name, fn) {
        try {
          var off = service.on(name, fn);
          if (typeof off === 'function') unsubs.push(off);
        } catch (_e) {}
      }
      sub('run:start', onRunStart);
      sub('run:stream-reset', onStreamReset);
      sub('run:phase', onPhase);
      sub('run:delta', onRunDelta);
      sub('run:retry', onRunRetry);
      sub('run:continuation', onRunContinuation);
      sub('run:tool-start', onRunToolStart);
      sub('run:tool-end', onRunToolEnd);
      sub('run:usage', onRunUsage);
      sub('run:finish', onRunFinish);
      sub('job:finished', onJobFinished);
      sub('subagent:finished', onSubagentFinished);
      sub('inbox:queued', function (p) { onInboxEvent('inbox:queued', p); });
      sub('inbox:delivered', function (p) { onInboxEvent('inbox:delivered', p); });
      sub('inbox:wake-capped', function (p) { onInboxEvent('inbox:wake-capped', p); });
      sub('inbox:wake-reset', function (p) { onInboxEvent('inbox:wake-reset', p); });
      sub('inbox:dropped', function (p) { onInboxEvent('inbox:dropped', p); });
      sub('inbox:error', function (p) { onInboxEvent('inbox:error', p); });
      sub('session:event', onSessionEvent);
      sub('session:update', onSessionUpdate);
      sub('session:repaired', onSessionRepaired);
      sub('session:deleted', onSessionDeleted);
      sub('queue:add', onQueueEvent);
      sub('queue:remove', onQueueEvent);
      sub('queue:clear', onQueueEvent);
      sub('queue:error', onQueueError);
      sub('settings:update', onSettingsUpdate);
      try {
        var api = runtime.host && runtime.host.api;
        if (api && api.events && typeof api.events.on === 'function') {
          var offWorkspace = api.events.on('workspace:active', function () {
            if (!destroyed && state.open) {
              updateHeader();
              updateComposer();
            }
          });
          if (typeof offWorkspace === 'function') unsubs.push(offWorkspace);
        }
      } catch (_eWs) {}

      nodes.messages.addEventListener('scroll', onMessagesScroll, { passive: true });
      nodes.input.addEventListener('input', onInputChanged);
      nodes.input.addEventListener('keydown', onInputKeydown);
      nodes.input.addEventListener('compositionstart', onCompositionStart);
      nodes.input.addEventListener('compositionend', onCompositionEnd);
      nodes.fileInput.addEventListener('change', onFileInputChange);
      nodes.shadow.addEventListener('click', onShadowClick);
      doc.addEventListener('keydown', onDocKeydown, true);
      doc.addEventListener('pointerdown', onDocPointerDown, true);
      if (nodes.quickbar) {
        nodes.quickbar.addEventListener('scroll', function () {
          if (thinkingMenuOpen) {
            thinkingMenuOpen = false;
            renderThinkingControl();
          }
        }, { passive: true });
      }

      elapsedInterval = setInterval(function () {
        if (destroyed || !state.open || !state.activeId) return;
        var entry = state.runs[state.activeId];
        if (entry && entry.active) {
          var timeEl = nodes.runbar ? nodes.runbar.querySelector('.ag-runbar-time') : null;
          if (timeEl) timeEl.textContent = H().formatClock(Date.now() - (entry.startedAt || Date.now()));
        }
        updateBgJobTimes();
        if (state.panel === 'tasks' && state.tasksTab === 'tasks' && activeBgJobCount(state.activeId) > 0) {
          bgJobsTick++;
          if (bgJobsTick >= 2) {
            bgJobsTick = 0;
            refreshBackgroundJobs();
          }
        } else {
          bgJobsTick = 0;
        }
      }, 1000);
    }

    /* ------------------------- 附件/常用按钮 ------------------------- */

    function formatFileBytes(n) {
      var v = Number(n) || 0;
      if (v < 1024) return v + ' B';
      if (v < 1024 * 1024) return (v / 1024).toFixed(1) + ' KB';
      return (v / (1024 * 1024)).toFixed(1) + ' MB';
    }

    function safeUploadName(name) {
      var s = String(name === undefined || name === null ? 'file' : name).replace(/[\\/\u0000]/g, '_');
      if (!s || s === '.' || s === '..') s = 'file';
      return s;
    }

    function localDateKey(date) {
      var d = date || new Date();
      return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    }

    function newUploadId() {
      return Date.now().toString(36).slice(-6) + Math.random().toString(36).slice(2, 7);
    }

    function isTextLikeFile(file) {
      var type = String((file && file.type) || '').toLowerCase();
      if (type.indexOf('text/') === 0) return true;
      if (/(json|xml|yaml|javascript|ecmascript|svg)/.test(type)) return true;
      var name = String((file && file.name) || '');
      return /\.(txt|md|markdown|json|jsonl|csv|tsv|log|xml|yml|yaml|ini|toml|html?|css|scss|less|js|mjs|cjs|ts|tsx|jsx|py|rb|go|rs|java|kt|c|h|cpp|hpp|cs|php|sh|bash|zsh|sql|vue|svelte|svg|env|gitignore)$/i.test(name);
    }

    function readFileDataUrl(file) {
      return new Promise(function (resolve, reject) {
        try {
          var fr = new FileReader();
          fr.onload = function () { resolve(String(fr.result || '')); };
          fr.onerror = function () { reject(fr.error || new Error('读取文件失败')); };
          fr.readAsDataURL(file);
        } catch (e) {
          reject(e);
        }
      });
    }

    async function fileSha256(buffer) {
      try {
        if (typeof crypto === 'undefined' || !crypto || !crypto.subtle || typeof crypto.subtle.digest !== 'function') return '';
        var digest = await crypto.subtle.digest('SHA-256', buffer);
        var bytes = new Uint8Array(digest);
        var out = '';
        for (var i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
        return out;
      } catch (_e) {
        return '';
      }
    }

    function filesWorkspaceService() {
      try {
        var s = (runtime.host && typeof runtime.host.getServices === 'function') ? runtime.host.getServices() : null;
        if (s && s.workspace) return s.workspace;
      } catch (_e) {}
      try {
        var api = runtime.host && runtime.host.api;
        var s2 = (api && typeof api.getServices === 'function') ? api.getServices() : null;
        if (s2 && s2.workspace) return s2.workspace;
      } catch (_e2) {}
      return null;
    }

    function renderFileStatus() {
      if (!nodes.fileStatus) return;
      var text = state.uploadingFiles ? '正在上传附件…' : (state.uploadError || '');
      nodes.fileStatus.hidden = !text;
      nodes.fileStatus.textContent = text;
      nodes.fileStatus.className = 'ag-file-status' + (!state.uploadingFiles && text ? ' error' : '');
    }

    function renderPendingFiles() {
      if (!nodes.pendingFilesBox) return;
      var box = nodes.pendingFilesBox;
      box.textContent = '';
      var files = pendingFilesForActive();
      if (!files.length || !state.activeId) {
        box.hidden = true;
        return;
      }
      box.hidden = false;
      var head = el('div', 'ag-pending-head');
      head.appendChild(el('span', '', '附件 ' + files.length));
      head.appendChild(el('span', 'ag-pending-note', '随下一条消息发送'));
      box.appendChild(head);
      var list = el('div', 'ag-pending-list');
      files.forEach(function (f) {
        var row = el('div', 'ag-pending-item');
        row.appendChild(el('span', 'ag-pending-name', f.name));
        row.appendChild(el('span', 'ag-pending-meta', formatFileBytes(f.size)));
        var rm = button('×', 'ag-pending-remove', 'file-remove', '移除附件 ' + f.name);
        rm.setAttribute('data-file-id', f.uploadId);
        row.appendChild(rm);
        list.appendChild(row);
      });
      box.appendChild(list);
    }

    function removePendingFile(fileId) {
      if (!fileId) return;
      state.pendingFiles = state.pendingFiles.filter(function (f) { return f.uploadId !== fileId; });
      renderPendingFiles();
      updateComposer();
    }

    async function uploadFiles(fileList) {
      if (destroyed || state.uploadingFiles) return;
      if (!state.activeId) {
        notify('请先新建会话，再上传文件', 'warn');
        return;
      }
      var files = Array.prototype.slice.call(fileList || []);
      if (!files.length) return;
      var ws = filesWorkspaceService();
      if (!ws || typeof ws.ensureWorkspace !== 'function' || typeof ws.write !== 'function') {
        state.uploadError = '当前 devtool 不提供附件工作区接口，无法上传';
        notify(state.uploadError, 'error');
        renderFileStatus();
        return;
      }
      state.uploadingFiles = true;
      state.uploadError = null;
      var targetSessionId = state.activeId;
      renderFileStatus();
      renderQuickbar();
      updateComposer();
      var errors = [];
      try {
        await ws.ensureWorkspace('agent-files', '聊天附件（只读快照）');
        for (var i = 0; i < files.length; i++) {
          var file = files[i];
          try {
            if (!file || typeof file.size !== 'number') throw new Error('无效的文件');
            if (file.size > MAX_UPLOAD_BYTES) throw new Error('超过 4MiB 单文件上限');
            var name = safeUploadName(file.name);
            var uploadId = newUploadId();
            var path = '/uploads/' + localDateKey(new Date()) + '/' + uploadId + '/' + name;
            var buffer = await file.arrayBuffer();
            var hash = await fileSha256(buffer);
            var mime = String(file.type || '');
            var entry;
            if (isTextLikeFile(file)) {
              var text = new TextDecoder('utf-8', { fatal: false }).decode(buffer);
              entry = await ws.write('agent-files', path, text, mime ? { encoding: 'utf8', mime: mime } : { encoding: 'utf8' });
            } else {
              var dataUrl = await readFileDataUrl(file);
              entry = await ws.write('agent-files', path, dataUrl, mime ? { encoding: 'dataurl', mime: mime } : { encoding: 'dataurl' });
            }
            var storedSize = (entry && typeof entry.size === 'number' && isFinite(entry.size)) ? entry.size : null;
            state.pendingFiles.push({
              uploadId: uploadId, sessionId: targetSessionId, name: name, path: path, ws: 'agent-files',
              size: file.size, rawSize: file.size, storedSize: storedSize,
              mime: (entry && entry.mime) || mime || 'application/octet-stream', hash: hash
            });
          } catch (fe) {
            errors.push(safeUploadName(file && file.name) + '：' + (fe && fe.message ? fe.message : String(fe)));
          }
          renderPendingFiles();
          renderFileStatus();
          updateComposer();
        }
      } catch (e) {
        errors.push(e && e.message ? e.message : '附件工作区不可用');
      } finally {
        state.uploadingFiles = false;
        state.uploadError = errors.length ? errors.join('；') : null;
        if (errors.length) notify('附件上传失败：' + errors[0], 'error');
        renderFileStatus();
        renderPendingFiles();
        renderQuickbar();
        updateComposer();
      }
    }

    async function onFileInputChange(e) {
      var input = e && e.target;
      var files = input && input.files ? Array.prototype.slice.call(input.files) : [];
      if (input) {
        try { input.value = ''; } catch (_e) {}
      }
      if (files.length) await uploadFiles(files);
    }

    function reasoningLabel(mode) {
      return ({ auto: '自动', off: '关', low: '低', high: '高', max: '最高' })[mode] || '自动';
    }

    function positionThinkingMenu() {
      if (!nodes.thinkingMenu || nodes.thinkingMenu.hidden || !nodes.thinkingBtn) return;
      var rect = nodes.thinkingBtn.getBoundingClientRect();
      var vw = (typeof window !== 'undefined' && window.innerWidth) ? window.innerWidth : 390;
      var vh = (typeof window !== 'undefined' && window.innerHeight) ? window.innerHeight : 844;
      var mw = nodes.thinkingMenu.offsetWidth || 220;
      var mh = nodes.thinkingMenu.offsetHeight || 0;
      var left = Math.max(8, Math.min(rect.left, vw - mw - 8));
      var bottom = Math.max(8, vh - rect.top + 6);
      if (mh && (vh - bottom - mh) < 8) bottom = Math.max(8, vh - mh - 8);
      nodes.thinkingMenu.style.left = left + 'px';
      nodes.thinkingMenu.style.bottom = bottom + 'px';
      nodes.thinkingMenu.style.top = 'auto';
      nodes.thinkingMenu.style.right = 'auto';
    }

    function renderThinkingControl() {
      if (!nodes.thinkingBtn || !nodes.thinkingMenu) return;
      if (state.activeId !== thinkingSessionId) {
        thinkingSessionId = state.activeId || null;
        thinkingMenuOpen = false;
      }
      var mode = (state.settings && state.settings.provider) ? (state.settings.provider.reasoningMode || 'auto') : 'auto';
      if (mode !== 'off') state.lastThinkingMode = mode;
      var label = nodes.thinkingBtn.querySelector('.ag-thinking-btn-label');
      if (label) label.textContent = '思考：' + reasoningLabel(mode);
      var disabled = state.settingsLoaded !== true || state.busyThinking === true;
      nodes.thinkingBtn.disabled = disabled;
      nodes.thinkingBtn.setAttribute('aria-expanded', thinkingMenuOpen ? 'true' : 'false');
      nodes.thinkingBtn.title = '思考模式是全局设置，影响所有会话' + (state.busyThinking === true ? '（保存中…）' : '');
      var hide = !state.activeId;
      nodes.thinkingMenu.hidden = hide || !thinkingMenuOpen || disabled;
      if (!nodes.thinkingMenu.hidden) positionThinkingMenu();
      var options = nodes.thinkingMenu.querySelectorAll('[data-ag-action="thinking-select"]');
      for (var i = 0; i < options.length; i++) {
        var on = options[i].getAttribute('data-mode') === mode;
        options[i].classList.toggle('active', on);
        options[i].setAttribute('aria-selected', on ? 'true' : 'false');
        options[i].disabled = disabled;
      }
    }

    function renderQuickbar() {
      renderThinkingControl();
      if (nodes.attachBtn) {
        nodes.attachBtn.disabled = state.uploadingFiles === true;
        nodes.attachBtn.textContent = state.uploadingFiles ? '上传中…' : '＋ 文件';
      }
      if (nodes.compactQuickBtn) {
        var compactAvail = compactAvailability(state.activeId);
        var compactBusy = state.settingsBusy === 'compact';
        var sess = (state.projection && state.projection.session &&
          state.projection.session.id === state.activeId) ? state.projection.session : null;
        var isSub = !!(sess && (sess.parentSessionId ||
          String(sess.rootSessionId || sess.id || '') !== String(sess.id || '')));
        var compactArmed = !!(state.activeId && state.compactArmSession === state.activeId && state.compactArmTimer && !compactBusy && !compactAvail.disabled);
        if (state.compactArmSession && state.activeId && state.compactArmSession !== state.activeId) {
          // 切到别的会话后旧确认失效（timer 回调会清掉状态）。
          compactArmed = false;
        }
        nodes.compactQuickBtn.textContent = compactBusy ? '压缩中…' : (compactArmed ? '再点一次压缩' : '压缩上下文');
        nodes.compactQuickBtn.disabled = compactAvail.disabled;
        nodes.compactQuickBtn.classList.toggle('armed', compactArmed);
        var compactTitle = (isSub ? '队友会话' : '根会话') + ' · ' +
          (compactAvail.reason
            ? '不可用：' + compactAvail.reason
            : (compactArmed ? '再点一次确认压缩当前会话（3 秒内有效）' : '压缩当前会话上下文（仅影响当前会话）'));
        nodes.compactQuickBtn.title = compactTitle;
        nodes.compactQuickBtn.setAttribute('aria-label', compactTitle);
      }
    }

    async function setReasoningMode(mode) {
      if (destroyed || state.busyThinking) return;
      if (['auto', 'off', 'low', 'high', 'max'].indexOf(mode) < 0) return;
      if (typeof runtime.saveProviderConfig !== 'function') {
        notify('运行时未提供 Provider 配置保存接口', 'error');
        return;
      }
      state.busyThinking = true;
      renderQuickbar();
      try {
        var snap = await runtime.saveProviderConfig({ reasoningMode: mode });
        if (destroyed) return;
        if (snap) {
          state.settings = snap;
          state.settingsLoaded = true;
          state.settingsError = null;
        }
        if (state.panel === 'settings') {
          if (!state.formDirty) fillSettingsForm(snap);
          else syncSettingsStatus();
        }
        updateHeader();
        updateProviderArea();
        renderQuickbar();
        notify('思考模式：' + reasoningLabel(mode), 'ok');
      } catch (e) {
        if (!destroyed) notify('切换思考模式失败：' + fmtError(e), 'error');
      } finally {
        state.busyThinking = false;
        if (!destroyed) {
          renderQuickbar();
          updateComposer();
        }
      }
    }

    function toggleThinkingMode() {
      if (destroyed || state.busyThinking) return;
      var mode = (state.settings && state.settings.provider) ? (state.settings.provider.reasoningMode || 'auto') : 'auto';
      var next;
      if (mode === 'off') next = state.lastThinkingMode || 'high';
      else {
        state.lastThinkingMode = mode;
        next = 'off';
      }
      setReasoningMode(next);
    }

    function buildAttachmentBlock() {
      var files = pendingFilesForActive();
      if (!files.length) return '';
      var lines = [];
      files.forEach(function (f) {
        var hash = f.hash ? ' | sha256:' + f.hash.slice(0, 12) : '';
        var rawSize = (typeof f.rawSize === 'number') ? f.rawSize : f.size;
        var storedText = (typeof f.storedSize === 'number') ? (' | storedSize=' + f.storedSize + ' B') : '';
        lines.push('[附件] ' + f.name + ' | ' + (f.mime || 'application/octet-stream') + ' | rawSize=' + rawSize + ' B' + storedText + hash + ' | ws=' + f.ws + ' 路径 ' + f.path);
      });
      return lines.join('\n');
    }

    function clearPendingFiles(sessionId) {
      var sid = sessionId === undefined ? state.activeId : sessionId;
      state.pendingFiles = state.pendingFiles.filter(function (f) { return f.sessionId !== sid; });
      state.uploadError = null;
      renderPendingFiles();
      renderFileStatus();
      updateComposer();
    }

    function pendingFilesForActive() {
      if (!state.activeId) return [];
      return state.pendingFiles.filter(function (f) { return f && f.sessionId === state.activeId; });
    }

    /* ------------------------- 输入与发送/停止 ------------------------- */

    function onInputChanged() {
      autoGrow();
      updateComposer();
    }

    function onCompositionStart() {
      composing = true;
    }

    function onCompositionEnd() {
      composing = false;
      autoGrow();
      updateComposer();
    }

    function onInputKeydown(e) {
      if (!e) return;
      if (composing || e.isComposing || e.keyCode === 229) return;
      if (e.key !== 'Enter') return;
      if (e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
      if (coarse) return;
      e.preventDefault();
      if (!state.activeId) return;
      var hasPayload = !!String(nodes.input.value || '').trim() || pendingFilesForActive().length > 0;
      if (!hasPayload) return;
      if (isRunning(state.activeId)) {
        onQueue();
      } else {
        onSend();
      }
    }

    function restoreComposer(text) {
      if (!text) return;
      var current = nodes.input.value;
      if (!String(current || '').trim()) nodes.input.value = text;
      else nodes.input.value = text + '\n' + current;
      autoGrow();
    }

    function handleSendError(e) {
      var code = e && e.code ? String(e.code) : '';
      var msg = (e && e.message) ? String(e.message) : String(e || '未知错误');
      if (code === ERR.EPROVIDER || code === 'EPROVIDER') {
        notify('请先配置模型 Provider', 'warn');
        openSettingsPanel();
      } else if (code === 'ENOENT') {
        notify('会话不存在或已被删除', 'error');
      } else {
        notify('发送失败：' + msg, 'error');
      }
    }

    function onPrimary() {
      if (!state.activeId) return;
      if (isRunning(state.activeId)) { onStop(); return; }
      onSend();
    }

    function onStop() {
      var id = state.activeId;
      if (!id) return;
      var entry = state.runs[id];
      if (!entry) entry = ensureRunEntryForSession(id);
      if (!entry) {
        if (!isServiceActive(id)) { if (state.open) renderAllUI(); return; }
        entry = makeRunEntry('live', 'running', Date.now());
        state.runs[id] = entry;
      }
      if (entry.stopping) return;
      entry.stopping = true;
      var had = false;
      try { had = service.stop(id); } catch (e) { if (!destroyed) notify('停止失败：' + fmtError(e), 'error'); }
      if (!had) {
        entry.active = false;
        entry.stopping = false;
      }
      syncQueue(id);
      if (!destroyed && state.open) {
        updateHeader();
        renderRunbar();
        renderQueue();
        updateComposer();
      }
    }

    async function onSend() {
      if (destroyed || state.busySend || state.uploadingFiles) return;
      var id = state.activeId;
      if (!id) return;
      if (isRunning(id)) return;
      var text = nodes.input.value;
      var attachmentText = buildAttachmentBlock();
      if ((!text || !String(text).trim()) && !attachmentText) return;
      var content = text && String(text).trim() ? (attachmentText ? text + '\n\n' + attachmentText : text) : attachmentText;
      if (state.settingsLoaded && state.settings && state.settings.providerReady !== true) {
        notify('请先配置模型 Provider', 'warn');
        openSettingsPanel();
        return;
      }
      state.busySend = true;
      nodes.input.value = '';
      autoGrow();
      updateComposer();
      state.stick = true;
      try {
        var res = await service.sendMessage(id, content);
        if (destroyed) return;
        clearPendingFiles(id);
        if (res && res.queued) {
          syncQueue(id);
          if (state.open) { renderQueue(); updateComposer(); }
          notify('当前运行尚未结束，已加入队列', 'info');
        } else {
          if (!state.runs[id] || !state.runs[id].active) {
            state.runs[id] = makeRunEntry(res && res.runId, 'starting', Date.now());
            delete state.lastFinish[id];
          }
          if (state.open) renderAllUI();
        }
      } catch (e) {
        if (destroyed) return;
        restoreComposer(text);
        handleSendError(e);
        if (state.open) renderAllUI();
      } finally {
        state.busySend = false;
        if (!destroyed && state.open) updateComposer();
      }
    }

    async function onQueue() {
      if (destroyed || state.busyQueue || state.uploadingFiles) return;
      var id = state.activeId;
      if (!id) return;
      if (!isRunning(id)) { onSend(); return; }
      var text = nodes.input.value;
      var attachmentText = buildAttachmentBlock();
      if ((!text || !String(text).trim()) && !attachmentText) return;
      var content = text && String(text).trim() ? (attachmentText ? text + '\n\n' + attachmentText : text) : attachmentText;
      if (state.settingsLoaded && state.settings && state.settings.providerReady !== true) {
        notify('请先配置模型 Provider', 'warn');
        return;
      }
      state.busyQueue = true;
      nodes.input.value = '';
      autoGrow();
      updateComposer();
      try {
        var res = await service.sendMessage(id, content);
        if (destroyed) return;
        clearPendingFiles(id);
        syncQueue(id);
        if (state.open) { renderQueue(); updateComposer(); }
        if (res && res.queued) notify('已加入队列', 'ok');
        else {
          if (!state.runs[id] || !state.runs[id].active) {
            state.runs[id] = makeRunEntry(res && res.runId, 'starting', Date.now());
            delete state.lastFinish[id];
          }
          if (state.open) renderAllUI();
        }
      } catch (e) {
        if (destroyed) return;
        restoreComposer(text);
        handleSendError(e);
        if (state.open) { renderQueue(); updateComposer(); }
      } finally {
        state.busyQueue = false;
        if (!destroyed && state.open) updateComposer();
      }
    }

    function onRemoveQueued(queueId) {
      if (destroyed || !queueId || state.busyQueueRemove) return;
      var id = state.activeId;
      if (!id) return;
      state.busyQueueRemove = true;
      try {
        service.removeQueued(id, queueId);
        syncQueue(id);
      } catch (e) {
        if (!destroyed) notify('移除失败：' + fmtError(e), 'error');
      } finally {
        state.busyQueueRemove = false;
        if (!destroyed && state.open) {
          renderQueue();
          updateComposer();
        }
      }
    }

    /* ----------------------------- 复制/键盘 ----------------------------- */

    function copyAndFeedback(btn, text) {
      var label = (btn && typeof btn.getAttribute === 'function' && btn.getAttribute('data-copy-label')) || '复制';
      copyText(text).then(function (ok) {
        if (destroyed || !btn) return;
        btn.textContent = ok ? '已复制' : '复制失败';
        later(function () {
          if (btn && btn.isConnected) btn.textContent = label;
        }, 1500);
      }, function () {
        if (destroyed || !btn) return;
        btn.textContent = '复制失败';
        later(function () {
          if (btn && btn.isConnected) btn.textContent = label;
        }, 1500);
      });
    }

    function onDocKeydown(e) {
      if (destroyed || !state.open || !e) return;
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key !== 'Escape') return;
      // 只处理焦点在 agent UI（含 shadow）内的 Escape；开发工具的审批/ask_user
      // 等模态可能正开着，不能从 agent 这边抢走/误关。
      var inside = false;
      try {
        var path = typeof e.composedPath === 'function' ? e.composedPath() : [];
        for (var i = 0; i < path.length; i++) {
          if (path[i] === nodes.host) { inside = true; break; }
        }
      } catch (_e0) { inside = false; }
      if (!inside) return;
      if (thinkingMenuOpen) {
        thinkingMenuOpen = false;
        renderThinkingControl();
        try { e.preventDefault(); e.stopPropagation(); } catch (_eMenu) {}
        return;
      }
      if (state.panel) {
        closePanel();
        try { e.preventDefault(); e.stopPropagation(); } catch (_e) {}
      } else {
        try { e.preventDefault(); e.stopPropagation(); } catch (_e2) {}
        close();
      }
    }

    function onDocPointerDown(e) {
      if (destroyed || !state.open || !thinkingMenuOpen) return;
      var inside = false;
      try {
        var path = e && typeof e.composedPath === 'function' ? e.composedPath() : [];
        for (var i = 0; i < path.length; i++) {
          if (path[i] === nodes.thinkingWrap || path[i] === nodes.thinkingMenu) { inside = true; break; }
        }
      } catch (_eMenus) { inside = false; }
      if (inside) return;
      thinkingMenuOpen = false;
      renderThinkingControl();
    }

    function onShadowClick(e) {
      if (destroyed) return;
      var target = e && e.target;
      if (!target || typeof target.closest !== 'function') return;
      if (thinkingMenuOpen && !target.closest('.ag-thinking') && !target.closest('.ag-thinking-menu')) {
        thinkingMenuOpen = false;
        renderThinkingControl();
      }
      var actionEl = target.closest('[data-ag-action]');
      if (!actionEl) return;
      var action = actionEl.getAttribute('data-ag-action');
      var id = actionEl.getAttribute('data-ag-id');
      var queueId = actionEl.getAttribute('data-queue-id');
      var scope = actionEl.getAttribute('data-scope');
      var modelId = actionEl.getAttribute('data-model-id');
      var apiId = actionEl.getAttribute('data-api-id');
      var fileId = actionEl.getAttribute('data-file-id');
      var jobId = actionEl.getAttribute('data-job-id');

      switch (action) {
        case 'open-ui':
          open();
          break;
        case 'close-ui':
          close();
          break;
        case 'close-panel':
          closePanel();
          break;
        case 'toggle-sub-info':
          state.infoExpanded = state.infoExpanded !== true;
          updateSubInfo();
          break;
        case 'toggle-thinking-menu':
          if (state.activeId && !state.busyThinking && state.settingsLoaded === true) {
            thinkingMenuOpen = !thinkingMenuOpen;
            renderThinkingControl();
            if (thinkingMenuOpen) {
              var selectedThinking = nodes.thinkingMenu.querySelector('.ag-thinking-option.active');
              if (selectedThinking && typeof selectedThinking.focus === 'function') {
                try { selectedThinking.focus(); } catch (_eThinkFocus) {}
              }
            }
          }
          break;
        case 'thinking-select': {
          var nextThinkingMode = actionEl.getAttribute('data-mode');
          if (['auto', 'off', 'low', 'high', 'max'].indexOf(nextThinkingMode) < 0) break;
          thinkingMenuOpen = false;
          renderThinkingControl();
          setReasoningMode(nextThinkingMode);
          break;
        }
        case 'open-sessions':
          if (state.panel === 'sessions') closePanel();
          else { showPanel('sessions'); renderSessionsList(); }
          break;
        case 'toggle-team-bar':
          if (state.activeId && teamListForActive().length) {
            teamBarExpanded = !teamBarExpanded;
            renderTeamBar();
          }
          break;
        case 'open-tasks':
          if (state.panel === 'tasks') closePanel();
          else {
            state.subagentTodos = Object.create(null);
            state.tasksTab = 'tasks';
            showPanel('tasks');
            renderTasks();
            refreshInstructionsStatus();
          }
          break;
        case 'open-bg-jobs': {
          state.subagentTodos = Object.create(null);
          state.tasksTab = 'tasks';
          showPanel('tasks');
          try {
            var bgSec = nodes.tasksBody ? nodes.tasksBody.querySelector('.ag-bg-jobs-section') : null;
            if (bgSec && typeof bgSec.scrollIntoView === 'function') bgSec.scrollIntoView({ block: 'nearest' });
          } catch (_eBgScroll) {}
          break;
        }
        case 'jobs-refresh':
          refreshBackgroundJobs({ forceRender: true });
          break;
        case 'job-cancel':
          cancelBackgroundJobFlow(jobId);
          break;
        case 'tasks-tab': {
          var tasksTab = actionEl.getAttribute('data-tab');
          state.tasksTab = tasksTab === 'session' ? 'session' : 'tasks';
          renderTasks();
          if (state.tasksTab === 'session') refreshInstructionsStatus();
          break;
        }
        case 'open-settings':
          if (state.panel === 'settings') closePanel();
          else openSettingsPanel();
          break;
        case 'open-workspace-panel':
          openWorkspacePanel();
          break;
        case 'open-session-control':
          if (state.panel === 'controls') closePanel();
          else {
            showPanel('controls');
            refreshInstructionsStatus();
            if (state.activeId) ensureSubagentSettings(state.activeId, { force: true });
          }
          break;
        case 'open-usage':
          if (state.panel === 'usage') closePanel();
          else { showPanel('usage'); renderUsage(); refreshUsage(); }
          break;
        case 'open-context-usage':
          if (state.panel === 'usage') closePanel();
          else { showPanel('usage'); renderUsage(); refreshUsage(); }
          break;
        case 'open-team-budget':
          if (state.panel === 'tasks') closePanel();
          else {
            state.subagentTodos = Object.create(null);
            state.tasksTab = 'tasks';
            showPanel('tasks');
            renderTasks();
            refreshInstructionsStatus();
          }
          break;
        case 'usage-refresh':
          refreshUsage();
          break;
        case 'instructions-save':
          saveGlobalInstructionsFromSettings();
          break;
        case 'draft-agents':
          draftAgentsMd();
          break;
        case 'session-instructions-refresh':
          refreshSessionInstructions();
          break;
        case 'new-session':
          createNewSession();
          break;
        case 'retry-boot':
          startBoot();
          break;
        case 'retry-projection':
          loadActiveProjection({ resetError: true });
          break;
        case 'jump-bottom':
          scrollToBottom(true);
          break;
        case 'composer-primary':
          onPrimary();
          break;
        case 'queue':
          onQueue();
          break;
        case 'queue-remove':
          onRemoveQueued(queueId);
          break;
        case 'copy-code': {
          var codeWrap = actionEl.closest('.ag-code');
          var codeEl = codeWrap ? codeWrap.querySelector('code') : null;
          if (codeEl) copyAndFeedback(actionEl, codeEl.textContent || '');
          break;
        }
        case 'copy-pre': {
          var sec = actionEl.closest('.ag-tool-sec');
          var pre = sec ? sec.querySelector('pre') : null;
          if (pre) copyAndFeedback(actionEl, pre.textContent || '');
          break;
        }
        case 'copy-message': {
          copyAndFeedback(actionEl, actionEl.getAttribute('data-ag-copy-text') || '');
          break;
        }
        case 'session-open':
          onSessionOpen(id);
          break;
        case 'session-rename':
          startRename(id);
          break;
        case 'session-rename-save':
          saveRename(id);
          break;
        case 'session-rename-cancel':
          cancelRename();
          break;
        case 'session-pin':
          togglePin(id);
          break;
        case 'session-archive':
          toggleArchive(id);
          break;
        case 'session-delete':
          deleteSessionFlow(id);
          break;
        case 'settings-save':
          saveSettings();
          break;
        case 'settings-test':
          testConnection();
          break;
        case 'settings-playbook-refresh':
          refreshPlaybookPreview();
          break;
        case 'settings-playbook-copy':
          copyPlaybookText();
          break;
        case 'settings-playbook-restore':
          restorePlaybookFile();
          break;
        case 'settings-clear-key':
          clearKey(scope);
          break;
        case 'provider-api-key-delete':
          clearProviderApiKey(apiId);
          break;
        case 'provider-api-delete':
          deleteCurrentProviderApi();
          break;
        case 'developer-mode-toggle':
          toggleDeveloperMode();
          break;
        case 'subagent-time-save': {
          var execBlockEl = actionEl.closest ? actionEl.closest('.ag-subagent-exec-block') : null;
          var timeSelEl = execBlockEl ? execBlockEl.querySelector('.ag-subagent-time-select') : null;
          var timeCustomEl = execBlockEl ? execBlockEl.querySelector('.ag-subagent-time-custom') : null;
          saveSubagentTimeLimit(id || state.activeId,
            timeSelEl ? timeSelEl.value : '',
            timeCustomEl ? timeCustomEl.value : '');
          break;
        }
        case 'subagent-settings-retry':
          ensureSubagentSettings(id || state.activeId, { force: true });
          break;
        case 'context-compact':
          if (actionEl && actionEl.getAttribute('data-compact-quick') === '1' && armCompactQuick()) break;
          compactContext();
          break;
        case 'subagent-cancel':
          cancelSubagentFlow(id);
          break;
        case 'subagent-open-chat':
          closePanel();
          if (id) setActiveSession(id, { transient: true });
          break;
        case 'subagent-back':
          closePanel();
          if (id) setActiveSession(id);
          break;
        case 'team-mode-toggle':
          toggleTeamMode();
          break;
        case 'attach-files':
          if (nodes.fileInput) nodes.fileInput.click();
          break;
        case 'toggle-thinking':
          toggleThinkingMode();
          break;
        case 'file-remove':
          removePendingFile(fileId);
          break;
        case 'settings-retry':
          refreshSettings();
          break;
        case 'model-pick':
          pickModel(modelId);
          break;
        default:
          break;
      }
    }

    /* ----------------------------- 启动/关闭 ----------------------------- */

    async function startBoot() {
      if (destroyed || bootInFlight) return;
      bootInFlight = true;
      state.bootInFlight = true;
      state.booting = true;
      state.sessionsError = null;
      var renderAfter = false;
      try {
        if (state.open) { updateHeader(); renderMessages(); }
        refreshSettings();
        await loadSessions();
        if (destroyed) return;
        if (!state.sessionsLoaded) {
          renderAfter = true;
          return;
        }
        var target = null;
        if (!state.activeId) {
          var storedId = readStoredActive();
          if (storedId) {
            try {
              var stored = await service.getSession(storedId);
              if (destroyed) return;
              if (stored) target = storedId;
            } catch (_e) {}
          }
          if (!target && state.sessions.length) target = state.sessions[0].id;
        }
        // 用户在 boot 期间可能已经自己新建/切换了会话，不要覆盖。
        if (state.activeId) {
          await loadActiveProjection({ scrollBottom: false });
        } else if (target) {
          await setActiveSession(target, { force: true });
        } else {
          writeStoredActive(null);
          renderAfter = true;
        }
      } finally {
        state.booting = false;
        state.bootInFlight = false;
        bootInFlight = false;
        booted = true;
        if (!destroyed && state.open && renderAfter) renderAllUI();
      }
    }

    function open() {
      if (destroyed) return;
      var wasOpen = state.open;
      state.open = true;
      try {
        var apiOpen = runtime.host && runtime.host.api;
        if (apiOpen && typeof apiOpen.close === 'function') apiOpen.close();
      } catch (_eOpen) {}
      setDevtoolLauncher(false);
      if (nodes.app) nodes.app.hidden = false;
      if (nodes.fab) nodes.fab.hidden = true;
      if (!booted && !bootInFlight) {
        // 初次打开：先渲染加载态，再异步装配数据。
        if (!wasOpen) renderAllUI();
        startBoot();
        return;
      }
      if (state.activeId) {
        syncQueue(state.activeId);
        ensureRunEntryForSession(state.activeId);
        refreshInboxForActive();
        refreshBackgroundJobs({ fromRender: true });
      }
      renderAllUI();
      if (!bootInFlight) {
        loadSessions();
        if (state.activeId) loadActiveProjection({ scrollBottom: false });
        refreshSettings();
      }
    }

    function close() {
      if (destroyed) return;
      state.open = false;
      setDevtoolLauncher(true);
      state.panel = null;
      state.infoExpanded = false;
      thinkingMenuOpen = false;
      teamBarExpanded = false;
      if (nodes.layer) {
        nodes.backdrop.hidden = true;
        nodes.sessionsSheet.hidden = true;
        nodes.tasksSheet.hidden = true;
        nodes.controlsSheet.hidden = true;
        nodes.usageSheet.hidden = true;
        nodes.workspaceSheet.hidden = true;
        nodes.settingsSheet.hidden = true;
      }
      if (nodes.app) nodes.app.hidden = true;
      if (nodes.fab) nodes.fab.hidden = false;
    }

    function destroy() {
      if (destroyed) return;
      destroyed = true;
      setDevtoolLauncher(true);
      for (var i = 0; i < unsubs.length; i++) {
        try { unsubs[i](); } catch (_e) {}
      }
      unsubs = [];
      try { doc.removeEventListener('keydown', onDocKeydown, true); } catch (_e2) {}
      try { doc.removeEventListener('pointerdown', onDocPointerDown, true); } catch (_e2p) {}
      timers.forEach(function (id) { try { clearTimeout(id); } catch (_e3) {} });
      timers.clear();
      if (elapsedInterval) {
        try { clearInterval(elapsedInterval); } catch (_e4) {}
        elapsedInterval = 0;
      }
      try {
        if (nodes.host && nodes.host.parentNode) nodes.host.parentNode.removeChild(nodes.host);
      } catch (_e5) {}
      nodes = {};
      state.open = false;
      state.panel = null;
    }

    /* ------------------------------- 装配 ------------------------------- */

    buildShell();
    bindEvents();
    // 初始把当前已有状态（逻辑状态）渲染为加载态；open() 会启动数据加载。
    open();

    return {
      open: open,
      close: close,
      isOpen: function () { return state.open && !destroyed; },
      destroy: destroy
    };
  }

  AG.mountAgentUI = mountAgentUI;
})(globalThis.__DEVTOOL_AGENT__ = globalThis.__DEVTOOL_AGENT__ || {});
