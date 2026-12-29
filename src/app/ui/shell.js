(function (DT) {
  'use strict';

  var S = {
    host: null,
    shadow: null,
    root: null,
    panel: null,
    tabs: null,
    body: null,
    fab: null,
    toastStack: null,
    panels: {},
    order: [],
    active: null,
    rendered: {},
    open: false,
    modalQueue: [],
    modalBusy: false,
    modalCurrent: null,
    theme: 'dark',
    buildId: '',
    listeners: []
  };

  DT.appState = DT.appState || { activeWorkspaceId: 'default' };
  DT.services = DT.services || {};

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  }

  function readTheme() {
    try {
      var t = localStorage.getItem('devtool.v2.theme');
      return t === 'light' ? 'light' : 'dark';
    } catch (e) { return 'dark'; }
  }

  function getCss() {
    var payload = window.__DEVTOOL_V2_PAYLOAD__;
    if (payload && payload.manifest && Array.isArray(payload.manifest.css)) {
      var css = payload.manifest.css.map(function (p) { return payload.source[p] || ''; }).join('\n');
      if (css) return css.replace(/#devtool-v2-root/g, ':host');
    }
    return '';
  }

  function updateBuildLabel() {
    var b = S.root && S.root.querySelector('.dt-build');
    if (!b) return;
    var payload = window.__DEVTOOL_V2_PAYLOAD__;
    S.buildId = (payload && payload.buildId) || (DT.app && DT.app.buildId) || '';
    b.textContent = S.buildId || 'build: dev';
    b.title = '构建标识与源码哈希前缀：' + (S.buildId || 'dev');
    var verEl = document.getElementById('dtl-ver');
    if (verEl && !S.buildId) { /* noop */ }
  }

  function rebuildTabs() {
    if (!S.tabs || !S.body) return;
    S.tabs.innerHTML = '';
    S.order = Object.keys(S.panels).sort(function (a, b) {
      var pa = S.panels[a], pb = S.panels[b];
      return (pa.order || 100) - (pb.order || 100);
    });
    S.order.forEach(function (id) {
      var def = S.panels[id];
      var tab = el('button', 'dt-tab', def.title || id);
      tab.type = 'button';
      tab.setAttribute('role', 'tab');
      tab.dataset.panel = id;
      tab.addEventListener('click', function () { showPanel(id); });
      S.tabs.appendChild(tab);
    });
    if (S.active && S.panels[S.active]) updateTabState();
  }

  function updateTabState() {
    if (!S.tabs) return;
    Array.prototype.forEach.call(S.tabs.children, function (t) {
      var on = t.dataset.panel === S.active;
      t.classList.toggle('active', on);
      t.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    Array.prototype.forEach.call(S.body.querySelectorAll('.dt-pane'), function (p) {
      p.classList.toggle('active', p.dataset.panel === S.active);
    });
  }

  function ensureOpen() {
    if (!S.panel || !S.root) return;
    S.open = true;
    S.root.classList.add('panel-open');
    S.panel.classList.add('open');
    S.panel.setAttribute('aria-hidden', 'false');
  }

  function close() {
    if (!S.panel || !S.root) return;
    S.open = false;
    S.root.classList.remove('panel-open');
    S.panel.classList.remove('open');
    S.panel.setAttribute('aria-hidden', 'true');
  }

  function getPane(id) {
    if (!S.body) return null;
    var pane = S.body.querySelector('.dt-pane[data-panel="' + id + '"]');
    if (pane) return pane;
    pane = el('div', 'dt-pane');
    pane.dataset.panel = id;
    pane.setAttribute('role', 'tabpanel');
    S.body.appendChild(pane);
    return pane;
  }

  function renderPane(id) {
    var def = S.panels[id];
    if (!def) return;
    var pane = getPane(id);
    if (!S.rendered[id]) {
      S.rendered[id] = true;
      try {
        var r = def.render(pane, { app: DT.app, services: DT.services, ui: DT.UI });
        if (r && typeof r.catch === 'function') {
          r.catch(function (e) { console.error('[devtool] render ' + id, e); toast('面板加载失败：' + (e && e.message ? e.message : e), 'error'); });
        }
      } catch (e) {
        console.error('[devtool] render ' + id, e);
        pane.innerHTML = '';
        pane.appendChild(el('div', 'dt-empty', '面板加载失败：' + (e && e.message ? e.message : e)));
      }
    }
  }

  function showPanel(id) {
    var def = S.panels[id];
    if (!def) { toast('面板不存在：' + id, 'warn'); return; }
    ensureOpen();
    if (S.active && S.active !== id && S.rendered[S.active]) {
      var prev = S.panels[S.active];
      if (prev && typeof prev.onHide === 'function') {
        try { prev.onHide(getPane(S.active), { app: DT.app, services: DT.services, ui: DT.UI }); } catch (e) {}
      }
    }
    S.active = id;
    renderPane(id);
    updateTabState();
    if (typeof def.onShow === 'function') {
      try { def.onShow(getPane(id), { app: DT.app, services: DT.services, ui: DT.UI }); } catch (e) { console.error('[devtool] onShow ' + id, e); }
    }
  }

  function toggle(force) {
    var want = force === undefined ? !S.open : !!force;
    if (want) {
      if (!S.open) {
        ensureOpen();
        if (!S.active || !S.panels[S.active]) {
          if (S.order.length) showPanel(S.order[0]);
        } else {
          renderPane(S.active);
          var def = S.panels[S.active];
          if (def && typeof def.onShow === 'function') {
            try { def.onShow(getPane(S.active), { app: DT.app, services: DT.services, ui: DT.UI }); } catch (e) {}
          }
          updateTabState();
        }
      }
    } else {
      close();
    }
  }

  function toast(text, kind) {
    if (!S.root || !S.toastStack) return;
    var k = kind || 'info';
    var node = el('div', 'dt-toast' + (k === 'info' ? '' : ' ' + k), text);
    S.toastStack.appendChild(node);
    while (S.toastStack.children.length > 4) S.toastStack.removeChild(S.toastStack.firstChild);
    setTimeout(function () {
      try { if (node.parentNode) node.parentNode.removeChild(node); } catch (e) {}
    }, k === 'error' ? 5200 : 3200);
  }

  var askSeq = 0;

  function askResult(reason) {
    return { answered: false, reason: reason || 'cancelled' };
  }

  function detachAskAbort(item) {
    if (!item || !item._onAbort) return;
    var sig = item.opts && item.opts.signal;
    if (sig && typeof sig.removeEventListener === 'function') {
      try { sig.removeEventListener('abort', item._onAbort); } catch (e) {}
    }
    item._onAbort = null;
  }

  function modal(opts) {
    return new Promise(function (resolve) {
      // 根未挂载（尚未 mount 或已 destroy）：没有可弹的 UI，直接按取消处理（fail-closed，避免调用方永久挂起）
      if (!S.root) { resolve(false); return; }
      var base = opts || {};
      var sig = base.signal;
      if (sig && sig.aborted === true) { resolve(false); return; }
      var item = { kind: 'confirm', opts: base, resolve: resolve, aborted: false, active: false };
      if (sig && typeof sig.addEventListener === 'function') {
        item._onAbort = function () {
          item.aborted = true;
          // 还在排队时直接按取消结束；正在显示时由确认模态自己的监听器关闭。
          if (!item.active) item.resolve(false);
        };
        sig.addEventListener('abort', item._onAbort, { once: true });
      }
      S.modalQueue.push(item);
      drainModal();
    });
  }

  /*
   * 提问模态：和审批共用 S.modalQueue（一次只弹一个）。
   * 返回 {answered:true, answers:[...]} 或 {answered:false, reason}。
   */
  function ask(opts) {
    return new Promise(function (resolve) {
      var base = opts || {};
      if (!S.root) { resolve(askResult('unavailable')); return; }
      var sig = base.signal;
      if (sig && sig.aborted === true) { resolve(askResult('aborted')); return; }
      var item = { kind: 'ask', opts: base, resolve: resolve, aborted: false, active: false };
      if (sig && typeof sig.addEventListener === 'function') {
        item._onAbort = function () {
          item.aborted = true;
          // 还在排队时可以直接结束；正在显示时由 askModal 的监听器负责关闭。
          if (!item.active) item.resolve(askResult('aborted'));
        };
        sig.addEventListener('abort', item._onAbort, { once: true });
      }
      S.modalQueue.push(item);
      drainModal();
    });
  }

  function drainModal() {
    if (S.modalBusy || !S.modalQueue.length || !S.root) return;
    S.modalBusy = true;
    var item = S.modalQueue.shift();
    if (item.kind === 'ask') {
      if (item.aborted || (item.opts && item.opts.signal && item.opts.signal.aborted)) {
        detachAskAbort(item);
        S.modalBusy = false;
        item.resolve(askResult('aborted'));
        setTimeout(drainModal, 0);
        return;
      }
      askModal(item);
      return;
    }
    if (item.aborted || (item.opts && item.opts.signal && item.opts.signal.aborted)) {
      detachAskAbort(item);
      S.modalBusy = false;
      item.resolve(false);
      setTimeout(drainModal, 0);
      return;
    }
    var o = item.opts;
    var backdrop = el('div', 'dt-modal-backdrop');
    var box = el('div', 'dt-modal');
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    var head = el('div', 'dt-modal-head');
    var title = el('div', 'dt-modal-title', o.title || '确认');
    var xbtn = el('button', 'dt-btn icon', '×');
    xbtn.type = 'button';
    xbtn.setAttribute('aria-label', '关闭');
    head.appendChild(title);
    head.appendChild(xbtn);
    var body = el('div', 'dt-modal-body');
    if (o.message) {
      var p = el('div', '', String(o.message));
      p.style.whiteSpace = 'pre-wrap';
      p.style.wordBreak = 'break-word';
      body.appendChild(p);
    }
    if (o.html) {
      var h = el('div', '');
      h.innerHTML = o.html;
      body.appendChild(h);
    }
    if (o.code) {
      var pre = el('pre', '', String(o.code));
      body.appendChild(pre);
    }
    var actions = el('div', 'dt-modal-actions');
    var cancel = el('button', 'dt-btn', o.cancelText || '取消');
    cancel.type = 'button';
    var ok = el('button', 'dt-btn ' + (o.danger ? 'danger' : 'primary'), o.confirmText || '确认');
    ok.type = 'button';
    actions.appendChild(cancel);
    actions.appendChild(ok);
    box.appendChild(head);
    box.appendChild(body);
    box.appendChild(actions);
    backdrop.appendChild(box);
    S.root.appendChild(backdrop);
    var lastFocus = document.activeElement;
    var timer = null;
    item.active = true;
    S.modalCurrent = { backdrop: backdrop, cancel: cancel, ok: ok, finish: finish, opts: o, cancelValue: false, destroyValue: false };

    function finish(value) {
      if (!S.modalCurrent || S.modalCurrent.backdrop !== backdrop) return;
      if (timer != null) { try { clearTimeout(timer); } catch (eT) {} timer = null; }
      if (o.signal && typeof o.signal.removeEventListener === 'function') {
        try { o.signal.removeEventListener('abort', onAbort); } catch (eS) {}
      }
      item.active = false;
      detachAskAbort(item);
      S.modalCurrent = null;
      try { if (backdrop.parentNode) backdrop.parentNode.removeChild(backdrop); } catch (e) {}
      try { if (lastFocus && lastFocus.focus) lastFocus.focus(); } catch (e) {}
      S.modalBusy = false;
      item.resolve(!!value);
      setTimeout(drainModal, 0);
    }
    function onAbort() { finish(false); }
    xbtn.addEventListener('click', function () { finish(false); });
    cancel.addEventListener('click', function () { finish(false); });
    ok.addEventListener('click', function () { finish(true); });
    backdrop.addEventListener('click', function (e) { if (e.target === backdrop) finish(false); });
    // 可选超时（如审批弹窗）：从真正展示开始计时；到点按“取消”处理（resolve(false)）并继续队列；
    // 超时后弹窗已卸载，遗留点击因 S.modalCurrent 不匹配而无效。不传/<=0 时行为与原来完全一致。
    var timeoutMs = Number(o.timeoutMs);
    if (isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(function () { finish(false); }, timeoutMs);
    }
    if (o.signal && typeof o.signal.addEventListener === 'function') {
      if (o.signal.aborted === true) { finish(false); return; }
      o.signal.addEventListener('abort', onAbort, { once: true });
    }
    setTimeout(function () { try { ok.focus(); } catch (e) {} }, 30);
  }

  function askModal(item) {
    var o = item.opts || {};
    var questions = Array.isArray(o.questions) ? o.questions : [];
    var signal = o.signal;
    var active = true;
    var timer = null;
    var seq = ++askSeq;
    var backdrop = el('div', 'dt-modal-backdrop dt-ask-backdrop');
    var box = el('div', 'dt-modal dt-ask-modal');
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    var head = el('div', 'dt-modal-head');
    var title = el('div', 'dt-modal-title', o.title || 'AI 想确认一些事情');
    var xbtn = el('button', 'dt-btn icon', '×');
    xbtn.type = 'button';
    xbtn.setAttribute('aria-label', '关闭');
    head.appendChild(title);
    head.appendChild(xbtn);
    var body = el('div', 'dt-modal-body dt-ask-body');
    if (o.sourceLabel) body.appendChild(el('div', 'dt-ask-source', o.sourceLabel));
    body.appendChild(el('div', 'dt-ask-hint', 'AI 正在等你回答；提交后才继续。跳过或关闭不会把内容返回给 AI。'));
    var groups = [];
    for (var qi = 0; qi < questions.length; qi++) {
      var q = questions[qi];
      var qWrap = el('div', 'dt-ask-q');
      var qHead = el('div', 'dt-ask-qhead');
      if (q.header) qHead.appendChild(el('span', 'dt-ask-header', q.header));
      qHead.appendChild(el('div', 'dt-ask-question', q.question));
      qWrap.appendChild(qHead);
      var inputs = [];
      var group = { q: q, wrap: qWrap, inputs: inputs, custom: null, err: null };
      if (q.options && q.options.length) {
        var optsWrap = el('div', 'dt-ask-options');
        for (var oi = 0; oi < q.options.length; oi++) {
          var opt = q.options[oi];
          var row = el('label', 'dt-ask-option');
          var inp = document.createElement('input');
          inp.type = q.multiSelect ? 'checkbox' : 'radio';
          inp.name = 'dt-ask-' + seq + '-' + qi;
          inp.value = opt.label;
          row.appendChild(inp);
          var text = el('span', 'dt-ask-option-text');
          text.appendChild(el('span', 'dt-ask-option-label', opt.label));
          if (opt.description) text.appendChild(el('span', 'dt-ask-option-desc', opt.description));
          row.appendChild(text);
          optsWrap.appendChild(row);
          inputs.push(inp);
          inp.addEventListener('change', (function (g) {
            return function () { if (g.err) g.err.textContent = ''; };
          })(group));
        }
        qWrap.appendChild(optsWrap);
      }
      if (q.allowCustom) {
        var custom = el('textarea', 'dt-ask-custom');
        custom.rows = q.options && q.options.length ? 2 : 3;
        custom.maxLength = 4000;
        custom.placeholder = q.options && q.options.length ? '其他回答（可选）' : '输入你的回答';
        custom.setAttribute('aria-label', q.question);
        qWrap.appendChild(custom);
        group.custom = custom;
        custom.addEventListener('input', (function (g) {
          return function () { if (g.err) g.err.textContent = ''; };
        })(group));
      }
      var err = el('div', 'dt-ask-error');
      qWrap.appendChild(err);
      group.err = err;
      body.appendChild(qWrap);
      groups.push(group);
    }
    var actions = el('div', 'dt-modal-actions');
    var skipBtn = el('button', 'dt-btn ghost', o.skipText || '跳过');
    skipBtn.type = 'button';
    var okBtn = el('button', 'dt-btn primary', o.confirmText || '提交回答');
    okBtn.type = 'button';
    actions.appendChild(skipBtn);
    actions.appendChild(okBtn);
    box.appendChild(head);
    box.appendChild(body);
    box.appendChild(actions);
    backdrop.appendChild(box);
    S.root.appendChild(backdrop);
    var lastFocus = document.activeElement;

    function removeBackdrop() {
      try { if (backdrop.parentNode) backdrop.parentNode.removeChild(backdrop); } catch (e) {}
    }

    function finish(value) {
      if (!active) return;
      active = false;
      if (timer != null) { try { clearTimeout(timer); } catch (eT) {} timer = null; }
      if (signal && typeof signal.removeEventListener === 'function') {
        try { signal.removeEventListener('abort', onAbort); } catch (eS) {}
      }
      if (S.modalCurrent && S.modalCurrent.backdrop === backdrop) S.modalCurrent = null;
      removeBackdrop();
      try { if (lastFocus && lastFocus.focus) lastFocus.focus(); } catch (eF) {}
      detachAskAbort(item);
      S.modalBusy = false;
      item.resolve(value);
      setTimeout(drainModal, 0);
    }

    function onAbort() { finish(askResult('aborted')); }

    function validateAndCollect() {
      var answers = [];
      var bad = null;
      for (var i = 0; i < groups.length; i++) {
        var g = groups[i];
        var selected = [];
        for (var j = 0; j < g.inputs.length; j++) {
          if (g.inputs[j].checked) selected.push(g.inputs[j].value);
        }
        var customText = g.custom ? String(g.custom.value || '').trim() : '';
        var msg = '';
        if (!selected.length && !customText) msg = g.q.options && g.q.options.length ? '请选择一个选项或填写其他回答' : '请填写回答';
        else if (selected.length > 1 && !g.q.multiSelect) msg = '这个问题只能选择一个选项';
        else if (customText.length > 4000) msg = '回答过长';
        if (msg) {
          g.err.textContent = msg;
          if (!bad) bad = g;
        } else {
          g.err.textContent = '';
        }
        if (!msg) {
          answers.push({
            id: g.q.id,
            question: g.q.question,
            selected: selected,
            custom: customText
          });
        }
      }
      if (bad) {
        try {
          if (bad.custom) bad.custom.focus();
          else if (bad.inputs.length) bad.inputs[0].focus();
        } catch (e) {}
        return null;
      }
      return { answered: true, answers: answers };
    }

    function submit() {
      var result = validateAndCollect();
      if (result) finish(result);
    }

    S.modalCurrent = {
      backdrop: backdrop,
      finish: finish,
      opts: o,
      kind: 'ask',
      cancelValue: askResult('cancelled'),
      destroyValue: askResult('destroyed')
    };
    xbtn.addEventListener('click', function () { finish(askResult('cancelled')); });
    skipBtn.addEventListener('click', function () { finish(askResult('skipped')); });
    okBtn.addEventListener('click', submit);
    if (signal) {
      if (signal.aborted === true) { finish(askResult('aborted')); return; }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    var timeoutMs = Number(o.timeoutMs);
    if (isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(function () { finish(askResult('timeout')); }, timeoutMs);
    }
    setTimeout(function () {
      try {
        var first = body.querySelector('input,textarea');
        if (first) first.focus();
        else okBtn.focus();
      } catch (e) {}
    }, 30);
  }

  function onKeydown(e) {
    if (S.modalCurrent) {
      if (e.key === 'Escape') {
        e.preventDefault();
        S.modalCurrent.finish(S.modalCurrent.cancelValue !== undefined ? S.modalCurrent.cancelValue : false);
      }
      return;
    }
    if (e.altKey && e.shiftKey && (e.key === 'P' || e.key === 'p')) {
      e.preventDefault();
      showPanel('pack');
      return;
    }
    if (e.key === 'Escape' && S.open) {
      e.preventDefault();
      close();
    }
  }

  function mount() {
    if (S.host) return;
    var payload = window.__DEVTOOL_V2_PAYLOAD__ || {};
    S.theme = readTheme();
    S.buildId = payload.buildId || '';
    var host = document.createElement('div');
    host.id = 'devtool-v2-root';
    host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483000;';
    (document.body || document.documentElement).appendChild(host);
    var shadow;
    try {
      shadow = host.attachShadow({ mode: 'open' });
    } catch (e) {
      shadow = host;
    }
    S.host = host;
    S.shadow = shadow;
    var css = getCss();
    if (css) {
      var style = document.createElement('style');
      style.textContent = css;
      shadow.appendChild(style);
    }
    var root = el('div', 'dt-root');
    root.dataset.theme = S.theme;
    root.style.pointerEvents = 'none';
    root.style.position = 'fixed';
    root.style.inset = '0';
    S.root = root;
    shadow.appendChild(root);

    var fab = el('button', 'dt-fab', '</>');
    fab.type = 'button';
    fab.title = '开发工具（点击打开/关闭；长按进入封测）';
    fab.setAttribute('aria-label', '打开开发工具');
    S.fab = fab;
    root.appendChild(fab);

    var panel = el('div', 'dt-panel');
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', '开发工具');
    panel.setAttribute('aria-hidden', 'true');
    S.panel = panel;
    root.appendChild(panel);

    var header = el('div', 'dt-header');
    var brand = el('div', 'dt-brand');
    var mark = el('span', 'dt-brand-mark', '</>');
    var name = el('span', 'dt-brand-name', '开发工具');
    var build = el('span', 'dt-build', S.buildId || 'devtool');
    brand.appendChild(mark);
    brand.appendChild(name);
    brand.appendChild(build);
    var actions = el('div', 'dt-header-actions');
    var packBtn = el('button', 'dt-btn ghost sm', '封测');
    packBtn.type = 'button';
    packBtn.title = '打开封测/打包（Alt+Shift+P）';
    packBtn.addEventListener('click', function () { showPanel('pack'); });
    var closeBtn = el('button', 'dt-btn icon', '×');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', '关闭开发工具');
    closeBtn.title = '关闭悬浮窗（数据保留）';
    closeBtn.addEventListener('click', close);
    actions.appendChild(packBtn);
    actions.appendChild(closeBtn);
    header.appendChild(brand);
    header.appendChild(actions);
    panel.appendChild(header);
    S.header = header;

    var tabs = el('div', 'dt-tabs');
    tabs.setAttribute('role', 'tablist');
    S.tabs = tabs;
    panel.appendChild(tabs);

    var body = el('div', 'dt-body');
    S.body = body;
    panel.appendChild(body);

    var toastStack = el('div', 'dt-toast-stack');
    S.toastStack = toastStack;
    root.appendChild(toastStack);

    var pressTimer = null;
    var longFired = false;
    var clearPress = function () { if (pressTimer) { clearTimeout(pressTimer); pressTimer = null; } };
    fab.addEventListener('pointerdown', function () {
      longFired = false;
      clearPress();
      pressTimer = setTimeout(function () {
        longFired = true;
        pressTimer = null;
        showPanel('pack');
      }, 560);
    });
    ['pointerup', 'pointercancel', 'pointerleave'].forEach(function (ev) {
      fab.addEventListener(ev, clearPress);
    });
    fab.addEventListener('click', function (e) {
      e.preventDefault();
      if (longFired) { longFired = false; return; }
      toggle();
    });
    fab.addEventListener('contextmenu', function (e) { e.preventDefault(); });

    document.addEventListener('keydown', onKeydown, true);
    rebuildTabs();
    updateBuildLabel();
    if (S.order.length === 0) {
      // keep empty; app will register before/after mount
    }
  }

  function refresh(id) {
    if (!S.root) return;
    if (id === undefined) id = S.active;
    if (!id || !S.panels[id]) return;
    if (id === S.active) {
      var pane = getPane(id);
      if (!S.rendered[id]) renderPane(id);
      var def = S.panels[id];
      if (def && typeof def.onShow === 'function') {
        try { def.onShow(pane, { app: DT.app, services: DT.services, ui: DT.UI }); } catch (e) {}
      }
    }
  }

  function setTheme(theme) {
    S.theme = theme === 'light' ? 'light' : 'dark';
    if (S.root) S.root.dataset.theme = S.theme;
    try { localStorage.setItem('devtool.v2.theme', S.theme); } catch (e) {}
  }

  function setFabVisible(visible) {
    if (!S.fab) return false;
    S.fab.style.display = visible === false ? 'none' : '';
    return true;
  }

  function getActiveWorkspace() {
    return (DT.appState && DT.appState.activeWorkspaceId) || 'default';
  }

  function setActiveWorkspace(id) {
    if (!id) return;
    DT.appState.activeWorkspaceId = id;
    if (S.active) refresh(S.active);
    if (DT.events && typeof DT.events.emit === 'function') {
      try { DT.events.emit('workspace:active', id); } catch (e) {}
    }
  }

  function destroy() {
    try { document.removeEventListener('keydown', onKeydown, true); } catch (e) {}
    try {
      if (S.modalCurrent && typeof S.modalCurrent.finish === 'function') {
        S.modalCurrent.finish(S.modalCurrent.destroyValue !== undefined ? S.modalCurrent.destroyValue : false);
      }
    } catch (e2) {}
    while (S.modalQueue && S.modalQueue.length) {
      var it = S.modalQueue.shift();
      try {
        detachAskAbort(it);
        it.resolve(it.kind === 'ask' ? askResult('destroyed') : false);
      } catch (e3) {}
    }
    S.modalBusy = false;
    S.modalCurrent = null;
    try {
      if (S.host && S.host.parentNode) S.host.parentNode.removeChild(S.host);
    } catch (e4) {}
    try { if (S.toastStack) S.toastStack.textContent = ''; } catch (e5) {}
    S.root = null;
    S.shadow = null;
    S.host = null;
    S.panel = null;
    S.tabs = null;
    S.body = null;
    S.fab = null;
    S.toastStack = null;
    S.rendered = {};
    S.open = false;
    S.active = null;
    S.order = [];
    S.panels = {};
    return true;
  }

  DT.UI = {
    el: el,
    esc: esc,
    icon: function (name) { return String(name || ''); },
    registerPanel: function (def) {
      if (!def || !def.id) return;
      S.panels[def.id] = def;
      if (S.root) rebuildTabs();
    },
    openPanel: function (id) { showPanel(id); },
    showPanel: showPanel,
    open: function (id) { if (id) showPanel(id); else toggle(true); },
    close: close,
    toggle: toggle,
    refresh: refresh,
    isOpen: function () { return !!S.open; },
    mount: mount,
    destroy: destroy,
    toast: toast,
    modal: modal,
    ask: ask,
    setFabVisible: setFabVisible,
    setTheme: setTheme,
    getTheme: function () { return S.theme; },
    setBusy: function (on) {
      if (S.root) S.root.style.cursor = on ? 'progress' : '';
    },
    getActiveWorkspace: getActiveWorkspace,
    setActiveWorkspace: setActiveWorkspace,
    getPanels: function () { return S.order.slice(); },
    getActivePanel: function () { return S.active; }
  };
})(DT);
