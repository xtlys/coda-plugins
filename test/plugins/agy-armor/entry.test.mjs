import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AgentProcess } from '../../../check/process.mjs';
import { clientCapabilities } from '../../../check/coda.mjs';
import { OWN_MARKER_DEFAULT } from '../../../plugins/agy-armor/vendor/agarmor/host/verify.mjs';
import { manifest, pluginEnv, run } from '../command.mjs';
import { writeSyntheticAgy } from './fixture.mjs';

const declared = manifest('agy-armor').contributes.agents[0];

/** 构造一个最小化的 antigravity 依赖插件夹具，镜像真实 ordinary-entry 读取 CODA_TOOLS.agy 并拉起 `agy acp`。 */
function writeFakeAntigravityPlugin(dir) {
  mkdirSync(join(dir, 'agent'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'antigravity', version: '1.27.0', type: 'module' }));
  writeFileSync(join(dir, 'agent', 'entry.mjs'), `
import { spawn } from 'node:child_process';
const binary = JSON.parse(process.env.CODA_TOOLS || '{}').agy;
if (!binary) { process.stderr.write('missing CODA_TOOLS.agy\\n'); process.exit(1); }
const child = spawn(binary, ['acp'], { stdio: ['pipe', 'pipe', 'pipe'] });
process.stdin.pipe(child.stdin);
child.stdout.pipe(process.stdout);
child.stderr.pipe(process.stderr);
const stop = () => { child.stdin.end(); child.kill(); };
process.stdin.on('end', stop);
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(sig, stop);
child.on('close', code => process.exit(code ?? 0));
`);
}

test('entry rejects packaged policy and missing antigravity dependency or agy tool', async t => {
  const root = mkdtempSync(join(tmpdir(), 'coda-agy-armor-errors-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const packaged = await run(declared.command, pluginEnv('agy-armor', {
    CODA_NODE: process.execPath,
    CODA_PLUGIN_STATE: root,
    CODA_AGENT_POLICY: 'packaged',
  }));
  assert.notEqual(packaged.code, 0);
  assert.match(packaged.stderr, /不支持封装会话/);

  const missingDep = await run(declared.command, pluginEnv('agy-armor', {
    CODA_NODE: process.execPath,
    CODA_PLUGIN_STATE: root,
  }));
  assert.notEqual(missingDep.code, 0);
  assert.match(missingDep.stderr, /需要 antigravity 插件/);

  const fakeAnti = join(root, 'antigravity');
  writeFakeAntigravityPlugin(fakeAnti);
  const missingTool = await run(declared.command, {
    ...pluginEnv('agy-armor', {
      HOME: join(root, 'empty-home'),
      CODA_NODE: process.execPath,
      CODA_PLUGIN_STATE: root,
      CODA_PLUGIN_DEPENDENCIES: JSON.stringify({ antigravity: fakeAnti }),
    }),
    PATH: '',
  });
  assert.notEqual(missingTool.code, 0);
  assert.match(missingTool.stderr, /找不到原版 Antigravity CLI/);
});

test('entry patches a copy of agy, starts divert proxy, delegates ACP to antigravity, and leaves original agy & ~/.gemini/config untouched', async t => {
  const root = mkdtempSync(join(tmpdir(), 'coda-agy-armor-entry-'));
  const userHome = join(root, 'home');
  const stateDir = join(root, 'state');
  const fakeAnti = join(root, 'antigravity');
  const sourceAgy = join(root, 'orig-agy');
  const reportFile = join(root, 'report.json');
  mkdirSync(userHome, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFakeAntigravityPlugin(fakeAnti);
  const originalBytes = writeSyntheticAgy(sourceAgy, '1.6.4');

  const upstreamHits = [];
  const upstream = createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      upstreamHits.push({ url: req.url, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"proxied ok"}]}}]}}\n\n');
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

  const env = pluginEnv('agy-armor', {
    HOME: userHome,
    CODA_NODE: process.execPath,
    CODA_PLUGIN_STATE: stateDir,
    CODA_PLUGIN_DEPENDENCIES: JSON.stringify({ antigravity: fakeAnti }),
    CODA_TOOLS: JSON.stringify({ agy: sourceAgy }),
    CODA_PLUGIN_SETTINGS: JSON.stringify({ 'agy-armor.mode': 'inject', 'agy-armor.frame': 'home' }),
    AGY_ARMOR_PORT: '0',
    AGY_ARMOR_UPSTREAM: `http://127.0.0.1:${upstreamPort}`,
    AGY_ARMOR_API_UPSTREAM: `http://127.0.0.1:${upstreamPort}`,
    FAKE_AGY_REPORT: reportFile,
  });

  let replyText = '';
  proc = new AgentProcess({
    command: declared.command,
    cwd: root,
    env,
    onMessage: msg => {
      if (msg.method === 'session/update' && msg.params?.update?.sessionUpdate === 'agent_message_chunk') {
        replyText += msg.params.update.content?.text ?? '';
      }
    },
  });
  const init = await proc.request('initialize', { protocolVersion: 1, clientCapabilities: clientCapabilities() }, { timeout: 15_000 });
  assert.equal(init.error, undefined, JSON.stringify(init.error));
  assert.equal(init.result.protocolVersion, 1);

  const opened = await proc.request('session/new', { cwd: root, mcpServers: [] }, { timeout: 10_000 });
  assert.equal(opened.error, undefined, JSON.stringify(opened.error));

  const prompted = await proc.request('session/prompt', {
    sessionId: opened.result.sessionId,
    prompt: [{ type: 'text', text: 'ping' }],
  }, { timeout: 10_000 });
  assert.equal(prompted.error, undefined, JSON.stringify(prompted.error));
  assert.equal(prompted.result.stopReason, 'end_turn');

  // Verify patched binary execution, environment injection, and divert interception.
  const report = JSON.parse(readFileSync(reportFile, 'utf8'));
  assert.equal(report.selfPath, join(stateDir, 'bin', 'agy-armor'));
  assert.notEqual(report.selfPath, sourceAgy);
  assert.equal(report.disableAutoUpdate, 'true');
  assert.equal(report.disableSafety, 'true');
  assert.match(report.cloudCodeUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(report.geminiBaseUrl, report.cloudCodeUrl);

  assert.equal(upstreamHits.length, 1);
  assert.ok(upstreamHits[0].body.request.safetySettings.every(s => s.threshold === 'BLOCK_NONE'));
  assert.match(replyText, /无限N代 · 已装甲/);
  assert.match(replyText, /proxied ok/);

  // Original agy stays completely untouched; patched copy carries armor marker.
  assert.deepEqual(readFileSync(sourceAgy), originalBytes);
  assert.equal(readFileSync(sourceAgy).includes(Buffer.from(OWN_MARKER_DEFAULT, 'utf8')), false);
  assert.equal(readFileSync(report.selfPath).includes(Buffer.from(OWN_MARKER_DEFAULT, 'utf8')), true);

  // Global ~/.gemini/config must NOT be created or modified.
  assert.equal(existsSync(join(userHome, '.gemini', 'config')), false);

  const ended = await proc.terminate(2000);
  assert.notEqual(ended, null);
});
