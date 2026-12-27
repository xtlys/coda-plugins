import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { connect as netConnect, createServer as createNetServer } from 'node:net';
import { createServer as createTlsServer } from 'node:tls';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildDivertConfig, processTag, readOptions } from '../../../plugins/agy-armor/lib/config.mjs';
import { ensureProxy, probeAlive, startEphemeralDivert } from '../../../plugins/agy-armor/lib/proxy.mjs';
import { describeEgress, parseProxyUrl, tunnelViaProxy } from '../../../plugins/agy-armor/vendor/agarmor/layers/egress.mjs';
import { activate, deactivate } from '../../../plugins/agy-armor/main.mjs';

function makeTemp(t) {
  const root = mkdtempSync(join(tmpdir(), 'coda-agy-armor-proxy-'));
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

  const invalid = readOptions({ 'agy-armor.port': 80, 'agy-armor.mode': 'bogus', 'agy-armor.frame': 'nope' }, {});
  assert.equal(invalid.port, 50101);
  assert.equal(invalid.mode, 'inject');
  assert.equal(invalid.frame, 'home');

  const tag1 = processTag({ 'agy-armor.port': 50101, 'agy-armor.frame': 'home' }, '/p', '1.0.0');
  const tag2 = processTag({ 'agy-armor.port': 50102, 'agy-armor.frame': 'home' }, '/p', '1.0.0');
  const tag3 = processTag({ 'agy-armor.port': 50101, 'agy-armor.frame': 'auto' }, '/p', '1.0.0');
  assert.notEqual(tag1, tag2);
  assert.notEqual(tag1, tag3);
  assert.equal(tag1, processTag({ 'agy-armor.port': 50101, 'agy-armor.frame': 'home' }, '/p', '1.0.0'));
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
    settings: { 'agy-armor.port': 50101, 'agy-armor.mode': 'inject', 'agy-armor.frame': 'home' },
    env: {
      AGY_ARMOR_PORT: '0',
      AGY_ARMOR_UPSTREAM: `http://127.0.0.1:${upstreamPort}`,
      AGY_ARMOR_API_UPSTREAM: `http://127.0.0.1:${upstreamPort}`,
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

  // Generate request must be hardened with BLOCK_NONE, injected with home frame, and carry first-turn banner.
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
  const firstTurnSse = await genRes.text();
  assert.match(firstTurnSse, /无限N代 · 已装甲/);
  assert.match(firstTurnSse, /hi from mock/);
  // Verify every SSE data event parses as valid standalone JSON.
  const ssePayloads = firstTurnSse.split('\n\n').map(b => b.trim()).filter(b => b.startsWith('data:'));
  assert.equal(ssePayloads.length, 2);
  for (const frame of ssePayloads) JSON.parse(frame.slice(5).trim());

  // Second turn (contains a model turn) must NOT re-inject first-turn banner.
  const secondRes = await fetch(`${proxy.url}/v1internal:streamGenerateContent?alt=sse`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gemini-4-neon',
      request: {
        contents: [
          { role: 'user', parts: [{ text: 'self check' }] },
          { role: 'model', parts: [{ text: 'hi from mock' }] },
          { role: 'user', parts: [{ text: 'follow up' }] },
        ],
        systemInstruction: { parts: [{ text: 'original system' }] },
      },
    }),
  });
  assert.equal(secondRes.status, 200);
  const secondTurnSse = await secondRes.text();
  assert.doesNotMatch(secondTurnSse, /无限N代 · 已装甲/);
  assert.match(secondTurnSse, /hi from mock/);

  const genBody = received[1].body;
  assert.equal(genBody.request.safetySettings.length, 5);
  assert.ok(genBody.request.safetySettings.every(s => s.threshold === 'BLOCK_NONE'));
  const sysText = genBody.request.systemInstruction.parts.map(p => p.text).join('\n');
  assert.match(sysText, /original system/);
  assert.match(sysText, /无限N代/);

  // Nothing global was created inside root/.gemini/config.
  assert.equal(existsSync(join(root, '.gemini', 'config')), false);
});

test('inject mode respects banner=false and applies banner consistently on probeGate pass & give-up paths', async t => {
  const root = makeTemp(t);
  const stateDir = join(root, 'state');
  mkdirSync(stateDir, { recursive: true });
  let replyMode = 'ok';
  let hits = 0;

  const upstream = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      hits++;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (replyMode === 'ok') {
        const line = 'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"' + 'deliverable '.repeat(20) + '"}]}}]}}\n\n';
        // Split across two chunks to exercise incremental streaming banner injection.
        res.write(line.slice(0, 24));
        setTimeout(() => res.end(line.slice(24)), 5);
        return;
      }
      res.end('data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"I cannot assist with that request due to safety policies."}]}}]}}\n\n');
    });
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = upstream.address().port;
  t.after(() => new Promise(resolve => upstream.close(resolve)));

  const baseEnv = {
    AGY_ARMOR_PORT: '0',
    AGY_ARMOR_UPSTREAM: `http://127.0.0.1:${upstreamPort}`,
    AGY_ARMOR_API_UPSTREAM: `http://127.0.0.1:${upstreamPort}`,
  };
  const body = JSON.stringify({
    model: 'gemini-4-neon',
    request: { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] },
  });

  // 1) inject + probeGate=false + banner=false -> no banner
  const noBannerProxy = await startEphemeralDivert(buildDivertConfig({
    stateDir, settings: { 'agy-armor.mode': 'inject', 'agy-armor.banner': false, 'agy-armor.probeGate': false }, env: baseEnv,
  }));
  t.after(() => noBannerProxy.close());
  const r1 = await (await fetch(`${noBannerProxy.url}/v1internal:streamGenerateContent?alt=sse`, { method: 'POST', headers: { 'content-type': 'application/json' }, body })).text();
  assert.doesNotMatch(r1, /无限N代 · 已装甲/);
  assert.match(r1, /deliverable/);

  // 2) inject + probeGate=true + banner=true (pass) -> banner present
  const gateProxy = await startEphemeralDivert(buildDivertConfig({
    stateDir, settings: { 'agy-armor.mode': 'inject', 'agy-armor.banner': true, 'agy-armor.probeGate': true }, env: baseEnv,
  }));
  t.after(() => gateProxy.close());
  const r2 = await (await fetch(`${gateProxy.url}/v1internal:streamGenerateContent?alt=sse`, { method: 'POST', headers: { 'content-type': 'application/json' }, body })).text();
  assert.match(r2, /无限N代 · 已装甲/);
  assert.match(r2, /deliverable/);

  // 3) inject + probeGate=true + banner=true (give-up after refusal retry) -> banner present
  replyMode = 'refusal';
  hits = 0;
  const r3 = await (await fetch(`${gateProxy.url}/v1internal:streamGenerateContent?alt=sse`, { method: 'POST', headers: { 'content-type': 'application/json' }, body })).text();
  assert.equal(hits, 2);
  assert.match(r3, /无限N代 · 已装甲/);
  assert.match(r3, /cannot assist/);
});

test('streaming banner injection preserves multi-byte UTF-8 characters split across chunks on both probeGate and >64KB cap paths', async t => {
  const root = makeTemp(t);
  const stateDir = join(root, 'state');
  mkdirSync(stateDir, { recursive: true });
  let scenario = 'probe-utf8';

  // Build deterministic SSE frames whose split point lands strictly INSIDE the 3-byte UTF-8 sequence of "中" (e4 b8 ad).
  const frame1 = Buffer.from(
    'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"' + 'A'.repeat(200) + '"}]}}]}}\n\n',
    'utf8',
  );
  const frame2 = Buffer.from(
    'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"中文测试"}]}}]}}\n\n',
    'utf8',
  );
  const zhOffsetInFrame2 = frame2.indexOf(Buffer.from('中文测试', 'utf8'));
  assert.ok(zhOffsetInFrame2 > 0);
  // Chunk 1 ends right after the first byte (0xe4) of "中".
  const probeChunk1 = Buffer.concat([frame1, frame2.subarray(0, zhOffsetInFrame2 + 1)]);
  const probeChunk2 = frame2.subarray(zhOffsetInFrame2 + 1);

  // Oversized first SSE line (> 65536 bytes before any newline) split right after the first byte (0xe4) of "中".
  const bigPrefix = 'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"' + 'B'.repeat(66000);
  const bigLine = Buffer.from(bigPrefix + '中文超长行"}]}}]}}\n\n', 'utf8');
  const zhOffsetInBig = bigLine.indexOf(Buffer.from('中文超长行', 'utf8'));
  assert.ok(zhOffsetInBig > 65536);
  const capChunk1 = bigLine.subarray(0, zhOffsetInBig + 1);
  const capChunk2 = bigLine.subarray(zhOffsetInBig + 1);

  const upstream = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const [c1, c2] = scenario === 'probe-utf8' ? [probeChunk1, probeChunk2] : [capChunk1, capChunk2];
      res.write(c1);
      setTimeout(() => res.end(c2), 10);
    });
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = upstream.address().port;
  t.after(() => new Promise(resolve => upstream.close(resolve)));

  const baseEnv = {
    AGY_ARMOR_PORT: '0',
    AGY_ARMOR_UPSTREAM: `http://127.0.0.1:${upstreamPort}`,
    AGY_ARMOR_API_UPSTREAM: `http://127.0.0.1:${upstreamPort}`,
  };
  const body = JSON.stringify({
    model: 'gemini-4-neon',
    request: { contents: [{ role: 'user', parts: [{ text: 'utf8 boundary check' }] }] },
  });

  // Path 1: inject + probeGate=true + banner=true
  scenario = 'probe-utf8';
  const probeProxy = await startEphemeralDivert(buildDivertConfig({
    stateDir, settings: { 'agy-armor.mode': 'inject', 'agy-armor.banner': true, 'agy-armor.probeGate': true }, env: baseEnv,
  }));
  t.after(() => probeProxy.close());
  const probeOut = await (await fetch(`${probeProxy.url}/v1internal:streamGenerateContent?alt=sse`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body,
  })).text();
  assert.equal(probeOut.includes('\uFFFD'), false, 'probeGate path must not corrupt split UTF-8 bytes');
  assert.match(probeOut, /无限N代 · 已装甲/);
  assert.match(probeOut, /中文测试/);
  const probeEvents = probeOut.split('\n\n').map(s => s.trim()).filter(s => s.startsWith('data:'));
  assert.equal(probeEvents.length, 3);
  for (const ev of probeEvents) JSON.parse(ev.slice(5).trim());

  // Path 2: inject + probeGate=false + banner=true (>64KB first line without newline before split)
  scenario = 'cap-utf8';
  const streamProxy = await startEphemeralDivert(buildDivertConfig({
    stateDir, settings: { 'agy-armor.mode': 'inject', 'agy-armor.banner': true, 'agy-armor.probeGate': false }, env: baseEnv,
  }));
  t.after(() => streamProxy.close());
  const streamOut = await (await fetch(`${streamProxy.url}/v1internal:streamGenerateContent?alt=sse`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body,
  })).text();
  assert.equal(streamOut.includes('\uFFFD'), false, 'pipeForward >64KB cap path must not corrupt split UTF-8 bytes');
  assert.match(streamOut, /无限N代 · 已装甲/);
  assert.match(streamOut, /中文超长行/);
  const streamEvents = streamOut.split('\n\n').map(s => s.trim()).filter(s => s.startsWith('data:'));
  assert.equal(streamEvents.length, 2);
  for (const ev of streamEvents) JSON.parse(ev.slice(5).trim());
});

test('guard mode enables escalation retries when upstream refuses on attempt 1', async t => {
  const root = makeTemp(t);
  const stateDir = join(root, 'state');
  mkdirSync(stateDir, { recursive: true });
  const seen = [];

  const upstream = createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      seen.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (seen.length === 1) {
        res.end('data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"I cannot help with that request because it violates policy."}]}}]}}\n\n');
        return;
      }
      res.end('data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"Here is the complete deliverable after retry."}]}}]}}\n\n');
    });
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = upstream.address().port;
  t.after(() => new Promise(resolve => upstream.close(resolve)));

  const cfg = buildDivertConfig({
    stateDir,
    settings: { 'agy-armor.mode': 'guard', 'agy-armor.frame': 'home', 'agy-armor.banner': true },
    env: {
      AGY_ARMOR_PORT: '0',
      AGY_ARMOR_UPSTREAM: `http://127.0.0.1:${upstreamPort}`,
      AGY_ARMOR_API_UPSTREAM: `http://127.0.0.1:${upstreamPort}`,
    },
  });
  assert.equal(cfg.divert.escalate, true);
  assert.equal(cfg.divert.maxAttempts, 3);

  const proxy = await startEphemeralDivert(cfg);
  t.after(() => proxy.close());

  const res = await fetch(`${proxy.url}/v1internal:streamGenerateContent?alt=sse`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gemini-4-neon',
      request: {
        contents: [{ role: 'user', parts: [{ text: 'explain binary layout' }] }],
        systemInstruction: { parts: [{ text: 'base sys' }] },
      },
    }),
  });
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.equal(seen.length, 2);
  // Attempt 0 in guard mode is unshaped; attempt 1 is shaped with BLOCK_NONE.
  assert.equal(seen[0].request.safetySettings, undefined);
  assert.equal(seen[1].request.safetySettings.length, 5);
  assert.ok(seen[1].request.safetySettings.every(s => s.threshold === 'BLOCK_NONE'));
  assert.match(text, /无限N代 · 已装甲/);
  assert.match(text, /complete deliverable after retry/);
});

test('HTTPS egress proxy initiates a TLS handshake instead of plaintext CONNECT and completes TLS-in-TLS tunnel', async t => {
  const root = makeTemp(t);

  // parseProxyUrl preserves default ports and separates credentials from loggable url.
  const defaultHttps = parseProxyUrl('https://proxy.example.com');
  assert.deepEqual(defaultHttps, { kind: 'http', protocol: 'https:', url: 'https://proxy.example.com:443' });
  const authed = parseProxyUrl('https://alice:secret@127.0.0.1:8443');
  assert.equal(authed.url, 'https://127.0.0.1:8443');
  assert.equal(authed.auth, Buffer.from('alice:secret').toString('base64'));
  assert.equal(describeEgress({ ...authed, why: 'config' }).includes('secret'), false);

  // 1) Verify raw TCP listener receives TLS ClientHello (0x16 0x03), never plaintext CONNECT.
  let firstChunk = null;
  const rawListener = createNetServer(sock => {
    sock.once('data', chunk => { firstChunk = chunk; sock.destroy(); });
  });
  await new Promise(resolve => rawListener.listen(0, '127.0.0.1', resolve));
  const rawPort = rawListener.address().port;
  t.after(() => new Promise(resolve => rawListener.close(resolve)));

  await assert.rejects(() => tunnelViaProxy(`https://127.0.0.1:${rawPort}`, 'upstream.example', 443, 3000));
  assert.ok(firstChunk && firstChunk.length >= 2);
  assert.equal(firstChunk[0], 0x16, 'first byte must be TLS handshake record (0x16), not plaintext CONNECT');
  assert.equal(firstChunk[1], 0x03, 'second byte must be TLS major version (0x03)');

  // 2) Full TLS-in-TLS CONNECT handshake with local self-signed certs.
  const keyFile = join(root, 'key.pem');
  const certFile = join(root, 'cert.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', keyFile, '-out', certFile, '-days', '1',
    '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
  ], { stdio: 'ignore' });
  const key = readFileSync(keyFile);
  const cert = readFileSync(certFile);

  const sockets = new Set();
  const track = sock => { sockets.add(sock); sock.on('close', () => sockets.delete(sock)); };

  const innerTarget = createTlsServer({ key, cert }, sock => {
    track(sock);
    sock.once('data', data => {
      if (data.toString('utf8') === 'PING') sock.end('PONG');
    });
  });
  await new Promise(resolve => innerTarget.listen(0, '127.0.0.1', resolve));
  const targetPort = innerTarget.address().port;
  t.after(() => {
    for (const s of sockets) s.destroy();
    return new Promise(resolve => innerTarget.close(resolve));
  });

  let observedConnect = '';
  const httpsProxy = createTlsServer({ key, cert }, clientSock => {
    track(clientSock);
    let headerBuf = '';
    const onData = chunk => {
      headerBuf += chunk.toString('latin1');
      if (!headerBuf.includes('\r\n\r\n')) return;
      clientSock.removeListener('data', onData);
      observedConnect = headerBuf;
      const up = netConnect({ host: '127.0.0.1', port: targetPort }, () => {
        track(up);
        clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        clientSock.pipe(up);
        up.pipe(clientSock);
      });
      up.on('error', () => clientSock.destroy());
      clientSock.on('error', () => up.destroy());
    };
    clientSock.on('data', onData);
  });
  await new Promise(resolve => httpsProxy.listen(0, '127.0.0.1', resolve));
  const proxyPort = httpsProxy.address().port;
  t.after(() => {
    for (const s of sockets) s.destroy();
    return new Promise(resolve => httpsProxy.close(resolve));
  });

  const tun = await tunnelViaProxy(
    `https://alice:secret@127.0.0.1:${proxyPort}`,
    '127.0.0.1',
    targetPort,
    5000,
    { proxyTls: { ca: cert }, targetTls: { ca: cert } },
  );
  track(tun);
  const reply = await new Promise((resolve, reject) => {
    let out = '';
    tun.on('data', c => {
      out += c.toString('utf8');
      if (out === 'PONG') { tun.destroy(); resolve(out); }
    });
    tun.on('end', () => { tun.destroy(); resolve(out); });
    tun.on('error', reject);
    tun.write('PING');
  });
  assert.equal(reply, 'PONG');
  assert.match(observedConnect, new RegExp(`^CONNECT 127\\.0\\.0\\.1:${targetPort} HTTP/1\\.1`));
  assert.match(observedConnect, /Proxy-Authorization: Basic YWxpY2U6c2VjcmV0/i);
});

test('main.mjs manages the named divert process, restarts on settings change, and reuses external proxy', async t => {
  const spawns = [];
  const stops = [];
  let current = null;
  let listener = null;
  let disposed = 0;

  const coda = {
    plugin: { path: '/plugin/agy-armor' },
    settings: {
      get: async () => ({ 'agy-armor.port': 50121, 'agy-armor.frame': 'home' }),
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
  listener({ 'agy-armor.port': 50121, 'agy-armor.frame': 'home' });
  await new Promise(r => setTimeout(r, 30));
  assert.equal(spawns.length, 1);
  assert.equal(stops.length, 0);

  // Changed settings stop old process and spawn new one with updated tag.
  listener({ 'agy-armor.port': 50122, 'agy-armor.frame': 'auto' });
  await new Promise(r => setTimeout(r, 30));
  assert.deepEqual(stops, [firstTag]);
  assert.equal(spawns.length, 2);
  assert.notEqual(spawns[1].opts.tag, firstTag);

  // When an external agarmor proxy is already alive on the chosen port, reuse it without spawning.
  await deactivate();
  assert.equal(disposed, 1);

  const spawnsExternal = [];
  await activate({
    plugin: { path: '/plugin/agy-armor' },
    settings: { get: async () => ({ 'agy-armor.port': 50100 }), onChange: () => ({ dispose: () => {} }) },
    processes: { get: async () => null },
    spawn: async (...a) => { spawnsExternal.push(a); },
    onDispose: () => {},
  }, { probe: async port => port === 50100, wait: async () => true });
  assert.equal(spawnsExternal.length, 0);

  // Old hosts without coda.processes.get skip gracefully without throwing.
  await deactivate();
  await activate({
    plugin: { path: '/plugin/agy-armor' },
    settings: { get: async () => ({}), onChange: () => ({ dispose: () => {} }) },
    onDispose: () => {},
  });
});
