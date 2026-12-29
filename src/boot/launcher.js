(function () {
  'use strict';
  var btn = document.getElementById('dtl-start');
  var statusEl = document.getElementById('dtl-status');
  var verEl = document.getElementById('dtl-ver');
  if (!btn || !statusEl) return;
  if (verEl && typeof __DT_BUILD_ID__ !== 'undefined') {
    verEl.textContent = __DT_BUILD_ID__;
    verEl.title = '构建标识（sourceHash 前 12 位）：' + __DT_BUILD_ID__;
  }

  function setStatus(text, kind) {
    statusEl.textContent = text || '';
    statusEl.className = 'dtl-status' + (kind ? ' ' + kind : '');
  }

  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  function removeOldRoot(top) {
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

  // 覆盖安装时顺手断开重建前旧 FT 开发工具残留（只清 devtool 相关；保留 ft_gateway_*/ft_ag_* 与旧数据）
  async function cleanupLegacyFT(top) {
    try {
      var ft = top.__FT_DEVTOOL__;
      if (ft && typeof ft.destroy === 'function') await Promise.resolve(ft.destroy());
    } catch (e) {}
    try {
      var oldRoots = top.document.querySelectorAll('#ft-devtool-root,[data-ft-devtool-ui]');
      for (var i = oldRoots.length - 1; i >= 0; i--) {
        if (oldRoots[i] && oldRoots[i].parentNode) oldRoots[i].parentNode.removeChild(oldRoots[i]);
      }
    } catch (e2) {}
    try {
      var oldScripts = top.document.querySelectorAll('script[data-ft-package-entry],script[data-ft-open-after-boot],script[data-ft-statusbar-revive]');
      for (var j = oldScripts.length - 1; j >= 0; j--) {
        if (oldScripts[j] && oldScripts[j].parentNode) oldScripts[j].parentNode.removeChild(oldScripts[j]);
      }
    } catch (e3) {}
    ['__FT_DEVTOOL__', '__FT_DEVTOOL_BOOT__', '__FT_DEVTOOL_BOOT_ERROR__', '__FT_IDB_BOOT_LOADER__'].forEach(function (k) {
      try { delete top[k]; } catch (e4) { top[k] = undefined; }
    });
    try {
      top.localStorage.setItem('ft_devtool_revive_enabled', 'false');
      top.localStorage.setItem('ft_revive_enabled', 'false');
      top.localStorage.removeItem('ft_devtool_installer');
    } catch (e5) {}
  }

  async function teardownOld(top, oldApi) {
    try {
      if (oldApi && typeof oldApi.destroy === 'function') await Promise.resolve(oldApi.destroy());
    } catch (e) {}
    removeOldRoot(top);
    try { delete top.__DEVTOOL_V2__; } catch (e2) { top.__DEVTOOL_V2__ = null; }
    try { delete top.__DEVTOOL_V2_PAYLOAD__; } catch (e3) { top.__DEVTOOL_V2_PAYLOAD__ = null; }
    try { delete top.__DEVTOOL_V2_ERROR__; } catch (e4) { top.__DEVTOOL_V2_ERROR__ = null; }
    try { top.__DEVTOOL_V2_BOOTING__ = false; } catch (e5) {}
    try { top.__DEVTOOL_V2_INSTALL_SEQ__ = (top.__DEVTOOL_V2_INSTALL_SEQ__ || 0) + 1; } catch (e6) {}
    await sleep(100);
  }

  function injectTopBoot(top, source) {
    var doc = top.document;
    return new Promise(function (resolve, reject) {
      var script = doc.createElement('script');
      script.setAttribute('data-devtool-boot', '1');
      var url = '';
      try {
        if (top.Blob && top.URL && typeof top.URL.createObjectURL === 'function') {
          url = top.URL.createObjectURL(new top.Blob([source], { type: 'text/javascript' }));
          script.src = url;
          script.onload = function () {
            try { top.URL.revokeObjectURL(url); } catch (e) {}
            resolve();
          };
          script.onerror = function () {
            try { top.URL.revokeObjectURL(url); } catch (e) {}
            reject(new Error('顶层启动脚本加载失败'));
          };
          (doc.head || doc.documentElement).appendChild(script);
          return;
        }
      } catch (e) {
        url = '';
      }
      try {
        script.textContent = source;
        (doc.head || doc.documentElement).appendChild(script);
        resolve();
      } catch (e) {
        reject(e);
      }
    });
  }

  async function waitForBoot(top, ms) {
    for (var waited = 0; waited < ms; waited += 150) {
      await sleep(150);
      if (top.__DEVTOOL_V2__) return top.__DEVTOOL_V2__;
      if (top.__DEVTOOL_V2_ERROR__) return null;
    }
    return null;
  }

  async function start() {
    btn.disabled = true;
    setStatus('正在安装到页面顶层...');
    try {
      var top = window.top;
      if (!top || !top.document) throw new Error('无法访问顶层页面（iframe 可能被跨源隔离）');
      var doc = top.document;
      void doc.documentElement;

      // 新版安装/唤醒前先断开旧 FT 开发工具残留，避免它和旧状态栏把旧 UI 复活；
      // 不触碰旧 ft_gateway_*/ft_ag_* 等数据与旧 IDB。
      await cleanupLegacyFT(top);

      var oldApi = top.__DEVTOOL_V2__ || null;
      var replacing = false;
      var oldBuild = oldApi ? String(oldApi.buildId || '未知旧构建') : '';

      if (oldApi) {
        if (oldApi.buildId === __DT_BUILD_ID__) {
          if (typeof oldApi.wake === 'function') {
            try { oldApi.wake('launcher'); } catch (e) {}
          }
          setStatus('开发工具已是最新构建（' + __DT_BUILD_ID__ + '），已唤醒悬浮窗。', 'ok');
          btn.disabled = false;
          return;
        }
        setStatus('检测到旧构建 ' + oldBuild + '，正在覆盖安装 ' + __DT_BUILD_ID__ + ' ...');
        await teardownOld(top, oldApi);
        replacing = true;
      } else if (top.__DEVTOOL_V2_BOOTING__) {
        setStatus('旧版本正在启动，等待结束后覆盖安装...');
        oldApi = await waitForBoot(top, 12000);
        if (oldApi) {
          if (oldApi.buildId === __DT_BUILD_ID__) {
            if (typeof oldApi.wake === 'function') {
              try { oldApi.wake('launcher'); } catch (e) {}
            }
            setStatus('开发工具已是最新构建（' + __DT_BUILD_ID__ + '），已唤醒悬浮窗。', 'ok');
            btn.disabled = false;
            return;
          }
          oldBuild = String(oldApi.buildId || '未知旧构建');
          setStatus('旧构建 ' + oldBuild + ' 启动完成，正在覆盖安装...');
          await teardownOld(top, oldApi);
          replacing = true;
        } else if (top.__DEVTOOL_V2_ERROR__) {
          // 旧版本启动失败：清掉错误/标记后再装新包
          try { delete top.__DEVTOOL_V2_ERROR__; } catch (e1) {}
          try { top.__DEVTOOL_V2_BOOTING__ = false; } catch (e2) {}
        } else {
          throw new Error('旧版本仍在启动中，请稍等再点启动，或刷新页面后重试');
        }
      }

      var src = __DT_TOPBOOT_JSON__;
      for (var attempt = 0; attempt < 2; attempt++) {
        try {
          top.localStorage.setItem('devtool.v2.payload', __DT_PAYLOAD_JSON__);
        } catch (e3) {
          throw new Error('顶层存储写入失败（可能是空间不足）：' + (e3 && e3.message ? e3.message : e3));
        }
        try { delete top.__DEVTOOL_V2_ERROR__; } catch (e4) { top.__DEVTOOL_V2_ERROR__ = null; }
        setStatus(replacing ? '已写入新 payload，正在覆盖安装并启动...' : '已写入安装 payload，正在顶层启动...');
        await injectTopBoot(top, src);

        var done = false;
        var stale = null;
        var bootErr = '';
        for (var waited = 0; waited < 15000; waited += 150) {
          await sleep(150);
          if (top.__DEVTOOL_V2__) {
            if (top.__DEVTOOL_V2__.buildId === __DT_BUILD_ID__) done = true;
            else stale = top.__DEVTOOL_V2__;
            break;
          }
          if (top.__DEVTOOL_V2_ERROR__) { bootErr = String(top.__DEVTOOL_V2_ERROR__); break; }
        }
        if (done) {
          setStatus('开发工具已启动' + (replacing ? '（已覆盖旧构建 ' + oldBuild + '）' : '') + '：' + __DT_BUILD_ID__, 'ok');
          btn.disabled = false;
          return;
        }
        if (stale) {
          oldBuild = String(stale.buildId || oldBuild || '未知旧构建');
          setStatus('旧构建仍在运行，正在重试覆盖...');
          await teardownOld(top, stale);
          replacing = true;
          continue;
        }
        if (bootErr) throw new Error(bootErr);
        throw new Error('启动超时：顶层未返回开发工具；请查看浏览器控制台或重试');
      }
      throw new Error('覆盖安装失败：旧构建仍在抢占运行；请刷新页面后重试');
    } catch (e) {
      setStatus('启动失败：' + (e && e.message ? e.message : e), 'err');
      btn.disabled = false;
    }
  }

  btn.addEventListener('click', start);
})();
