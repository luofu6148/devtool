/* devtool UI · 数据诊断（只读）+ 空间导入/导出/清空。
 * 只读：workspaces/entries/snapshots/audit/modules 统计、空间占用、宿主 localStorage 键名/长度（不显示值）、IDB 库名。
 * 唯一写操作：工作区导入/导出/删除（走 Workspace 公开方法 + DT.UI.modal 强确认）；不提供 raw idb/kv 写入口。
 */
(function (DT) {
  'use strict';

  var S = DT.uiShared;
  if (!S) throw new Error('devtool ui/data.js requires ui/workspace.js loaded first');
  var h = S.h;
  var toast = S.toast;
  var confirmModal = S.confirm;
  var errMsg = S.errMsg;
  var fmtSize = S.fmtSize;
  var byteLen = S.byteLen;
  var downloadText = S.downloadText;
  var copyText = S.copyText;
  var readFileText = S.readFileText;

  var D = {
    root: null,
    els: {},
    data: null,
    busy: false,
    rendered: false,
    downloadUsed: false,
    toolTries: 0
  };

  function badge(text, cls) { return h('span', 'dt-badge ' + (cls || ''), text); }

  function countBy(arr, keyFn) {
    var m = {};
    (arr || []).forEach(function (x) {
      var k = keyFn(x);
      if (k == null) return;
      m[k] = (m[k] || 0) + 1;
    });
    return m;
  }

  function summarizeSpace(ws, entries, snaps) {
    var files = 0, dirs = 0, bytes = 0, last = '';
    entries.forEach(function (en) {
      if (!en || en.ws !== ws.id) return;
      if (en.type === 'dir') dirs++;
      else { files++; bytes += Number(en.size) || 0; }
      if (en.updatedAt && String(en.updatedAt) > last) last = String(en.updatedAt);
    });
    return { files: files, dirs: dirs, bytes: bytes, snaps: snaps, last: last };
  }

  /* ---------- Agent 侧诊断过滤（P1-2 / 安全审查 L12） ----------
   * 用户侧数据面板仍用 collect() 的完整诊断；Agent 工具调用 collect({agent:true, sessionId, spaceId, workspaceRoot, workspaceGrants})
   * 只返回当前会话审计、当前会话绑定工作区 + 允许的只读/授权空间的最小元数据、
   * devtool 当前必需白名单 localStorage 键名/长度 + 聚合计数、devtool 相关 IDB 库 + 聚合计数，
   * 且不返回旧审计里可能残留的 summary/argsSummary 写入片段；值始终不可读。
   * 共享空间（_self / logs / agent-files）只回 files/dirs 聚合计数，不回名称/bytes/lastActivity/时间。 */
  /* 旧版 devtool 迁移遗留键也归 devtool 侧诊断，保留 ft_ 前缀过滤避免旧 devtool 数据丢失：
   * - ft_devtool_* / ft_revive_enabled / ft_ag_* / ft_agent_*：旧 devtool 安装、复活开关、Agent 偏好；
   * - ft_gateway_*：旧 FT 网关数据（如 ft_gateway_data）；
   * - ft_bak_*：旧 FT 存储备份键命名空间（旧源码按 ft_bak_last_<key> 写入；ft_bak_loader_last 归该备份前缀）；
   * - ft_state_editor_recent：旧 FT 状态编辑器最近槽位。
   * 只返回键名/长度/类型，不读值；其他应用若也用 ft_ 前缀，仅键名可见。 */
  var DEVTOOL_LS_PREFIXES = ['devtool.', 'devtool-agent.', 'ft_'];

  function isDevtoolLocalStorageKey(key) {
    var k = String(key || '');
    for (var i = 0; i < DEVTOOL_LS_PREFIXES.length; i++) {
      if (k.indexOf(DEVTOOL_LS_PREFIXES[i]) === 0) return true;
    }
    return false;
  }

  /* Agent 侧 localStorage 只允许当前 devtool 真正使用的最小键名白名单：
   * - devtool.v2.payload：启动 payload（只回长度，不回内容）；
   * - devtool.v2.theme：UI 主题偏好；
   * - devtool-agent.ui.activeSession：Agent 上次会话 id。
   * 旧 FT 的 ft_* 迁移键、其他 devtool.* / devtool-agent.* 键一律不返回键名或长度。 */
  var AGENT_LS_KEYS = ['devtool.v2.payload', 'devtool.v2.theme', 'devtool-agent.ui.activeSession'];

  function isAgentLocalStorageKey(key) {
    return AGENT_LS_KEYS.indexOf(String(key || '')) >= 0;
  }

  function isDevtoolIdbName(name) {
    var n = String(name || '');
    if (n === (DT.DB_NAME || 'devtool-v2')) return true;
    return n.indexOf('devtool') === 0;
  }

  /* 审计 outcome 兼容：新记录带 outcome（ok|failed|denied）；旧记录按 decision/ok 推导。 */
  function auditOutcome(a) {
    a = a || {};
    if (typeof a.outcome === 'string' && a.outcome) return a.outcome;
    if (a.decision === 'denied') return 'denied';
    if (a.ok === false) return 'failed';
    return 'ok';
  }

  /* Agent 侧审计视图：只保留结构化安全字段；不沿用旧审计里的 summary/argsSummary/errorMessage，
   * 避免历史记录中可能存在的写入内容片段外泄。 */
  function agentAuditView(a) {
    a = a || {};
    var bits = [];
    var keys = ['ws', 'path', 'from', 'to', 'dir'];
    for (var i = 0; i < keys.length; i++) {
      var v = a[keys[i]];
      if (typeof v === 'string' && v) bits.push(keys[i] + '=' + v);
    }
    var view = {
      id: a.id || '',
      at: a.at || '',
      actor: a.actor || '',
      origin: a.origin || '',
      tool: a.tool || '',
      risk: a.risk || '',
      decision: a.decision || '',
      ok: a.ok !== false,
      outcome: auditOutcome(a),
      approval: a.approval || '',
      policy: a.policy || '',
      error: a.error || '',
      reason: typeof a.reason === 'string' ? a.reason.slice(0, 160) : '',
      sessionId: typeof a.sessionId === 'string' ? a.sessionId : '',
      summary: bits.join(' ')
    };
    if (typeof a.ws === 'string' && a.ws) view.ws = a.ws;
    if (typeof a.path === 'string' && a.path) view.path = a.path;
    if (typeof a.from === 'string' && a.from) view.from = a.from;
    if (typeof a.to === 'string' && a.to) view.to = a.to;
    if (typeof a.dir === 'string' && a.dir) view.dir = a.dir;
    if (typeof a.autoSnapshotId === 'string' && a.autoSnapshotId) view.autoSnapshotId = a.autoSnapshotId;
    return view;
  }

  async function collect(opts) {
    opts = opts || {};
    var agentScope = opts.agent === true;
    var sessionId = (typeof opts.sessionId === 'string') ? opts.sessionId : '';
    var boundSpaceId = (typeof opts.spaceId === 'string' && opts.spaceId) ? opts.spaceId : '';
    var boundRootPath = (typeof opts.workspaceRoot === 'string' && opts.workspaceRoot) ? opts.workspaceRoot : '/';
    var agentGrants = Array.isArray(opts.workspaceGrants) ? opts.workspaceGrants : [];
    var out = {
      at: new Date().toISOString(),
      workspaces: [], entriesCount: 0, filesCount: 0, dirsCount: 0, entriesBytes: 0,
      snapshots: [], audits: [], modules: [],
      stores: { entries: 0, workspaces: 0, snapshots: 0, audit: 0, modules: 0 },
      localStorage: [], idbDatabases: [], errors: [], notes: []
    };
    try {
      var workspaces = (await (agentScope ? DT.workspace.listWorkspaces({ includeSelf: true }) : DT.workspace.listWorkspaces())) || [];
      out.workspaces = workspaces;
    } catch (e) { out.errors.push('workspaces: ' + errMsg(e)); }
    try {
      var entries = await S.dbAll('entries');
      out.entriesCount = entries.length;
      entries.forEach(function (en) {
        if (!en) return;
        if (en.type === 'dir') out.dirsCount++;
        else { out.filesCount++; out.entriesBytes += Number(en.size) || 0; }
      });
      out.stores.entries = entries.length;
      var snapAll = [];
      try { snapAll = await S.dbAll('snapshots'); } catch (e2) { out.errors.push('snapshots: ' + errMsg(e2)); }
      out.stores.snapshots = snapAll.length;
      var snapsByWs = countBy(snapAll, function (s) { return s && s.ws; });
      out.workspaces = (out.workspaces || []).map(function (w) {
        w = w || {};
        var sm = summarizeSpace(w, entries, snapsByWs[w.id] || 0);
        return {
          id: w.id, name: w.name || w.id, createdAt: w.createdAt || '', updatedAt: w.updatedAt || '',
          files: sm.files, dirs: sm.dirs, bytes: sm.bytes, snaps: sm.snaps, lastActivity: sm.last
        };
      });
      if (agentScope) {
        /* 只输出当前绑定工作区 + 允许只读/授权空间；共享空间最小化为聚合计数。 */
        var fullById = Object.create(null);
        out.workspaces.forEach(function (w) { if (w && w.id) fullById[w.id] = w; });
        var visibleList = [];
        var visibleById = Object.create(null);
        function addVisible(entry) {
          if (!entry || !entry.id || visibleById[entry.id]) return;
          visibleById[entry.id] = entry;
          visibleList.push(entry);
        }
        if (boundSpaceId) {
          var cw = fullById[boundSpaceId] || null;
          addVisible({
            id: boundSpaceId,
            name: (cw && cw.name) ? cw.name : boundSpaceId,
            rootPath: boundRootPath,
            current: true,
            readOnly: false,
            files: cw ? cw.files : 0,
            dirs: cw ? cw.dirs : 0
          });
        }
        ['agent-files', 'logs', '_self'].forEach(function (id) {
          var sw = fullById[id] || null;
          addVisible({
            id: id,
            readOnly: true,
            files: sw ? sw.files : 0,
            dirs: sw ? sw.dirs : 0
          });
        });
        agentGrants.forEach(function (g) {
          if (!g || typeof g.spaceId !== 'string' || !g.spaceId) return;
          if (visibleById[g.spaceId]) {
            if (g.mode === 'read' && visibleById[g.spaceId].readOnly === false) visibleById[g.spaceId].readOnly = true;
            return;
          }
          var gw = fullById[g.spaceId] || null;
          addVisible({
            id: g.spaceId,
            readOnly: g.mode !== 'rw',
            files: gw ? gw.files : 0,
            dirs: gw ? gw.dirs : 0
          });
        });
        out.workspaces = visibleList;
        /* 顶层聚合计数只统计可见空间；bytes 只统计当前绑定工作区，避免把共享空间体积混入。 */
        var visFiles = 0, visDirs = 0, visBytes = 0;
        entries.forEach(function (en) {
          if (!en || !visibleById[en.ws]) return;
          if (en.type === 'dir') visDirs++;
          else {
            visFiles++;
            if (en.ws === boundSpaceId) visBytes += Number(en.size) || 0;
          }
        });
        out.filesCount = visFiles;
        out.dirsCount = visDirs;
        out.entriesCount = visFiles + visDirs;
        out.entriesBytes = visBytes;
        out.stores.entries = out.entriesCount;
      }
      out.snapshots = snapAll.slice().sort(function (a, b) {
        return String((b && b.createdAt) || '').localeCompare(String((a && a.createdAt) || ''));
      }).slice(0, 30).map(function (s) {
        var bytes = (typeof s.bytes === 'number' && isFinite(s.bytes)) ? s.bytes : 0;
        if (!bytes && Array.isArray(s.files)) {
          s.files.forEach(function (f) { if (f && typeof f.content === 'string') bytes += f.content.length; });
        }
        var source = s.auto === true ? 'auto' : ((typeof s.createdBy === 'string' && s.createdBy) ? s.createdBy : 'manual');
        var counts = { fileCount: 0, dirCount: 0, entryCount: 0 };
        if (Array.isArray(s.files)) {
          s.files.forEach(function (f) {
            if (!f || typeof f !== 'object') return;
            if (f.type === 'file') counts.fileCount++;
            else if (f.type === 'dir') counts.dirCount++;
          });
          counts.entryCount = s.files.length;
        } else {
          counts.fileCount = (typeof s.fileCount === 'number') ? s.fileCount : 0;
          counts.dirCount = (typeof s.dirCount === 'number') ? s.dirCount : 0;
          counts.entryCount = (typeof s.entryCount === 'number') ? s.entryCount : counts.fileCount + counts.dirCount;
        }
        return {
          id: s.id, ws: s.ws, label: s.label, createdAt: s.createdAt,
          fileCount: counts.fileCount, dirCount: counts.dirCount, entryCount: counts.entryCount,
          bytes: bytes, source: source
        };
      });
      if (agentScope) {
        var visibleSnapIds = Object.create(null);
        out.workspaces.forEach(function (w) { if (w && w.id) visibleSnapIds[w.id] = true; });
        out.snapshots = out.snapshots.filter(function (s) { return !!(s && visibleSnapIds[s.ws]); });
        var visSnapCount = 0;
        snapAll.forEach(function (s) { if (s && visibleSnapIds[s.ws]) visSnapCount++; });
        out.stores.snapshots = visSnapCount;
        out.notes.push('Agent 空间诊断只含当前绑定工作区与允许的只读/授权空间的最小元数据；_self/logs/agent-files 等共享空间只回 files/dirs 聚合计数（不含名称/bytes/lastActivity/时间）；bytes 为当前绑定工作区文件字节数。');
      }
      var audit = [];
      try { audit = await S.dbAll('audit'); } catch (e3) { out.errors.push('audit: ' + errMsg(e3)); }
      var scopedAudit = audit;
      if (agentScope) {
        scopedAudit = sessionId ? audit.filter(function (a) { return !!(a && a.sessionId === sessionId); }) : [];
      }
      out.stores.audit = scopedAudit.length;
      out.auditScope = agentScope ? { scope: 'session', sessionIdProvided: !!sessionId, filtered: true } : { scope: 'all', filtered: false };
      var auditSorted = scopedAudit.slice().sort(function (a, b) {
        return String((b && b.at) || '').localeCompare(String((a && a.at) || ''));
      });
      out.audits = agentScope
        ? auditSorted.slice(0, 20).map(agentAuditView)
        : auditSorted.slice(0, 20).map(function (a) {
        return { id: a.id, at: a.at || '', actor: a.actor || '', tool: a.tool || '', risk: a.risk || '', decision: a.decision || '', outcome: auditOutcome(a), summary: String(a.summary || '').slice(0, 240), ok: a.ok !== false, error: a.error ? String(a.error).slice(0, 160) : '' };
      });
      if (agentScope && !sessionId) {
        out.notes.push('未提供会话上下文（ctx.sessionId）：审计结果已按安全策略返回为空，不返回其他会话记录。');
      }
      var mods = [];
      try { mods = await S.dbAll('modules'); } catch (e4) { out.errors.push('modules: ' + errMsg(e4)); }
      out.stores.modules = mods.length;
      out.modules = mods.map(function (m) {
        return { id: m.id, name: m.name || m.id, version: m.version || '?', size: Number(m.size) || 0, enabled: m.enabled !== false, installedAt: m.installedAt || '', big: (Number(m.size) || 0) >= 1024 * 1024 };
      }).sort(function (a, b) { return String(b.installedAt).localeCompare(String(a.installedAt)); });
    } catch (e) { out.errors.push('collect: ' + errMsg(e)); }

    // 宿主 localStorage：只读，不显示值（仅键名/类型/长度）
    try {
      var keys = [];
      var n = 0;
      var totalSeen = 0;
      try { n = localStorage.length; } catch (e5) { n = 0; }
      for (var i = 0; i < n; i++) {
        var k = null;
        try { k = localStorage.key(i); } catch (e6) { k = null; }
        if (k == null) continue;
        totalSeen++;
        // Agent 侧只处理当前 devtool 必需白名单键；旧 ft_*、其他应用键名不返回、值也不读取。
        if (agentScope && !isAgentLocalStorageKey(k)) continue;
        var val = null;
        try { val = localStorage.getItem(k); } catch (e7) { val = null; }
        keys.push({
          key: String(k),
          chars: val == null ? 0 : String(val).length,
          bytes: val == null ? 0 : byteLen(String(val)),
          kind: val == null ? 'null' : (val.charAt(0) === '{' || val.charAt(0) === '[' ? 'json?' : 'string')
        });
      }
      keys.sort(function (a, b) { return a.key < b.key ? -1 : 1; });
      out.localStorage = keys.slice(0, 100);
      out.localStorageTotal = totalSeen;
      if (agentScope) {
        out.localStorageFiltered = true;
        out.localStorageDevtoolCount = keys.length;
        out.localStorageOtherCount = Math.max(0, totalSeen - keys.length);
        out.localStorageWhitelist = AGENT_LS_KEYS.slice();
      }
      out.localStorageDone = keys.length <= 100;
    } catch (e8) { out.errors.push('localStorage: ' + errMsg(e8)); }

    // 宿主 IndexedDB 库名（只列名称/版本，不读内容）
    try {
      if (typeof indexedDB !== 'undefined' && typeof indexedDB.databases === 'function') {
        var dbs = await indexedDB.databases();
        var allDbs = (dbs || []).map(function (d) { return { name: d.name || '?', version: d.version == null ? '?' : d.version }; }).sort(function (a, b) { return a.name < b.name ? -1 : 1; });
        if (agentScope) {
          var relatedDbs = allDbs.filter(function (d) { return isDevtoolIdbName(d.name); });
          out.idbDatabases = relatedDbs;
          out.idbFiltered = true;
          out.idbTotal = allDbs.length;
          out.idbDevtoolCount = relatedDbs.length;
          out.idbOtherCount = Math.max(0, allDbs.length - relatedDbs.length);
        } else {
          out.idbDatabases = allDbs;
        }
      } else {
        out.notes.push('当前浏览器不支持 indexedDB.databases()，未列出宿主 IDB 库名（devtool 自身库名：' + (DT.DB_NAME || 'devtool-v2') + '）。');
      }
    } catch (e9) { out.notes.push('宿主 IDB 列表不可读：' + errMsg(e9)); }

    out.bytesTotal = out.entriesBytes;
    return out;
  }

  /* ---------- 渲染 ---------- */

  function section(title, sub) {
    var el = h('section', 'dt-data-sec');
    el.appendChild(h('h3', 'dt-data-h3', title));
    if (sub) el.appendChild(h('div', 'dt-data-sub dt-muted', sub));
    return el;
  }

  function statTile(label, value, sub) {
    var t = h('div', 'dt-data-tile');
    t.appendChild(h('div', 'dt-data-tile-v', String(value)));
    t.appendChild(h('div', 'dt-data-tile-l', label));
    if (sub) t.appendChild(h('div', 'dt-data-tile-s dt-faint', sub));
    return t;
  }

  function renderData() {
    var el = D.els.body;
    if (!el) return;
    el.textContent = '';
    var d = D.data;
    if (!d) {
      el.appendChild(h('div', 'dt-empty', '正在读取只读诊断…'));
      return;
    }
    if (d.errors && d.errors.length) {
      var eb = h('div', 'dt-data-errbox');
      d.errors.forEach(function (t) { eb.appendChild(h('div', '', '读取警告：' + t)); });
      el.appendChild(eb);
    }

    // 概览
    var sec1 = section('只读概览', '当前 DB：' + (DT.DB_NAME || 'devtool-v2') + '（store: meta / workspaces / entries / snapshots / audit / modules）。采集于 ' + String(d.at || '').replace('T', ' ').slice(0, 19) + '。');
    var grid = h('div', 'dt-data-grid');
    grid.appendChild(statTile('工作区 workspaces', d.workspaces.length, '含 _self（内核）'));
    grid.appendChild(statTile('文件 entries·file', d.filesCount, fmtSize(d.entriesBytes)));
    grid.appendChild(statTile('目录 entries·dir', d.dirsCount, '共 ' + d.entriesCount + ' 条 entries'));
    grid.appendChild(statTile('快照 snapshots', d.stores.snapshots, '可按空间查看'));
    grid.appendChild(statTile('审计 audit', d.stores.audit, '最近显示 ' + d.audits.length + ' 条'));
    grid.appendChild(statTile('模块 modules', d.stores.modules, '>1MB 走 JSON 安装'));
    sec1.appendChild(grid);
    el.appendChild(sec1);

    // 空间列表
    var sec2 = section('空间与占用（只读）', '导出/导入/清空空间是这里唯一允许的写操作，均需确认；不提供任意键值写入。');
    var list = h('div', 'dt-data-spaces');
    (d.workspaces || []).forEach(function (w) {
      var card = h('div', 'dt-data-space');
      var head = h('div', 'dt-data-space-head');
      head.appendChild(h('span', 'dt-data-space-name', w.name || w.id));
      head.appendChild(h('span', 'dt-data-space-id dt-faint', w.id));
      if (w.id === '_self') head.appendChild(badge('内核', ''));
      if (w.id === 'default') head.appendChild(badge('默认', 'ok'));
      card.appendChild(head);
      var meta = h('div', 'dt-data-space-meta dt-muted');
      meta.textContent = '文件 ' + w.files + ' · 目录 ' + w.dirs + ' · 占用 ' + fmtSize(w.bytes) + ' · 快照 ' + w.snaps + (w.lastActivity ? ' · 最近 ' + String(w.lastActivity).replace('T', ' ').slice(0, 19) : '');
      card.appendChild(meta);
      var acts = h('div', 'dt-data-space-actions');
      var bExp = h('button', 'dt-btn sm', '导出 JSON'); bExp.type = 'button';
      bExp.addEventListener('click', function () { exportSpace(w.id); });
      var bDel = h('button', 'dt-btn sm danger', '清空/删除空间'); bDel.type = 'button';
      bDel.disabled = (w.id === 'default' || w.id === '_self' || w.id === 'agent-files');
      if (bDel.disabled) bDel.title = 'default / _self / agent-files 不可删除';
      bDel.addEventListener('click', function () { deleteSpace(w); });
      acts.appendChild(bExp); acts.appendChild(bDel);
      card.appendChild(acts);
      list.appendChild(card);
    });
    if (!(d.workspaces || []).length) list.appendChild(h('div', 'dt-empty', '（无工作区）'));
    sec2.appendChild(list);

    // 导入/导出
    var impRow = h('div', 'dt-data-io dt-row wrap');
    var bImport = h('button', 'dt-btn', '导入工作区 JSON'); bImport.type = 'button';
    var impInput = h('input', 'dt-hidden');
    impInput.type = 'file'; impInput.accept = '.json,application/json';
    impInput.addEventListener('change', function (ev) { importSpaceFile(ev); });
    bImport.addEventListener('click', function () { impInput.click(); });
    var bRefresh = h('button', 'dt-btn ghost', '刷新诊断'); bRefresh.type = 'button';
    bRefresh.addEventListener('click', function () { refresh(); });
    impRow.appendChild(bImport); impRow.appendChild(bRefresh); impRow.appendChild(impInput);
    impRow.appendChild(h('span', 'dt-faint dt-data-ionote', '导出优先复制（≤700KB），否则下载（本页下载可能仅一次）；导入需确认，新建空间，不覆盖'));
    sec2.appendChild(impRow);
    el.appendChild(sec2);

    // 快照
    var sec3 = section('快照（最近 ' + d.snapshots.length + ' 条）', '只读展示；恢复快照请在命令台执行 restore <id>（或走工具协议/审批）。');
    if (!d.snapshots.length) sec3.appendChild(h('div', 'dt-empty', '暂无快照。可用快照按钮/命令 snapshot 创建。'));
    else {
      var ul = h('div', 'dt-data-list');
      d.snapshots.forEach(function (s) {
        var row = h('div', 'dt-data-row');
        row.appendChild(h('span', 'dt-data-row-main', (s.label || '(无标签)') + ' · ' + (s.ws || '?') + ' · 文件 ' + (s.fileCount || 0) + ' / 目录 ' + (s.dirCount || 0) + ' · ' + fmtSize(s.bytes || 0) + ' · ' + (s.source || 'manual')));
        row.appendChild(h('span', 'dt-data-row-meta dt-faint', s.id + ' · ' + String(s.createdAt || '').replace('T', ' ').slice(0, 19)));
        ul.appendChild(row);
      });
      sec3.appendChild(ul);
    }
    el.appendChild(sec3);

    // 审计
    var sec4 = section('审计（最近 ' + d.audits.length + ' 条 / 共 ' + d.stores.audit + ' 条）', '写/危险/高级操作经审批后记录 actor/decision；只读。');
    if (!d.audits.length) {
      sec4.appendChild(h('div', 'dt-empty', '暂无审计记录。写/删/封测等审批操作后会出现在这里。'));
    } else {
      var al = h('div', 'dt-data-list');
      d.audits.forEach(function (a) {
        var row = h('div', 'dt-data-row dt-data-audit' + (a.decision === 'denied' || a.ok === false ? ' is-bad' : ''));
        row.appendChild(h('span', 'dt-data-row-main', '[' + (a.risk || '?') + '] ' + (a.tool || '?') + ' · ' + (a.decision || '?') + ' · ' + (a.actor || '?')));
        row.appendChild(h('span', 'dt-data-row-meta dt-faint', String(a.at || '').replace('T', ' ').slice(0, 19) + (a.summary ? ' · ' + a.summary : '') + (a.error ? ' · ' + a.error : '')));
        al.appendChild(row);
      });
      sec4.appendChild(al);
    }
    el.appendChild(sec4);

    // 模块
    var sec5 = section('模块（' + d.modules.length + ' 个）', '来自 modules 存储；只读列出，安装/启停/移除在封测面板。');
    if (!d.modules.length) sec5.appendChild(h('div', 'dt-empty', '暂无模块。'));
    else {
      var ml = h('div', 'dt-data-list');
      d.modules.forEach(function (m) {
        var row = h('div', 'dt-data-row');
        row.appendChild(h('span', 'dt-data-row-main', m.name + ' v' + m.version + ' · ' + fmtSize(m.size)));
        row.appendChild(h('span', 'dt-data-row-meta dt-faint', m.id + ' · ' + (m.enabled ? '启用' : '停用') + (m.big ? ' · >1MB（JSON 安装）' : '')));
        ml.appendChild(row);
      });
      sec5.appendChild(ml);
    }
    el.appendChild(sec5);

    // 宿主 localStorage（键名/长度，不显示值）
    var sec6 = section('宿主 localStorage（只读，仅键名/长度/类型，不显示值）', '这是宿主页面的存储，不是 devtool 的写入入口；只做诊断。' + (d.localStorageDone ? '' : '仅显示前 100 个键，共 ' + (d.localStorageTotal || 0) + ' 个。'));
    var lsl = h('div', 'dt-data-list dt-data-ls');
    if (!d.localStorage.length) lsl.appendChild(h('div', 'dt-empty', '（无键或不可读）'));
    d.localStorage.forEach(function (k) {
      var row = h('div', 'dt-data-row dt-data-lskey');
      row.appendChild(h('span', 'dt-data-row-main', k.key)); // 只有键名，从不取/显示值
      row.appendChild(h('span', 'dt-data-row-meta dt-faint', k.kind + ' · ' + k.chars + ' 字符 · ~' + fmtSize(k.bytes)));
      lsl.appendChild(row);
    });
    sec6.appendChild(lsl);
    el.appendChild(sec6);

    // 宿主 IDB 库名
    var sec7 = section('宿主 IndexedDB 库（只读，仅名称/版本）', '只列出库名与版本，不读取其他库内容；devtool 自身库为 ' + (DT.DB_NAME || 'devtool-v2') + '。');
    if (!d.idbDatabases.length) sec7.appendChild(h('div', 'dt-empty', d.notes.length ? d.notes.join('；') : '（未列出）'));
    else {
      var il = h('div', 'dt-data-list');
      d.idbDatabases.forEach(function (x) {
        var row = h('div', 'dt-data-row');
        row.appendChild(h('span', 'dt-data-row-main', x.name));
        row.appendChild(h('span', 'dt-data-row-meta dt-faint', 'version ' + x.version));
        il.appendChild(row);
      });
      sec7.appendChild(il);
    }
    sec7.appendChild(h('div', 'dt-data-note dt-faint', '边界说明：raw idb/kv 不作为写入口；这里不提供任意键写入、不浏览其他库内容、不导出宿主值。数据变动请通过工作区/命令台/封测（走审批与审计）。'));
    el.appendChild(sec7);
  }

  /* ---------- 操作 ---------- */

  async function refresh() {
    if (D.busy) return;
    D.busy = true;
    if (D.els.refreshBtn) D.els.refreshBtn.disabled = true;
    if (D.els.status) D.els.status.textContent = '正在读取只读诊断…';
    try {
      D.data = await collect();
      if (D.els.status) D.els.status.textContent = '只读诊断已刷新：' + String(D.data.at || '').replace('T', ' ').slice(0, 19);
      renderData();
    } catch (e) {
      if (D.els.status) D.els.status.textContent = '诊断读取失败：' + errMsg(e);
      toast('诊断读取失败：' + errMsg(e), 'error');
    } finally {
      D.busy = false;
      if (D.els.refreshBtn) D.els.refreshBtn.disabled = false;
    }
  }

  function updateDownloadHint() {
    var used = !!(D.downloadUsed || (S.downloadState && S.downloadState.used));
    if (D.els.dlHint) {
      D.els.dlHint.textContent = used ? '本页已尝试过下载（此环境可能每页只能成功一次，浏览器限制）；仍可再次尝试，不保证成功；导出优先复制，批量文件请用文件树“选择”→“下载所选”打成一个 ZIP。' : '提示：此环境每页可能只能成功下载一次（浏览器限制，不是本工具强制）；导出优先复制，批量文件请用文件树“选择”→“下载所选”打成一个 ZIP。';
      D.els.dlHint.classList.toggle('is-used', used);
    }
  }

  async function exportSpace(id) {
    if (!id) return;
    try {
      var data = await DT.workspace.exportWorkspace(id, { includeSnapshots: false });
      var cur = (D.data && D.data.workspaces || []).filter(function (w) { return w.id === id; })[0] || { name: id };
      var fn = String(cur.name || id).replace(/[\\/:*?"<>|]/g, '_') + '.devtool-workspace.json';
      var text = JSON.stringify(data, null, 2);
      var size = byteLen(text);
      if (size <= 700 * 1024) {
        var ok = await copyText(text);
        if (ok) { toast('已复制空间导出 JSON（' + fmtSize(size) + '）到剪贴板；可保存为 ' + fn, 'ok'); return; }
      }
      var packUsed = !!(DT.packUI && typeof DT.packUI.downloadUsed === 'function' && DT.packUI.downloadUsed());
      var sharedUsed = !!(S.downloadState && S.downloadState.used);
      var alreadyUsed = !!(D.downloadUsed || packUsed || sharedUsed);
      // 不硬阻止：环境可能每页只能成功下载一次（浏览器限制）；只提醒可能消耗一次机会。
      var go = await confirmModal({
        title: '下载空间导出 JSON（提醒：可能消耗本页一次下载机会）',
        message: '空间“' + (cur.name || id) + '”导出约 ' + fmtSize(size) + '（' + fn + '）。\n导出内容可能较大，已尝试复制；现改用下载。\n提醒：此环境每页可能只允许成功下载一次（浏览器限制，不是本工具硬限制）' + (alreadyUsed ? '；本页此前已尝试过下载，本次仍会尝试，但不保证成功。' : '；本次会尝试一次下载机会。'),
        confirmText: '仍要下载 JSON'
      });
      if (!go) return;
      D.downloadUsed = true;
      if (S.downloadState) S.downloadState.used = true;
      updateDownloadHint();
      var ok2 = downloadText(fn, text, 'application/json');
      if (ok2) toast(alreadyUsed ? ('已再次发起下载 ' + fn + '；此环境可能每页只成功一次，不保证成功，若未落盘可改用复制导出') : ('已发起下载 ' + fn + '；若未落盘可改用复制导出'), 'ok');
      else toast('下载未成功：浏览器未触发保存；请改用复制导出，或检查下载权限', 'error');
    } catch (e) { toast('导出空间失败：' + errMsg(e), 'error'); }
  }

  async function deleteSpace(w) {
    if (!w || !w.id) return;
    if (w.id === 'default' || w.id === '_self' || w.id === 'agent-files') { toast('default / _self / agent-files 空间不可删除', 'warn'); return; }
    var ok = await confirmModal({
      title: '清空/删除空间（强确认）',
      message: '将删除空间“' + (w.name || w.id) + '”（id: ' + w.id + '）中的全部文件、目录、快照与历史，并移除该空间。\n此操作不可恢复！\n\n当前占用：' + fmtSize(w.bytes || 0) + '，' + (w.files || 0) + ' 个文件。',
      confirmText: '确认删除空间',
      cancelText: '取消',
      danger: true
    });
    if (!ok) return;
    var ok2 = await confirmModal({
      title: '再次确认删除',
      message: '最后确认：删除 ' + w.id + ' 后无法恢复。建议先导出 JSON 备份。仍要删除？',
      confirmText: '仍然删除',
      cancelText: '取消',
      danger: true
    });
    if (!ok2) return;
    try {
      await DT.workspace.deleteWorkspace(w.id);
      if (getWsSafe() === w.id) {
        try { await Promise.resolve(S.setWs('default')); } catch (e) {}
      }
      toast('已删除空间 ' + (w.name || w.id), 'ok');
      await refresh();
    } catch (e) { toast('删除空间失败：' + errMsg(e), 'error'); }
  }

  function getWsSafe() {
    try { return S.getWs(); } catch (e) { return 'default'; }
  }

  async function importSpaceFile(ev) {
    var input = ev && ev.target;
    var file = input && input.files && input.files[0];
    try { if (input) input.value = ''; } catch (e) {}
    if (!file) return;
    try {
      var text = await readFileText(file);
      var data;
      try { data = JSON.parse(text); } catch (e2) { throw S.mkErr('EINVAL', '不是合法 JSON 文件'); }
      if (!data || typeof data !== 'object' || data.schema !== 'devtool-workspace/1' || !Array.isArray(data.entries)) {
        throw S.mkErr('EINVAL', '不是 devtool-workspace/1 工作区导出（缺少 schema/entries）；JSON 大包请到封测面板安装器导入');
      }
      var ok = await confirmModal({
        title: '导入工作区',
        message: '文件：' + (file.name || '') + '\n将新建一个工作区导入（不覆盖已有空间），文件 ' + data.entries.length + ' 条；确认？',
        confirmText: '导入'
      });
      if (!ok) return;
      var ws = await DT.workspace.importWorkspace(data, {});
      toast('已导入工作区：' + ((ws && ws.name) || '') + (ws && ws.id ? '（' + ws.id + '）' : ''), 'ok');
      await refresh();
    } catch (e) { toast('导入工作区失败：' + errMsg(e), 'error'); }
  }

  /* ---------- 工具：data.diagnostics（只读） ---------- */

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

  function ensureDataTools() {
    if (!DT.tools || typeof DT.tools.register !== 'function' || typeof DT.tools.list !== 'function') {
      if (D.toolTries++ < 15) setTimeout(ensureDataTools, 120);
      return;
    }
    registerToolOnce({
      id: 'data.diagnostics',
      title: '只读数据诊断',
      group: 'data',
      risk: 'read',
      description: '只读统计 devtool 数据。Agent 调用时：审计只返回当前会话（按 ctx.sessionId），不含写入内容片段；工作区只返回当前会话绑定工作区与允许的只读/授权空间的最小元数据（_self/logs/agent-files 等共享空间只回 files/dirs 聚合计数，不含名称/bytes/lastActivity/时间）；localStorage 只返回当前 devtool 必需白名单键名与长度 + 聚合计数，不返回旧 ft_* 键名；IDB 只返回 devtool 相关库名 + 聚合计数；值不可读；不做任何写，不暴露 raw idb/kv 写入。用户侧数据面板仍展示完整只读诊断。',
      run: async function (args, ctx) {
        var sessionId = (ctx && typeof ctx.sessionId === 'string') ? ctx.sessionId : '';
        var d = await collect({
          agent: true,
          sessionId: sessionId,
          spaceId: (ctx && typeof ctx.spaceId === 'string') ? ctx.spaceId : '',
          workspaceRoot: (ctx && typeof ctx.workspaceRoot === 'string') ? ctx.workspaceRoot : '/',
          workspaceGrants: (ctx && Array.isArray(ctx.workspaceGrants)) ? ctx.workspaceGrants : []
        });
        return {
          ok: true, at: d.at,
          scope: 'agent',
          auditScope: d.auditScope,
          counts: { workspaces: d.workspaces.length, entries: d.entriesCount, files: d.filesCount, dirs: d.dirsCount, snapshots: d.stores.snapshots, audit: d.stores.audit, modules: d.stores.modules },
          bytes: d.entriesBytes,
          workspaces: d.workspaces,
          modules: d.modules,
          recentAudit: d.audits,
          localStorageKeys: d.localStorage,
          localStorageTotal: d.localStorageTotal,
          localStorageDevtoolCount: d.localStorageDevtoolCount,
          localStorageOtherCount: d.localStorageOtherCount,
          localStorageFiltered: d.localStorageFiltered === true,
          localStorageWhitelist: d.localStorageWhitelist,
          idbDatabases: d.idbDatabases,
          idbTotal: d.idbTotal,
          idbDevtoolCount: d.idbDevtoolCount,
          idbOtherCount: d.idbOtherCount,
          idbFiltered: d.idbFiltered === true,
          errors: d.errors,
          notes: d.notes
        };
      }
    });
  }

  DT.dataDiagnostics = {
    collect: collect,
    collectForAgent: function (sessionId, workspaceCtx) {
      var o = Object.assign({ agent: true, sessionId: sessionId }, workspaceCtx || {});
      return collect(o);
    },
    isDevtoolLocalStorageKey: isDevtoolLocalStorageKey,
    isAgentLocalStorageKey: isAgentLocalStorageKey,
    isDevtoolIdbName: isDevtoolIdbName
  };

  /* ---------- 面板 ---------- */

  function buildDom(container) {
    var root = h('div', 'dt-data dt-stack');
    container.appendChild(root);
    D.root = root;
    var top = h('div', 'dt-data-top dt-row wrap');
    var titleWrap = h('div', 'dt-data-toptext');
    titleWrap.appendChild(h('div', 'dt-data-title', '数据（只读诊断）'));
    titleWrap.appendChild(h('div', 'dt-data-sub dt-muted', '只读查看 devtool 数据与宿主存储摘要；不提供任意写。空间导入/导出/清空是唯一的受控写操作，需确认。'));
    top.appendChild(titleWrap);
    var refreshBtn = h('button', 'dt-btn sm', '刷新'); refreshBtn.type = 'button';
    refreshBtn.addEventListener('click', function () { refresh(); });
    top.appendChild(refreshBtn);
    root.appendChild(top);
    var status = h('div', 'dt-data-status dt-muted', '尚未读取');
    root.appendChild(status);
    var dlHint = h('div', 'dt-data-dlhint dt-faint', '');
    root.appendChild(dlHint);
    var body = h('div', 'dt-data-body dt-stack');
    root.appendChild(body);
    D.els = { top: top, refreshBtn: refreshBtn, status: status, dlHint: dlHint, body: body };
    updateDownloadHint();
    renderData();
  }

  async function onShowPanel() {
    if (!D.root) return;
    ensureDataTools();
    await refresh();
  }

  function renderPanel(container) {
    if (!container) return;
    if (D.root && D.root.parentNode === container) return;
    D.data = null;
    D.downloadUsed = false;
    D.rendered = true;
    buildDom(container);
    ensureDataTools();
    refresh();
  }

  var panelRegistered = false;
  function registerPanel() {
    if (panelRegistered) return;
    if (!DT.UI || typeof DT.UI.registerPanel !== 'function') return;
    panelRegistered = true;
    try {
      DT.UI.registerPanel({ id: 'data', title: '数据', order: 40, render: renderPanel, onShow: onShowPanel });
    } catch (e) {
      panelRegistered = false;
      try { if (typeof console !== 'undefined' && console.error) console.error('[devtool] registerPanel(data) failed', e); } catch (e2) {}
    }
  }
  registerPanel();
  if (!panelRegistered) setTimeout(registerPanel, 0);
  try { setTimeout(ensureDataTools, 0); } catch (e) {}
})(DT);
