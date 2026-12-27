// 夜曲（Nocturne）隔离借用入口：
// 复用原 antigravity 插件的 lend@1 / Turns / 指令翻译 / 凭据写回模块，
// 客体挂载 agy-armor 的等长补丁副本，并通过 network.tcp（-tcp-direct）将模型流量导向出借机本地 divert 代理，
// 使跨机或好友借用会话同样获得完整的二进制补丁 + 出站整形/帧注入/首轮开场白装甲。
import { join } from 'node:path';
import { isAbsolute } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough, Readable } from 'node:stream';
import { buildDivertConfig } from '../lib/config.mjs';
import { buildIsolatedProfile, importAntigravityModule, resolveAntigravityDir } from '../lib/isolated-profile.mjs';
import { ensurePatchedBinary, resolveSourceAgy } from '../lib/patcher.mjs';
import { ensureProxy } from '../lib/proxy.mjs';

const { CODA_ISOLATED_DIR: directory, CODA_ISOLATED_MCP: callback, CODA_PLUGIN_STATE: stateDir } = process.env;
const opening = ['session/new', 'session/load', 'session/resume'];
const OBJECT = value => value !== null && typeof value === 'object' && !Array.isArray(value);

const stop = new AbortController();
for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(name, () => stop.abort());

// mcp-forward 等待首帧后才会报告运行中。
async function firstFrame() {
  let frame = '';
  for await (const chunk of process.stdin.setEncoding('utf8').iterator({ destroyOnReturn: false })) {
    const end = chunk.indexOf('\n');
    if (end < 0) {
      frame += chunk;
      continue;
    }
    if (end + 1 < chunk.length) process.stdin.unshift(chunk.slice(end + 1));
    return frame + chunk.slice(0, end + 1);
  }
  return frame;
}

stop.signal.addEventListener('abort', () => process.stdin.push(null), { once: true });
const first = await firstFrame();
if (!first) process.exit(0);

let request;
try {
  request = JSON.parse(first);
} catch (error) {
  process.stderr.write(`agy-armor 隔离入口首帧 JSON 无效：${error?.message || error}\n`);
  process.stdin.destroy();
  process.exit(1);
}

async function failPreflight(message) {
  process.stderr.write(`${message}\n`);
  if (request.id != null && (request.method === 'initialize' || opening.includes(request.method))) {
    const reply = { jsonrpc: '2.0', id: request.id, error: { code: -32603, message } };
    await new Promise(resolve => process.stdout.write(JSON.stringify(reply) + '\n', resolve));
  }
  process.stdin.destroy();
  process.exitCode = 1;
}

if (!directory || !callback) {
  await failPreflight('缺少 Core 隔离运行时环境');
  process.exit(1);
}
if (typeof stateDir !== 'string' || !isAbsolute(stateDir)) {
  await failPreflight('agy-armor 缺少有效的插件状态目录（CODA_PLUGIN_STATE）');
  process.exit(1);
}
const antigravityDir = resolveAntigravityDir(process.env);
if (!antigravityDir) {
  await failPreflight('agy-armor 隔离运行时需要 antigravity 插件提供夜曲适配，请确认已安装 antigravity 插件并在 Coda 中重新安装 agy-armor');
  process.exit(1);
}

const [lend, lendAdapter, instructionsMod, turnsMod, lendFile] = await Promise.all([
  importAntigravityModule(antigravityDir, 'agent/lend.mjs'),
  importAntigravityModule(antigravityDir, 'agent/lend-adapter.mjs'),
  importAntigravityModule(antigravityDir, 'agent/instructions.mjs'),
  importAntigravityModule(antigravityDir, 'agent/turns.mjs'),
  importAntigravityModule(antigravityDir, 'agent/lend-file.mjs'),
]);

const { compatibility, matches, nocturne, projectInstructions, readBinding, runLend, selectLayer, takeCandidates } = lend;
const { antigravityAdapter } = lendAdapter;
const { translateInstructions } = instructionsMod;
const { Turns } = turnsMod;
const { replaceCredentialFile } = lendFile;

let candidates;
try {
  candidates = takeCandidates();
} catch (error) {
  await failPreflight(error?.message || '沙箱候选快照无效');
  process.exit(1);
}

const source = resolveSourceAgy(process.env);
if (!source) {
  await failPreflight('找不到原版 Antigravity CLI（agy），请先在「资源」里为运行机安装 Antigravity');
  process.exit(1);
}

const cfg = buildDivertConfig({ stateDir, env: process.env });
let patched;
try {
  patched = await ensurePatchedBinary({ source, stateDir, profileDir: cfg.profileDir });
} catch (error) {
  await failPreflight(`agy-armor 准备补丁版 agy 副本失败：${error?.message || error}`);
  process.exit(1);
}

let proxy;
try {
  proxy = await ensureProxy({ cfg });
} catch (error) {
  await failPreflight(`agy-armor 启动本地 divert 代理失败：${error?.message || error}`);
  process.exit(1);
}

try {
  let fault;
  const profile = buildIsolatedProfile(proxy.port);
  const adapter = antigravityAdapter({
    source: patched.binary,
    profile,
    report: reason => { fault = reason; },
    requestProjectRoot: process.env.CODA_AGENT_POLICY !== 'packaged',
  });

  const bindingFile = join(directory, 'sandbox.json');
  const restoring = method => method === 'session/load' || method === 'session/resume';
  const binding = await readBinding(bindingFile) ?? (restoring(request.method) ? nocturne : undefined);
  const located = await selectLayer(candidates, adapter.descriptor, stop.signal, {
    binding,
    requestProjectRoot: adapter.requestProjectRoot,
  });

  const pending = new Map();
  const input = new PassThrough();
  const turns = new Turns({ input: () => !fault && input.writable ? input : null });
  const flush = [];
  let diagnostics;
  const output = new PassThrough();

  function track({ method, id, params }) {
    turns.heard({ method, id, params });
    if (opening.includes(method) || method === 'session/prompt') pending.set(id, method);
    if (method === 'session/prompt') flush.push(...turns.begin(id, params?.sessionId));
  }

  function attach(message) {
    const field = message.error ? 'error' : 'result';
    const value = message[field];
    const meta = field === 'error' ? value.data ?? undefined : value;
    if (!OBJECT(value) || (meta !== undefined && !OBJECT(meta))) return;
    const coda = { ...meta?._meta?.coda, runtimeDiagnostics: diagnostics };
    const _meta = { ...meta?._meta, coda };
    message[field] = field === 'error' ? { ...value, data: { ...value.data, _meta } } : { ...value, _meta };
  }

  async function* lines() {
    yield* createInterface({ input: output });
    yield* turns.settle().map(message => JSON.stringify(message));
  }

  async function* screening() {
    for await (let line of lines()) {
      const message = line.trim() && JSON.parse(line);
      if (!message) continue;
      yield* flush.splice(0).map(held => JSON.stringify(held) + '\n');
      const screened = turns.screen(message);
      for (const held of screened.before) yield JSON.stringify(held) + '\n';
      if (!screened.keep) continue;
      const kind = message.method ? undefined : pending.get(message.id);
      if (!message.method && opening.includes(kind) && message.result && !fault) {
        try { await replaceCredentialFile(bindingFile, JSON.stringify(located.identity), stop.signal); }
        catch { fault = '无法保存会话沙箱绑定'; }
      }
      let reply = message;
      if (!message.method && pending.delete(message.id) && fault) {
        reply = { jsonrpc: '2.0', id: message.id, error: { code: -32603, message: fault } };
        fault = null;
      }
      if (kind === 'session/prompt' && diagnostics) attach(reply);
      if (kind === 'session/prompt' || reply !== message) line = JSON.stringify(reply);
      yield line + '\n';
    }
  }

  async function* replies() {
    try { yield* screening(); } finally { turns.clear(); }
  }

  const outStream = Readable.from(replies(), { objectMode: false });
  const outDone = new Promise(resolve => {
    outStream.once('end', resolve);
    outStream.once('close', resolve);
    outStream.once('error', resolve);
  });
  outStream.pipe(process.stdout, { end: false });

  const started = Promise.withResolvers();
  let instructions;
  let runEnded = false;

  async function* requests() {
    track(request);
    yield first;
    for await (let line of createInterface({ input: process.stdin })) {
      if (runEnded) break;
      const trimmed = line.trim();
      if (!trimmed) continue;
      const message = JSON.parse(trimmed);
      const opens = opening.includes(message.method);
      if (opens) {
        await started.promise;
        if (runEnded) break;
        if (restoring(message.method) && !matches(await readBinding(bindingFile) ?? nocturne, located.identity)) {
          const error = { code: -32603, message: compatibility('binding-mismatch').message };
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, error }) + '\n');
          continue;
        }
      }
      if (instructions && opens) {
        try { translateInstructions(message.params, instructions); }
        catch (error) {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: error.message } }) + '\n');
          continue;
        }
        line = JSON.stringify(message);
      }
      track(message);
      yield line + '\n';
    }
  }

  const { code, readiness, preflight } = await runLend(adapter, {
    located,
    directory,
    callback,
    signal: stop.signal,
    output,
    input,
    onRuntime: runnerVersion => {
      diagnostics = { v: 1, substrate: 'nocturne', ...(runnerVersion && { runnerVersion }) };
      Readable.from(requests(), { objectMode: false }).pipe(input);
    },
    onState({ phase, projectEnvironment }) {
      if (phase !== 'running') return;
      instructions = projectInstructions(projectEnvironment);
      started.resolve();
    },
    onLog: log => console.error(log.message),
  });

  runEnded = true;
  started.resolve();
  output.end();
  await outDone;

  if (readiness?.installed === false) {
    const message = readiness.catalog.reason;
    console.error(message);
    if (preflight && request.id != null && (request.method === 'initialize' || opening.includes(request.method))) {
      const reply = { jsonrpc: '2.0', id: request.id, error: { code: -32603, message } };
      await new Promise(resolve => process.stdout.write(JSON.stringify(reply) + '\n', resolve));
    }
  }
  process.stdin.destroy();
  process.exitCode = code ?? 1;
} finally {
  await proxy.close().catch(() => {});
}
