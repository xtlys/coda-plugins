#!/usr/bin/env node
// Coda 托管的常驻 divert 代理（由 main.mjs 通过 contributes.processes["divert"] 拉起）。
import { buildDivertConfig } from '../lib/config.mjs';
import { createDivertServer } from '../vendor/agarmor/layers/divert.mjs';

const stateDir = process.env.CODA_PLUGIN_STATE;
if (!stateDir) {
  process.stderr.write('agy-armor divert: 缺少 CODA_PLUGIN_STATE\n');
  process.exit(1);
}

let settingsArg;
const idx = process.argv.indexOf('--settings');
if (idx >= 0 && typeof process.argv[idx + 1] === 'string') settingsArg = process.argv[idx + 1];

process.on('uncaughtException', error => {
  process.stderr.write(`agy-armor divert uncaughtException: ${error?.stack || error}\n`);
});
process.on('unhandledRejection', error => {
  process.stderr.write(`agy-armor divert unhandledRejection: ${error?.stack || error}\n`);
});

const cfg = buildDivertConfig({ stateDir, settings: settingsArg, env: process.env });
const instance = createDivertServer(cfg, { mode: cfg.divert.mode });
const port = cfg.divert.port;

instance.server.on('error', error => {
  process.stderr.write(`agy-armor divert 监听 127.0.0.1:${port} 失败：${error?.message || error}\n`);
  process.exit(1);
});

instance.server.listen(port, '127.0.0.1', () => {
  const addr = instance.server.address();
  const actual = typeof addr === 'object' && addr ? addr.port : port;
  instance.say(`LISTENING ${actual}`);
  process.stderr.write(`agy-armor divert listening on http://127.0.0.1:${actual} (mode=${cfg.divert.mode}, frame=${cfg.divert.frame})\n`);
});

let closing = false;
const stop = signal => {
  if (closing) return;
  closing = true;
  instance.say(`STOP ${signal}`);
  instance.close().finally(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
};
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(sig, () => stop(sig));
