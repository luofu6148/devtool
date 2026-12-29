#!/usr/bin/env node
// devtool build: source -> single self-installing HTML (<=1MB) with source hash round-trip checks.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(ROOT, 'src');
const DIST = path.join(ROOT, 'dist');
// 用户硬红线：devtool HTML 不超过 1,000,000 字节；Agent JSON 不受此限制。
const MAX_BYTES = 1000000;
const WARN_BYTES = 800 * 1024;

function readText(p) { return fs.readFileSync(p, 'utf8'); }

// 仅压缩空白：去掉行首缩进/行尾空白/空行，不改字符串、标识符、注释内容。
// 本仓库源码没有多行模板字符串；保留换行是为了让运行时/报错的相对行号仍可读。
function compactWhitespace(text) {
  const lines = String(text).replace(/\r\n/g, '\n').split('\n');
  const out = [];
  for (const line of lines) {
    const trimmed = line.replace(/^[ \t]+/, '').replace(/[ \t]+$/, '');
    if (!trimmed) continue;
    out.push(trimmed);
  }
  return out.join('\n') + '\n';
}
function walk(dir, base, out) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name === '.git') continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(full, base, out);
    else if (ent.isFile()) out.push(path.relative(base, full).replace(/\\/g, '/'));
  }
}
function loadPackager() {
  const utilPath = path.join(SRC, 'app/core/util.js');
  const packPath = path.join(SRC, 'app/core/packager.js');
  if (!fs.existsSync(packPath)) throw new Error('缺少 src/app/core/packager.js');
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
  if (fs.existsSync(utilPath)) vm.runInContext(readText(utilPath), ctx, { filename: utilPath });
  vm.runInContext(readText(packPath), ctx, { filename: packPath });
  if (!ctx.DT.Pack || typeof ctx.DT.Pack.buildArtifact !== 'function') {
    throw new Error('packager.js 未导出 DT.Pack.buildArtifact');
  }
  return ctx.DT.Pack;
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const manifestPath = path.join(SRC, 'manifest.json');
  const manifest = JSON.parse(readText(manifestPath));
  const files = [];
  walk(SRC, SRC, files);
  const source = {};
  for (const rel of files.sort()) source[rel] = compactWhitespace(readText(path.join(SRC, rel)));

  // Ensure manifest files exist.
  for (const p of manifest.appOrder || []) {
    if (typeof source[p] !== 'string') throw new Error('appOrder 缺少文件: ' + p);
  }
  for (const p of manifest.css || []) {
    if (typeof source[p] !== 'string') throw new Error('css 缺少文件: ' + p);
  }
  const shellTemplate = source[manifest.boot.shell];
  const launcher = source[manifest.boot.launcher];
  const topBoot = source[manifest.boot.topBoot];
  if (!shellTemplate || !launcher || !topBoot) throw new Error('boot 文件缺失或 manifest.boot 路径不对');

  const Pack = loadPackager();
  if (typeof Pack.buildArtifact !== 'function') throw new Error('缺少 buildArtifact');
  const built = await Pack.buildArtifact({
    source,
    manifest,
    shellTemplate,
    launcher,
    topBoot,
    extras: {},
    builtAt: new Date().toISOString(),
    maxBytes: MAX_BYTES,
  });
  if (!built || typeof built.html !== 'string') throw new Error('buildArtifact 未返回 html');
  let verified = null;
  if (typeof Pack.verifyArtifact === 'function') {
    verified = await Pack.verifyArtifact(built.html, { maxBytes: MAX_BYTES });
    if (!verified || !verified.ok) {
      console.error('verifyArtifact failed:', JSON.stringify(verified && verified.errors, null, 2));
      process.exitCode = 2;
      return;
    }
  }
  const payload = built.payload || {};
  console.log('buildId:', payload.buildId || '(unknown)');
  console.log('sourceHash:', payload.sourceHash || '(unknown)');
  console.log('size:', built.size || Buffer.byteLength(built.html, 'utf8'), 'bytes', `(${((built.size || Buffer.byteLength(built.html, 'utf8')) / 1024).toFixed(1)} KiB)`);
  console.log('appOrder:', (manifest.appOrder || []).length, 'files; source:', Object.keys(source).length, 'files');
  if (built.warnings && built.warnings.length) console.log('warnings:', built.warnings);
  if (verified) console.log('verify: ok', verified.warnings && verified.warnings.length ? ('(warnings: ' + verified.warnings.length + ')') : '');
  const size = Buffer.byteLength(built.html, 'utf8');
  if (size > MAX_BYTES) throw new Error('产物超过 hard limit: ' + size);
  if (size > WARN_BYTES) console.warn('WARN: 产物超过 800KiB，接近剪贴板/浏览器风险区');
  fs.mkdirSync(DIST, { recursive: true });
  const out = path.join(DIST, 'devtool.html');
  if (args.has('--check')) {
    console.log('check mode: not writing', out);
  } else {
    fs.writeFileSync(out, built.html, 'utf8');
    console.log('wrote', out);
  }
}

main().catch((err) => {
  console.error('BUILD FAILED:', err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
