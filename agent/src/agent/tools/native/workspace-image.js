(function (AG) {
  'use strict';

  var ERR = AG.ERR;
  var IMAGE_FORMATS = [
    { name: 'png', mime: 'image/png', test: function (b) { return b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a; } },
    { name: 'jpeg', mime: 'image/jpeg', test: function (b) { return b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff; } },
    { name: 'gif', mime: 'image/gif', test: function (b) { return b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38 && (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61; } },
    { name: 'webp', mime: 'image/webp', test: function (b) { return b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50; } }
  ];

  function decodeFirstBytes(dataUrl, count) {
    if (typeof dataUrl !== 'string') return null;
    var comma = dataUrl.indexOf(',');
    if (comma < 0) return null;
    var header = dataUrl.slice(0, comma);
    if (!/;base64/i.test(header)) return null;
    var b64 = dataUrl.slice(comma + 1).replace(/\s+/g, '');
    if (!b64) return null;
    var atobFn = (typeof globalThis !== 'undefined' && typeof globalThis.atob === 'function') ? globalThis.atob : (typeof atob === 'function' ? atob : null);
    if (!atobFn) return null;
    var want = Math.max(16, Number(count) || 16);
    var take = Math.min(b64.length, Math.ceil(want / 3) * 4);
    var chunk = b64.slice(0, take);
    // 去掉可能截断的 padding，只取足够多的完整解码字节
    chunk = chunk.replace(/=+$/, '');
    if (chunk.length % 4 === 1) chunk = chunk.slice(0, chunk.length - 1);
    var bin;
    try { bin = atobFn(chunk); } catch (_e) { return null; }
    var out = new Uint8Array(Math.min(bin.length, want));
    for (var i = 0; i < out.length; i++) out[i] = bin.charCodeAt(i) & 0xff;
    return out;
  }

  function mimeFromDataUrl(dataUrl) {
    if (typeof dataUrl !== 'string') return '';
    var m = /^data:([^;,]+)/i.exec(dataUrl);
    return m ? m[1].toLowerCase() : '';
  }

  function base64Body(dataUrl) {
    if (typeof dataUrl !== 'string') return null;
    var comma = dataUrl.indexOf(',');
    if (comma < 0) return null;
    var header = dataUrl.slice(0, comma);
    if (!/;base64/i.test(header)) return null;
    var b64 = dataUrl.slice(comma + 1).replace(/\s+/g, '');
    if (!b64) return null;
    return b64;
  }

  /* data URL 里原始图片字节数：按 base64 长度计算，不额外拷贝解码结果。 */
  function dataUrlByteLength(dataUrl) {
    var b64 = base64Body(dataUrl);
    if (b64 === null) return null;
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) return null;
    var padding = 0;
    if (b64.length > 0 && b64.charAt(b64.length - 1) === '=') padding++;
    if (b64.length > 1 && b64.charAt(b64.length - 2) === '=') padding++;
    var bodyLength = b64.length - padding;
    if (bodyLength % 4 === 1) return null;
    return Math.floor(bodyLength * 3 / 4);
  }

  function validDimensions(width, height) {
    if (typeof width !== 'number' || typeof height !== 'number') return null;
    if (!isFinite(width) || !isFinite(height) || width <= 0 || height <= 0) return null;
    if (Math.floor(width) !== width || Math.floor(height) !== height) return null;
    return { width: width, height: height };
  }

  function parsePngDimensions(bytes) {
    if (!bytes || bytes.length < 24) return null;
    // IHDR 必须紧跟签名（chunk 类型位于偏移 12）。
    if (!(bytes[12] === 0x49 && bytes[13] === 0x48 && bytes[14] === 0x44 && bytes[15] === 0x52)) return null;
    var width = bytes[16] * 0x1000000 + (bytes[17] << 16) + (bytes[18] << 8) + bytes[19];
    var height = bytes[20] * 0x1000000 + (bytes[21] << 16) + (bytes[22] << 8) + bytes[23];
    return validDimensions(width, height);
  }

  function parseGifDimensions(bytes) {
    if (!bytes || bytes.length < 10) return null;
    var width = bytes[6] | (bytes[7] << 8);
    var height = bytes[8] | (bytes[9] << 8);
    return validDimensions(width, height);
  }

  function parseJpegDimensions(bytes) {
    if (!bytes || bytes.length < 4) return null;
    if (!(bytes[0] === 0xff && bytes[1] === 0xd8)) return null;
    var pos = 2;
    while (pos < bytes.length) {
      if (bytes[pos] !== 0xff) { pos++; continue; }
      while (pos < bytes.length && bytes[pos] === 0xff) pos++;
      if (pos >= bytes.length) break;
      var marker = bytes[pos];
      pos++;
      if (marker === 0x00) continue;
      if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 ||
          (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (pos + 1 >= bytes.length) break;
      var segLength = (bytes[pos] << 8) | bytes[pos + 1];
      if (segLength < 2) break;
      if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) ||
          (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
        if (pos + 6 >= bytes.length) break;
        var height = (bytes[pos + 3] << 8) | bytes[pos + 4];
        var width = (bytes[pos + 5] << 8) | bytes[pos + 6];
        return validDimensions(width, height);
      }
      if (marker === 0xda) break; // SOS 之后是压缩数据，不再扫描。
      pos += segLength;
    }
    return null;
  }

  function parseWebpDimensions(bytes) {
    if (!bytes || bytes.length < 30) return null;
    if (!(bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
          bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50)) return null;
    var fourcc = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
    var width;
    var height;
    if (fourcc === 'VP8 ') {
      if (!(bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a)) return null;
      width = (bytes[26] | (bytes[27] << 8)) & 0x3fff;
      height = (bytes[28] | (bytes[29] << 8)) & 0x3fff;
      return validDimensions(width, height);
    }
    if (fourcc === 'VP8L') {
      if (bytes[20] !== 0x2f) return null;
      var bits = bytes[21] | (bytes[22] << 8) | (bytes[23] << 16) | (bytes[24] << 24);
      width = (bits & 0x3fff) + 1;
      height = ((bits >>> 14) & 0x3fff) + 1;
      return validDimensions(width, height);
    }
    if (fourcc === 'VP8X') {
      width = (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16)) + 1;
      height = (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16)) + 1;
      return validDimensions(width, height);
    }
    return null;
  }

  /*
   * 从图片头部解析宽高。只读前 64KB 前缀并按格式边界检查；
   * 任何坏图/截断数据返回 null，不抛给调用方。
   */
  function imageDimensions(format, dataUrl) {
    try {
      var bytes = decodeFirstBytes(dataUrl, 65536);
      if (!bytes) return null;
      if (format === 'png') return parsePngDimensions(bytes);
      if (format === 'gif') return parseGifDimensions(bytes);
      if (format === 'jpeg') return parseJpegDimensions(bytes);
      if (format === 'webp') return parseWebpDimensions(bytes);
    } catch (_e) {}
    return null;
  }

  /* 纯函数：用魔数 + 扩展名/声明类型识别支持的四类图片。 */
  function detectImageFormat(input) {
    var dataUrl = typeof input === 'string' ? input : (input && input.dataUrl);
    var declared = typeof input === 'object' && input ? (input.mime || mimeFromDataUrl(dataUrl)) : mimeFromDataUrl(dataUrl);
    var path = typeof input === 'object' && input ? String(input.path || '') : '';
    var bytes = decodeFirstBytes(dataUrl, 32);
    if (!bytes) return null;
    var found = null;
    for (var i = 0; i < IMAGE_FORMATS.length; i++) {
      if (IMAGE_FORMATS[i].test(bytes)) { found = IMAGE_FORMATS[i]; break; }
    }
    if (!found) return null;
    var p = path.toLowerCase();
    var extensionMatch = true;
    if (p) {
      if (found.name === 'jpeg') extensionMatch = p.endsWith('.jpg') || p.endsWith('.jpeg');
      else extensionMatch = p.endsWith('.' + found.name);
    }
    return {
      format: found.name,
      mime: found.mime,
      declaredMime: declared || '',
      extensionMatch: extensionMatch
    };
  }

  function createWorkspaceImageTools(options) {
    options = options || {};
    var host = options.host;
    if (!host || typeof host.getWorkspace !== 'function') throw AG.makeError(ERR.EINVAL, 'createWorkspaceImageTools 需要 host');

    return [
      {
        id: 'workspace.spaces',
        title: '列出工作区',
        group: '工作区',
        risk: 'read',
        description: '列出 devtool 可见工作区 id/名称、当前标记与只读/受保护属性；_self（内核源码）、logs（运行日志）、agent-files（附件）默认可只读访问，不能写入/删除/移动；不返回 IDB key。',
        input: { type: 'object', properties: {}, additionalProperties: false },
        run: async function (args, ctx) {
          var info = host.getWorkspace() || {};
          var viewing = (typeof info.activeWorkspaceId === 'string' && info.activeWorkspaceId) || host.activeWorkspaceId();
          var active = (ctx && typeof ctx.spaceId === 'string' && ctx.spaceId)
            ? ctx.spaceId
            : ((typeof host.activeWorkspaceId === 'function') ? host.activeWorkspaceId() : viewing);
          var list = Array.isArray(info.workspaces) ? info.workspaces : [];
          var services = host.getServices ? host.getServices() : null;
          var wsService = services && services.workspace;
          if (wsService && typeof wsService.listWorkspaces === 'function') {
            try {
              var live = await wsService.listWorkspaces({ includeSelf: true });
              if (Array.isArray(live)) list = live;
            } catch (_e) {}
          }
          var workspaces = list.map(function (w) {
            var id = w && w.id ? String(w.id) : '';
            return {
              id: id,
              name: (w && w.name) ? String(w.name) : id,
              active: id === active,
              readOnly: id === 'agent-files' || id === 'logs' || id === '_self',
              protected: id === '_self'
            };
          });
          var note = '当前会话绑定空间 ' + active + (ctx && ctx.workspaceRoot ? '，工作区根 ' + ctx.workspaceRoot : '') +
            '；_self（内核源码）、logs（运行日志）、agent-files（附件）是可全局只读的信息空间，读取时显式传 ws=_self/logs/agent-files，写入/删除/移动会被拒绝。Agent 不能切换顶层空间，额外目录需用户附加授权。';
          if (viewing !== active) note += ' 界面当前查看的是 ' + viewing + '，工具默认继续使用上一次可写工作区 ' + active + '；读取附件/内核源码/运行日志请显式传 ws=agent-files/_self/logs。';
          return {
            ok: true,
            activeWorkspaceId: active,
            workspaceRoot: (ctx && typeof ctx.workspaceRoot === 'string' && ctx.workspaceRoot) ? ctx.workspaceRoot : '/',
            grants: (ctx && Array.isArray(ctx.workspaceGrants) ? ctx.workspaceGrants : []).map(function (g) {
              return { spaceId: g.spaceId, rootPath: g.rootPath, mode: g.mode };
            }),
            viewingWorkspaceId: viewing,
            viewingDetached: viewing !== active,
            workspaces: workspaces,
            count: workspaces.length,
            note: note
          };
        }
      },
      {
        id: 'read_image',
        title: '读取图片',
        group: '读图',
        risk: 'read',
        description: '读取工作区图片并校验格式；模型声明支持图片输入时返回原生图片内容块（持久化引用，不把 base64 当文本），不支持时返回错误 MODEL_DOES_NOT_SUPPORT_IMAGES。',
        input: {
          type: 'object',
          properties: { ws: { type: 'string' }, path: { type: 'string' } },
          required: ['path'],
          additionalProperties: false
        },
        run: async function (args, ctx) {
          if (!args || typeof args !== 'object' || Array.isArray(args)) throw AG.makeDevError(ERR.EINVAL, '参数必须是对象');
          if (typeof args.path !== 'string' || !args.path) throw AG.makeDevError(ERR.EINVAL, 'path 不能为空');
          if (args.ws !== undefined && typeof args.ws !== 'string') throw AG.makeDevError(ERR.EINVAL, 'ws 必须是字符串');
          var services = host.getServices ? host.getServices() : null;
          var wsService = services && services.workspace;
          if (!wsService || typeof wsService.read !== 'function') throw AG.makeDevError(ERR.EIO, 'devtool Workspace 服务不可用');
          var wsId = args.ws || (ctx && typeof ctx.spaceId === 'string' && ctx.spaceId) || host.activeWorkspaceId();
          var raw;
          try {
            raw = await wsService.read(wsId, args.path);
          } catch (err) {
            if (err && err.isDevError) throw err;
            throw AG.makeDevError(ERR.EIO, '读取图片失败: ' + ((err && err.message) ? err.message : String(err)));
          }
          if (!raw || raw.encoding !== 'dataurl' || typeof raw.content !== 'string' || !/^data:/i.test(raw.content)) {
            throw AG.makeDevError(ERR.EINVAL, '不是可识别为图片的数据文件: ' + args.path, { reason: 'not_image' });
          }
          var fmt = detectImageFormat({ dataUrl: raw.content, path: raw.path || args.path, mime: raw.mime || '' });
          if (!fmt) {
            throw AG.makeDevError(ERR.EINVAL, '只支持 PNG/JPEG/WebP/GIF 图片（按魔数识别）: ' + args.path, { reason: 'unsupported_image' });
          }
          var supportsImages = false;
          if (typeof options.supportsImages === 'function') {
            try { supportsImages = options.supportsImages() === true; } catch (_e) { supportsImages = false; }
          } else {
            supportsImages = options.supportsImages === true;
          }
          if (!supportsImages) {
            throw AG.makeDevError(ERR.EUNSUPPORTED,
              '当前模型未声明图片输入能力，未注入图片；不要把 base64 当文本。请在设置中开启“模型支持图片输入”或切换到支持图片的模型后再调用 read_image。',
              { reason: 'MODEL_DOES_NOT_SUPPORT_IMAGES' });
          }
          var imagePath = raw.path || args.path;
          var rawSize = dataUrlByteLength(raw.content);
          var storedSize = (typeof raw.size === 'number' && isFinite(raw.size) && raw.size >= 0)
            ? raw.size
            : raw.content.length;
          var dims = imageDimensions(fmt.format, raw.content);
          var width = dims ? dims.width : null;
          var height = dims ? dims.height : null;
          var sizeText = dims ? (width + 'x' + height + ' px') : '尺寸未知';
          var bytesText = rawSize === null ? '字节数未知' : (rawSize + ' bytes');
          var meta = {
            ws: wsId,
            path: imagePath,
            version: raw.version,
            mime: fmt.mime,
            declaredMime: raw.mime || fmt.declaredMime || null,
            format: fmt.format,
            size: raw.size,
            rawSize: rawSize,
            storedSize: storedSize,
            width: width,
            height: height,
            modelSupportsImages: true,
            imageContentInjected: true,
            note: '图片已作为原生 image 内容块注入（持久化引用）；请直接使用图片内容，不要把 base64 当作文本读取。rawSize 是原始图片字节数，storedSize 是工作区里 data URL 的存储大小。'
          };
          var envelope = '<path>' + wsId + ':' + imagePath + '</path>\n' +
            '<type>image</type>\n' +
            '<content>\n' +
            fmt.mime + ' image, ' + sizeText + ', ' + bytesText +
            ' (raw), stored ' + storedSize + ' bytes as data URL\n' +
            '</content>';
          var imageBlock = {
            type: 'image',
            image: {
              ws: wsId,
              path: imagePath,
              version: raw.version,
              mime: fmt.mime,
              format: fmt.format,
              rawSize: rawSize,
              storedSize: storedSize,
              width: width,
              height: height,
              size: rawSize
            }
          };
          return {
            ok: true,
            data: meta,
            content: [
              { type: 'text', text: envelope },
              imageBlock
            ]
          };
        }
      }
    ];
  }

  AG.createWorkspaceImageTools = createWorkspaceImageTools;
  AG.detectImageFormat = detectImageFormat;
  AG.dataUrlByteLength = dataUrlByteLength;
  AG.imageDimensions = imageDimensions;
  AG.IMAGE_FORMATS = Object.freeze(IMAGE_FORMATS.map(function (f) { return f.name; }));
})(globalThis.__DEVTOOL_AGENT__ = globalThis.__DEVTOOL_AGENT__ || {});
