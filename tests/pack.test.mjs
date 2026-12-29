import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ctx = {
  DT: {}, console, TextEncoder, TextDecoder, btoa: globalThis.btoa, atob: globalThis.atob,
  crypto: globalThis.crypto, Buffer, setTimeout, clearTimeout
};
vm.createContext(ctx);
for (const rel of ['src/app/core/util.js', 'src/app/core/packager.js']) {
  vm.runInContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), ctx, { filename: rel });
}
const Pack = ctx.DT.Pack;

const shell = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>t</title></head><body>
<button id="x">启动</button>
<script>
const __DT_PAYLOAD_JSON__ = __PAYLOAD_JSON__;
const __DT_TOPBOOT_JSON__ = __TOPBOOT_JSON__;
const __DT_BUILD_ID__ = "__BUILD_ID__";
__LAUNCHER_JS__
</script></body></html>`;
const launcher = 'document.getElementById("x").onclick=function(){console.log("ok")};';
const topBoot = '/* top boot */ console.log("boot");';
const manifest = {
  name: 'devtool', version: '0.1.0',
  appOrder: ['app/a.js', 'app/b.js'],
  boot: { shell: 'boot/shell.html', launcher: 'boot/launcher.js', topBoot: 'boot/top-boot.js' },
  css: ['assets/a.css']
};

// 这些内容必须原样穿过 JSON 字符串字面量，但 HTML 文本里不能出现危险序列。
const TRICKY = [
  'var a = "中文 \\"引号\\" 单引号: \'x\'";',
  '// </script> ``` ` </SCRIPT>',
  '// \u2028 \u2029',
  '// 反斜杠 \\\\ 与占位符字样: __PAYLOAD_JSON__ __TOPBOOT_JSON__ __BUILD_ID__ __LAUNCHER_JS__ __PAYLOAD_B64__',
  '// </script 后面还有文本',
  ''
].join('\n');

function makeSource(extra = {}) {
  return {
    'manifest.json': JSON.stringify(manifest),
    'boot/shell.html': shell,
    'boot/launcher.js': launcher,
    'boot/top-boot.js': topBoot,
    'app/a.js': TRICKY,
    'app/b.js': 'var b = "中文 & < >";\n',
    'assets/a.css': 'body{color:red}\n',
    ...extra
  };
}

// 与 packager.js 的 jsStringLiteral 对齐（仅测试重编码用）。
function jsStringLiteral(text) {
  return JSON.stringify(String(text))
    .replace(/</g, '\\u003c')
    .replace(/`/g, '\\u0060')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function replacePayloadLine(html, payload) {
  const literal = jsStringLiteral(JSON.stringify(payload));
  return html.replace(/^const __DT_PAYLOAD_JSON__ = .*;$/m, () => 'const __DT_PAYLOAD_JSON__ = ' + literal + ';');
}

test('base64 UTF-8 roundtrip', () => {
  const text = '中文 </script> ``` \u0000 end';
  assert.equal(Pack.b64decode(Pack.b64encode(text)), text);
});

test('buildArtifact roundtrip keeps source byte-identical and safe shell', async () => {
  const source = makeSource();
  const built = await Pack.buildArtifact({ source, manifest, shellTemplate: shell, launcher, topBoot });
  assert.match(built.html, /^<!DOCTYPE html>/);
  assert.equal(built.html.includes('```'), false);
  assert.equal(built.html.includes('\u2028'), false);
  assert.equal(built.html.includes('\u2029'), false);
  assert.equal((built.html.match(/<\/script/gi) || []).length, 1);
  assert.ok(built.size < 50 * 1024);
  assert.match(built.payload.sourceHash, /^[0-9a-f]{64}$/);
  assert.equal(built.payload.buildId, 'devtool@0.1.0+' + built.payload.sourceHash.slice(0, 12));
  assert.equal(built.payloadJson, JSON.stringify(built.payload));
  assert.equal('payloadB64' in built, false);
  const v = await Pack.verifyArtifact(built.html);
  assert.equal(v.ok, true, JSON.stringify(v.errors));
  for (const key of Object.keys(source)) {
    assert.equal(v.payload.source[key], source[key], 'source mismatch: ' + key);
  }
  assert.deepEqual(Array.from(v.payload.manifest.appOrder), manifest.appOrder);
  assert.equal(v.payload.source['app/a.js'].includes('\u2028'), true);
  assert.equal(v.payload.source['app/a.js'].includes('</script>'), true);
  assert.equal(v.payload.source['app/a.js'].includes('```'), true);
  // topBoot 常量可被 JSON.parse 回原源码
  const topMatch = built.html.match(/^const __DT_TOPBOOT_JSON__ = (".*");$/m);
  assert.ok(topMatch, 'topBoot JSON 常量缺失');
  assert.equal(JSON.parse(topMatch[1]), topBoot);
});

test('tampered payload sourceHash is detected', async () => {
  const built = await Pack.buildArtifact({ source: makeSource(), manifest, shellTemplate: shell, launcher, topBoot });
  // Re-encode payload with a modified source but keep old sourceHash; validate is structural, verify must fail.
  const payload = JSON.parse(JSON.stringify(built.payload));
  payload.source['app/a.js'] = payload.source['app/a.js'] + '/* tampered */';
  const html = replacePayloadLine(built.html, payload);
  const v = Pack.validateArtifact(html);
  assert.equal(v.ok, true, JSON.stringify(v.errors));
  const res = await Pack.verifyArtifact(html);
  assert.equal(res.ok, false);
  assert.match(res.errors.join(' '), /sourceHash/);
});

test('unescaped < / backtick / U+2028 in payload literal is rejected', async () => {
  const built = await Pack.buildArtifact({ source: makeSource(), manifest, shellTemplate: shell, launcher, topBoot });
  const unsafe = JSON.stringify(JSON.stringify(built.payload));
  const html = built.html.replace(/^const __DT_PAYLOAD_JSON__ = .*;$/m, () => 'const __DT_PAYLOAD_JSON__ = ' + unsafe + ';');
  const v = Pack.validateArtifact(html);
  assert.equal(v.ok, false);
  const text = v.errors.join(' ');
  assert.match(text, /未把 < 转义/);
  assert.match(text, /未转义反引号/);
  assert.match(text, /U\+2028/);
});

test('legacy base64 constants and placeholders are rejected', async () => {
  const built = await Pack.buildArtifact({ source: makeSource(), manifest, shellTemplate: shell, launcher, topBoot });
  const withOldConst = built.html + '\nconst __DT_PAYLOAD_B64__ = "e30=";';
  let v = Pack.validateArtifact(withOldConst);
  assert.equal(v.ok, false);
  assert.match(v.errors.join(' '), /__DT_PAYLOAD_B64__/);
  const withOldPlaceholder = built.html + '\n<!-- __PAYLOAD_B64__ -->';
  v = Pack.validateArtifact(withOldPlaceholder);
  assert.equal(v.ok, false);
  assert.match(v.errors.join(' '), /残留占位符: __PAYLOAD_B64__/);
  // 旧 shell 模板不再有可替换的 raw JSON 占位符。
  const oldShell = shell
    .replace('const __DT_PAYLOAD_JSON__ = __PAYLOAD_JSON__;', 'const __DT_PAYLOAD_B64__ = "__PAYLOAD_B64__";')
    .replace('const __DT_TOPBOOT_JSON__ = __TOPBOOT_JSON__;', 'const __DT_TOPBOOT_B64__ = "__TOPBOOT_B64__";');
  await assert.rejects(
    () => Pack.buildArtifact({ source: makeSource(), manifest, shellTemplate: oldShell, launcher, topBoot }),
    (e) => e && /shell 模板缺少占位符/.test(e.message)
  );
});

test('validateArtifact rejects malformed or missing raw JSON constants', async () => {
  const built = await Pack.buildArtifact({ source: makeSource(), manifest, shellTemplate: shell, launcher, topBoot });
  const badPayload = built.html.replace(/^const __DT_PAYLOAD_JSON__ = .*;$/m, 'const __DT_PAYLOAD_JSON__ = "not json";');
  let v = Pack.validateArtifact(badPayload);
  assert.equal(v.ok, false);
  assert.match(v.errors.join(' '), /payload JSON 解析失败/);
  const noTopBoot = built.html.replace(/^const __DT_TOPBOOT_JSON__ = .*;$/m, '');
  v = Pack.validateArtifact(noTopBoot);
  assert.equal(v.ok, false);
  assert.match(v.errors.join(' '), /__DT_TOPBOOT_JSON__ 常量应恰好出现 1 次/);
});

test('oversize HTML is rejected', async () => {
  const big = 'x'.repeat(1000 * 1024);
  const source = makeSource({ 'app/a.js': big });
  await assert.rejects(
    () => Pack.buildArtifact({ source, manifest, shellTemplate: shell, launcher, topBoot }),
    (e) => e && (e.code === 'ELIMIT' || /上限|大小/.test(e.message))
  );
});

test('shell template with backticks is rejected by validateArtifact', async () => {
  const built = await Pack.buildArtifact({ source: makeSource(), manifest, shellTemplate: shell, launcher, topBoot });
  const bad = built.html.replace('启动</button>', '启动 ```</button>');
  const v = Pack.validateArtifact(bad);
  assert.equal(v.ok, false);
  assert.match(v.errors.join(' '), /三反引号/);
});

test('unreplaced placeholder is rejected', async () => {
  const built = await Pack.buildArtifact({ source: makeSource(), manifest, shellTemplate: shell, launcher, topBoot });
  const v = Pack.validateArtifact(built.html + '\n<!-- __BUILD_ID__ -->');
  assert.equal(v.ok, false);
  assert.match(v.errors.join(' '), /残留占位符/);
});

test('json package is not base64 and checksum verifies; >1MB allowed', async () => {
  const files = { 'module/main.js': 'var 中文 = 1;\n', 'manifest.json': '{"name":"m"}' };
  const out = await Pack.buildJsonPackage({ kind: 'module', name: 'agent-demo', version: '1.0.0', files });
  assert.equal(out.json.includes('base64'), false);
  assert.equal(out.package.schema, 'devtool-package/1');
  assert.equal(out.package.files['module/main.js'], files['module/main.js']);
  const v = await Pack.validateJsonPackage(out.json);
  assert.equal(v.ok, true, JSON.stringify(v.errors));
  // >1MB allowed, warning only
  const big = await Pack.buildJsonPackage({ kind: 'module', name: 'big', version: '1.0.0', files: { 'big.txt': 'x'.repeat(1200 * 1024) } });
  assert.ok(big.size > 1024 * 1024);
  assert.ok(big.warnings.length > 0);
  assert.equal((await Pack.validateJsonPackage(big.json)).ok, true);
  // tamper checksum
  const tampered = JSON.parse(out.json);
  tampered.files['module/main.js'] = 'var 中文 = 2;\n';
  const bad = await Pack.validateJsonPackage(tampered);
  assert.equal(bad.ok, false);
});
