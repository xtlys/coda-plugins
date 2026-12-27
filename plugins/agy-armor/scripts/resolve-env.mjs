// 由 main.mjs 通过 coda.spawn 启动，读取 Coda 注入给插件进程的 CODA_TOOLS 与 CODA_PLUGIN_DEPENDENCIES。
import { resolveSourceAgy } from '../lib/patcher.mjs';

let antigravity = null;
try {
  const deps = JSON.parse(process.env.CODA_PLUGIN_DEPENDENCIES || '{}');
  if (typeof deps?.antigravity === 'string' && deps.antigravity) antigravity = deps.antigravity;
} catch {}

process.stdout.write(JSON.stringify({
  agy: resolveSourceAgy(process.env),
  antigravity,
}));
