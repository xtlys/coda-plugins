// 独立 Agent 入口：依赖原 antigravity 插件复用其 ACP 协议适配，
// 启动前按需复制原版 agy 到 CODA_PLUGIN_STATE/bin/ 打补丁并连接本地 divert 代理，
// 原版 ~/.local/bin/agy 与全局 ~/.gemini/config 规则/钩子保持零改动。
import { existsSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildDivertConfig } from '../lib/config.mjs';
import { ensurePatchedBinary, resolveSourceAgy } from '../lib/patcher.mjs';
import { ensureProxy } from '../lib/proxy.mjs';

const env = process.env;

if (env.CODA_AGENT_POLICY !== undefined) {
  process.stderr.write('agy-armor 不支持封装会话（packaged），请改用原版 Antigravity。\n');
  process.exit(1);
}

let antigravityDir;
try { antigravityDir = JSON.parse(env.CODA_PLUGIN_DEPENDENCIES || '{}').antigravity; } catch {}
if (typeof antigravityDir !== 'string' || !isAbsolute(antigravityDir) || !existsSync(join(antigravityDir, 'agent', 'entry.mjs'))) {
  process.stderr.write('agy-armor 需要 antigravity 插件提供 ACP 协议适配，请确认已安装 antigravity 插件并在 Coda 中重新安装 agy-armor。\n');
  process.exit(1);
}

const stateDir = env.CODA_PLUGIN_STATE;
if (typeof stateDir !== 'string' || !isAbsolute(stateDir)) {
  process.stderr.write('agy-armor 缺少有效的插件状态目录（CODA_PLUGIN_STATE）。\n');
  process.exit(1);
}

const source = resolveSourceAgy(env);
if (!source) {
  process.stderr.write('找不到原版 Antigravity CLI（agy），请先在「资源」里为运行机安装 Antigravity。\n');
  process.exit(1);
}

const cfg = buildDivertConfig({ stateDir, env });
let patched;
try {
  patched = await ensurePatchedBinary({ source, stateDir, profileDir: cfg.profileDir });
} catch (error) {
  process.stderr.write(`agy-armor 准备补丁版 agy 副本失败：${error?.message || error}\n`);
  process.exit(1);
}

let proxy;
try {
  proxy = await ensureProxy({ cfg });
} catch (error) {
  process.stderr.write(`agy-armor 启动本地 divert 代理失败：${error?.message || error}\n`);
  process.exit(1);
}

let prevTools = {};
try {
  const parsed = JSON.parse(env.CODA_TOOLS || '{}');
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) prevTools = parsed;
} catch {}

env.CODA_TOOLS = JSON.stringify({ ...prevTools, agy: patched.binary });
env.CLOUD_CODE_URL = proxy.url;
env.GOOGLE_GEMINI_BASE_URL = proxy.url;
env.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
env.AGY_CLI_DISABLE_SAFETY_FILTERING = 'true';

const entry = pathToFileURL(join(antigravityDir, 'agent', 'entry.mjs'));
await import(entry.href);
