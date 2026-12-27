import { fileURLToPath } from 'node:url';
import plugin from './package.json' with { type: 'json' };
import { processTag, readOptions } from './lib/config.mjs';
import { probeAlive, waitAlive } from './lib/proxy.mjs';

const DAEMON = fileURLToPath(new URL('./scripts/divert-daemon.mjs', import.meta.url));
let dispose;

export async function activate(coda, { probe = probeAlive, wait = waitAlive } = {}) {
  let queue = Promise.resolve();
  let stopped = false;

  async function reconcile(settings) {
    if (stopped || typeof coda.processes?.get !== 'function') return;
    const options = readOptions(settings);
    const tag = processTag(settings, coda.plugin.path, plugin.version);
    try {
      const running = await coda.processes.get('divert');
      if (running && running.tag === tag) return;
      if (running) await running.stop();
      // 若用户显式把端口指到本机已有的外部 agarmor divert（如 50100），复用而不强占端口。
      if (options.port > 0 && await probe(options.port)) return;
      const args = [DAEMON, '--settings', JSON.stringify(settings ?? {})];
      await coda.spawn(process.execPath, args, { name: 'divert', tag });
      if (options.port > 0) await wait(options.port, { waitMs: 3000 });
    } catch (error) {
      console.warn(`agy-armo 托管 divert 代理失败（会话启动时将回退到临时代理）：${error?.message || error}`);
    }
  }

  const enqueue = settings => {
    const task = queue.then(() => reconcile(settings));
    queue = task.catch(() => {});
    return task;
  };

  let notified = false;
  const sub = coda.settings?.onChange?.(next => {
    notified = true;
    void enqueue(next);
  });
  const initial = coda.settings ? await coda.settings.get() : {};
  if (!notified) await enqueue(initial);

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return queue;
    cleaned = true;
    stopped = true;
    sub?.dispose?.();
    return queue;
  };
  coda.onDispose?.(cleanup);
  dispose = cleanup;
}

export function deactivate() {
  const close = dispose;
  dispose = undefined;
  return close?.();
}
