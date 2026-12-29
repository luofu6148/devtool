#!/usr/bin/env node
/*
 * 校验 dist 中的构建产物（不写入任何文件）：
 *   - dist/devtool.html 不超过 1,000,000 字节，并从 HTML 回环校验 payload/sourceHash/buildId；
 *   - agent/dist/devtool-agent.json 逐模块 sha256、sourceHash、buildId、requires.devtool；
 *   - 打印两个产物的大小、buildId、sourceHash 与 SHA-256，供 Release 记录。
 *
 * 发布流程必须先运行 `node build.mjs` 与 `node agent/build.mjs` 重建，再运行本脚本。
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_HTML_BYTES = 1000000;
const MAX_AGENT_CODE_CHARS = 4 * 1024 * 1024;
const errors = [];

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function loadPackager() {
  const ctx = {
    DT: {},
    console,
    TextEncoder,
    TextDecoder,
    btoa: globalThis.btoa,
    atob: globalThis.atob,
    crypto: globalThis.crypto,
    Buffer,
    setTimeout,
    clearTimeout,
  };
  vm.createContext(ctx);
  for (const rel of ['app/core/util.js', 'app/core/packager.js']) {
    const file = path.join(ROOT, 'src', rel);
    vm.runInContext(fs.readFileSync(file, 'utf8'), ctx, { filename: file });
  }
  if (!ctx.DT.Pack || typeof ctx.DT.Pack.verifyArtifact !== 'function') {
    throw new Error('packager 未导出 DT.Pack.verifyArtifact');
  }
  return ctx.DT.Pack;
}

function versionAtLeast(current, min) {
  if (!min) return true;
  let req = String(min).trim();
  if (req.charAt(0) !== '>') return true;
  req = req.replace(/^>=?\s*/, '');
  const a = String(current || '').replace(/^v/, '').split('-')[0].split('.').map((x) => parseInt(x, 10) || 0);
  const b = req.replace(/^v/, '').split('-')[0].split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((a[i] || 0) > (b[i] || 0)) return true;
    if ((a[i] || 0) < (b[i] || 0)) return false;
  }
  return true;
}

async function verifyHtml() {
  const file = path.join(ROOT, 'dist', 'devtool.html');
  if (!fs.existsSync(file)) {
    errors.push('缺少 dist/devtool.html（请先运行 node build.mjs）');
    return null;
  }
  const html = fs.readFileSync(file, 'utf8');
  const size = Buffer.byteLength(html, 'utf8');
  if (size > MAX_HTML_BYTES) errors.push('devtool.html ' + size + ' 字节超过 1,000,000 字节');
  const Pack = loadPackager();
  let result;
  try {
    result = await Pack.verifyArtifact(html, { maxBytes: MAX_HTML_BYTES });
  } catch (e) {
    errors.push('devtool.html 回环校验异常: ' + (e && e.message ? e.message : e));
    return null;
  }
  if (!result || !result.ok) {
    errors.push('devtool.html 回环校验失败: ' + ((result && result.errors) || ['未知错误']).join('; '));
    return null;
  }
  return {
    file,
    size,
    buildId: result.payload.buildId,
    sourceHash: result.payload.sourceHash,
    version: result.payload.version,
    fileSha256: crypto.createHash('sha256').update(html, 'utf8').digest('hex'),
  };
}

function verifyAgent(devtoolVersion) {
  const file = path.join(ROOT, 'agent', 'dist', 'devtool-agent.json');
  if (!fs.existsSync(file)) {
    errors.push('缺少 agent/dist/devtool-agent.json（请先运行 node agent/build.mjs）');
    return null;
  }
  const raw = fs.readFileSync(file, 'utf8');
  let pkg;
  try {
    pkg = JSON.parse(raw);
  } catch (e) {
    errors.push('devtool-agent.json 不是合法 JSON: ' + (e && e.message ? e.message : e));
    return null;
  }
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) {
    errors.push('devtool-agent.json 根节点不是对象');
    return null;
  }
  if (pkg.schema !== 'devtool-agent/1') errors.push('Agent schema 必须是 devtool-agent/1');
  if (typeof pkg.name !== 'string' || !pkg.name) errors.push('Agent 缺少 name');
  if (typeof pkg.version !== 'string' || !pkg.version) errors.push('Agent 缺少 version');
  if (!Array.isArray(pkg.modules) || pkg.modules.length === 0) {
    errors.push('Agent modules 必须是非空数组');
    return null;
  }
  let totalChars = 0;
  const input = [];
  for (let i = 0; i < pkg.modules.length; i++) {
    const m = pkg.modules[i];
    if (!m || typeof m !== 'object') {
      errors.push('Agent modules[' + i + '] 不是对象');
      continue;
    }
    if (typeof m.path !== 'string' || !/\.js$/i.test(m.path)) errors.push('Agent modules[' + i + '].path 非 .js 文件');
    if (typeof m.code !== 'string') {
      errors.push('Agent modules[' + i + '].code 不是字符串');
      continue;
    }
    if (typeof m.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(m.sha256)) {
      errors.push('Agent modules[' + i + '].sha256 非法');
    } else {
      const got = sha256(m.code);
      if (got !== m.sha256) errors.push('Agent 模块哈希不匹配: ' + m.path);
    }
    totalChars += m.code.length;
    input.push(m.path + '\u0000' + m.code + '\u0000');
  }
  if (totalChars > MAX_AGENT_CODE_CHARS) errors.push('Agent 包代码总量超过 4 MiB 上限');
  const sourceHash = sha256(input.join(''));
  if (sourceHash !== pkg.sourceHash) errors.push('Agent sourceHash 不匹配');
  const expectedBuild = pkg.name + '@' + pkg.version + '+' + sourceHash.slice(0, 12);
  if (pkg.buildId !== expectedBuild) errors.push('Agent buildId 与 sourceHash 不一致');
  const requires = (pkg.requires && typeof pkg.requires === 'object') ? pkg.requires : {};
  if (requires.devtool && devtoolVersion && !versionAtLeast(devtoolVersion, requires.devtool)) {
    errors.push('Agent 要求 devtool ' + requires.devtool + '，构建产物为 ' + devtoolVersion);
  }
  return {
    file,
    size: Buffer.byteLength(raw, 'utf8'),
    buildId: pkg.buildId,
    sourceHash,
    version: pkg.version,
    moduleCount: pkg.modules.length,
    requires,
    fileSha256: crypto.createHash('sha256').update(raw, 'utf8').digest('hex'),
  };
}

async function main() {
  const html = await verifyHtml();
  const agent = verifyAgent(html && html.version);
  if (errors.length) {
    console.error('BUILD VERIFY FAILED');
    for (const e of errors) console.error(' - ' + e);
    process.exitCode = 1;
    return;
  }
  console.log('devtool.html:', html.size, 'bytes (limit', MAX_HTML_BYTES + ')');
  console.log('  buildId:   ', html.buildId);
  console.log('  sourceHash:', html.sourceHash);
  console.log('  sha256:    ', html.fileSha256);
  console.log('devtool-agent.json:', agent.size, 'bytes;', agent.moduleCount, 'modules');
  console.log('  buildId:   ', agent.buildId);
  console.log('  sourceHash:', agent.sourceHash);
  console.log('  requires:  ', JSON.stringify(agent.requires));
  console.log('  sha256:    ', agent.fileSha256);
  console.log('verify: ok');
}

main().catch((err) => {
  console.error('BUILD VERIFY FAILED:', err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
