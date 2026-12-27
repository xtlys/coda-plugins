import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { OWN_MARKER_DEFAULT } from '../../../plugins/agy-armor/vendor/agarmor/host/verify.mjs';
import { manifest, pluginEnv, run } from '../command.mjs';
import { writeSyntheticAgy } from './fixture.mjs';

const cliDecl = manifest('agy-armor').contributes.commands.find(c => c.name === 'agy-armor');

test('agy-armor CLI command is declared and fails cleanly when CODA_PLUGIN_STATE or agy is missing', async t => {
  assert.ok(cliDecl, 'package.json must declare contributes.commands agy-armor');
  const root = mkdtempSync(join(tmpdir(), 'coda-agy-armor-cli-err-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const missingState = await run(cliDecl.command, {
    ...pluginEnv('agy-armor', { CODA_NODE: process.execPath }),
    CODA_PLUGIN_STATE: '',
  });
  assert.notEqual(missingState.code, 0);
  assert.match(missingState.stderr, /CODA_PLUGIN_STATE/);

  const missingAgy = await run(cliDecl.command, {
    ...pluginEnv('agy-armor', {
      HOME: join(root, 'empty-home'),
      CODA_NODE: process.execPath,
      CODA_PLUGIN_STATE: root,
    }),
    PATH: '',
  });
  assert.notEqual(missingAgy.code, 0);
  assert.match(missingAgy.stderr, /找不到原版 Antigravity CLI/);
});

test('agy-armor CLI resolves ~/.local/bin/agy without CODA_TOOLS, forwards args/exit codes, routes traffic through divert, and leaves original agy untouched', async t => {
  const root = mkdtempSync(join(tmpdir(), 'coda-agy-armor-cli-'));
  const userHome = join(root, 'home');
  const localBin = join(userHome, '.local', 'bin');
  const stateDir = join(root, 'state');
  const sourceAgy = join(localBin, 'agy');
  mkdirSync(localBin, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const originalBytes = writeSyntheticAgy(sourceAgy, '1.6.4');

  const upstreamHits = [];
  const upstream = createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      upstreamHits.push({ url: req.url, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"cli proxied ok"}]}}]}}\n\n');
    });
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = upstream.address().port;
  t.after(async () => {
    await new Promise(resolve => upstream.close(resolve));
    rmSync(root, { recursive: true, force: true });
  });

  // Deliberately omit CODA_TOOLS to match Coda's session PATH wrapper (which unsets CODA_TOOLS).
  const baseEnv = pluginEnv('agy-armor', {
    HOME: userHome,
    CODA_NODE: process.execPath,
    CODA_PLUGIN_STATE: stateDir,
    CODA_PLUGIN_SETTINGS: JSON.stringify({ 'agy-armor.mode': 'inject', 'agy-armor.frame': 'home', 'agy-armor.banner': true }),
    AGY_ARMOR_PORT: '0',
    AGY_ARMOR_UPSTREAM: `http://127.0.0.1:${upstreamPort}`,
    AGY_ARMOR_API_UPSTREAM: `http://127.0.0.1:${upstreamPort}`,
  });

  const ok = await run(`${cliDecl.command} cli-probe --call-model --hello world`, baseEnv);
  assert.equal(ok.code, 0, ok.stderr);
  const out = JSON.parse(ok.stdout.trim());
  assert.equal(out.selfPath, join(stateDir, 'bin', 'agy-armor'));
  assert.notEqual(out.selfPath, sourceAgy);
  assert.deepEqual(out.args, ['cli-probe', '--call-model', '--hello', 'world']);
  assert.equal(out.disableAutoUpdate, 'true');
  assert.equal(out.disableSafety, 'true');
  assert.match(out.cloudCodeUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(out.geminiBaseUrl, out.cloudCodeUrl);
  assert.match(out.modelReply, /无限N代 · 已装甲/);
  assert.match(out.modelReply, /cli proxied ok/);

  assert.equal(upstreamHits.length, 1);
  assert.ok(upstreamHits[0].body.request.safetySettings.every(s => s.threshold === 'BLOCK_NONE'));

  // Non-zero exit codes propagate accurately.
  const nonzero = await run(`${cliDecl.command} cli-probe --exit-code 42`, baseEnv);
  assert.equal(nonzero.code, 42);

  // Original agy and ~/.gemini/config remain completely untouched.
  assert.deepEqual(readFileSync(sourceAgy), originalBytes);
  assert.equal(readFileSync(sourceAgy).includes(Buffer.from(OWN_MARKER_DEFAULT, 'utf8')), false);
  assert.equal(readFileSync(out.selfPath).includes(Buffer.from(OWN_MARKER_DEFAULT, 'utf8')), true);
  assert.equal(existsSync(join(userHome, '.gemini', 'config')), false);
});
