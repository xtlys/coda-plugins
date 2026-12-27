import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { text } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import plugin from './package.json' with { type: 'json' };
import { buildDivertConfig, processTag, readOptions } from './lib/config.mjs';
import { buildIsolatedProfile, importAntigravityModule } from './lib/isolated-profile.mjs';
import { ensurePatchedBinary } from './lib/patcher.mjs';
import { ensureProxy, probeAlive, waitAlive } from './lib/proxy.mjs';

const KIND = 'agy-armor/friend-runtime@1';
const DAEMON = fileURLToPath(new URL('./scripts/divert-daemon.mjs', import.meta.url));
const RESOLVE_ENV = fileURLToPath(new URL('./scripts/resolve-env.mjs', import.meta.url));
let dispose;

async function defaultResolveEnv(coda, signal) {
  const child = await coda.spawn(process.execPath, [RESOLVE_ENV]);
  const onAbort = () => child.kill?.();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    child.stderr?.resume?.();
    const [output, { code }] = await Promise.all([text(child.stdout), child.exited]);
    signal?.throwIfAborted();
    if (code !== 0) throw new Error('无法读取出借机上的 Antigravity 依赖与 CLI 绑定');
    return JSON.parse(output);
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

// antigravity/isolated-runtime.mjs 监听 coda/resource@1 时按 entry.plugin === coda.plugin.id 过滤，
// 但资源面板由 antigravity 插件持有；这里仅代理 watch('coda/resource@1')，把 antigravity 登录变化映射到本插件，
// 且在宿主未授予该可选权限时静默降级为定时重试，不阻塞启动。
function wrapCodaForRuntime(coda) {
  return new Proxy(coda, {
    get(target, prop, receiver) {
      if (prop === 'watch') {
        return (kind, listener, opts) => {
          if (typeof target.watch !== 'function') return { dispose() {} };
          if (kind !== 'coda/resource@1') return target.watch(kind, listener, opts);
          return Promise.resolve(target.watch(kind, event => {
            if (event?.entry?.plugin === 'antigravity') {
              listener({ ...event, entry: { ...event.entry, plugin: target.plugin.id } });
            }
          }, opts)).catch(() => ({ dispose() {} }));
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

async function loadAntigravityRuntime(antigravityDir) {
  const [isolatedRuntime, lendAdapter, lend, catalog, sealed] = await Promise.all([
    importAntigravityModule(antigravityDir, 'isolated-runtime.mjs'),
    importAntigravityModule(antigravityDir, 'agent/lend-adapter.mjs'),
    importAntigravityModule(antigravityDir, 'agent/lend.mjs'),
    importAntigravityModule(antigravityDir, 'agent/catalog.mjs'),
    importAntigravityModule(antigravityDir, 'agent/sealed-runtime.mjs'),
  ]);
  return {
    registerRuntime: isolatedRuntime.registerRuntime,
    antigravityAdapter: lendAdapter.antigravityAdapter,
    selectLayer: lend.selectLayer,
    runLend: lend.runLend,
    choices: catalog.choices,
    LIMITS: catalog.LIMITS,
    modelOption: catalog.modelOption,
    readCatalog: catalog.readCatalog,
    readLogin: sealed.readLogin,
    rpc: sealed.rpc,
    supported: sealed.supported,
  };
}

async function probeCatalog({
  root,
  source,
  profile,
  located,
  launch,
  cancellation,
  antigravityAdapter,
  readCatalog,
  modelOption,
  choices,
  LIMITS,
  rpc,
}) {
  const stop = new AbortController();
  const signal = AbortSignal.any([cancellation, stop.signal, AbortSignal.timeout(LIMITS.collect)]);
  const directory = await mkdtemp(join(root, 'catalog-probe-'));
  const input = new PassThrough();
  const output = new PassThrough();
  const rl = createInterface({ input: output, crlfDelay: Infinity });
  const iter = rl[Symbol.asyncIterator]();
  const onAbort = () => rl.close();
  signal.addEventListener('abort', onAbort, { once: true });
  let status;
  let agentCapabilities;
  let callId = 0;

  const done = Promise.resolve()
    .then(() => launch(antigravityAdapter({ source, profile, catalog: true }), {
      directory,
      located,
      input,
      output,
      signal,
      onReadiness: value => { status = value; },
      onLog: log => console.error(log.message),
    }))
    .catch(error => {
      if (!stop.signal.aborted) console.error(`agy-armor 目录探测运行器异常：${error?.message || error}`);
    })
    .finally(() => output.end());

  try {
    async function call(method, params) {
      const id = ++callId;
      input.write(JSON.stringify({ ...rpc, id, method, params }) + '\n');
      for (;;) {
        const { value, done: eof } = await iter.next();
        signal.throwIfAborted();
        if (eof) throw new Error('Antigravity Armor 目录探测提前结束');
        const trimmed = value.trim();
        if (!trimmed) continue;
        const frame = JSON.parse(trimmed);
        if (frame.id !== id || frame.method) continue;
        if (frame.error) throw new Error(frame.error.message);
        if (method === 'initialize') agentCapabilities = frame.result.agentCapabilities;
        return frame.result;
      }
    }
    const { initial, byModel } = await readCatalog(call, { cwd: '/workspace/view/home/.tmp', mcpServers: [] });
    const model = modelOption(initial.configOptions);
    const named = ({ value: id, name }) => ({ id, ...(name ? { name } : {}) });
    const models = choices(model).map(choice => {
      const effort = byModel[choice.value].find(option => option?.category === 'thought_level' && option.type === 'select');
      return { ...named(choice), efforts: choices(effort).map(named) };
    });
    return {
      models,
      defaultModel: model.currentValue,
      agentCapabilities,
      credentials: status?.credentials?.state ?? 'error',
      installed: true,
    };
  } catch {
    return {
      models: [],
      failed: true,
      agentCapabilities,
      installed: false,
      credentials: status?.credentials?.state,
      reason: status?.catalog?.reason ?? '出借机 Antigravity Armor 模型目录探测失败',
    };
  } finally {
    signal.removeEventListener('abort', onAbort);
    stop.abort();
    rl.close();
    try { await iter.return?.(); } catch {}
    await done;
    await rm(directory, { recursive: true, force: true });
  }
}

export async function activate(coda, {
  probe = probeAlive,
  wait = waitAlive,
  resolveEnv = defaultResolveEnv,
  probeLaunch,
  recheckLogin,
  patchBinary = ensurePatchedBinary,
  prepareProxy = ensureProxy,
  runtimeDeps,
} = {}) {
  let queue = Promise.resolve();
  let stopped = false;
  let runtimeDispose = null;
  const initStop = new AbortController();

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
      console.warn(`agy-armor 托管 divert 代理失败（会话启动时将回退到临时代理）：${error?.message || error}`);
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
    if (cleaned) return Promise.all([queue, runtimeDispose?.()]);
    cleaned = true;
    stopped = true;
    initStop.abort();
    sub?.dispose?.();
    return Promise.all([queue, runtimeDispose?.()]);
  };
  coda.onDispose?.(cleanup);
  dispose = cleanup;

  const canRegisterIsolated = typeof coda.protocols?.register === 'function'
    && typeof coda.put === 'function'
    && typeof coda.list === 'function'
    && typeof coda.handle === 'function'
    && typeof coda.spawn === 'function'
    && typeof coda.plugin?.state === 'string';

  if (canRegisterIsolated && !stopped) {
    try {
      const root = await realpath(coda.plugin.state);
      const deps = runtimeDeps ?? await (async () => {
        const initialEnv = await resolveEnv(coda, initStop.signal);
        if (!initialEnv?.antigravity) return null;
        return loadAntigravityRuntime(initialEnv.antigravity);
      })();
      if (!deps) {
        console.warn('agy-armor 未找到 antigravity 依赖目录，跳过夜曲隔离运行时注册');
      } else if (!stopped) {
        await coda.put({ kind: KIND, key: 'local' }, { spec: {} });
        const {
          registerRuntime, antigravityAdapter, selectLayer, runLend,
          choices, LIMITS, modelOption, readCatalog, readLogin, rpc, supported,
        } = deps;
        const launch = probeLaunch ?? runLend;
        const checkCred = recheckLogin ?? readLogin;
        if (supported(process.platform) && !stopped) {
          const disposeRuntime = await registerRuntime(wrapCodaForRuntime(coda), {
            agent: 'agy-armor',
            title: 'Antigravity Armor',
            recheckLogin: checkCred,
            async discoverCatalog(signal, previous, candidates) {
              const failed = reason => ({ models: [], failed: true, installed: false, reason });
              const { descriptor } = antigravityAdapter({ source: '', catalog: true });
              const check = await selectLayer(candidates, descriptor, signal);
              if (!check.supported) return failed(check.message);

              let resolved;
              try { resolved = await resolveEnv(coda, signal); }
              catch { return failed('无法读取出借机上的 Antigravity CLI 绑定'); }
              if (!resolved?.agy) return failed('出借机没有可用的 Antigravity');

              const settings = coda.settings ? await coda.settings.get() : {};
              const cfg = buildDivertConfig({ stateDir: root, settings });
              let patched;
              try {
                patched = await patchBinary({ source: resolved.agy, stateDir: root, profileDir: cfg.profileDir });
              } catch (error) {
                return failed(`出借机准备 Antigravity Armor 补丁副本失败：${error?.message || error}`);
              }

              const harness = createHash('sha256');
              try {
                for await (const chunk of createReadStream(patched.binary, { signal })) harness.update(chunk);
              } catch {
                return failed('无法核对出借机的 Antigravity Armor 补丁副本');
              }

              const key = JSON.stringify([
                check.identity,
                check.release.sha256,
                check.runnerDigest,
                harness.digest('hex'),
                plugin.version,
                descriptor.requires,
              ]);
              if (previous?.key === key) {
                const credentials = await checkCred(signal).then(token => token ? 'ready' : 'missing', () => 'error');
                return { ...previous, credentials };
              }

              let proxy;
              try {
                proxy = await prepareProxy({ cfg });
              } catch (error) {
                return failed(`出借机启动本地 divert 代理失败：${error?.message || error}`);
              }
              try {
                const profile = buildIsolatedProfile(proxy.port);
                const result = await probeCatalog({
                  root,
                  source: patched.binary,
                  profile,
                  located: check,
                  launch,
                  cancellation: signal,
                  antigravityAdapter,
                  readCatalog,
                  modelOption,
                  choices,
                  LIMITS,
                  rpc,
                });
                return { ...result, key };
              } finally {
                await proxy.close().catch(() => {});
              }
            },
          });
          if (stopped) await disposeRuntime?.();
          else runtimeDispose = disposeRuntime;
        }
      }
    } catch (error) {
      if (!stopped) console.warn(`agy-armor 注册夜曲隔离运行时失败：${error?.message || error}`);
    }
  }
}

export function deactivate() {
  const close = dispose;
  dispose = undefined;
  return close?.();
}
