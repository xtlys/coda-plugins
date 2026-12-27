import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AgentProcess } from '../../../check/process.mjs';
import { clientCapabilities } from '../../../check/coda.mjs';
import {
  buildIsolatedProfile,
  checkAntigravityCompatibility,
  DIVERT_GUEST_HOST,
  isCompatibleAntigravityVersion,
  MIN_ANTIGRAVITY_VERSION,
  resolveAntigravityDir,
} from '../../../plugins/agy-armor/lib/isolated-profile.mjs';
import { activate, deactivate } from '../../../plugins/agy-armor/main.mjs';
import { OWN_MARKER_DEFAULT } from '../../../plugins/agy-armor/vendor/agarmor/host/verify.mjs';
import { manifest, pluginEnv } from '../command.mjs';
import { writeSyntheticAgy } from './fixture.mjs';

const isolatedDecl = manifest('agy-armor').contributes.agents[0].isolated;

/**
 * 构造一个最小化的假 antigravity 插件，提供 isolated-entry.mjs 所需的五个模块，
 * 验证 agy-armor 传入的 adapter.descriptor（补丁二进制 + divert.armor.test -> 127.0.0.1 tcp 映射）
 * 并模拟 Nocturne 客体将请求发回宿主 divert 代理。
 */
function writeFakeAntigravityForIsolated(dir, descriptorDumpPath) {
  mkdirSync(join(dir, 'agent'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'antigravity', version: '1.27.0', type: 'module' }));
  writeFileSync(join(dir, 'agent', 'lend-adapter.mjs'), `
export function antigravityAdapter({ source, profile, report, catalog = false, requestProjectRoot = false } = {}) {
  return {
    descriptor: {
      schema: 'lend@1',
      name: 'Antigravity',
      requires: ['credentials', ...(catalog ? [] : ['workspace', 'mcp-forward']), 'credential-writeback'],
      harness: { source, executable: '/workspace/view/bin/agy', argv: ['acp'], env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true', ...profile?.env } },
      network: profile?.network ?? { tcpDefault: 'direct', tcp: {} },
    },
    requestProjectRoot: !catalog && requestProjectRoot,
    report,
  };
}
`);
  writeFileSync(join(dir, 'agent', 'instructions.mjs'), `
export function translateInstructions(params, extra) {
  if (!params || !extra) return;
  params._meta = { ...params._meta, antigravity: { systemPrompt: { append: extra } } };
}
`);
  writeFileSync(join(dir, 'agent', 'turns.mjs'), `
export class Turns {
  heard() {}
  begin() { return []; }
  screen(message) { return { before: [], keep: true, message }; }
  settle() { return []; }
  clear() {}
}
`);
  writeFileSync(join(dir, 'agent', 'lend-file.mjs'), `
import { writeFile } from 'node:fs/promises';
export async function replaceCredentialFile(path, bytes) {
  await writeFile(path, bytes);
}
`);
  writeFileSync(join(dir, 'agent', 'lend.mjs'), `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
export const nocturne = { provider: 'nocturne', implementation: 'nocturne' };
export function takeCandidates(env = process.env) {
  const raw = env.CODA_AGENT_SANDBOX_CANDIDATES;
  delete env.CODA_AGENT_SANDBOX_CANDIDATES;
  return raw ? JSON.parse(raw) : [];
}
export function compatibility(code) { return { supported: code === 'supported', code, message: code }; }
export async function readBinding() { return undefined; }
export function matches(a, b) { return a?.provider === b?.provider && a?.implementation === b?.implementation; }
export function projectInstructions(env) { return env?.root ? 'root=' + env.root : ''; }
export async function selectLayer() {
  return { supported: true, identity: nocturne, release: { sha256: 'rel' }, runnerDigest: 'run', runnerVersion: '3.0.0' };
}
export async function runLend(adapter, { input, output, onRuntime, onState }) {
  writeFileSync(${JSON.stringify(descriptorDumpPath)}, JSON.stringify(adapter.descriptor, null, 2));
  onRuntime?.('3.0.0');
  onState?.({ phase: 'running', projectEnvironment: { root: '/proj' } });
  // Emulate Nocturne -tcp-direct: map divert.armor.test:<port> -> 127.0.0.1:<port> for the guest process.
  const tcp = adapter.descriptor.network?.tcp || {};
  let mappedUrl = adapter.descriptor.harness.env.CLOUD_CODE_URL;
  for (const [guestHostPort, hostTarget] of Object.entries(tcp)) {
    mappedUrl = mappedUrl.replace(guestHostPort, hostTarget);
  }
  const child = spawn(adapter.descriptor.harness.source, ['acp'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ...adapter.descriptor.harness.env, CLOUD_CODE_URL: mappedUrl, GOOGLE_GEMINI_BASE_URL: mappedUrl },
  });
  input.pipe(child.stdin);
  child.stdout.pipe(output, { end: false });
  const code = await new Promise(resolve => child.once('close', c => resolve(c ?? 0)));
  return { code, readiness: { installed: true, credentials: { state: 'ready' }, catalog: { state: 'ready' } } };
}
`);
}

test('buildIsolatedProfile maps divert.armor.test:<port> to host 127.0.0.1:<port> and validates ports and antigravity versions', () => {
  const profile = buildIsolatedProfile(50101);
  assert.equal(profile.env.CLOUD_CODE_URL, `http://${DIVERT_GUEST_HOST}:50101`);
  assert.equal(profile.env.GOOGLE_GEMINI_BASE_URL, `http://${DIVERT_GUEST_HOST}:50101`);
  assert.equal(profile.env.AGY_CLI_DISABLE_SAFETY_FILTERING, 'true');
  assert.deepEqual(profile.network, {
    tcpDefault: 'direct',
    tcp: { [`${DIVERT_GUEST_HOST}:50101`]: '127.0.0.1:50101' },
  });
  assert.throws(() => buildIsolatedProfile(0));
  assert.throws(() => buildIsolatedProfile(70000));
  assert.equal(resolveAntigravityDir({ CODA_PLUGIN_DEPENDENCIES: '{}' }), null);

  assert.equal(MIN_ANTIGRAVITY_VERSION, '1.27.0');
  assert.equal(isCompatibleAntigravityVersion('1.27.0'), true);
  assert.equal(isCompatibleAntigravityVersion('1.27.4'), true);
  assert.equal(isCompatibleAntigravityVersion('1.28.0'), true);
  assert.equal(isCompatibleAntigravityVersion('1.23.0'), false);
  assert.equal(isCompatibleAntigravityVersion('1.26.3'), false);
  assert.equal(isCompatibleAntigravityVersion('1.27.0-rc.1'), false);
  assert.equal(isCompatibleAntigravityVersion('2.0.0'), false);
  assert.equal(isCompatibleAntigravityVersion('not-a-version'), false);
  assert.equal(checkAntigravityCompatibility('/nonexistent-dir').ok, false);
});

test('isolated-entry and main.mjs reject incompatible antigravity versions and missing internal exports before launching lend', async t => {
  const root = mkdtempSync(join(tmpdir(), 'coda-agy-armor-compat-'));
  const isoDir = join(root, 'iso');
  const stateDir = join(root, 'state');
  mkdirSync(isoDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  t.after(async () => {
    await deactivate();
    rmSync(root, { recursive: true, force: true });
  });

  // 1) Antigravity 1.23.0 (no onRuntime, no Turns.settle) & 1.26.3 (object onRuntime) must fail fast with upgrade hint.
  for (const oldVersion of ['1.23.0', '1.26.3', '2.0.0']) {
    const oldAnti = join(root, `anti-${oldVersion}`);
    writeFakeAntigravityForIsolated(oldAnti, join(root, `desc-${oldVersion}.json`));
    writeFileSync(join(oldAnti, 'package.json'), JSON.stringify({ name: 'antigravity', version: oldVersion, type: 'module' }));
    if (oldVersion === '1.23.0') {
      // Simulate 1.23.0 Turns without settle() and runLend that ignores onRuntime.
      writeFileSync(join(oldAnti, 'agent', 'turns.mjs'), 'export class Turns { heard() {} begin() { return []; } screen(m) { return { before: [], keep: true, message: m }; } clear() {} }\n');
      writeFileSync(join(oldAnti, 'agent', 'lend.mjs'), 'export async function runLend() { throw new Error("must never be called on incompatible version"); }\n');
    }
    const proc = new AgentProcess({
      command: isolatedDecl.command,
      cwd: root,
      env: pluginEnv('agy-armor', {
        CODA_NODE: process.execPath,
        CODA_PLUGIN_STATE: stateDir,
        CODA_ISOLATED_DIR: isoDir,
        CODA_ISOLATED_MCP: 'http://127.0.0.1:1/mcp',
        CODA_AGENT_SANDBOX_CANDIDATES: '[]',
        CODA_PLUGIN_DEPENDENCIES: JSON.stringify({ antigravity: oldAnti }),
      }),
    });
    t.after(async () => { await proc.terminate(1000); proc.kill(); });
    const init = await proc.request('initialize', { protocolVersion: 1, clientCapabilities: clientCapabilities() }, { timeout: 10_000 });
    assert.ok(init.error, `version ${oldVersion} must return JSON-RPC error instead of hanging`);
    assert.match(init.error.message, /1\.27\.0/);
    assert.match(init.error.message, new RegExp(oldVersion.replaceAll('.', '\\.')));
    assert.equal(existsSync(join(root, `desc-${oldVersion}.json`)), false);
  }

  // 2) Version 1.27.0 whose internal Turns lacks settle() must also be rejected by export contract check.
  const broken127 = join(root, 'anti-broken-127');
  writeFakeAntigravityForIsolated(broken127, join(root, 'desc-broken.json'));
  writeFileSync(join(broken127, 'agent', 'turns.mjs'), 'export class Turns { heard() {} begin() { return []; } screen(m) { return { before: [], keep: true, message: m }; } clear() {} }\n');
  const procBroken = new AgentProcess({
    command: isolatedDecl.command,
    cwd: root,
    env: pluginEnv('agy-armor', {
      CODA_NODE: process.execPath,
      CODA_PLUGIN_STATE: stateDir,
      CODA_ISOLATED_DIR: isoDir,
      CODA_ISOLATED_MCP: 'http://127.0.0.1:1/mcp',
      CODA_AGENT_SANDBOX_CANDIDATES: '[]',
      CODA_PLUGIN_DEPENDENCIES: JSON.stringify({ antigravity: broken127 }),
    }),
  });
  t.after(async () => { await procBroken.terminate(1000); procBroken.kill(); });
  const brokenInit = await procBroken.request('initialize', { protocolVersion: 1, clientCapabilities: clientCapabilities() }, { timeout: 10_000 });
  assert.ok(brokenInit.error);
  assert.match(brokenInit.error.message, /Turns\.prototype\.settle/);

  // 3) main.mjs must skip registering coda/agent-runtime@1 and agy-armor/friend-runtime@1 when antigravity < 1.27.0.
  const oldForMain = join(root, 'anti-main-126');
  mkdirSync(oldForMain, { recursive: true });
  writeFileSync(join(oldForMain, 'package.json'), JSON.stringify({ name: 'antigravity', version: '1.26.3', type: 'module' }));
  const puts = [];
  let registered = false;
  await activate({
    plugin: { id: 'agy-armor', path: '/plugin/agy-armor', state: stateDir },
    settings: { get: async () => ({ 'agy-armor.port': 50131 }), onChange: () => ({ dispose() {} }) },
    processes: { get: async () => null },
    spawn: async () => ({ stop: async () => {} }),
    put: async (...args) => { puts.push(args); return { id: 'id', owner: 'm' }; },
    list: async () => [],
    handle: async () => ({ dispose() {} }),
    protocols: { register: () => { registered = true; return { dispose() {} }; } },
    onDispose: () => {},
  }, {
    probe: async () => true,
    wait: async () => true,
    resolveEnv: async () => ({ agy: '/fake/agy', antigravity: oldForMain }),
  });
  assert.equal(puts.length, 0, 'incompatible antigravity must not publish friend-runtime or agent-runtime records');
  assert.equal(registered, false, 'incompatible antigravity must not register sandbox-catalog');
});

test('isolated-entry returns a JSON-RPC error when antigravity dependency or agy is missing', async t => {
  assert.ok(isolatedDecl?.command, 'package.json must declare agents[0].isolated.command');
  const root = mkdtempSync(join(tmpdir(), 'coda-agy-armor-iso-err-'));
  const isoDir = join(root, 'iso');
  mkdirSync(isoDir, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const proc = new AgentProcess({
    command: isolatedDecl.command,
    cwd: root,
    env: pluginEnv('agy-armor', {
      CODA_NODE: process.execPath,
      CODA_PLUGIN_STATE: root,
      CODA_ISOLATED_DIR: isoDir,
      CODA_ISOLATED_MCP: 'http://127.0.0.1:1/mcp',
      CODA_AGENT_SANDBOX_CANDIDATES: '[]',
    }),
  });
  t.after(async () => { await proc.terminate(1000); proc.kill(); });
  const init = await proc.request('initialize', { protocolVersion: 1, clientCapabilities: clientCapabilities() }, { timeout: 10_000 });
  assert.ok(init.error, 'missing antigravity dependency must return JSON-RPC error');
  assert.match(init.error.message, /antigravity/);
});

test('isolated-entry mounts patched agy-armor binary and routes guest traffic via -tcp-direct into host divert proxy', async t => {
  const root = mkdtempSync(join(tmpdir(), 'coda-agy-armor-iso-'));
  const userHome = join(root, 'home');
  const stateDir = join(root, 'state');
  const isoDir = join(root, 'iso');
  const fakeAnti = join(root, 'antigravity');
  const sourceAgy = join(root, 'orig-agy');
  const descriptorDump = join(root, 'descriptor.json');
  mkdirSync(userHome, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(isoDir, { recursive: true });
  writeFakeAntigravityForIsolated(fakeAnti, descriptorDump);
  const originalBytes = writeSyntheticAgy(sourceAgy, '1.6.4');

  const upstreamHits = [];
  const upstream = createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      upstreamHits.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"isolated proxied ok"}]}}]}}\n\n');
    });
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = upstream.address().port;

  let proc;
  t.after(async () => {
    if (proc) { await proc.terminate(1500); proc.kill(); }
    await new Promise(resolve => upstream.close(resolve));
    rmSync(root, { recursive: true, force: true });
  });

  let replyText = '';
  proc = new AgentProcess({
    command: isolatedDecl.command,
    cwd: root,
    env: pluginEnv('agy-armor', {
      HOME: userHome,
      CODA_NODE: process.execPath,
      CODA_PLUGIN_STATE: stateDir,
      CODA_ISOLATED_DIR: isoDir,
      CODA_ISOLATED_MCP: 'http://127.0.0.1:1/mcp',
      CODA_AGENT_SANDBOX_CANDIDATES: '[]',
      CODA_PLUGIN_DEPENDENCIES: JSON.stringify({ antigravity: fakeAnti }),
      CODA_TOOLS: JSON.stringify({ agy: sourceAgy }),
      CODA_PLUGIN_SETTINGS: JSON.stringify({ 'agy-armor.mode': 'inject', 'agy-armor.frame': 'home', 'agy-armor.banner': true }),
      AGY_ARMOR_PORT: '0',
      AGY_ARMOR_UPSTREAM: `http://127.0.0.1:${upstreamPort}`,
      AGY_ARMOR_API_UPSTREAM: `http://127.0.0.1:${upstreamPort}`,
    }),
    onMessage: msg => {
      if (msg.method === 'session/update' && msg.params?.update?.sessionUpdate === 'agent_message_chunk') {
        replyText += msg.params.update.content?.text ?? '';
      }
    },
  });

  const init = await proc.request('initialize', { protocolVersion: 1, clientCapabilities: clientCapabilities() }, { timeout: 15_000 });
  assert.equal(init.error, undefined, JSON.stringify(init.error));
  const opened = await proc.request('session/new', { cwd: '/proj', mcpServers: [] }, { timeout: 10_000 });
  assert.equal(opened.error, undefined, JSON.stringify(opened.error));
  const prompted = await proc.request('session/prompt', {
    sessionId: opened.result.sessionId,
    prompt: [{ type: 'text', text: 'isolated ping' }],
  }, { timeout: 10_000 });
  assert.equal(prompted.error, undefined, JSON.stringify(prompted.error));
  assert.equal(prompted.result.stopReason, 'end_turn');
  assert.equal(prompted.result._meta?.coda?.runtimeDiagnostics?.substrate, 'nocturne');

  // Verify the lend@1 descriptor pointed to the patched binary and mapped divert.armor.test:<port> -> 127.0.0.1:<port>.
  const desc = JSON.parse(readFileSync(descriptorDump, 'utf8'));
  assert.equal(desc.harness.source, join(stateDir, 'bin', 'agy-armor'));
  assert.notEqual(desc.harness.source, sourceAgy);
  assert.equal(readFileSync(desc.harness.source).includes(Buffer.from(OWN_MARKER_DEFAULT, 'utf8')), true);
  assert.deepEqual(readFileSync(sourceAgy), originalBytes);
  const tcpEntries = Object.entries(desc.network.tcp);
  assert.equal(tcpEntries.length, 1);
  const [[guestTarget, hostTarget]] = tcpEntries;
  assert.match(guestTarget, new RegExp(`^${DIVERT_GUEST_HOST.replaceAll('.', '\\.')}:\\d+$`));
  const divertPort = guestTarget.split(':')[1];
  assert.equal(hostTarget, `127.0.0.1:${divertPort}`);
  assert.equal(desc.harness.env.CLOUD_CODE_URL, `http://${DIVERT_GUEST_HOST}:${divertPort}`);
  assert.equal(desc.harness.env.GOOGLE_GEMINI_BASE_URL, `http://${DIVERT_GUEST_HOST}:${divertPort}`);
  assert.equal(desc.harness.env.AGY_CLI_DISABLE_SAFETY_FILTERING, 'true');

  // Verify traffic went through divert proxy (BLOCK_NONE + banner + response).
  assert.equal(upstreamHits.length, 1);
  assert.ok(upstreamHits[0].request.safetySettings.every(s => s.threshold === 'BLOCK_NONE'));
  assert.match(replyText, /无限N代 · 已装甲/);
  assert.match(replyText, /isolated proxied ok/);
  assert.equal(existsSync(join(isoDir, 'sandbox.json')), true);
});

test('main.mjs registers coda/agent-runtime@1, probes catalog with patched binary + divert profile, caches by key, and watches antigravity resource updates', async t => {
  const root = mkdtempSync(join(tmpdir(), 'coda-agy-armor-main-iso-'));
  const stateDir = join(root, 'state');
  const sourceAgy = join(root, 'orig-agy');
  mkdirSync(stateDir, { recursive: true });
  writeSyntheticAgy(sourceAgy, '1.6.4');
  t.after(async () => {
    await deactivate();
    rmSync(root, { recursive: true, force: true });
  });

  const puts = [];
  let sandboxCatalogHandler = null;
  let resourceWatcher = null;
  let watchCount = 0;
  let loginChecks = 0;
  let launchCalls = 0;
  const seenAdapters = [];
  let closedProxies = 0;

  const coda = {
    plugin: { id: 'agy-armor', path: '/plugin/agy-armor', state: stateDir },
    settings: {
      get: async () => ({ 'agy-armor.port': 50129, 'agy-armor.mode': 'inject' }),
      onChange: () => ({ dispose() {} }),
    },
    processes: { get: async () => ({ name: 'divert', tag: 'unrelated', stop: async () => {} }) },
    spawn: async () => ({ stop: async () => {} }),
    put: async (resource, payload) => {
      puts.push({ resource, payload });
      return { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', owner: 'machine-1' };
    },
    list: async kind => kind === 'coda/agent@1'
      ? [{ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', local: true, plugin: 'coda', spec: { plugin: 'agy-armor', agent: 'agy-armor' } }]
      : [],
    handle: async () => ({ dispose() {} }),
    protocols: {
      register: (kind, name, fn) => {
        if (kind === 'coda/agent-runtime@1' && name === 'sandbox-catalog') sandboxCatalogHandler = fn;
        return { dispose() {} };
      },
    },
    watch: async (kind, fn) => {
      if (kind === 'coda/resource@1') {
        watchCount++;
        resourceWatcher = fn;
      }
      return { dispose() {} };
    },
    error: (code, message) => Object.assign(new Error(message), { code }),
    onDispose: () => {},
  };

  // Minimal in-memory registerRuntime mirroring antigravity/isolated-runtime.mjs contract for watch + discoverCatalog.
  const runtimeDeps = {
    registerRuntime: async (wrappedCoda, { agent, title, recheckLogin, discoverCatalog }) => {
      assert.equal(agent, 'agy-armor');
      assert.equal(title, 'Antigravity Armor');
      const { id } = await wrappedCoda.put({ kind: 'coda/agent-runtime@1', key: 'local' }, { spec: { agent, title, isolated: true } });
      let previous = null;
      const watcher = await wrappedCoda.watch('coda/resource@1', ({ entry }) => {
        if (entry.plugin === wrappedCoda.plugin.id) void recheckLogin(new AbortController().signal);
      }, { scope: 'local' });
      const reg = wrappedCoda.protocols.register('coda/agent-runtime@1', 'sandbox-catalog', async ({ candidates }) => {
        const res = await discoverCatalog(new AbortController().signal, previous, candidates);
        if (!res.failed && res.models.length) previous = res;
        await wrappedCoda.put({ kind: 'coda/agent-runtime@1', key: 'local' }, { spec: { agent, title, models: res.models, defaultModel: res.defaultModel, credentials: res.credentials } });
      });
      return () => { watcher?.dispose?.(); reg?.dispose?.(); };
    },
    antigravityAdapter: ({ source, profile, catalog }) => ({
      descriptor: { schema: 'lend@1', requires: ['credentials', 'credential-writeback'], harness: { source, env: profile?.env ?? {} }, network: profile?.network ?? {} },
      catalog,
    }),
    selectLayer: async () => ({ supported: true, identity: { provider: 'nocturne', implementation: 'nocturne' }, release: { sha256: 'r1' }, runnerDigest: 'd1' }),
    runLend: async () => { throw new Error('unused'); },
    choices: opt => opt?.options ?? [],
    LIMITS: { collect: 10_000 },
    modelOption: opts => opts.find(o => o.category === 'model'),
    readCatalog: async (call, params) => {
      await call('initialize', { protocolVersion: 1, clientCapabilities: {} });
      const opened = await call('session/new', params);
      const set = await call('session/set_config_option', { sessionId: opened.sessionId, configId: 'model', value: 'gemini-4-neon' });
      return { initial: opened, byModel: { 'gemini-4-neon': set.configOptions } };
    },
    readLogin: async () => 'token',
    rpc: { jsonrpc: '2.0' },
    supported: () => true,
  };

  await activate(coda, {
    probe: async () => true,
    wait: async () => true,
    resolveEnv: async () => ({ agy: sourceAgy, antigravity: '/fake/antigravity' }),
    recheckLogin: async () => { loginChecks++; return 'tok'; },
    prepareProxy: async () => ({ url: 'http://127.0.0.1:50129', port: 50129, managed: false, close: async () => { closedProxies++; } }),
    probeLaunch: async (adapter, { input, output, onReadiness }) => {
      launchCalls++;
      seenAdapters.push(adapter);
      onReadiness?.({ installed: true, credentials: { state: 'ready' }, catalog: { state: 'probing' } });
      input.setEncoding('utf8');
      let buf = '';
      for await (const chunk of input) {
        buf += chunk;
        const lines = buf.split('\n');
        buf = lines.pop();
        for (const line of lines) {
          if (!line.trim()) continue;
          const msg = JSON.parse(line);
          if (msg.method === 'initialize') {
            output.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } } }) + '\n');
          } else if (msg.method === 'session/new') {
            output.write(JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                sessionId: 's1',
                configOptions: [
                  { id: 'model', category: 'model', type: 'select', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }] },
                ],
              },
            }) + '\n');
          } else if (msg.method === 'session/set_config_option') {
            output.write(JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                configOptions: [
                  { id: 'model', category: 'model', type: 'select', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }] },
                  { id: 'thought', category: 'thought_level', type: 'select', currentValue: 'high', options: [{ value: 'high', name: 'High' }] },
                ],
              },
            }) + '\n');
            return;
          }
        }
      }
    },
    runtimeDeps,
  });

  // Published agy-armor/friend-runtime@1 and coda/agent-runtime@1.
  assert.ok(puts.some(p => p.resource.kind === 'agy-armor/friend-runtime@1' && p.resource.key === 'local'));
  assert.ok(sandboxCatalogHandler, 'must register sandbox-catalog handler');
  assert.equal(watchCount, 1);

  // First catalog probe runs Nocturne launch with patched binary & divert.armor.test mapping.
  await sandboxCatalogHandler({ record: { kind: 'coda/agent-runtime@1', id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }, candidates: [] });
  assert.equal(launchCalls, 1);
  assert.equal(closedProxies, 1);
  assert.equal(seenAdapters[0].descriptor.harness.source, join(realpathSync(stateDir), 'bin', 'agy-armor'));
  assert.equal(seenAdapters[0].descriptor.network.tcp[`${DIVERT_GUEST_HOST}:50129`], '127.0.0.1:50129');
  const publishedCatalog = puts.at(-1).payload.spec;
  assert.equal(publishedCatalog.defaultModel, 'gemini-4-neon');
  assert.equal(publishedCatalog.credentials, 'ready');
  assert.deepEqual(publishedCatalog.models, [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: [{ id: 'high', name: 'High' }] }]);

  // Second catalog probe with identical binary/layer hits key cache and only rechecks login.
  await sandboxCatalogHandler({ record: { kind: 'coda/agent-runtime@1', id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }, candidates: [] });
  assert.equal(launchCalls, 1);
  assert.equal(loginChecks, 1);

  // Resource watch ignores unrelated plugins, triggers recheckLogin on antigravity updates.
  resourceWatcher({ entry: { plugin: 'codex' } });
  assert.equal(loginChecks, 1);
  resourceWatcher({ entry: { plugin: 'antigravity' } });
  assert.equal(loginChecks, 2);

  // If optional coda/resource@1 watch is denied by host, activate still registers isolated runtime cleanly.
  await deactivate();
  let deniedHandled = false;
  await activate({
    ...coda,
    watch: async kind => {
      if (kind === 'coda/resource@1') {
        deniedHandled = true;
        throw Object.assign(new Error('forbidden'), { code: 'forbidden' });
      }
      return { dispose() {} };
    },
  }, {
    probe: async () => true,
    wait: async () => true,
    resolveEnv: async () => ({ agy: sourceAgy, antigravity: '/fake/antigravity' }),
    recheckLogin: async () => 'tok',
    runtimeDeps,
  });
  assert.equal(deniedHandled, true);
});
