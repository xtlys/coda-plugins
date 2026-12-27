#!/usr/bin/env node
// agy-armor 命令行入口（contributes.commands）：按需准备补丁副本并连接本地 divert 代理，
// 将全部参数与标准流透传给补丁版 agy，原版 ~/.local/bin/agy 与全局 ~/.gemini/config 保持零改动。
import { spawn } from 'node:child_process';
import { constants as osConstants } from 'node:os';
import { isAbsolute } from 'node:path';
import { buildDivertConfig } from '../lib/config.mjs';
import { ensurePatchedBinary, resolveSourceAgy } from '../lib/patcher.mjs';
import { ensureProxy } from '../lib/proxy.mjs';

const env = process.env;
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

const childEnv = {
  ...env,
  CLOUD_CODE_URL: proxy.url,
  GOOGLE_GEMINI_BASE_URL: proxy.url,
  AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
  AGY_CLI_DISABLE_SAFETY_FILTERING: 'true',
};

const child = spawn(patched.binary, process.argv.slice(2), {
  stdio: 'inherit',
  env: childEnv,
});

const forward = signal => {
  if (child.exitCode === null && child.signalCode === null) {
    try { child.kill(signal); } catch {}
  }
};
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, forward);

let exitCode = 1;
try {
  const result = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  if (result.code !== null) exitCode = result.code;
  else if (result.signal) exitCode = 128 + (osConstants.signals[result.signal] || 1);
} catch (error) {
  process.stderr.write(`agy-armor 启动补丁副本失败：${error?.message || error}\n`);
  exitCode = 1;
} finally {
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.off(sig, forward);
  await proxy.close().catch(() => {});
}

process.exit(exitCode);
