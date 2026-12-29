/* devtool UI · 命令台：输入 + 输出日志 + 内存历史（↑/↓）。
 * 写/删/高级操作一律走 DT.tools.call（由 tools 的 approval 门禁；策略见 DT.Policy，默认 auto 自动放行），不绕过。
 */
(function (DT) {
  'use strict';

  var S = DT.uiShared;
  if (!S) throw new Error('devtool ui/commands.js requires ui/workspace.js loaded first');
  var h = S.h;
  var toast = S.toast;
  var errMsg = S.errMsg;
  var normPath = S.normPath;
  var dirName = S.dirName;
  var baseName = S.baseName;
  var getWs = S.getWs;
  var fmtSize = S.fmtSize;
  var isCode = S.isCode;

  var C = {
    root: null,
    els: {},
    ws: '',
    cwd: '/',
    history: [],
    hIndex: -1,
    draft: '',
    busy: false,
    entries: [],
    rendered: false
  };

  var HELP = [
    '命令台（写/删/高级操作按设置里的审批策略：默认自动放行只记审计；不提供 idb/kv/ps/kill/> 顶层执行）',
    '  help                      显示本帮助',
    '  clear                     清空输出',
    '  pwd                       显示当前空间与路径',
    '  cd [path]                 切换当前目录（默认 /）',
    '  ls [path]                 列出目录（文件大小）',
    '  tree [path] [depth]       树状列出',
    '  cat <path>                读取文件内容',
    '  head <path> [n]           前 n 行（默认 10）',
    '  tail <path> [n]           后 n 行（默认 10）',
    '  stat <path>               查看节点信息',
    '  find [path] [pattern]     按名称查找（* 通配或子串）',
    '  glob <pattern> [dir]      按路径 glob 查找（支持 * ? **；如 **/*.js、src/**/*.ts）',
    '  grep <pattern> [path]     文本搜索（大小写不敏感，最多 200 条）',
    '  mkdir <path>              新建目录（写；按审批策略）',
    '  write <path> <content>    写入文件内容（\\n 表示换行；写；按审批策略）',
    '  patch <path> <old> <new>  文本替换（写；按审批策略）',
    '  mv <from> <to>            移动/重命名（写；按审批策略）',
    '  cp <from> <to>            复制文件/目录（写；按审批策略）',
    '  rm <path> [-r]            删除文件/目录（危险；按审批策略）',
    '  snapshot [label]          创建快照',
    '  snapshots                 列出快照',
    '  restore <id>              从快照恢复（写；按审批策略）',
    '  run [path]                在预览 iframe 中运行已保存的文件（默认当前文件；人类命令台会打开可见预览）',
    '  test [path|pattern] [ms]  运行测试文件（默认 **/*.test.js；隐藏 sandbox iframe，不打开/不抢面板）',
    '  jobs                      列出页内异步 job（test.run 传 async=true 等）',
    '  job <id>                  查看 job 状态/结果',
    '  cancel <id>               取消运行中的 job（同页有效）',
    '  pack                       生成并校验自打包 HTML（走 pack.self 工具/审批）',
    '  （命令/控制台/测试/顶层执行日志会批量写入“运行日志”空间；可在设置里清理）',
    '',
    '提示：路径以 / 开头按根解析；相对路径按当前目录；带空格参数用引号包裹。',
    '按钮：运行 = 运行当前文件；封测 = pack；帮助 = help；清屏 = clear。'
  ].join('\n');

  function append(kind, text) {
    text = text == null ? '' : String(text);
    if (text.length > 160000) text = text.slice(0, 160000) + '\n…（输出过长，已截断）';
    var entry = { kind: kind || 'out', text: text, time: Date.now() };
    C.entries.push(entry);
    if (C.entries.length > 400) C.entries.splice(0, C.entries.length - 400);
    var el = C.els.out;
    if (!el) return;
    var line = h('div', 'dt-cmd-entry dt-cmd-' + entry.kind);
    if (entry.kind === 'cmd') line.appendChild(h('pre', 'dt-cmd-pre dt-cmd-cmdpre', entry.text));
    else line.appendChild(h('pre', 'dt-cmd-pre', entry.text));
    el.appendChild(line);
    while (el.children.length > 400) el.removeChild(el.firstChild);
    el.scrollTop = el.scrollHeight;
  }

  function clearLog() {
    C.entries = [];
    if (C.els.out) C.els.out.textContent = '';
  }

  /* ---------- 解析工具 ---------- */

  function tokenize(line) {
    var out = [];
    var cur = '';
    var has = false;
    var q = null;
    var i = 0;
    var s = String(line == null ? '' : line);
    while (i < s.length) {
      var ch = s.charAt(i);
      if (q) {
        if (ch === q) { q = null; i++; continue; }
        if (ch === '\\') {
          var nx = s.charAt(i + 1);
          if (nx === q || nx === '\\') { cur += nx; i += 2; continue; }
          cur += '\\'; i++; continue;
        }
        cur += ch; i++; continue;
      }
      if (ch === '"' || ch === "'") { q = ch; has = true; i++; continue; }
      if (ch === ' ' || ch === '\t' || ch === '\n') {
        if (has) { out.push(cur); cur = ''; has = false; }
        i++; continue;
      }
      if (ch === '\\') {
        var nx2 = s.charAt(i + 1);
        if (nx2 === ' ' || nx2 === '"' || nx2 === "'" || nx2 === '\\') { cur += nx2; has = true; i += 2; continue; }
        cur += '\\'; has = true; i++; continue;
      }
      cur += ch; has = true; i++;
    }
    if (has) out.push(cur);
    return out;
  }

  function unescapeText(t) {
    return String(t == null ? '' : t).replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\\\/g, '\\');
  }

  function resolve(p) {
    p = String(p == null ? '' : p).trim();
    if (!p) return C.cwd || '/';
    if (p.charAt(0) === '/') return normPath(p);
    return normPath((C.cwd === '/' ? '' : C.cwd) + '/' + p);
  }

  function toolList() {
    try {
      if (!DT.tools || typeof DT.tools.list !== 'function') return [];
      var l = DT.tools.list();
      if (Array.isArray(l)) return l;
      if (l && Array.isArray(l.tools)) return l.tools;
      return [];
    } catch (e) { return []; }
  }

  function findTool(method, extras) {
    var list = toolList();
    var names = [method].concat(extras || []);
    var i, j, t, n;
    for (i = 0; i < names.length; i++) {
      n = names[i];
      for (j = 0; j < list.length; j++) {
        t = list[j];
        if (!t || !t.id) continue;
        if (t.id === 'workspace.' + n || t.id === n || t.id === 'workspace.' + n + 's') return t;
      }
    }
    // 模糊：group=workspace 或 id 以 ._method 结尾 / 含 method
    var m = String(method).toLowerCase();
    for (j = 0; j < list.length; j++) {
      t = list[j];
      if (!t || !t.id) continue;
      var id = String(t.id).toLowerCase();
      if ((t.group === 'workspace' || id.indexOf('workspace') === 0) && (id === m || id.slice(-(m.length + 1)) === '.' + m || id.slice(-(m.length + 1)) === '_' + m)) return t;
    }
    return null;
  }

  function callTool(tool, args) {
    return Promise.resolve(DT.tools.call(tool.id, args || {}, { actor: 'human', origin: 'commands' }));
  }

  function wsCall(method, args, fallbackRead) {
    var t = findTool(method);
    if (t) return callTool(t, args);
    if (fallbackRead && DT.workspace && typeof DT.workspace[method] === 'function') {
      var fn = DT.workspace[method];
      // 统一 workspace 方法与工具参数
      if (method === 'list' || method === 'tree') return Promise.resolve(fn.call(DT.workspace, args.ws, args.path || '/'));
      if (method === 'stat' || method === 'read') return Promise.resolve(fn.call(DT.workspace, args.ws, args.path));
      if (method === 'search') {
        var o = {}; if (args.path != null) o.path = args.path; if (args.regex != null) o.regex = args.regex; if (args.caseSensitive != null) o.caseSensitive = args.caseSensitive; if (args.max != null) o.max = args.max;
        return Promise.resolve(fn.call(DT.workspace, args.ws, args.query, o));
      }
      if (method === 'snapshots') return Promise.resolve(fn.call(DT.workspace, args.ws));
      if (method === 'listSnapshots') return Promise.resolve(fn.call(DT.workspace, args.ws));
    }
    return Promise.reject(S.mkErr('EIO', '工具未注册：workspace.' + method + '（写/删命令必须经工具审批，不能绕过）'));
  }

  /* ---------- 格式化 ---------- */

  function fmtNodeLine(n) {
    var isDir = n.type === 'dir';
    var size = isDir ? '' : ('  ' + fmtSize(n.size || 0));
    return (isDir ? 'd ' : '- ') + (n.path || n.name || '') + (isDir ? '/' : '') + size;
  }

  function fmtTreeText(tree, prefix) {
    if (!tree) return '';
    prefix = prefix || '';
    var lines = [];
    var children = tree.children || [];
    children.forEach(function (c, i) {
      var last = i === children.length - 1;
      var label = (c.name || baseName(c.path || '')) + (c.type === 'dir' ? '/' : ('  ' + fmtSize(c.size || 0)));
      lines.push(prefix + (last ? '└─ ' : '├─ ') + label);
      if (c.type === 'dir' && c.children && c.children.length) {
        lines.push(fmtTreeText(c, prefix + (last ? '   ' : '│  ')));
      }
    });
    return lines.join('\n');
  }

  function collectTree(tree, out) {
    if (!tree) return;
    var ch = tree.children || [];
    ch.forEach(function (c) {
      if (c.type === 'dir') { out.push(c); collectTree(c, out); }
      else out.push(c);
    });
  }

  function globMatch(name, pat) {
    if (!pat) return true;
    var p = String(pat);
    if (p.indexOf('*') === -1 && p.indexOf('?') === -1) return String(name).toLowerCase().indexOf(p.toLowerCase()) >= 0;
    var re = new RegExp('^' + p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i');
    return re.test(String(name));
  }

  function fmtMatches(res) {
    var matches = (res && res.matches) || [];
    if (!matches.length) return '（无匹配）';
    var lines = matches.map(function (m) {
      return m.path + ':' + (m.line || 1) + (m.column ? ':' + m.column : '') + ': ' + String(m.text == null ? '' : m.text).slice(0, 300);
    });
    if (res && res.truncated) lines.push('…（结果已截断）');
    return lines.join('\n');
  }

  function fmtSnapshots(list) {
    if (!list || !list.length) return '（暂无快照）';
    return list.map(function (s) {
      return (s.id || '?') + '  ' + (s.createdAt || '').replace('T', ' ').slice(0, 19) + '  ' + (s.label || '') + '  (文件 ' + (s.fileCount || 0) + ')';
    }).join('\n');
  }

  function fmtStat(n) {
    if (!n) return '（无）';
    var lines = [
      'path: ' + (n.path || ''),
      'type: ' + (n.type || ''),
      'name: ' + (n.name || ''),
      'parent: ' + (n.parent || ''),
      'size: ' + (n.size || 0) + ' (' + fmtSize(n.size || 0) + ')',
      'mime: ' + (n.mime || ''),
      'encoding: ' + (n.encoding || ''),
      'version: ' + (n.version == null ? '' : n.version),
      'createdAt: ' + (n.createdAt || ''),
      'updatedAt: ' + (n.updatedAt || '')
    ];
    return lines.join('\n');
  }

  /* 测试/job 结果格式化（test.run 同步结果或 jobs.result 包装）。 */
  function fmtTestResult(res) {
    if (!res || typeof res !== 'object') return '（无结果）';
    var jobState = res.state || '';
    var jobError = res.error || '';
    if (res.result && typeof res.result === 'object') res = res.result;
    if (res.files || res.total != null || res.passed != null) {
      var files = res.files || [];
      var lines = [];
      var total = (res.total != null) ? res.total : 0;
      var passed = (res.passed != null) ? res.passed : 0;
      var head = (res.ok === false ? '测试失败' : '测试通过') + '：' + passed + '/' + total + ' 通过';
      if (res.timedOut) head += '（超时）';
      if (res.durationMs != null) head += ' · ' + res.durationMs + 'ms';
      lines.push(head);
      files.forEach(function (f) {
        var ft = (f.passed || 0) + '/' + ((f.passed || 0) + (f.failed || 0));
        lines.push((f.ok ? '✔ ' : '✘ ') + (f.path || '?') + '  ' + ft + (f.durationMs != null ? '  ' + f.durationMs + 'ms' : '') + (f.timedOut ? '  超时' : ''));
        if (f.error) lines.push('  ' + String(f.error).split('\n')[0]);
        (f.tests || []).forEach(function (t) {
          if (!t.ok) lines.push('  ✘ ' + (t.name || '?') + (t.error ? '：' + String(t.error).split('\n')[0] : ''));
        });
      });
      if (!files.length && res.error) lines.push(String(res.error));
      return lines.join('\n');
    }
    var out = 'job 状态：' + (jobState || '?');
    if (jobError) out += '\n错误：' + jobError;
    if (res.note) out += '\n' + res.note;
    return out;
  }

  /* ---------- 命令实现 ---------- */

  async function runCommand(raw) {
    var toks = tokenize(raw);
    if (!toks.length) return null;
    var cmd = toks[0].toLowerCase();
    var rest = toks.slice(1);
    var ws = getWs();
    C.ws = ws;
    var tool, res;

    if (cmd === 'help' || cmd === '?') return HELP;

    if (cmd === 'clear') { clearLog(); return null; }

    if (cmd === 'pwd') {
      return '空间: ' + ws + '  当前路径: ' + (C.cwd || '/') + '（工作区根 = /）';
    }

    if (cmd === 'cd') {
      var np = resolve(rest[0] || '/');
      var st = await wsCall('stat', { ws: ws, path: np }, true);
      if (st.type !== 'dir') throw S.mkErr('ENOTDIR', np + ' 不是目录');
      C.cwd = np;
      return '当前路径: ' + C.cwd;
    }

    if (cmd === 'ls') {
      var lp = resolve(rest[0] || C.cwd);
      var st2 = null;
      try { st2 = await wsCall('stat', { ws: ws, path: lp }, true); } catch (e) { st2 = null; }
      if (st2 && st2.type === 'file') return fmtNodeLine(st2);
      var nodes = await wsCall('list', { ws: ws, path: lp }, true);
      if (!nodes || !nodes.length) return '（空目录）';
      return nodes.map(fmtNodeLine).join('\n');
    }

    if (cmd === 'tree') {
      var tp = rest[0] && rest[0].charAt(0) !== '-' && !/^\d+$/.test(rest[0]) ? resolve(rest[0]) : C.cwd;
      var depth = 0;
      rest.forEach(function (x) { if (/^\d+$/.test(x)) depth = Number(x); });
      var tree = await wsCall('tree', { ws: ws, path: tp }, true);
      if (tree && !tree.name) tree.name = baseName(tree.path || tp);
      var body = fmtTreeText(tree, '');
      if (depth > 0) {
        var kept = [];
        var walk = function (node, d, prefix) {
          (node.children || []).forEach(function (c, i, arr) {
            var last = i === arr.length - 1;
            kept.push(prefix + (last ? '└─ ' : '├─ ') + (c.name || baseName(c.path || '')) + (c.type === 'dir' ? '/' : '  ' + fmtSize(c.size || 0)));
            if (c.type === 'dir' && d < depth) walk(c, d + 1, prefix + (last ? '   ' : '│  '));
          });
        };
        walk(tree, 1, '');
        body = kept.join('\n');
      }
      return (tp === '/' ? '/' : tp) + '\n' + (body || '（空目录）');
    }

    if (cmd === 'cat') {
      if (!rest[0]) throw S.mkErr('EINVAL', '用法: cat <path>');
      var rp = resolve(rest[0]);
      var rr = await wsCall('read', { ws: ws, path: rp }, true);
      if (rr && rr.encoding === 'dataurl') {
        var clen = (rr.contentLength != null) ? rr.contentLength : String(rr.content || '').length;
        return '[非文本/data-url 内容，长度 ' + clen + ' 字符；cat 不显示 base64 正文，图片请用预览] ' + rp;
      }
      return rr && rr.content != null ? String(rr.content) : '';
    }

    if (cmd === 'head' || cmd === 'tail') {
      var n = 10, fp = null;
      rest.forEach(function (x) {
        if (/^-?\d+$/.test(x)) n = Math.max(1, Number(x));
        else if (!fp) fp = x;
      });
      if (!fp) throw S.mkErr('EINVAL', '用法: ' + cmd + ' <path> [n]');
      var hres = await wsCall('read', { ws: ws, path: resolve(fp) }, true);
      if (hres && hres.encoding === 'dataurl') {
        var hlen = (hres.contentLength != null) ? hres.contentLength : String(hres.content || '').length;
        return '[非文本/data-url 内容，不支持 ' + cmd + '；长度 ' + hlen + ' 字符] ' + resolve(fp);
      }
      var lines = String(hres && hres.content != null ? hres.content : '').split(/\r?\n/);
      var picked = cmd === 'head' ? lines.slice(0, n) : lines.slice(Math.max(0, lines.length - n));
      return picked.join('\n') + '\n（共 ' + lines.length + ' 行，显示 ' + picked.length + ' 行）';
    }

    if (cmd === 'stat') {
      if (!rest[0]) throw S.mkErr('EINVAL', '用法: stat <path>');
      var sr = await wsCall('stat', { ws: ws, path: resolve(rest[0]) }, true);
      return fmtStat(sr);
    }

    if (cmd === 'find') {
      var fpath = C.cwd, fpat = '';
      if (rest.length === 1) {
        if (rest[0].charAt(0) === '/') fpath = resolve(rest[0]); else fpat = rest[0];
      } else if (rest.length >= 2) { fpath = resolve(rest[0]); fpat = rest[1]; }
      var ftree = await wsCall('tree', { ws: ws, path: fpath }, true);
      var all = [];
      collectTree(ftree, all);
      var hits = all.filter(function (node) {
        var nm = node.name || baseName(node.path || '');
        return globMatch(nm, fpat) || globMatch(node.path || '', fpat);
      });
      if (!hits.length) return '（未找到匹配 ' + (fpat || '*') + '）';
      return hits.map(function (x) { return (x.type === 'dir' ? 'd ' : '- ') + (x.path || x.name) + (x.type === 'dir' ? '/' : '  ' + fmtSize(x.size || 0)); }).join('\n') + '\n共 ' + hits.length + ' 项';
    }

    if (cmd === 'grep') {
      if (!rest[0]) throw S.mkErr('EINVAL', '用法: grep <pattern> [path]');
      var gp = rest[0];
      var gpath = rest[1] ? resolve(rest[1]) : C.cwd;
      res = await wsCall('search', { ws: ws, query: gp, path: gpath, regex: false, caseSensitive: false, max: 200 }, true);
      return fmtMatches(res);
    }

    if (cmd === 'glob') {
      if (!rest[0]) throw S.mkErr('EINVAL', '用法: glob <pattern> [dir]（如 **/*.js 或 src/**/*.ts）');
      tool = findTool('glob', ['glob']);
      if (!tool) throw S.mkErr('EIO', '工具未注册：workspace.glob');
      var gdir = rest[1] ? resolve(rest[1]) : (C.cwd || '/');
      res = await callTool(tool, { ws: ws, pattern: rest[0], dir: gdir });
      var gpaths = (res && res.paths) || [];
      if (!gpaths.length) return '（未找到匹配 ' + rest[0] + '）';
      return gpaths.join('\n') + '\n共 ' + gpaths.length + ' 个文件';
    }

    if (cmd === 'mkdir') {
      if (!rest[0]) throw S.mkErr('EINVAL', '用法: mkdir <path>');
      tool = findTool('mkdir');
      if (!tool) throw S.mkErr('EIO', '工具未注册：workspace.mkdir');
      res = await callTool(tool, { ws: ws, path: resolve(rest[0]) });
      return '已创建目录 ' + ((res && res.path) || resolve(rest[0]));
    }

    if (cmd === 'write') {
      if (rest.length < 1) throw S.mkErr('EINVAL', '用法: write <path> <content...>（content 可用引号/\\n 表示换行）');
      var wp = resolve(rest[0]);
      var content = unescapeText(rest.slice(1).join(' '));
      if (rest.length === 1) content = '';
      tool = findTool('write');
      if (!tool) throw S.mkErr('EIO', '工具未注册：workspace.write');
      // 工具层要求覆写已有文件必须带 expectedVersion（或 overwrite:true）；命令台先取当前 version。
      var wargs = { ws: ws, path: wp, content: content };
      try {
        var wst = await wsCall('stat', { ws: ws, path: wp }, true);
        if (wst && wst.type === 'file' && wst.version != null) wargs.expectedVersion = wst.version;
      } catch (eWst) { /* 文件不存在：按新文件创建 */ }
      res = await callTool(tool, wargs);
      return '已写入 ' + wp + '（version ' + ((res && res.version) || '?') + '，' + fmtSize((res && res.size) || 0) + '）';
    }

    if (cmd === 'patch') {
      if (rest.length < 3) throw S.mkErr('EINVAL', '用法: patch <path> <oldText> <newText>（带空格用引号）');
      var pp = resolve(rest[0]);
      tool = findTool('patch');
      if (!tool) throw S.mkErr('EIO', '工具未注册：workspace.patch');
      res = await callTool(tool, { ws: ws, path: pp, oldText: rest[1], newText: rest[2] });
      return '已替换 ' + pp + '（version ' + ((res && res.version) || '?') + '）';
    }

    if (cmd === 'mv') {
      if (rest.length < 2) throw S.mkErr('EINVAL', '用法: mv <from> <to>');
      tool = findTool('move', ['mv', 'rename']);
      if (!tool) throw S.mkErr('EIO', '工具未注册：workspace.move');
      res = await callTool(tool, { ws: ws, from: resolve(rest[0]), to: resolve(rest[1]), overwrite: false });
      return '已移动 ' + resolve(rest[0]) + ' → ' + ((res && res.path) || resolve(rest[1]));
    }

    if (cmd === 'cp' || cmd === 'copy') {
      if (rest.length < 2) throw S.mkErr('EINVAL', '用法: cp <from> <to>（写，需审批）');
      tool = findTool('copy', ['cp', 'copy']);
      if (!tool) throw S.mkErr('EIO', '工具未注册：workspace.copy');
      var cFrom = resolve(rest[0]);
      var cTo = resolve(rest[1]);
      res = await callTool(tool, { ws: ws, from: cFrom, to: cTo, overwrite: false });
      return '已复制 ' + cFrom + ' → ' + ((res && res.path) || cTo);
    }

    if (cmd === 'rm') {
      var recursive = false;
      var rargs = [];
      rest.forEach(function (x) { if (x === '-r' || x === '-rf' || x === '--recursive') recursive = true; else rargs.push(x); });
      if (!rargs[0]) throw S.mkErr('EINVAL', '用法: rm <path> [-r]');
      var rmPath = resolve(rargs[0]);
      tool = findTool('delete', ['rm', 'del']);
      if (!tool) throw S.mkErr('EIO', '工具未注册：workspace.delete');
      res = await callTool(tool, { ws: ws, path: rmPath, recursive: recursive });
      return '已删除 ' + rmPath;
    }

    if (cmd === 'snapshot') {
      var label = rest.join(' ') || '';
      tool = findTool('snapshot');
      if (tool) res = await callTool(tool, { ws: ws, label: label });
      else res = await DT.workspace.snapshot(ws, label);
      return '已创建快照 ' + ((res && res.id) || '?') + '：' + ((res && res.label) || label) + '（' + ((res && res.files && res.files.length) || 0) + ' 项）';
    }

    if (cmd === 'snapshots') {
      tool = findTool('snapshots', ['listSnapshots']);
      if (tool) res = await callTool(tool, { ws: ws });
      else res = await DT.workspace.listSnapshots(ws);
      return fmtSnapshots(res);
    }

    if (cmd === 'restore') {
      if (!rest[0]) throw S.mkErr('EINVAL', '用法: restore <snapshotId>');
      tool = findTool('restore');
      if (!tool) throw S.mkErr('EIO', '工具未注册：workspace.restore');
      res = await callTool(tool, { ws: ws, id: rest[0] });
      return '已从快照 ' + ((res && res.id) || rest[0]) + ' 恢复 ' + ((res && res.restored) || 0) + ' 项（新建 ' + ((res && res.created) || 0) + '，覆盖 ' + ((res && res.replaced) || 0) + '，移除 ' + ((res && res.removed) || 0) + '）';
    }

    if (cmd === 'run') {
      var rp2 = rest[0] ? resolve(rest[0]) : null;
      if (rp2) {
        // 人类命令台的 run 走可见预览；AI/工具调 preview.run 走 headless，不会抢面板。
        if (DT.preview && typeof DT.preview.run === 'function') {
          res = await DT.preview.run(rp2, { silent: false, switchView: true });
        } else {
          tool = findTool('run', ['preview.run', 'run.preview']);
          if (!tool) throw S.mkErr('EIO', '预览服务 DT.preview 未就绪');
          res = await callTool(tool, tool.id === 'preview.run' ? { path: rp2 } : { ws: ws, path: rp2 });
        }
      } else {
        if (DT.workspaceUI && typeof DT.workspaceUI.runCurrent === 'function' && DT.workspaceUI.getCurrentPath && DT.workspaceUI.getCurrentPath()) {
          await DT.workspaceUI.runCurrent();
          res = { ok: true, path: DT.workspaceUI.getCurrentPath() };
        } else if (DT.preview && typeof DT.preview.refresh === 'function' && DT.preview.lastPath()) {
          res = await DT.preview.refresh();
        } else {
          throw S.mkErr('EINVAL', '当前未打开文件；用法: run [path]');
        }
      }
      var consoleLines = (DT.preview && typeof DT.preview.readConsole === 'function') ? DT.preview.readConsole() : [];
      var tailLines = consoleLines.slice(-12).map(function (l) {
        return (l.level === 'error' ? '[error] ' : l.level === 'warn' ? '[warn] ' : l.level === 'sys' ? '' : '[log] ') + l.text;
      }).join('\n');
      return '已运行 ' + ((res && res.path) || rp2 || '(当前文件)') + '，控制台 ' + consoleLines.length + ' 条' + (tailLines ? '\n' + tailLines : '');
    }

    if (cmd === 'test') {
      var tpaths = [];
      var tpattern = null;
      var tTimeout = null;
      rest.forEach(function (x) {
        if (/^\d+$/.test(x) && rest.length > 1) { tTimeout = Number(x); return; }
        if (x.indexOf('*') >= 0 || x.indexOf('?') >= 0) tpattern = x;
        else tpaths.push(resolve(x));
      });
      tool = findTool('test.run', ['test']);
      if (!tool) throw S.mkErr('EIO', '工具未注册：test.run');
      var targs = { ws: ws };
      if (tpaths.length) targs.paths = tpaths;
      if (tpattern) targs.pattern = tpattern;
      if (tTimeout != null) targs.timeoutMs = tTimeout;
      res = await callTool(tool, targs);
      return fmtTestResult(res);
    }

    if (cmd === 'jobs') {
      tool = findTool('jobs.list');
      if (!tool) throw S.mkErr('EIO', '工具未注册：jobs.list');
      res = await callTool(tool, {});
      var jlist = Array.isArray(res) ? res : ((res && res.jobs) || []);
      if (!Array.isArray(jlist)) jlist = [];
      if (!jlist.length) return '（暂无 job；test.run 传 async=true 可创建页内异步 job）';
      return jlist.map(function (j) {
        return (j.jobId || '?') + '  ' + (j.state || '?') + '  ' + (j.kind || '') + '  ' + (j.createdAt || '') + (j.timeoutMs ? '  timeout=' + j.timeoutMs + 'ms' : '');
      }).join('\n');
    }

    if (cmd === 'job') {
      if (!rest[0]) throw S.mkErr('EINVAL', '用法: job <jobId>');
      tool = findTool('jobs.result') || findTool('jobs.status');
      if (!tool) throw S.mkErr('EIO', '工具未注册：jobs.result/jobs.status');
      res = await callTool(tool, { jobId: rest[0] });
      return 'job ' + rest[0] + '：' + ((res && res.state) || '?') + '\n' + fmtTestResult(res);
    }

    if (cmd === 'cancel') {
      if (!rest[0]) throw S.mkErr('EINVAL', '用法: cancel <jobId>');
      tool = findTool('jobs.cancel');
      if (!tool) throw S.mkErr('EIO', '工具未注册：jobs.cancel');
      res = await callTool(tool, { jobId: rest[0] });
      return '已请求取消 job ' + rest[0] + '（当前状态：' + ((res && res.state) || '?') + '）';
    }

    if (cmd === 'pack') {
      tool = findTool('self', ['pack.self', 'pack.build']);
      if (tool) {
        res = await callTool(tool, {});
      } else if (DT.packUI && typeof DT.packUI.build === 'function') {
        var ok = await S.confirm({ title: '生成封测包', message: '将读取 _self 内核源码 + 当前工作区/设置/小模块并生成 HTML 自安装包，随后回环校验；不会自动执行。继续？', confirmText: '生成并校验' });
        if (!ok) return '已取消封测生成';
        res = await DT.packUI.build({ includeWorkspace: true, includeSettings: true, includeModules: true });
      } else {
        throw S.mkErr('EIO', '封测服务 DT.packUI / pack.self 未就绪');
      }
      if (res && res.ok) {
        return '封测通过：buildId=' + (res.buildId || '?') + '\nsourceHash=' + (res.sourceHash || '?') + '\nHTML ' + fmtSize(res.htmlSize || (res.parts && res.parts.htmlBytes) || 0) + ' · 回环校验通过；未自动执行。可到“封测”面板复制/下载。';
      }
      return '未生成可用 HTML：\n' + ((res && res.errors) || ['未知错误']).join('\n') + '\n可到“封测”面板下载 JSON 大包。';
    }

    throw S.mkErr('EINVAL', '未知命令: ' + cmd + '（输入 help 查看支持的命令）');
  }

  /* ---------- 执行与历史 ---------- */

  async function exec(raw) {
    raw = String(raw == null ? '' : raw).trim();
    if (!raw) return;
    var input = C.els.input;
    if (input) input.value = '';
    if (C.history.length === 0 || C.history[C.history.length - 1] !== raw) C.history.push(raw);
    if (C.history.length > 100) C.history.shift();
    C.hIndex = -1;
    C.draft = '';
    append('cmd', '> ' + raw);
    if (C.busy) { append('sys', '上一条命令仍在执行中，请稍候…'); return; }
    C.busy = true;
    setRunning(true);
    var startedAt = Date.now();
    var logOut = '';
    var logErr = '';
    try {
      var out = await runCommand(raw);
      if (out != null) { logOut = String(out); append('out', out); }
    } catch (e) {
      logErr = isCode(e, 'EAPPROVAL') ? ('未批准/已拒绝：' + errMsg(e)) : errMsg(e);
      append('err', logErr);
    } finally {
      C.busy = false;
      setRunning(false);
      try {
        if (DT.Logs && typeof DT.Logs.append === 'function') {
          DT.Logs.append('commands', {
            cmd: raw,
            ws: C.ws || getWs(),
            cwd: C.cwd || '/',
            ok: !logErr,
            output: logOut.slice(0, 3000),
            error: logErr.slice(0, 1500),
            ms: Date.now() - startedAt,
            actor: 'human'
          });
        }
      } catch (eLog) {}
    }
  }

  function setRunning(on) {
    if (C.els.runBtn) { C.els.runBtn.disabled = !!on; }
    if (C.els.input) C.els.input.setAttribute('aria-busy', on ? 'true' : 'false');
  }

  function historyMove(dir) {
    if (!C.history.length) return;
    var input = C.els.input;
    if (!input) return;
    if (C.hIndex === -1) {
      C.draft = input.value;
      C.hIndex = C.history.length;
    }
    if (dir < 0) C.hIndex = Math.max(0, C.hIndex - 1);
    else C.hIndex = Math.min(C.history.length, C.hIndex + 1);
    if (C.hIndex >= C.history.length) {
      input.value = C.draft || '';
    } else {
      input.value = C.history[C.hIndex] || '';
    }
    try { input.setSelectionRange(input.value.length, input.value.length); } catch (e) {}
  }

  function setWsCwd() {
    var ws = getWs();
    if (C.ws !== ws) { C.ws = ws; C.cwd = '/'; }
    if (C.els.wsHint) C.els.wsHint.textContent = '空间: ' + ws + ' · 路径: ' + (C.cwd || '/');
  }

  function buildDom(container) {
    var root = h('div', 'dt-cmd dt-stack');
    container.appendChild(root);
    C.root = root;

    var top = h('div', 'dt-cmd-top dt-card');
    var hint = h('div', 'dt-cmd-hint');
    var hintTitle = h('div', 'dt-cmd-hint-title', '命令台 · 与工作区/预览共用同一工具协议');
    var wsHint = h('div', 'dt-cmd-wshint dt-muted', '');
    var hintText = h('div', 'dt-cmd-hint-text dt-faint', '写/删/高级操作按设置里的审批策略（默认自动放行只记审计；可切写确认/只读）；读/测试/预览工具不弹。命令历史仅保存在内存（↑/↓ 浏览）。');
    hint.appendChild(hintTitle); hint.appendChild(wsHint); hint.appendChild(hintText);
    top.appendChild(hint);
    var quick = h('div', 'dt-cmd-quick');
    var bHelp = h('button', 'dt-btn sm', '帮助'); bHelp.type = 'button';
    bHelp.addEventListener('click', function () { exec('help'); });
    var bLs = h('button', 'dt-btn sm', 'ls'); bLs.type = 'button';
    bLs.addEventListener('click', function () { exec('ls'); });
    var bRun = h('button', 'dt-btn sm primary', '运行当前'); bRun.type = 'button';
    bRun.addEventListener('click', function () {
      var p = DT.workspaceUI && DT.workspaceUI.getCurrentPath ? DT.workspaceUI.getCurrentPath() : null;
      exec(p ? 'run ' + p : 'run');
    });
    var bPack = h('button', 'dt-btn sm', '封测'); bPack.type = 'button';
    bPack.addEventListener('click', function () { exec('pack'); });
    var bClear = h('button', 'dt-btn sm ghost', '清屏'); bClear.type = 'button';
    bClear.addEventListener('click', clearLog);
    [bHelp, bLs, bRun, bPack, bClear].forEach(function (b) { quick.appendChild(b); });
    top.appendChild(quick);
    root.appendChild(top);

    var out = h('div', 'dt-cmd-out dt-scroll dt-console');
    out.setAttribute('aria-live', 'polite');
    root.appendChild(out);

    var form = h('form', 'dt-cmd-form');
    form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      exec(C.els.input ? C.els.input.value : '');
    });
    var prompt = h('span', 'dt-cmd-prompt', '>');
    var input = h('input', 'dt-input dt-cmd-input');
    input.type = 'text';
    input.placeholder = '输入命令，如 ls / cat /index.html / run / write ...（help 查看全部）';
    input.setAttribute('autocomplete', 'off');
    input.setAttribute('autocapitalize', 'off');
    input.setAttribute('spellcheck', 'false');
    input.setAttribute('enterkeyhint', 'send');
    input.setAttribute('aria-label', '命令输入');
    input.addEventListener('keydown', function (ev) {
      if (ev.key === 'ArrowUp') { ev.preventDefault(); historyMove(-1); }
      else if (ev.key === 'ArrowDown') { ev.preventDefault(); historyMove(1); }
    });
    var runBtn = h('button', 'dt-btn primary dt-cmd-run', '执行'); runBtn.type = 'submit';
    form.appendChild(prompt); form.appendChild(input); form.appendChild(runBtn);
    root.appendChild(form);

    C.els = { top: top, hint: hint, wsHint: wsHint, out: out, input: input, form: form, runBtn: runBtn };
    C.entries = [];
    if (C.rendered) {
      append('sys', '命令台就绪。输入 help 查看命令。写/删操作会弹审批；不提供 idb/kv/ps/kill/>。');
    }
    C.rendered = true;
  }

  function onShowPanel() {
    if (!C.root) return;
    setWsCwd();
    if (C.els.input) {
      try { if (!C.els.input.disabled) C.els.input.focus(); } catch (e) {}
    }
  }

  function renderPanel(container) {
    if (!container) return;
    if (C.root && C.root.parentNode === container) return;
    C.rendered = false;
    C.entries = [];
    C.history = [];
    C.hIndex = -1;
    C.busy = false;
    C.ws = '';
    C.cwd = '/';
    buildDom(container);
    setWsCwd();
    append('sys', '命令台就绪。输入 help 查看命令。写/删操作会弹审批；不提供 idb/kv/ps/kill/>。');
  }

  var panelRegistered = false;
  function registerPanel() {
    if (panelRegistered) return;
    if (!DT.UI || typeof DT.UI.registerPanel !== 'function') return;
    panelRegistered = true;
    try {
      DT.UI.registerPanel({ id: 'commands', title: '命令台', order: 20, render: renderPanel, onShow: onShowPanel });
    } catch (e) {
      panelRegistered = false;
      try { if (typeof console !== 'undefined' && console.error) console.error('[devtool] registerPanel(commands) failed', e); } catch (e2) {}
    }
  }
  registerPanel();
  if (!panelRegistered) setTimeout(registerPanel, 0);

  DT.commands = { exec: exec, clear: clearLog, help: function () { return HELP; } };
})(DT);
