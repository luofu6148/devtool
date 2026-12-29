(function (DT) {
  'use strict';

  if (!DT || typeof DT !== 'object') throw new Error('devtool ui/agent-loader.js requires DT');

  /* Agent JSON 包 loader：安装只校验+落库，点击启动才注入；权限门仍走 devtool。 */

  var META_KEY = 'agent.package';
  var PREV_KEY = 'agent.package.previous';
  var MAX_PACKAGE_BYTES = 4 * 1024 * 1024;
  var P = {
    root: null,
    container: null,
    pkg: null,
    prev: null,
    pending: null,
    busy: false,
    status: '',
    statusKind: 'info',
    loaded: false
  };

  function h(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  }

  function hex(buf) {
    var bytes = new Uint8Array(buf);
    var out = '';
    for (var i = 0; i < bytes.length; i++) out += ('0' + bytes[i].toString(16)).slice(-2);
    return out;
  }

  async function sha256Hex(text) {
    if (typeof crypto === 'undefined' || !crypto.subtle || typeof crypto.subtle.digest !== 'function') {
      throw new Error('当前页面没有 WebCrypto（crypto.subtle），无法校验 Agent 包哈希；请用 HTTPS 或 localhost 打开');
    }
    var data = new TextEncoder().encode(String(text));
    var digest = await crypto.subtle.digest('SHA-256', data);
    return hex(digest);
  }

  function versionAtLeast(current, min) {
    if (!min) return true;
    var req = String(min).trim();
    if (req.charAt(0) !== '>') return true;
    req = req.replace(/^>=?\s*/, '');
    var a = String(current || '').replace(/^v/, '').split('-')[0].split('.').map(function (x) { return parseInt(x, 10) || 0; });
    var b = req.replace(/^v/, '').split('-')[0].split('.').map(function (x) { return parseInt(x, 10) || 0; });
    for (var i = 0; i < 3; i++) {
      if ((a[i] || 0) > (b[i] || 0)) return true;
      if ((a[i] || 0) < (b[i] || 0)) return false;
    }
    return true;
  }

  function validatePackage(pkg) {
    if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) throw new Error('不是 JSON 对象');
    if (pkg.schema !== 'devtool-agent/1') throw new Error('schema 必须是 devtool-agent/1');
    if (typeof pkg.name !== 'string' || !pkg.name) throw new Error('缺少 name');
    if (typeof pkg.version !== 'string' || !pkg.version) throw new Error('缺少 version');
    if (typeof pkg.sourceHash !== 'string' || !/^[a-f0-9]{64}$/.test(pkg.sourceHash)) throw new Error('sourceHash 必须是 64 位小写 hex');
    if (typeof pkg.buildId !== 'string' || !pkg.buildId) throw new Error('缺少 buildId');
    if (!Array.isArray(pkg.modules) || pkg.modules.length === 0) throw new Error('modules 必须是非空数组');
    var current = (window.__DEVTOOL_V2__ && window.__DEVTOOL_V2__.version) || '';
    var requires = (pkg.requires && typeof pkg.requires === 'object') ? pkg.requires : {};
    if (requires.devtool && current && !versionAtLeast(current, requires.devtool)) {
      throw new Error('需要 devtool ' + requires.devtool + '，当前为 ' + current);
    }
    return { current: current, requires: requires };
  }

  async function verifyPackage(pkg) {
    var info = validatePackage(pkg);
    var seen = Object.create(null);
    var total = 0;
    for (var i = 0; i < pkg.modules.length; i++) {
      var m = pkg.modules[i];
      if (!m || typeof m !== 'object') throw new Error('modules[' + i + '] 必须是对象');
      if (typeof m.path !== 'string' || !/\.js$/i.test(m.path)) throw new Error('modules[' + i + '].path 必须是 .js 文件');
      if (m.path.charAt(0) === '/' || m.path.indexOf('..') >= 0 || m.path.indexOf('\\') >= 0) throw new Error('modules[' + i + '].path 非法: ' + m.path);
      if (seen[m.path]) throw new Error('module 路径重复: ' + m.path);
      seen[m.path] = true;
      if (typeof m.code !== 'string') throw new Error('modules[' + i + '].code 必须是字符串');
      if (typeof m.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(m.sha256)) throw new Error('modules[' + i + '].sha256 非法');
      total += m.code.length;
      if (total > MAX_PACKAGE_BYTES) throw new Error('Agent 包代码总量超过 ' + Math.round(MAX_PACKAGE_BYTES / 1024) + 'KB');
    }
    for (var j = 0; j < pkg.modules.length; j++) {
      var mm = pkg.modules[j];
      var got = await sha256Hex(mm.code);
      if (got !== mm.sha256) throw new Error('模块哈希不匹配: ' + mm.path);
    }
    var input = pkg.modules.map(function (x) { return x.path + '\u0000' + x.code + '\u0000'; }).join('');
    var overall = await sha256Hex(input);
    if (overall !== pkg.sourceHash) throw new Error('sourceHash 不匹配');
    var expectedBuild = pkg.name + '@' + pkg.version + '+' + overall.slice(0, 12);
    if (pkg.buildId !== expectedBuild) throw new Error('buildId 与 sourceHash 不匹配');
    return {
      currentVersion: info.current,
      requires: info.requires,
      buildId: pkg.buildId,
      sourceHash: pkg.sourceHash,
      moduleCount: pkg.modules.length
    };
  }

  async function metaGet(key) {
    if (!DT.services || !DT.services.db) return null;
    var rec = await DT.services.db.get('meta', key);
    if (!rec) return null;
    return (rec && typeof rec === 'object' && Object.prototype.hasOwnProperty.call(rec, 'value')) ? rec.value : rec;
  }
  async function metaPut(key, value) {
    if (!DT.services || !DT.services.db) throw new Error('devtool DB 服务不可用');
    await DT.services.db.put('meta', key, { key: key, value: value, updatedAt: new Date().toISOString() });
  }
  async function metaDel(key) {
    if (!DT.services || !DT.services.db) return;
    try { await DT.services.db.del('meta', key); } catch (_e) {}
  }

  function setStatus(text, kind) {
    P.status = String(text || '');
    P.statusKind = kind || 'info';
    if (P.root) {
      var el = P.root.querySelector('.dt-agent-loader-status');
      if (el) {
        el.textContent = P.status;
        el.className = 'dt-agent-loader-status' + (P.statusKind === 'error' ? ' is-err' : (P.statusKind === 'ok' ? ' is-ok' : ''));
      }
    }
  }

  function runtimeAgent() {
    var ag = (typeof window !== 'undefined') ? window.__DEVTOOL_AGENT__ : null;
    return ag || null;
  }

  function activeRuntime() {
    var ag = runtimeAgent();
    try { return (ag && typeof ag.getRuntime === 'function') ? ag.getRuntime() : (ag && ag._runtime ? ag._runtime : null); } catch (_e) { return null; }
  }

  async function loadInstalled() {
    try {
      P.pkg = await metaGet(META_KEY);
      P.prev = await metaGet(PREV_KEY);
    } catch (e) {
      P.pkg = null;
      P.prev = null;
      setStatus('读取已安装包失败: ' + (e && e.message ? e.message : e), 'error');
    }
  }

  function asyncRefresh() {
    loadInstalled().then(function () {
      P.loaded = true;
      renderPanel(P.container);
    });
  }

  async function onFileChosen(ev) {
    var file = ev && ev.target && ev.target.files ? ev.target.files[0] : null;
    if (!file) return;
    setStatus('读取文件…', 'info');
    try {
      if (file.size > MAX_PACKAGE_BYTES * 3) throw new Error('文件过大');
      var text = (typeof file.text === 'function') ? await file.text() : await new Promise(function (resolve, reject) {
        var fr = new FileReader();
        fr.onload = function () { resolve(String(fr.result || '')); };
        fr.onerror = function () { reject(fr.error || new Error('读取失败')); };
        fr.readAsText(file);
      });
      var pkg;
      try { pkg = JSON.parse(text); } catch (e) { throw new Error('不是合法 JSON: ' + (e && e.message ? e.message : e)); }
      var info = await verifyPackage(pkg);
      P.pending = pkg;
      setStatus('已验证，待安装: ' + pkg.name + ' ' + pkg.version + ' / ' + info.buildId + '（' + info.moduleCount + ' 个模块）', 'ok');
    } catch (e) {
      P.pending = null;
      setStatus('校验失败: ' + (e && e.message ? e.message : e), 'error');
    }
    renderPanel(P.container);
  }

  async function installPending() {
    if (P.busy) return;
    if (!P.pending) { setStatus('请先选择一个 Agent JSON 包', 'error'); return; }
    P.busy = true;
    try {
      var info = await verifyPackage(P.pending);
      var current = P.pkg || await metaGet(META_KEY);
      var prev = P.prev || await metaGet(PREV_KEY);
      if (current && current.sourceHash && current.sourceHash !== P.pending.sourceHash) {
        prev = current;
        await metaPut(PREV_KEY, prev);
      }
      await metaPut(META_KEY, P.pending);
      P.pkg = P.pending;
      P.prev = prev;
      P.pending = null;
      setStatus('已安装 ' + P.pkg.version + ' / ' + P.pkg.buildId + '；尚未执行。点击“启动 Agent”加载。', 'ok');
    } catch (e) {
      setStatus('安装失败: ' + (e && e.message ? e.message : e), 'error');
    } finally {
      P.busy = false;
      renderPanel(P.container);
    }
  }

  function injectModules(pkg) {
    var mods = pkg.modules || [];
    window.__DEVTOOL_AGENT__ = { packageInfo: { name: pkg.name, version: pkg.version, buildId: pkg.buildId, sourceHash: pkg.sourceHash } };
    for (var i = 0; i < mods.length; i++) {
      var script = document.createElement('script');
      script.setAttribute('data-devtool-agent-module', mods[i].path);
      script.textContent = mods[i].code;
      (document.head || document.documentElement).appendChild(script);
      if (script.parentNode) script.parentNode.removeChild(script);
    }
    var ag = window.__DEVTOOL_AGENT__;
    if (!ag || typeof ag.startAgent !== 'function') throw new Error('Agent 包没有导出 startAgent()');
    return ag;
  }

  function confirmModal(title, message, confirmText, danger) {
    if (!DT.UI || typeof DT.UI.modal !== 'function') return Promise.resolve(false);
    return DT.UI.modal({ title: title, message: message, confirmText: confirmText || '确认', cancelText: '取消', danger: !!danger });
  }

  async function startInstalled() {
    if (P.busy || P.starting) return;
    P.starting = true;
    try { return await doStartInstalled(); } finally { P.starting = false; }
  }

  async function doStartInstalled() {
    if (P.busy) return;
    var pkg = await metaGet(META_KEY);
    if (!pkg) { setStatus('尚未安装 Agent 包', 'error'); renderPanel(P.container); return; }
    try {
      var info = await verifyPackage(pkg);
      var runtime = activeRuntime();
      if (runtime) {
        var loadedInfo = runtimeAgent() && runtimeAgent().packageInfo;
        if (loadedInfo && loadedInfo.buildId === pkg.buildId) {
          try { if (runtime.ui && typeof runtime.ui.open === 'function') runtime.ui.open(); } catch (_e) {}
          setStatus('Agent 已在运行；已打开界面。', 'ok');
          try { DT.UI.close(); } catch (_e2) {}
          return;
        }
        var ok = await confirmModal('重启 Agent', '已运行的 Agent 与安装包版本不同。继续会停止当前 Agent（不会删除会话/设置），然后启动新版本。', '停止并启动', true);
        if (!ok) return;
      }
      var ag0 = runtimeAgent();
      if (ag0 && typeof ag0.stopAgent === 'function') {
        try { await ag0.stopAgent(); } catch (_e3) {}
      }
      P.busy = true;
      setStatus('正在校验并加载 Agent…', 'info');
      var ag = injectModules(pkg);
      var started = await ag.startAgent({ api: window.__DEVTOOL_V2__ });
      P.busy = false;
      setStatus('Agent 已启动：' + pkg.version + ' / ' + info.buildId, 'ok');
      try { DT.UI.close(); } catch (_e4) {}
      // 启动后不重绘面板（面板已关闭）；下次打开重新读取状态。
      if (started && started.ui && typeof started.ui.open === 'function') {
        try { started.ui.open(); } catch (_e5) {}
      }
    } catch (e) {
      P.busy = false;
      setStatus('启动失败: ' + (e && e.message ? e.message : e), 'error');
    }
    renderPanel(P.container);
  }

  async function openAgent() {
    var runtime = activeRuntime();
    if (!runtime) { setStatus('Agent 尚未启动，请先安装并点击“启动 Agent”。', 'error'); renderPanel(P.container); return; }
    try { if (runtime.ui && typeof runtime.ui.open === 'function') runtime.ui.open(); } catch (_e) {}
    setStatus('已打开 Agent 界面。', 'ok');
    try { DT.UI.close(); } catch (_e2) {}
    renderPanel(P.container);
  }

  async function stopAgent() {
    var ag = runtimeAgent();
    if (!ag || typeof ag.stopAgent !== 'function') { setStatus('没有在运行的 Agent。', 'info'); renderPanel(P.container); return; }
    P.busy = true;
    try {
      await ag.stopAgent();
      setStatus('Agent 已停止（包仍已安装，可再次启动）。', 'ok');
    } catch (e) {
      setStatus('停止失败: ' + (e && e.message ? e.message : e), 'error');
    } finally {
      P.busy = false;
      renderPanel(P.container);
    }
  }

  async function uninstall() {
    if (!P.pkg) { setStatus('尚未安装。', 'info'); return; }
    var ok = await confirmModal('卸载 Agent 包', '将移除已安装的 Agent 包，并停止正在运行的 Agent。不会删除会话、设置或 API Key（它们属于 agent 自己的独立存储）。', '卸载', true);
    if (!ok) return;
    var ag = runtimeAgent();
    if (ag && typeof ag.stopAgent === 'function') {
      try { await ag.stopAgent(); } catch (_e) {}
    }
    await metaDel(META_KEY);
    await metaDel(PREV_KEY);
    P.pkg = null;
    P.prev = null;
    P.pending = null;
    try { delete window.__DEVTOOL_AGENT__; } catch (_e2) { window.__DEVTOOL_AGENT__ = null; }
    setStatus('已卸载 Agent 包；agent 会话/设置未删除。', 'ok');
    renderPanel(P.container);
  }

  async function rollback() {
    if (!P.prev) { setStatus('没有上一版可回滚。', 'info'); return; }
    var ok = await confirmModal('回滚 Agent 包', '将已安装包切换到上一版；当前运行中的 Agent 会先停止，之后请点击“启动 Agent”。', '回滚', true);
    if (!ok) return;
    var ag = runtimeAgent();
    if (ag && typeof ag.stopAgent === 'function') { try { await ag.stopAgent(); } catch (_e) {} }
    var current = P.pkg;
    var prev = P.prev;
    await metaPut(META_KEY, prev);
    if (current) await metaPut(PREV_KEY, current); else await metaDel(PREV_KEY);
    P.pkg = prev;
    P.prev = current || null;
    setStatus('已回滚到 ' + (prev.version || '?') + '；点击“启动 Agent”生效。', 'ok');
    renderPanel(P.container);
  }

  function button(label, onclick, opts) {
    var b = h('button', 'dt-btn' + (opts && opts.cls ? ' ' + opts.cls : ''), label);
    b.type = 'button';
    if (opts && opts.danger) b.classList.add('danger');
    if (opts && opts.disabled) b.disabled = true;
    b.addEventListener('click', function (ev) {
      ev.preventDefault();
      try { Promise.resolve(onclick(ev)).catch(function (e) { setStatus('操作失败: ' + (e && e.message ? e.message : e), 'error'); }); } catch (e2) { setStatus('操作失败: ' + (e2 && e2.message ? e2.message : e2), 'error'); }
    });
    return b;
  }

  function renderPanel(container) {
    if (!container) return;
    P.container = container;
    if (!P.root || P.root._dtContainer !== container) {
      var root = h('div', 'dt-agent-loader');
      root._dtContainer = container;
      P.root = root;
      while (container.firstChild) container.removeChild(container.firstChild);
      container.appendChild(root);
      if (!P.loaded) {
        asyncRefresh();
        return;
      }
    }
    var root2 = P.root;
    if (!root2) return;
    while (root2.firstChild) root2.removeChild(root2.firstChild);

    root2.appendChild(h('div', 'dt-agent-loader-title', 'Agent 包（独立 JSON · 显式启动）'));
    var lead = h('div', 'dt-agent-loader-note');
    lead.textContent = '安装只校验并保存 JSON，不执行代码；点击“启动 Agent”才会加载。启动后 Agent 使用 devtool 的工具、审批与审计；生产前请自行确认包来源。';
    root2.appendChild(lead);

    var card = h('div', 'dt-agent-loader-card');
    if (!P.pkg) {
      card.appendChild(h('div', 'dt-agent-loader-strong', '尚未安装 Agent 包'));
      card.appendChild(h('div', 'dt-agent-loader-note', '请选择 build 生成的 dist/devtool-agent.json。'));
    } else {
      card.appendChild(h('div', 'dt-agent-loader-strong', (P.pkg.name || 'agent') + ' ' + (P.pkg.version || '?')));
      card.appendChild(h('div', 'dt-agent-loader-mono', 'buildId: ' + (P.pkg.buildId || '?')));
      card.appendChild(h('div', 'dt-agent-loader-mono', 'sourceHash: ' + (P.pkg.sourceHash || '?')));
      var runtime = activeRuntime();
      card.appendChild(h('div', 'dt-agent-loader-note', runtime ? 'Agent 当前在运行。' : 'Agent 当前未运行。'));
      if (P.prev) card.appendChild(h('div', 'dt-agent-loader-mono', '上一版: ' + (P.prev.version || '?') + ' / ' + (P.prev.buildId || '?')));
    }
    root2.appendChild(card);

    var fileRow = h('div', 'dt-agent-loader-row');
    var fileInput = h('input', 'dt-agent-loader-file');
    fileInput.type = 'file';
    fileInput.accept = '.json,application/json';
    fileInput.addEventListener('change', function (ev) { onFileChosen(ev); });
    fileRow.appendChild(fileInput);
    fileRow.appendChild(button('安装 / 更新', installPending, { cls: 'primary', disabled: !P.pending || P.busy }));
    root2.appendChild(fileRow);
    if (P.pending) {
      root2.appendChild(h('div', 'dt-agent-loader-note', '待安装: ' + (P.pending.name || '?') + ' ' + (P.pending.version || '?') + ' / ' + (P.pending.buildId || '?')));
    }

    var actions = h('div', 'dt-agent-loader-actions');
    var runtime2 = activeRuntime();
    actions.appendChild(button('启动 Agent', startInstalled, { cls: 'primary', disabled: !P.pkg || P.busy }));
    actions.appendChild(button('打开 Agent', openAgent, { disabled: !runtime2 || P.busy }));
    actions.appendChild(button('停止 Agent', stopAgent, { disabled: !runtime2 || P.busy }));
    actions.appendChild(button('回滚上一版', rollback, { disabled: !P.prev || P.busy }));
    actions.appendChild(button('卸载', uninstall, { cls: 'ghost', disabled: !P.pkg || P.busy }));
    root2.appendChild(actions);

    var status = h('div', 'dt-agent-loader-status' + (P.statusKind === 'error' ? ' is-err' : (P.statusKind === 'ok' ? ' is-ok' : '')), P.status || '');
    root2.appendChild(status);

    root2.style.display = 'flex';
    root2.style.flexDirection = 'column';
    root2.style.gap = '8px';
    root2.style.minHeight = '0';
  }

  function onShow() {
    asyncRefresh();
  }

  var panelRegistered = false;
  function registerPanel() {
    if (panelRegistered) return;
    if (!DT.UI || typeof DT.UI.registerPanel !== 'function') return;
    panelRegistered = true;
    try {
      DT.UI.registerPanel({ id: 'agent', title: 'Agent', order: 90, render: renderPanel, onShow: onShow });
    } catch (e) {
      panelRegistered = false;
      try { if (typeof console !== 'undefined' && console.error) console.error('[devtool] registerPanel(agent) failed', e); } catch (_e) {}
    }
  }
  registerPanel();
  if (!panelRegistered) setTimeout(registerPanel, 0);

  DT.agentLoader = { verifyPackage: verifyPackage };
})(DT);
