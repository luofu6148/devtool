import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'src', 'agent');

/**
 * 在独立 vm 上下文加载 agent 模块。
 * @param {string[]} files 相对 src/agent 的路径，按顺序加载
 * @param {object} extra 追加到 sandbox 的全局对象（如 fetch、crypto）
 */
export function loadAgent(files = ['util.js'], extra = {}) {
  const sandbox = {
    console,
    TextEncoder,
    TextDecoder,
    AbortController,
    AbortSignal,
    URL,
    URLSearchParams,
    DOMException,
    structuredClone,
    atob: globalThis.atob,
    btoa: globalThis.btoa,
    setTimeout,
    clearTimeout,
    ...extra
  };
  sandbox.globalThis = sandbox;
  sandbox.__DEVTOOL_AGENT__ = {};
  vm.createContext(sandbox);
  for (const f of files) {
    const file = path.join(SRC, f);
    const code = fs.readFileSync(file, 'utf8');
    vm.runInContext(code, sandbox, { filename: `agent/${f}` });
  }
  return { AG: sandbox.__DEVTOOL_AGENT__, sandbox };
}

export { ROOT, SRC };
