(function (DT) {
  'use strict';

  var MAX_FILES = 500;
  var MAX_BYTES = 32 * 1024 * 1024;
  var MAX_SELECTIONS = 200;
  var FLAGS_UTF8 = 0x0800;

  var MIME = {
    html: 'text/html', htm: 'text/html', css: 'text/css', js: 'text/javascript', mjs: 'text/javascript', cjs: 'text/javascript',
    json: 'application/json', md: 'text/markdown', markdown: 'text/markdown', txt: 'text/plain', xml: 'application/xml',
    svg: 'image/svg+xml', csv: 'text/csv', ts: 'text/plain', tsx: 'text/plain', jsx: 'text/plain', py: 'text/plain',
    sh: 'text/plain', yaml: 'text/yaml', yml: 'text/yaml', toml: 'text/plain', sql: 'text/plain', log: 'text/plain',
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp',
    avif: 'image/avif', ico: 'image/x-icon', pdf: 'application/pdf', zip: 'application/zip', gz: 'application/gzip',
    wasm: 'application/wasm', mp3: 'audio/mpeg', mp4: 'video/mp4', webm: 'video/webm'
  };

  function err(code, msg) {
    var e = new Error(msg || code);
    e.code = code;
    return e;
  }

  function textBytes(s) {
    return new TextEncoder().encode(String(s == null ? '' : s));
  }

  function extOf(name) {
    var base = String(name == null ? '' : name).slice(String(name == null ? '' : name).lastIndexOf('/') + 1);
    var i = base.lastIndexOf('.');
    return i > 0 ? base.slice(i + 1).toLowerCase() : '';
  }

  function mimeOf(name, fallback) {
    if (fallback) return String(fallback);
    return MIME[extOf(name)] || 'application/octet-stream';
  }

  function toBytes(data) {
    if (data == null) return new Uint8Array(0);
    if (typeof data === 'string') return textBytes(data);
    if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(data)) {
      return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    }
    if (typeof data === 'object' && typeof data.byteLength === 'number') {
      try { return new Uint8Array(data); } catch (e) {}
    }
    throw err('EINVAL', 'ZIP 条目数据必须是字符串或字节数组');
  }

  var CRC_TABLE = null;
  function crc32(bytes) {
    bytes = toBytes(bytes);
    if (!CRC_TABLE) {
      CRC_TABLE = new Int32Array(256);
      for (var n = 0; n < 256; n++) {
        var c = n;
        for (var k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        CRC_TABLE[n] = c;
      }
    }
    var crc = -1;
    for (var i = 0; i < bytes.length; i++) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ bytes[i]) & 0xFF];
    return (crc ^ -1) >>> 0;
  }

  function safeName(name) {
    var s = String(name == null ? '' : name).replace(/\\/g, '/');
    if (/[\u0000-\u001f\u007f]/.test(s)) throw err('EINVAL', 'ZIP 路径含控制字符: ' + s);
    if (/^[A-Za-z]:/.test(s)) throw err('EINVAL', 'ZIP 路径不能是绝对/盘符路径: ' + s);
    var parts = s.split('/');
    var out = [];
    for (var i = 0; i < parts.length; i++) {
      var p = parts[i];
      if (!p || p === '.') continue;
      if (p === '..') throw err('EINVAL', 'ZIP 路径不允许包含 ..: ' + s);
      out.push(p);
    }
    if (!out.length) throw err('EINVAL', 'ZIP 条目路径为空');
    return out.join('/');
  }

  function uniqueName(name, seen) {
    if (!seen[name]) return name;
    var cut = name.lastIndexOf('/');
    var dot = name.lastIndexOf('.');
    var base = (dot > cut + 1) ? name.slice(0, dot) : name;
    var ext = (dot > cut + 1) ? name.slice(dot) : '';
    var i = 1;
    var cand = base + ' (' + i + ')' + ext;
    while (seen[cand]) { i++; cand = base + ' (' + i + ')' + ext; }
    return cand;
  }

  function dosDateTime(d) {
    d = d || new Date();
    var year = d.getFullYear();
    if (year < 1980) year = 1980;
    var time = (d.getHours() << 11) | (d.getMinutes() << 5) | (Math.floor(d.getSeconds() / 2));
    var date = ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    return { time: time & 0xFFFF, date: date & 0xFFFF };
  }

  function build(entries, opts) {
    opts = opts || {};
    var maxFiles = opts.maxFiles | 0 || MAX_FILES;
    var maxBytes = opts.maxBytes | 0 || MAX_BYTES;
    var items = [];
    var seen = {};
    var total = 0;
    for (var i = 0; i < (entries || []).length; i++) {
      var e = entries[i];
      if (!e || e.dir) continue;
      var bytes = toBytes(e.data != null ? e.data : e.bytes);
      var name = uniqueName(safeName(e.name), seen);
      if (items.length >= maxFiles) throw err('ELIMIT', 'ZIP 文件数超过上限 ' + maxFiles + '（如需更多请分批）');
      total += bytes.length;
      if (total > maxBytes) throw err('ELIMIT', 'ZIP 总大小超过上限 ' + maxBytes + ' 字节（请缩小选择范围或分批）');
      seen[name] = 1;
      items.push({ name: name, bytes: bytes, nameBytes: textBytes(name), crc: crc32(bytes) });
    }
    var dt = dosDateTime(opts.date);
    var localSize = 0, centralSize = 0;
    for (var j = 0; j < items.length; j++) {
      localSize += 30 + items[j].nameBytes.length + items[j].bytes.length;
      centralSize += 46 + items[j].nameBytes.length;
    }
    var out = new Uint8Array(localSize + centralSize + 22);
    var view = new DataView(out.buffer);
    function u16(off, v) { view.setUint16(off, v & 0xFFFF, true); }
    function u32(off, v) { view.setUint32(off, v >>> 0, true); }
    function put(off, arr) { out.set(arr, off); return off + arr.length; }
    var off = 0;
    var offsets = [];
    for (var k = 0; k < items.length; k++) {
      var it = items[k];
      offsets.push(off);
      u32(off, 0x04034b50); off += 4;
      u16(off, 20); off += 2;
      u16(off, FLAGS_UTF8); off += 2;
      u16(off, 0); off += 2;
      u16(off, dt.time); off += 2;
      u16(off, dt.date); off += 2;
      u32(off, it.crc); off += 4;
      u32(off, it.bytes.length); off += 4;
      u32(off, it.bytes.length); off += 4;
      u16(off, it.nameBytes.length); off += 2;
      u16(off, 0); off += 2;
      off = put(off, it.nameBytes);
      off = put(off, it.bytes);
    }
    var cdStart = off;
    for (var m = 0; m < items.length; m++) {
      var item = items[m];
      u32(off, 0x02014b50); off += 4;
      u16(off, 20); off += 2;
      u16(off, 20); off += 2;
      u16(off, FLAGS_UTF8); off += 2;
      u16(off, 0); off += 2;
      u16(off, dt.time); off += 2;
      u16(off, dt.date); off += 2;
      u32(off, item.crc); off += 4;
      u32(off, item.bytes.length); off += 4;
      u32(off, item.bytes.length); off += 4;
      u16(off, item.nameBytes.length); off += 2;
      u16(off, 0); off += 2;
      u16(off, 0); off += 2;
      u16(off, 0); off += 2;
      u16(off, 0); off += 2;
      u32(off, 0); off += 4;
      u32(off, offsets[m]); off += 4;
      off = put(off, item.nameBytes);
    }
    var cdSize = off - cdStart;
    u32(off, 0x06054b50); off += 4;
    u16(off, 0); off += 2;
    u16(off, 0); off += 2;
    u16(off, items.length); off += 2;
    u16(off, items.length); off += 2;
    u32(off, cdSize); off += 4;
    u32(off, cdStart); off += 4;
    u16(off, 0); off += 2;
    return out;
  }

  function parseDataUrl(raw) {
    var s = String(raw == null ? '' : raw);
    var m = s.match(/^data:([^,]*),([\s\S]*)$/);
    if (!m) return null;
    var head = m[1] || '';
    var parts = head.split(';');
    var mime = parts[0] || 'application/octet-stream';
    var isB64 = false;
    for (var h = 1; h < parts.length; h++) {
      if (parts[h].trim().toLowerCase() === 'base64') { isB64 = true; break; }
    }
    if (isB64) {
      var bin;
      try { bin = atob(m[2].replace(/\s+/g, '')); } catch (e) { throw err('EINVAL', 'data URL base64 解码失败'); }
      var out = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return { bytes: out, mime: mime };
    }
    try { return { bytes: textBytes(decodeURIComponent(m[2])), mime: mime }; } catch (e2) {
      return { bytes: textBytes(m[2]), mime: mime };
    }
  }

  function relName(path) {
    return safeName(String(path == null ? '/' : path).replace(/^\/+/, ''));
  }

  async function collect(workspace, ws, selectedPaths, opts) {
    opts = opts || {};
    var maxFiles = opts.maxFiles | 0 || MAX_FILES;
    var maxBytes = opts.maxBytes | 0 || MAX_BYTES;
    var maxSelections = opts.maxSelections | 0 || MAX_SELECTIONS;
    var paths = [];
    var seenSel = {};
    for (var s = 0; s < (selectedPaths || []).length; s++) {
      var sp = String(selectedPaths[s] == null ? '' : selectedPaths[s]);
      if (!sp || sp === '/') sp = '/';
      if (!seenSel[sp]) { seenSel[sp] = 1; paths.push(sp); }
    }
    if (!paths.length) throw err('EINVAL', '未选择任何文件或目录');
    if (paths.length > maxSelections) throw err('ELIMIT', '选择项超过上限 ' + maxSelections + '，请减少后重试');

    var files = [];
    var seenFiles = {};
    var emptyDirs = 0;
    var total = 0;
    var stack = paths.slice().reverse();
    while (stack.length) {
      var p = stack.pop();
      var node;
      try { node = await workspace.stat(ws, p); } catch (e) {
        throw err(e && e.code ? e.code : 'ENOENT', '读取所选路径失败: ' + p + (e && e.message ? '（' + e.message + '）' : ''));
      }
      if (node && node.path) p = node.path;
      if (node.type === 'dir') {
        var children = await workspace.list(ws, p);
        if (!children || !children.length) { emptyDirs++; continue; }
        for (var c = children.length - 1; c >= 0; c--) {
          var ch = children[c];
          stack.push(ch.path || ((p === '/' ? '' : p) + '/' + (ch.name || '')));
        }
      } else {
        if (seenFiles[p]) continue;
        seenFiles[p] = 1;
        var size = Number(node.size) || 0;
        if (files.length >= maxFiles) throw err('ELIMIT', '所选文件数超过上限 ' + maxFiles + '（请缩小范围或分批下载）');
        total += size;
        if (total > maxBytes) throw err('ELIMIT', '所选文件总大小超过上限 ' + (maxBytes / 1024 / 1024).toFixed(0) + ' MB（请缩小范围或分批下载）');
        files.push({ path: p, name: relName(p), size: size, mime: node.mime || '', encoding: node.encoding || 'utf8' });
      }
    }
    files.sort(function (a, b) { return a.name < b.name ? -1 : (a.name > b.name ? 1 : 0); });
    return { files: files, totalBytes: total, emptyDirs: emptyDirs };
  }

  async function readEntries(workspace, ws, files, opts) {
    opts = opts || {};
    var maxBytes = opts.maxBytes | 0 || MAX_BYTES;
    var out = [];
    var total = 0;
    for (var i = 0; i < files.length; i++) {
      var f = files[i];
      var r = await workspace.read(ws, f.path);
      var content = r.content == null ? '' : r.content;
      var bytes, mime;
      if (r.encoding === 'dataurl') {
        var parsed = parseDataUrl(content);
        if (!parsed) throw err('EINVAL', '二进制文件不是有效的 data URL: ' + f.path);
        bytes = parsed.bytes;
        mime = parsed.mime || r.mime || 'application/octet-stream';
      } else {
        bytes = textBytes(content);
        mime = r.mime || f.mime || mimeOf(f.path || f.name);
      }
      total += bytes.length;
      if (total > maxBytes) throw err('ELIMIT', '所选文件总大小超过 ZIP 上限（请缩小范围或分批下载）');
      out.push({ name: f.name, bytes: bytes, mime: mime });
    }
    return out;
  }

  async function zipWorkspace(workspace, ws, selectedPaths, opts) {
    opts = opts || {};
    var plan = await collect(workspace, ws, selectedPaths, opts);
    var entries = await readEntries(workspace, ws, plan.files, opts);
    return {
      bytes: build(entries, opts),
      files: entries,
      totalBytes: plan.totalBytes,
      emptyDirs: plan.emptyDirs
    };
  }

  DT.Zip = {
    MAX_FILES: MAX_FILES, MAX_BYTES: MAX_BYTES, MAX_SELECTIONS: MAX_SELECTIONS,
    crc32: crc32, safeName: safeName, uniqueName: uniqueName, build: build,
    parseDataUrl: parseDataUrl, mimeOf: mimeOf, toBytes: toBytes, textBytes: textBytes,
    collect: collect, readEntries: readEntries, zipWorkspace: zipWorkspace
  };
})(DT);
