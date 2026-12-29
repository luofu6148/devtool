#!/usr/bin/env node
/*
 * 构建独立 agent JSON 包（dist/devtool-agent.json）。
 * 不把 agent 代码合并进 devtool.html；agent 由 devtool 的 Agent 入口安装后显式启动。
 *
 * 包校验算法（devtool/src/app/ui/agent-loader.js 必须与这里一致）：
 *   module.sha256 = SHA-256(module.code) 的 hex
 *   sourceHash    = SHA-256( join(module.path + "\0" + module.code + "\0") ) 的 hex
 *   buildId       = name + "@" + version + "+" + sourceHash.slice(0,12)
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(ROOT, 'src', 'agent');
const DIST = path.join(ROOT, 'dist');
const MANIFEST = path.join(SRC, 'manifest.json');

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function main() {
  if (!fs.existsSync(MANIFEST)) throw new Error('缺少 src/agent/manifest.json');
  const manifest = readJson(MANIFEST);
  if (manifest.schema !== 'devtool-agent/1') throw new Error('manifest.schema 必须是 devtool-agent/1');
  const order = manifest.order;
  if (!Array.isArray(order) || !order.length) throw new Error('manifest.order 不能为空');
  const seen = new Set();
  const modules = [];
  for (const rel of order) {
    if (typeof rel !== 'string' || !rel) throw new Error('manifest.order 含非法路径');
    if (rel.startsWith('/') || rel.includes('..') || rel.includes('\\') || !rel.endsWith('.js')) {
      throw new Error('模块路径非法: ' + rel);
    }
    if (seen.has(rel)) throw new Error('模块路径重复: ' + rel);
    seen.add(rel);
    const file = path.join(SRC, rel);
    if (!fs.existsSync(file)) throw new Error('模块不存在: ' + rel);
    const code = fs.readFileSync(file, 'utf8');
    modules.push({ path: rel, code, sha256: sha256(code) });
  }
  const input = modules.map((m) => m.path + '\u0000' + m.code + '\u0000').join('');
  const sourceHash = sha256(input);
  const pkg = {
    schema: 'devtool-agent/1',
    name: manifest.name || 'devtool-agent',
    version: manifest.version || '0.1.0',
    buildId: (manifest.name || 'devtool-agent') + '@' + (manifest.version || '0.1.0') + '+' + sourceHash.slice(0, 12),
    sourceHash,
    requires: manifest.requires || { devtool: '>=0.1.0' },
    modules
  };
  fs.mkdirSync(DIST, { recursive: true });
  const out = path.join(DIST, 'devtool-agent.json');
  fs.writeFileSync(out, JSON.stringify(pkg, null, 2) + '\n', 'utf8');
  console.log('agent:', pkg.name, pkg.version);
  console.log('buildId:', pkg.buildId);
  console.log('sourceHash:', sourceHash);
  console.log('modules:', modules.length, '; bytes:', Buffer.byteLength(JSON.stringify(pkg), 'utf8'));
  console.log('wrote', out);
}

try { main(); } catch (e) {
  console.error('AGENT BUILD FAILED:', e && e.stack ? e.stack : e);
  process.exitCode = 1;
}
