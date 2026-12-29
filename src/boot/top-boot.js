(function () {
  'use strict';
  var top = window;
  // 注意：不再因为存在旧 __DEVTOOL_V2__ 就直接 wake；先解析/校验新 payload，
  // 在 run() 里按 buildId 决定“同构建唤醒”还是“覆盖旧构建”。
  if (top.__DEVTOOL_V2_BOOTING__ && !top.__DEVTOOL_V2__) return;
  top.__DEVTOOL_V2_BOOTING__ = true;
  top.__DEVTOOL_V2_ERROR__ = null;

  var timer = setTimeout(function () {
    if (!top.__DEVTOOL_V2__ && !top.__DEVTOOL_V2_ERROR__) {
      top.__DEVTOOL_V2_ERROR__ = '启动超时（25s 内未完成）；请重试或查看控制台';
      top.__DEVTOOL_V2_BOOTING__ = false;
    }
  }, 25000);

  function fail(error, phase) {
    clearTimeout(timer);
    var message = error && error.message ? error.message : String(error);
    top.__DEVTOOL_V2_ERROR__ = (phase ? '[' + phase + '] ' : '') + message;
    top.__DEVTOOL_V2_BOOTING__ = false;
    try { console.error('[devtool] boot failed', phase || '', error); } catch (e) {}
  }

  function buildAppCode(payload) {
    var order = payload.manifest.appOrder;
    if (!Array.isArray(order) || !order.length) throw new Error('manifest.appOrder 为空');
    var parts = [];
    for (var i = 0; i < order.length; i++) {
      var key = order[i];
      var src = payload.source[key];
      if (typeof src !== 'string') throw new Error('缺少模块源码：' + key);
      parts.push('/* ==== ' + key + ' ==== */\n' + src + '\n');
    }
    return '(function () {\n  var DT = {};\n' + parts.join('\n') +
      '\n  if (!DT.app || typeof DT.app.start !== "function") { throw new Error("app.start missing"); }\n' +
      '  return DT.app.start(top.__DEVTOOL_V2_PAYLOAD__);\n})();';
  }

  function sleepMs(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  function removeOldRoot() {
    try {
      var root = top.document.getElementById('devtool-v2-root');
      if (root && root.parentNode) root.parentNode.removeChild(root);
    } catch (e) {}
    try {
      var old = top.document.querySelectorAll('script[data-devtool-app],script[data-devtool-boot]');
      for (var i = 0; i < old.length; i++) {
        if (old[i] && old[i].parentNode) old[i].parentNode.removeChild(old[i]);
      }
    } catch (e2) {}
  }

  async function teardownOld(oldApi) {
    try {
      if (oldApi && typeof oldApi.destroy === 'function') await Promise.resolve(oldApi.destroy());
    } catch (e) {}
    removeOldRoot();
    try { delete top.__DEVTOOL_V2__; } catch (e2) { top.__DEVTOOL_V2__ = null; }
    try { delete top.__DEVTOOL_V2_PAYLOAD__; } catch (e3) { top.__DEVTOOL_V2_PAYLOAD__ = null; }
    try { delete top.__DEVTOOL_V2_ERROR__; } catch (e4) { top.__DEVTOOL_V2_ERROR__ = null; }
    try { top.__DEVTOOL_V2_BOOTING__ = false; } catch (e5) {}
    try { top.__DEVTOOL_V2_INSTALL_SEQ__ = (top.__DEVTOOL_V2_INSTALL_SEQ__ || 0) + 1; } catch (e6) {}
    await sleepMs(80);
  }

  async function verifyPayloadHash(payload) {
    var subtle = top.crypto && top.crypto.subtle;
    if (!subtle || typeof subtle.digest !== 'function') {
      throw new Error('无法校验源码哈希：需要 https 或 localhost 安全上下文');
    }
    var keys = Object.keys(payload.source).sort();
    var canonical = JSON.stringify(keys.map(function (k) { return [k, payload.source[k]]; }));
    var bytes = new TextEncoder().encode(canonical);
    var digest = await subtle.digest('SHA-256', bytes);
    var hash = Array.prototype.map.call(new Uint8Array(digest), function (b) {
      return ('0' + b.toString(16)).slice(-2);
    }).join('');
    if (!payload.sourceHash || hash !== String(payload.sourceHash).toLowerCase()) {
      throw new Error('源码哈希不匹配：产物与本地源不一致（' + hash.slice(0, 12) + ' ≠ ' + String(payload.sourceHash || '').slice(0, 12) + '）');
    }
  }

  async function run() {
    var raw = null;
    try { raw = top.localStorage.getItem('devtool.v2.payload'); } catch (e) {}
    if (!raw) throw new Error('未找到启动 payload；请重新点击气泡里的“启动开发工具”');
    var payload;
    try { payload = JSON.parse(raw); } catch (e) {
      throw new Error('payload 解析失败');
    }
    if (!payload || payload.schema !== 'devtool-payload/1' || !payload.source || !payload.manifest) {
      throw new Error('payload 格式不正确');
    }
    await verifyPayloadHash(payload);
    // 覆盖安装：Launcher 通常会先清掉旧 API；这里再做一次防御，处理直接注入 topboot 的场景。
    var oldApi = top.__DEVTOOL_V2__ || null;
    if (oldApi) {
      if (oldApi.buildId === payload.buildId) {
        clearTimeout(timer);
        top.__DEVTOOL_V2_BOOTING__ = false;
        try { if (typeof oldApi.wake === 'function') oldApi.wake('topboot'); } catch (e) {}
        return;
      }
      await teardownOld(oldApi);
    }
    top.__DEVTOOL_V2_PAYLOAD__ = payload;
    var code = buildAppCode(payload);

    var doc = top.document;
    var script = doc.createElement('script');
    script.setAttribute('data-devtool-app', '1');
    var inserted = false;

    function fallback() {
      if (inserted) return;
      inserted = true;
      try {
        var fn = new top.Function(code);
        fn();
      } catch (e) {
        fail(e, 'eval');
      }
    }

    try {
      if (top.Blob && top.URL && typeof top.URL.createObjectURL === 'function') {
        var url = top.URL.createObjectURL(new top.Blob([code], { type: 'text/javascript' }));
        script.src = url;
        script.onload = function () {
          setTimeout(function () { try { top.URL.revokeObjectURL(url); } catch (e) {} }, 5000);
          setTimeout(function () {
            if (!top.__DEVTOOL_V2__ && !top.__DEVTOOL_V2_ERROR__) {
              top.__DEVTOOL_V2_ERROR__ = 'app 脚本已加载但未完成启动';
              top.__DEVTOOL_V2_BOOTING__ = false;
            }
          }, 5000);
        };
        script.onerror = function () { fail(new Error('app 脚本加载失败'), 'load'); fallback(); };
        (doc.head || doc.documentElement).appendChild(script);
        return;
      }
    } catch (e) {
      // fall through
    }
    fallback();
  }

  run().catch(function (e) { fail(e, 'boot'); });
})();
