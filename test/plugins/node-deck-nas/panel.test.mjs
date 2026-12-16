import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { test } from 'node:test';
import { panel as productionPanel } from '../../../views/node-deck-nas/main.mjs';
import { normalizeSnapshot, staleSnapshot } from '../../../views/node-deck-nas/view/model.mjs';

const plugin = new URL('../../../views/node-deck-nas/', import.meta.url);
const client = { role: 'client', device: 'space:client_A-123' };
const request = (path = '/status?window=900', method = 'GET', headers) =>
  new Request('http://service' + path, { method, headers });
const statusBody = () => ({
  now: 1800000000,
  window: 900,
  bucket: 5,
  nodes: [],
  can_control: true,
  cooler: 'https://external.invalid/',
  events: [[1, 'private event']],
  climate: {
    configured: true,
    ts: 1800000000,
    room_c: 23.5,
    study_c: 19.4,
    ac: { mode: 'cool', current_c: 24, target_c: 23, modes: ['cool', 'off'], min_c: 16, max_c: 30, step: 1 },
    warnings: ['room sensor unavailable', 'study sensor unavailable', '书房传感器未连接'],
  },
});

async function fixture(t, respond) {
  // Only a temporary local fixture is contacted. The production socket is never opened.
  const directory = await mkdtemp('/tmp/nd-coda-test-');
  const socket = directory + '/panel.sock';
  const calls = [];
  const server = createServer((req, res) => {
    calls.push({ method: req.method, path: req.url, headers: { ...req.headers } });
    if (respond) return respond(req, res, calls);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(statusBody()));
  });
  server.listen(socket);
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true });
  });
  const source = await readFile(new URL('main.mjs', plugin), 'utf8');
  assert.equal(source.split("'/run/node-deck/panel.sock'").length, 2);
  const testSource = source.replace("'/run/node-deck/panel.sock'", JSON.stringify(socket));
  const module = await import('data:text/javascript;base64,' + Buffer.from(testSource).toString('base64'));
  const registrations = [];
  const pages = new Map();
  await module.activate({
    views: {
      register(id, provider) {
        pages.set(id, provider);
      },
    },
    serve(id, handler) {
      registrations.push({ id, handler });
    },
  });
  const manifest = JSON.parse(await readFile(new URL('package.json', plugin), 'utf8'));
  assert.deepEqual(
    [...pages.keys()],
    manifest.contributes.views.map(view => view.id),
  );
  for (const view of manifest.contributes.views) {
    const provider = pages.get(view.id);
    assert.equal(typeof provider.open, 'function');
    await provider.open({ view: view.id, caller: client });
  }
  assert.equal(registrations.length, 1);
  assert.equal(registrations[0].id, 'panel');
  return { handler: registrations[0].handler, calls, server };
}

test('requires an authenticated space client and never accepts another principal', async () => {
  const denied = [
    undefined,
    null,
    {},
    { local: true },
    { role: 'client', device: 'guest' },
    { role: 'client', device: 'space:' },
    { role: 'client', device: 'space:bad id' },
    { ...client, role: 'backend' },
    { ...client, local: true },
    { ...client, friend: true },
    { ...client, plugin: 'other' },
    { ...client, plugin: null },
    { ...client, device: 'space:' + 'x'.repeat(201) },
  ];
  for (const caller of denied) {
    const response = await productionPanel(request(), { caller });
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), {});
  }
});

test('rejects all write methods, other paths and parameter overrides before any upstream request', async t => {
  const { handler, calls } = await fixture(t);
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']) {
    const response = await handler(request('/status?window=900', method), { caller: client });
    assert.equal(response.status, 405, method);
    assert.equal(response.headers.get('allow'), 'GET');
  }
  for (const path of ['/', '/ac', '/api/ac', '/status/', '//status', '/status%2f', '/status?window=900#fragment']) {
    assert.equal((await handler(request(path), { caller: client })).status, 404, path);
  }
  for (const path of [
    '/status',
    '/status?window=0',
    '/status?window=-900',
    '/status?window=0900',
    '/status?window=900&window=900',
    '/status?window=900&url=http://elsewhere.invalid',
    '/status?window=900&socket=/tmp/other',
    '/status?window=900&method=POST',
  ]) {
    assert.equal((await handler(request(path), { caller: client })).status, 400, path);
  }
  for (const url of ['http://elsewhere.invalid/status?window=900']) {
    assert.equal((await handler(new Request(url), { caller: client })).status, 404);
  }
  assert.throws(() => new Request('http://user@service/status?window=900'));
  assert.equal(calls.length, 0);
});

test('two independent clients can read, with fixed upstream destination and enforced read-only data', async t => {
  const { handler, calls } = await fixture(t);
  const answers = await Promise.all(
    [client, { ...client, device: 'space:client_B-456' }].map(caller =>
      handler(
        request(undefined, 'GET', {
          Authorization: 'test-value',
          Cookie: 'test-cookie',
          'X-Deck-Confirm': 'yes',
          'X-Forwarded-Host': 'elsewhere.invalid',
          'Tailscale-User-Login': 'not-forwarded',
        }),
        { caller },
      ),
    ),
  );
  for (const response of answers) {
    assert.equal(response.status, 200);
    assert.match(response.headers.get('cache-control'), /private.*no-store/);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    const body = await response.json();
    assert.equal(body.can_control, false);
    assert.equal(body.cooler, null);
    assert.deepEqual(body.events, []);
    assert.equal(body.climate.room_c, 23.5);
    assert.deepEqual(body.climate.ac, { mode: 'cool', target_c: 23, current_c: 24 });
    assert.deepEqual(body.climate.warnings, ['room sensor unavailable']);
    assert.equal('study_c' in body.climate, false);
    assert.equal(body.window, 900);
  }
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.method, 'GET');
    assert.equal(call.path, '/status?window=900');
    assert.equal(call.headers.host, 'node-deck');
    assert.equal(call.headers['accept-encoding'], 'identity');
    for (const name of ['authorization', 'cookie', 'x-deck-confirm', 'x-forwarded-host', 'tailscale-user-login'])
      assert.equal(call.headers[name], undefined);
  }
});

test('all five predefined history ranges remain read-only', async t => {
  const { handler, calls } = await fixture(t);
  for (const window of ['900', '3600', '21600', '86400', '604800']) {
    const response = await handler(request('/status?window=' + window), { caller: client });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).window, Number(window));
  }
  assert.deepEqual(
    calls.map(call => call.path),
    ['900', '3600', '21600', '86400', '604800'].map(window => '/status?window=' + window),
  );
});

test('upstream failures, redirects, compression and malformed or oversized payloads fail closed', async t => {
  const cases = [
    ['upstream error', 500, '{}', {}],
    ['redirect', 302, '{}', { Location: 'https://external.invalid/' }],
    ['invalid JSON', 200, 'not JSON', {}],
    ['invalid shape', 200, '{"now":1,"nodes":{}}', {}],
    ['non-finite time', 200, '{"now":null,"nodes":[]}', {}],
    ['compressed response', 200, '{}', { 'Content-Encoding': 'gzip' }],
    ['oversized', 200, ' '.repeat(512 * 1024 + 1), {}],
  ];
  for (const [name, status, body, headers] of cases)
    await t.test(name, async t => {
      const { handler, calls } = await fixture(t, (_req, res) => {
        res.writeHead(status, headers);
        res.end(body);
      });
      const response = await handler(request(), { caller: client });
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), { error: 'NAS 状态暂不可用' });
      assert.equal(calls.length, 1);
    });
});

test('closed fixture and caller cancellation produce a generic unavailable response', async t => {
  const fixtureOne = await fixture(t);
  await new Promise(resolve => fixtureOne.server.close(resolve));
  const response = await fixtureOne.handler(request(), { caller: client });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: 'NAS 状态暂不可用' });
  const fixtureTwo = await fixture(t, () => {});
  const cancelled = new AbortController();
  const waiting = fixtureTwo.handler(request(), { caller: client, signal: cancelled.signal });
  await once(fixtureTwo.server, 'request');
  cancelled.abort();
  assert.equal((await waiting).status, 503);
});

test('display model handles two GPU nodes, missing fields and stale snapshots without invented readings', () => {
  const raw = statusBody();
  raw.nodes = [
    {
      id: 'cluster-a',
      expected: 4,
      ts: raw.now,
      online: true,
      sample: {
        gpus: [{ index: 0, name: 'NVIDIA GPU', temp_c: 51, power_w: null }],
        cooling: [{ name: 'CPU_FAN', kind: 'pump', rpm: 1900 }],
        warnings: [],
        sensors: [],
      },
      history: [
        [raw.now, null, 51, 25, 50, null, 1900],
        [raw.now - 5, null, null, null, null, null, null],
      ],
    },
    {
      id: 'cluster-b',
      expected: 2,
      ts: raw.now - 50,
      online: false,
      sample: { gpus: [], warnings: null },
      history: null,
    },
  ];
  const fresh = normalizeSnapshot(raw);
  assert.equal(fresh.nodes.length, 2);
  assert.equal(fresh.nodes[0].sample.gpus[0].power_w, null);
  assert.deepEqual(fresh.nodes[1].sample.cooling, []);
  assert.equal('study_c' in fresh.climate, false);
  assert.equal('modes' in fresh.climate.ac, false);
  const stale = staleSnapshot(fresh);
  assert.equal(stale.stale, true);
  assert.ok(stale.nodes.every(node => !node.online));
  assert.equal(fresh.nodes[0].online, true);
  assert.deepEqual(stale.nodes[0].history, fresh.nodes[0].history);
  assert.equal(stale.climate.room_c, 23.5);
  assert.deepEqual(normalizeSnapshot({ now: 1, nodes: [] }).nodes, []);
  assert.equal(normalizeSnapshot({ now: 1, nodes: [] }).climate, null);
  assert.throws(() => normalizeSnapshot({ now: 1, nodes: null }));
});

test('packaged view has no control path or external links and retains mobile/read-only states', async () => {
  const manifest = JSON.parse(await readFile(new URL('package.json', plugin), 'utf8'));
  assert.equal(manifest.name, 'node-deck-nas');
  assert.equal(manifest.displayName, '计算中心');
  assert.equal(manifest.main, 'main.mjs');
  assert.equal(manifest.contributes.views[0].entry, 'view/index.html');
  assert.deepEqual(Object.keys(manifest.contributes), ['views']);
  const app = await readFile(new URL('view/app.js', plugin), 'utf8');
  const html = await readFile(new URL('view/index.html', plugin), 'utf8');
  const css = await readFile(new URL('view/style.css', plugin), 'utf8');
  assert.match(html, /NAS · 只读/);
  assert.doesNotMatch(html, /<nav|href="#/);
  assert.doesNotMatch(app, /onhashchange|location\.hash/);
  assert.match(html, /<dialog[^>]*aria-labelledby="modalTitle"/);
  assert.match(html, /type="module"/);
  assert.doesNotMatch(
    app,
    /\/api\/ac|confirmAC|acBox|data-set|data\.can_control|data\.cooler|study_c|书房|开启制冷|关闭空调|控制空调/,
  );
  assert.doesNotMatch(
    app,
    /console\.|localStorage|sessionStorage|indexedDB|document\.cookie|coda\.(call|spawn|open)\(/,
  );
  assert.equal((app.match(/fetch\(/g) || []).length, 1);
  assert.match(app, /fetch\(\s*['"]coda-view:\/\/service\/panel\/status\?window=['"]/);
  assert.match(app, /method:\s*['"]GET['"]/);
  assert.doesNotMatch(html + app, /(?:href|src)=["'](?:https?:|\/\/)|<iframe|<form|<input/);
  assert.match(app, /实时汇总已暂停/);
  assert.match(app, /normalizeSnapshot/);
  assert.match(app, /staleSnapshot/);
  assert.match(css, /@media\s*\(max-width:\s*680px\)/);
  assert.match(css, /@media\s*\(max-width:\s*400px\)/);
  assert.match(css, /prefers-reduced-motion/);
});
