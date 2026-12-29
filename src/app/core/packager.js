(function (DT) {
  'use strict';

  if (!DT || typeof DT !== 'object') throw new Error('devtool packager.js requires DT');

  var HARD_MAX = 1000000;
  var DEFAULT_MAX = 950 * 1024;
  var WARN_SIZE = 800 * 1024;
  var PAYLOAD_SCHEMA = 'devtool-payload/1';
  var PACKAGE_SCHEMA = 'devtool-package/1';
  var B64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

  function makeErr(code, message) {
    if (typeof DT.makeError === 'function') return DT.makeError(code, message);
    var e = new Error(message || code);
    e.code = code;
    e.name = 'DevError';
    return e;
  }

  function enc(str) {
    return new TextEncoder().encode(String(str == null ? '' : str));
  }

  function b64encode(str) {
    var bytes = enc(str);
    var bin = '';
    var step = 0x8000;
    for (var i = 0; i < bytes.length; i += step) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
    }
    return btoa(bin);
  }

  function b64decode(b64) {
    if (typeof b64 !== 'string') throw makeErr('EINVAL', 'base64 不是字符串');
    var clean = b64.replace(/\s+/g, '');
    if (!B64_RE.test(clean)) throw makeErr('EINVAL', 'base64 含非法字符');
    var bin = atob(clean);
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  }

  function hex(bytes) {
    var out = '';
    for (var i = 0; i < bytes.length; i++) out += ('0' + bytes[i].toString(16)).slice(-2);
    return out;
  }

  function subtle() {
    return (typeof crypto !== 'undefined' && crypto && crypto.subtle) ? crypto.subtle : null;
  }

  async function hashText(str) {
    var s = subtle();
    if (!s || typeof s.digest !== 'function') {
      throw makeErr('EIO', '当前环境无 crypto.subtle，无法计算 SHA-256（需要 https/localhost）');
    }
    var buf = await s.digest('SHA-256', enc(str));
    return hex(new Uint8Array(buf));
  }

  function canonicalSource(source) {
    if (!source || typeof source !== 'object') throw makeErr('EINVAL', 'source 缺失');
    return JSON.stringify(Object.keys(source).sort().map(function (k) { return [k, source[k]]; }));
  }

  async function computeSourceHash(source) {
    return hashText(canonicalSource(source));
  }

  function makeBuildId(name, version, sourceHash) {
    return String(name || 'devtool') + '@' + String(version || '0.1.0') + '+' + String(sourceHash || '').slice(0, 12);
  }

  function validateName(name, version) {
    var errors = [];
    if (!/^[A-Za-z0-9._-]+$/.test(String(name || ''))) errors.push('manifest.name 只允许字母数字 . _ -');
    if (!/^[A-Za-z0-9._+-]+$/.test(String(version || ''))) errors.push('manifest.version 只允许字母数字 . _ + -');
    return errors;
  }

  function validateManifest(manifest) {
    var errors = [];
    if (!manifest || typeof manifest !== 'object') return ['manifest 缺失'];
    validateName(manifest.name, manifest.version).forEach(function (e) { errors.push(e); });
    if (!Array.isArray(manifest.appOrder) || !manifest.appOrder.length) errors.push('manifest.appOrder 为空');
    if (!manifest.boot || typeof manifest.boot !== 'object') errors.push('manifest.boot 缺失');
    else {
      ['shell', 'launcher', 'topBoot'].forEach(function (k) {
        if (!manifest.boot[k] || typeof manifest.boot[k] !== 'string') errors.push('manifest.boot.' + k + ' 缺失');
      });
    }
    if (!Array.isArray(manifest.css)) errors.push('manifest.css 缺失');
    return errors;
  }

  function checkSourceFiles(source, manifest) {
    var errors = [];
    if (!source || typeof source !== 'object') return ['source 缺失'];
    Object.keys(source).forEach(function (k) {
      if (typeof source[k] !== 'string') errors.push('source[' + k + '] 不是字符串');
      if (/^\/|\.\.\//.test(k)) errors.push('source key 必须是无前导 /、无 .. 的相对路径: ' + k);
    });
    (manifest.appOrder || []).forEach(function (k) {
      if (typeof source[k] !== 'string') errors.push('appOrder 缺少 source: ' + k);
    });
    (manifest.css || []).forEach(function (k) {
      if (typeof source[k] !== 'string') errors.push('css 缺少 source: ' + k);
    });
    if (manifest.boot) {
      ['shell', 'launcher', 'topBoot'].forEach(function (k) {
        if (manifest.boot[k] && typeof source[manifest.boot[k]] !== 'string') errors.push('boot 缺少 source: ' + manifest.boot[k]);
      });
    }
    return errors;
  }

  function byteSize(html) {
    return new TextEncoder().encode(String(html || '')).length;
  }

  // 把任意文本编码成可安全放进 <script> 的 JS 字符串字面量：
  // JSON.stringify 负责引号/反斜杠/换行；再转义会被 HTML 解析器或 JS 误判的字符。
  function jsStringLiteral(text) {
    return JSON.stringify(String(text))
      .replace(/</g, '\\u003c')
      .replace(/`/g, '\\u0060')
      .replace(/\u2028/g, '\\u2028')
      .replace(/\u2029/g, '\\u2029');
  }

  function fillShell(shellTemplate, launcher, payload, topBootJson, guard) {
    var html = String(shellTemplate);
    var map = {
      __PAYLOAD_JSON__: payload.payloadJson,
      __TOPBOOT_JSON__: topBootJson,
      __BUILD_ID__: payload.buildId,
      __LAUNCHER_JS__: launcher
    };
    Object.keys(map).forEach(function (ph) {
      if (html.indexOf(ph) === -1) throw makeErr('EINVAL', 'shell 模板缺少占位符: ' + ph);
    });
    // 单次替换：payload/topBoot/源码里出现的占位符字样是内容，不能被继续替换。
    return html.replace(/__(?:PAYLOAD_JSON|TOPBOOT_JSON|BUILD_ID|LAUNCHER_JS)__/g, function (ph) {
      return map[ph];
    });
  }

  async function buildArtifact(opts) {
    opts = opts || {};
    var source = opts.source;
    var manifest = opts.manifest;
    var shellTemplate = opts.shellTemplate;
    var launcher = opts.launcher;
    var topBoot = opts.topBoot;
    var extras = opts.extras || {};
    var maxBytes = Math.min(Number(opts.maxBytes) || DEFAULT_MAX, HARD_MAX);
    var errors = validateManifest(manifest).concat(checkSourceFiles(source, manifest));
    if (typeof shellTemplate !== 'string') errors.push('shellTemplate 缺失');
    if (typeof launcher !== 'string') errors.push('launcher 缺失');
    if (typeof topBoot !== 'string') errors.push('topBoot 缺失');
    if (typeof launcher === 'string' && /<\/script/i.test(launcher)) errors.push('launcher 不能包含 </script');
    if (typeof topBoot === 'string' && /<\/script/i.test(topBoot)) errors.push('topBoot 不能包含 </script');
    if (errors.length) throw makeErr('EINVAL', '打包输入非法: ' + errors.join('; '));
    if (typeof shellTemplate !== 'string' || !/^\s*<!DOCTYPE html>/i.test(shellTemplate)) {
      throw makeErr('EINVAL', 'shell 模板必须以 <!DOCTYPE html> 开头');
    }

    var sourceHash = await computeSourceHash(source);
    var buildId = makeBuildId(manifest.name, manifest.version, sourceHash);
    var payload = {
      schema: PAYLOAD_SCHEMA,
      name: manifest.name,
      version: manifest.version,
      buildId: buildId,
      sourceHash: sourceHash,
      builtAt: opts.builtAt || new Date().toISOString(),
      source: source,
      manifest: manifest,
      extras: extras
    };
    var payloadJson = JSON.stringify(payload);
    var payloadJsonLiteral = jsStringLiteral(payloadJson);
    var topBootJsonLiteral = jsStringLiteral(topBoot);
    var packed = {
      buildId: buildId,
      sourceHash: sourceHash,
      payloadJson: payloadJsonLiteral
    };
    var html = fillShell(shellTemplate, launcher, packed, topBootJsonLiteral, null);
    var size = byteSize(html);
    if (size > maxBytes) {
      throw makeErr('ELIMIT', '打包结果 ' + size + ' 字节超过上限 ' + maxBytes + ' 字节；请裁剪内容或改用 JSON 包');
    }
    var warnings = [];
    if (size > WARN_SIZE) warnings.push('打包结果 ' + size + ' 字节，超过 800KB 预警线（剪贴板/浏览器风险区）');

    // 回环校验：从最终 HTML 解回 payload，逐文件比对 + sourceHash/buildId 校验。
    var v = await verifyArtifact(html, { maxBytes: maxBytes });
    if (!v.ok) {
      throw makeErr('EIO', '打包回环校验失败: ' + (v.errors || []).join('; '));
    }
    return {
      html: html,
      size: size,
      payload: payload,
      payloadJson: payloadJson,
      parts: { shellTemplate: shellTemplate, launcher: launcher, topBoot: topBoot },
      warnings: warnings.concat(v.warnings || [])
    };
  }

  // 只认行首的常量声明，避免把 payload 源码文本里出现的同名片段误当成声明。
  function extractJsonStringConsts(html, name) {
    var out = [];
    var re = new RegExp('^[ \\t]*const\\s+' + name + '\\s*=\\s*', 'gm');
    var m;
    while ((m = re.exec(html)) !== null) {
      var i = m.index + m[0].length;
      if (html.charAt(i) !== '"') continue;
      var j = i + 1;
      var closed = false;
      while (j < html.length) {
        var ch = html.charAt(j);
        if (ch === '\\') { j += 2; continue; }
        if (ch === '"') { closed = true; break; }
        if (ch === '\n' || ch === '\r') break;
        j++;
      }
      if (!closed) continue;
      out.push({ literal: html.slice(i, j + 1), start: i, end: j + 1 });
      re.lastIndex = j + 1;
    }
    return out;
  }

  function stripConstStringValues(html, names) {
    var spans = [];
    names.forEach(function (name) {
      extractJsonStringConsts(html, name).forEach(function (c) { spans.push(c); });
    });
    spans.sort(function (a, b) { return b.start - a.start; });
    var out = html;
    spans.forEach(function (c) { out = out.slice(0, c.start) + out.slice(c.end); });
    return out;
  }

  function checkSafeJsonLiteral(literal, label, errors) {
    if (literal.indexOf('<') !== -1) errors.push(label + ' 未把 < 转义为 \\u003c');
    if (literal.indexOf('`') !== -1) errors.push(label + ' 未转义反引号');
    if (/[\u2028\u2029]/.test(literal)) errors.push(label + ' 未转义 U+2028/U+2029');
    if (/[\r\n]/.test(literal)) errors.push(label + ' 含原始换行');
  }

  function validateArtifact(html, opts) {
    opts = opts || {};
    var maxBytes = Math.min(Number(opts.maxBytes) || DEFAULT_MAX, HARD_MAX);
    var errors = [];
    var warnings = [];
    var size = 0;
    var payload = null;
    try {
      if (typeof html !== 'string') { errors.push('html 不是字符串'); return { ok: false, errors: errors, warnings: warnings, size: 0, payload: null }; }
      size = byteSize(html);
      if (!/^\s*<!DOCTYPE html>/i.test(html)) errors.push('HTML 未以 <!DOCTYPE html> 开头');
      if (html.indexOf('```') !== -1) errors.push('HTML 包含三反引号（会破坏宿主独立 HTML 判定/壳）');
      if (/[\u2028\u2029]/.test(html)) errors.push('HTML 含未转义的 U+2028/U+2029');
      var closeCount = (html.match(/<\/script/gi) || []).length;
      if (closeCount !== 1) errors.push('HTML 中 </script 数量应为 1，实际 ' + closeCount);
      // payload/topBoot 常量内部是完整源码文本，里面的占位符/旧常量字样属于内容；
      // 去掉这两个字符串字面量后再检查模板/launcher 是否残留占位符。
      var scanHtml = stripConstStringValues(html, ['__DT_PAYLOAD_JSON__', '__DT_TOPBOOT_JSON__']);
      ['__PAYLOAD_JSON__', '__TOPBOOT_JSON__', '__PAYLOAD_B64__', '__TOPBOOT_B64__', '__LAUNCHER_JS__', '__BUILD_ID__'].forEach(function (ph) {
        if (scanHtml.indexOf(ph) !== -1) errors.push('残留占位符: ' + ph);
      });
      if (/const\s+__DT_PAYLOAD_B64__/.test(scanHtml)) errors.push('不再接受旧 base64 常量 __DT_PAYLOAD_B64__（已改为 raw JSON）');
      if (/const\s+__DT_TOPBOOT_B64__/.test(scanHtml)) errors.push('不再接受旧 base64 常量 __DT_TOPBOOT_B64__（已改为 raw JSON）');
      if (size > maxBytes) errors.push('文件 ' + size + ' 字节超过上限 ' + maxBytes + '（1MB 红线/950KB 目标）');
      if (size > WARN_SIZE) warnings.push('文件 ' + size + ' 字节，超过 800KB 预警线');
      var pList = extractJsonStringConsts(html, '__DT_PAYLOAD_JSON__');
      if (pList.length !== 1) errors.push('__DT_PAYLOAD_JSON__ 常量应恰好出现 1 次，实际 ' + pList.length);
      else {
        try {
          checkSafeJsonLiteral(pList[0].literal, '__DT_PAYLOAD_JSON__', errors);
          payload = JSON.parse(JSON.parse(pList[0].literal));
          if (!payload || payload.schema !== PAYLOAD_SCHEMA) errors.push('payload.schema 非法');
          if (payload && (!payload.source || typeof payload.source !== 'object')) errors.push('payload.source 缺失');
          if (payload && (!payload.manifest || typeof payload.manifest !== 'object')) errors.push('payload.manifest 缺失');
          if (payload && !/^[0-9a-f]{64}$/.test(String(payload.sourceHash || ''))) errors.push('payload.sourceHash 非 64 位小写 hex');
          if (payload && payload.buildId !== makeBuildId(payload.name, payload.version, payload.sourceHash || '')) errors.push('payload.buildId 与 sourceHash 不一致');
          if (payload && payload.source) {
            checkSourceFiles(payload.source, payload.manifest || {}).forEach(function (e) { errors.push(e); });
          }
        } catch (e) { errors.push('payload JSON 解析失败: ' + e.message); }
      }
      var tList = extractJsonStringConsts(html, '__DT_TOPBOOT_JSON__');
      if (tList.length !== 1) errors.push('__DT_TOPBOOT_JSON__ 常量应恰好出现 1 次，实际 ' + tList.length);
      else {
        try {
          checkSafeJsonLiteral(tList[0].literal, '__DT_TOPBOOT_JSON__', errors);
          if (!JSON.parse(tList[0].literal).trim()) errors.push('topBoot 内容为空');
        } catch (e) { errors.push('topBoot JSON 解析失败: ' + e.message); }
      }
      if (/const\s+__DT_LAUNCHER__/.test(html)) errors.push('不应出现未解析 launcher 常量');
    } catch (e) {
      errors.push('校验异常: ' + (e && e.message ? e.message : e));
    }
    return { ok: errors.length === 0, errors: errors, warnings: warnings, size: size, payload: payload };
  }

  async function verifyArtifact(html, opts) {
    opts = opts || {};
    var base = validateArtifact(html, opts);
    var errors = base.errors.slice();
    var warnings = base.warnings.slice();
    var payload = base.payload;
    if (errors.length === 0 && payload) {
      try {
        var recomputed = await computeSourceHash(payload.source);
        if (recomputed !== payload.sourceHash) errors.push('sourceHash 不匹配：重算 ' + recomputed.slice(0, 12) + ' ≠ payload ' + String(payload.sourceHash || '').slice(0, 12));
        if (payload.buildId !== makeBuildId(payload.name, payload.version, recomputed)) errors.push('buildId 与重算 sourceHash 不一致');
      } catch (e) {
        errors.push('sourceHash 校验失败: ' + (e && e.message ? e.message : e));
      }
    }
    return { ok: errors.length === 0, errors: errors, warnings: warnings, size: base.size, payload: errors.length ? null : payload };
  }

  function canonicalJsonForFiles(files) {
    if (!files || typeof files !== 'object') throw makeErr('EINVAL', 'files 缺失');
    return JSON.stringify(Object.keys(files).sort().map(function (k) { return [k, files[k]]; }));
  }

  async function buildJsonPackage(opts) {
    opts = opts || {};
    var kind = String(opts.kind || 'module');
    var name = String(opts.name || 'unnamed');
    var version = String(opts.version || '0.1.0');
    var files = opts.files;
    if (!files || typeof files !== 'object' || Array.isArray(files)) throw makeErr('EINVAL', 'files 必须是 {path: content} 对象');
    Object.keys(files).forEach(function (k) {
      if (typeof files[k] !== 'string') throw makeErr('EINVAL', 'JSON 包 files[' + k + '] 必须是字符串内容（二进制用 data URL）');
    });
    var checksum = await hashText(canonicalJsonForFiles(files));
    var pkg = {
      schema: PACKAGE_SCHEMA,
      kind: kind,
      name: name,
      version: version,
      createdAt: opts.createdAt || new Date().toISOString(),
      checksum: checksum,
      files: files,
      meta: opts.meta || {},
      extras: opts.extras || {}
    };
    var json = JSON.stringify(pkg, null, 2);
    var size = byteSize(json);
    var warnings = [];
    if (size > 1 * 1024 * 1024) warnings.push('JSON 包 ' + size + ' 字节，超过 1MB：不可粘贴，必须用下载 + 安装器导入');
    return { json: json, size: size, package: pkg, checksum: checksum, warnings: warnings };
  }

  async function validateJsonPackage(input) {
    var errors = [];
    var pkg = input;
    try {
      if (typeof input === 'string') pkg = JSON.parse(input);
      if (!pkg || typeof pkg !== 'object') return { ok: false, errors: ['JSON 包不是对象'], warnings: [], size: 0, package: null };
      if (pkg.schema !== PACKAGE_SCHEMA) errors.push('schema 不是 ' + PACKAGE_SCHEMA);
      if (!pkg.kind) errors.push('kind 缺失');
      if (!pkg.name || !pkg.version) errors.push('name/version 缺失');
      if (!pkg.files || typeof pkg.files !== 'object' || Array.isArray(pkg.files)) errors.push('files 缺失/非法');
      else {
        Object.keys(pkg.files).forEach(function (k) {
          if (typeof pkg.files[k] !== 'string') errors.push('files[' + k + '] 不是字符串');
        });
        if (errors.length === 0) {
          var recomputed = await hashText(canonicalJsonForFiles(pkg.files));
          if (recomputed !== pkg.checksum) errors.push('checksum 不匹配：重算 ' + recomputed.slice(0, 12) + ' ≠ ' + String(pkg.checksum || '').slice(0, 12));
        }
      }
    } catch (e) {
      errors.push('JSON 包解析失败: ' + (e && e.message ? e.message : e));
    }
    return { ok: errors.length === 0, errors: errors, warnings: [], size: byteSize(typeof input === 'string' ? input : JSON.stringify(input || {})), package: errors.length ? null : pkg };
  }

  DT.Pack = {
    HARD_MAX: HARD_MAX,
    DEFAULT_MAX: DEFAULT_MAX,
    WARN_SIZE: WARN_SIZE,
    PAYLOAD_SCHEMA: PAYLOAD_SCHEMA,
    PACKAGE_SCHEMA: PACKAGE_SCHEMA,
    b64encode: b64encode,
    b64decode: b64decode,
    hashText: hashText,
    canonicalSource: canonicalSource,
    computeSourceHash: computeSourceHash,
    makeBuildId: makeBuildId,
    validateManifest: validateManifest,
    validateArtifact: validateArtifact,
    verifyArtifact: verifyArtifact,
    buildArtifact: buildArtifact,
    buildJsonPackage: buildJsonPackage,
    validateJsonPackage: validateJsonPackage
  };
})(DT);
