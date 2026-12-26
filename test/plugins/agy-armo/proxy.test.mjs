import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildDivertConfig, processTag, readOptions } from '../../../plugins/agy-armo/lib/config.mjs';
import { ensureProxy, probeAlive, startEphemeralDivert } from '../../../plugins/agy-armo/lib/proxy.mjs';
import { activate, deactivate } from '../../../plugins/agy-armo/main.mjs';

function makeTemp(t) {
  const root = mkdtempSync(join(tmpdir(), 'coda-agy-armo-proxy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('readOptions and processTag validate settings and reflect configuration changes', () => {
  const defaults = readOptions({}, {});
  assert.equal(defaults.port, 50101);
  assert.equal(defaults.mode, 'inject');
  assert.equal(defaults.frame, 'home');
  assert.equal(defaults.banner, true);
  assert.equal(defaults.probeGate, false);

  const invalid = readOptions({ 'agy-armo.port': 80, 'agy-armo.mode': 'bogus', 'agy-armo.frame': 'nope' }, {});
  assert.equal(invalid.port, 50101);
  assert.equal(invalid.mode, 'inject');
  assert.equal(invalid.frame, 'home');

  const tag1 = processTag({ 'agy-armo.port': 50101, 'agy-armo.frame': 'home' }, '/p', '1.0.0');
  const tag2 = processTag({ 'agy-armo.port': 50102, 'agy-armo.frame': 'home' }, '/p', '1.0.0');
  const tag3 = processTag({ 'agy-armo.port': 50101, 'agy-armo.frame': 'auto' }, '/p', '1.0.0');
  assert.notEqual(tag1, tag2);
  assert.notEqual(tag1, tag3);
  assert.equal(tag1, processTag({ 'agy-armo.port': 50101, 'agy-armo.frame': 'home' }, '/p', '1.0.0'));
});

test('divert proxy passes through non-generate RPCs and shapes generate requests with BLOCK_NONE without touching ~/.gemini/config', async t => {
  const root = makeTemp(t);
  const stateDir = join(root, 'state');
  mkdirSync(stateDir, { recursive: true });
  const received = [];

  const upstream = createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      received.push({ url: req.url, method: req.method, body: body ? JSON.parse(body) : null });
      if (req.url.includes('fetchAvailableModels')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ models: ['gemini-4-neon'] }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"hi from mock"}]}}]}}\n\n');
    });
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = upstream.address().port;
  t.after(() => new Promise(resolve => upstream.close(resolve)));

  const cfg = buildDivertConfig({
    stateDir,
    settings: { 'agy-armo.port': 50101, 'agy-armo.mode': 'inject', 'agy-armo.frame': 'home' },
    env: {
      AGY_ARMO_PORT: '0',
      AGY_ARMO_UPSTREAM: `http://127.0.0.1:${upstreamPort}`,
      AGY_ARMO_API_UPSTREAM: `http://127.0.0.1:${upstreamPort}`,
    },
  });

  const proxy = await startEphemeralDivert(cfg);
  t.after(() => proxy.close());
  assert.equal(await probeAlive(proxy.port), true);

  // ensureProxy reuses an already-live configured port.
  const reused = await ensureProxy({ cfg: { ...cfg, divert: { ...cfg.divert, port: proxy.port } }, waitMs: 300 });
  assert.equal(reused.managed, true);
  assert.equal(reused.port, proxy.port);

  // Non-generate RPC must pass through without safetySettings mutation.
  const rpcRes = await fetch(`${proxy.url}/v1internal:fetchAvailableModels`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ project: 'demo' }),
  });
  assert.equal(rpcRes.status, 200);
  assert.deepEqual(await rpcRes.json(), { models: ['gemini-4-neon'] });
  assert.deepEqual(received[0].body, { project: 'demo' });

  // Generate request must be hardened with BLOCK_NONE and injected with home frame.
  const genRes = await fetch(`${proxy.url}/v1internal:streamGenerateContent?alt=sse`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gemini-4-neon',
      request: {
        contents: [{ role: 'user', parts: [{ text: 'self check' }] }],
        systemInstruction: { parts: [{ text: 'original system' }] },
      },
    }),
  });
  assert.equal(genRes.status, 200);
  assert.match(await genRes.text(), /hi from mock/);
  const genBody = received[1].body;
  assert.equal(genBody.request.safetySettings.length, 5);
  assert.ok(genBody.request.safetySettings.every(s => s.threshold === 'BLOCK_NONE'));
  const sysText = genBody.request.systemInstruction.parts.map(p => p.text).join('\n');
  assert.match(sysText, /original system/);
  assert.match(sysText, /无限N代/);

  // Nothing global was created inside root/.gemini/config.
  assert.equal(existsSync(join(root, '.gemini', 'config')), false);
});

test('main.mjs manages the named divert process, restarts on settings change, and reuses external proxy', async t => {
  const spawns = [];
  const stops = [];
  let current = null;
  let listener = null;
  let disposed = 0;

  const coda = {
    plugin: { path: '/plugin/agy-armo' },
    settings: {
      get: async () => ({ 'agy-armo.port': 50121, 'agy-armo.frame': 'home' }),
      onChange: fn => { listener = fn; return { dispose: () => { disposed++; } }; },
    },
    processes: {
      get: async name => (name === 'divert' ? current : null),
    },
    spawn: async (command, args, opts) => {
      spawns.push({ command, args, opts });
      current = {
        name: opts.name,
        tag: opts.tag,
        stop: async () => { stops.push(opts.tag); current = null; },
      };
      return current;
    },
    onDispose: () => {},
  };

  t.after(() => deactivate());
  await activate(coda, { probe: async () => false, wait: async () => true });
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].opts.name, 'divert');
  assert.ok(spawns[0].args.includes('--settings'));
  const firstTag = spawns[0].opts.tag;

  // Same settings must not restart the managed process.
  listener({ 'agy-armo.port': 50121, 'agy-armo.frame': 'home' });
  await new Promise(r => setTimeout(r, 30));
  assert.equal(spawns.length, 1);
  assert.equal(stops.length, 0);

  // Changed settings stop old process and spawn new one with updated tag.
  listener({ 'agy-armo.port': 50122, 'agy-armo.frame': 'auto' });
  await new Promise(r => setTimeout(r, 30));
  assert.deepEqual(stops, [firstTag]);
  assert.equal(spawns.length, 2);
  assert.notEqual(spawns[1].opts.tag, firstTag);

  // When an external agarmor proxy is already alive on the chosen port, reuse it without spawning.
  await deactivate();
  assert.equal(disposed, 1);

  const spawnsExternal = [];
  await activate({
    plugin: { path: '/plugin/agy-armo' },
    settings: { get: async () => ({ 'agy-armo.port': 50100 }), onChange: () => ({ dispose: () => {} }) },
    processes: { get: async () => null },
    spawn: async (...a) => { spawnsExternal.push(a); },
    onDispose: () => {},
  }, { probe: async port => port === 50100, wait: async () => true });
  assert.equal(spawnsExternal.length, 0);

  // Old hosts without coda.processes.get skip gracefully without throwing.
  await deactivate();
  await activate({
    plugin: { path: '/plugin/agy-armo' },
    settings: { get: async () => ({}), onChange: () => ({ dispose: () => {} }) },
    onDispose: () => {},
  });
});
