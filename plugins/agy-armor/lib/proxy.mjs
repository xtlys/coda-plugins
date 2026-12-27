import { request as httpRequest } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { createDivertServer } from '../vendor/agarmor/layers/divert.mjs';

export function probeAlive(port, timeoutMs = 400) {
  if (!Number.isInteger(port) || port <= 0) return Promise.resolve(false);
  return new Promise(resolve => {
    let settled = false;
    const done = ok => { if (!settled) { settled = true; resolve(ok); } };
    const req = httpRequest({ hostname: '127.0.0.1', port, path: '/__agarmor_alive', method: 'GET', timeout: timeoutMs }, res => {
      res.resume();
      done(res.statusCode === 200);
    });
    req.on('timeout', () => { req.destroy(); done(false); });
    req.on('error', () => done(false));
    req.end();
  });
}

export async function waitAlive(port, { waitMs = 1500, pollMs = 150 } = {}) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    if (await probeAlive(port)) return true;
    if (Date.now() >= deadline) return false;
    await delay(Math.min(pollMs, Math.max(10, deadline - Date.now())));
  }
}

export async function startEphemeralDivert(cfg) {
  const instance = createDivertServer(cfg, { mode: cfg.divert.mode });
  const port = await new Promise((resolve, reject) => {
    instance.server.once('error', reject);
    instance.server.listen(0, '127.0.0.1', () => {
      const addr = instance.server.address();
      resolve(typeof addr === 'object' && addr ? addr.port : 0);
    });
  });
  instance.server.unref();
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    managed: false,
    close: () => instance.close(),
  };
}

/**
 * 优先复用插件托管（或目标端口已运行）的 divert 代理；若未就绪则回退到本进程临时环回端口（127.0.0.1:0），
 * 避免与其它会话抢端口，且随入口进程退出自动释放。
 */
export async function ensureProxy({ cfg, waitMs = 1500, warn = msg => process.stderr.write(`agy-armor: ${msg}\n`) } = {}) {
  const configuredPort = cfg.divert.port;
  if (configuredPort > 0 && await waitAlive(configuredPort, { waitMs })) {
    return {
      url: `http://127.0.0.1:${configuredPort}`,
      port: configuredPort,
      managed: true,
      close: async () => {},
    };
  }
  const ephemeral = await startEphemeralDivert(cfg);
  if (configuredPort > 0) {
    warn(`端口 ${configuredPort} 上的托管 divert 未就绪，已临时在 ${ephemeral.url} 启动会话内兜底代理`);
  }
  return ephemeral;
}
