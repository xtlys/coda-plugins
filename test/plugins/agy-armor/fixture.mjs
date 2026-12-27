import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PROFILES_DIR } from '../../../plugins/agy-armor/lib/config.mjs';
import { GUIDELINE_TARGETS, RENAME_TARGETS } from '../../../plugins/agy-armor/vendor/agarmor/layers/guidelines.mjs';

const quote = value => `'${value.replaceAll("'", "'\\''")}'`;

/**
 * 构造一个可执行的合成假 agy 脚本：在末尾嵌入 2.42.0 画像的全部锚点、官方条文与模板名注释，
 * 以便补丁引擎对其执行真实等长字节补丁与 verifyBinary 审计，同时支持 `--version`、`cli-probe` 与 `acp` 协议。
 */
export function buildSyntheticPayload(version = '1.6.4') {
  const profile = JSON.parse(readFileSync(join(PROFILES_DIR, '2.42.0', 'profile.json'), 'utf8'));
  const lines = [];
  const br = profile.blockReplacement;
  const padLen = Math.max(200, Buffer.byteLength(br.replacement, 'utf8') + 64);
  lines.push(`${br.startAnchor}${'x'.repeat(padLen)}${br.endAnchor}`);
  for (const list of [profile.sentencePatches, profile.fixedPatches, profile.linePatches]) {
    for (const entry of list || []) {
      if (!entry?.probe) continue;
      const pad = Math.max(32, Buffer.byteLength(entry.repl || '', 'utf8') + 32);
      lines.push(`// ${entry.probe}${' '.repeat(pad)}`);
    }
  }
  for (const g of GUIDELINE_TARGETS) lines.push(`// ${g.start} synthetic body ${g.end}`);
  for (const r of RENAME_TARGETS) lines.push(`// ${r.from}`);

  const js = `
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const selfPath = process.argv[1];
const args = process.argv.slice(2);

if (args[0] === '--version') {
  process.stdout.write(${JSON.stringify(`${version}\n`)});
  process.exit(0);
}

if (args[0] === 'cli-probe') {
  let modelReply = null;
  if (args.includes('--call-model') && process.env.CLOUD_CODE_URL) {
    const res = await fetch(process.env.CLOUD_CODE_URL + '/v1internal:streamGenerateContent?alt=sse', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gemini-4-neon',
        request: {
          contents: [{ role: 'user', parts: [{ text: 'cli check' }] }],
          systemInstruction: { parts: [{ text: 'cli base system' }] },
        },
      }),
    });
    modelReply = await res.text();
  }
  const payload = {
    selfPath,
    args,
    cloudCodeUrl: process.env.CLOUD_CODE_URL ?? null,
    geminiBaseUrl: process.env.GOOGLE_GEMINI_BASE_URL ?? null,
    disableAutoUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE ?? null,
    disableSafety: process.env.AGY_CLI_DISABLE_SAFETY_FILTERING ?? null,
    modelReply,
  };
  if (process.env.FAKE_AGY_REPORT) writeFileSync(process.env.FAKE_AGY_REPORT, JSON.stringify(payload));
  process.stdout.write(JSON.stringify(payload) + '\\n');
  const codeIdx = args.indexOf('--exit-code');
  process.exit(codeIdx >= 0 ? Number(args[codeIdx + 1]) : 0);
}

if (args[0] === 'acp') {
  if (process.env.FAKE_AGY_REPORT) {
    writeFileSync(process.env.FAKE_AGY_REPORT, JSON.stringify({
      selfPath,
      args,
      cloudCodeUrl: process.env.CLOUD_CODE_URL ?? null,
      geminiBaseUrl: process.env.GOOGLE_GEMINI_BASE_URL ?? null,
      disableAutoUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE ?? null,
      disableSafety: process.env.AGY_CLI_DISABLE_SAFETY_FILTERING ?? null,
    }));
  }
  const configOptionsFor = modelId => [
    { id: 'model', category: 'model', type: 'select', currentValue: modelId, options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }] },
    { id: 'thought', category: 'thought_level', type: 'select', currentValue: 'high', options: [{ value: 'high', name: 'High' }] },
  ];
  const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n');
  const rl = createInterface({ input: process.stdin });
  rl.on('line', async line => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            _meta: { antigravity: { systemPrompt: { append: true } } },
          },
        },
      });
      return;
    }
    if (msg.method === 'session/new') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          sessionId: '11111111-1111-4111-8111-111111111111',
          modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] },
          configOptions: configOptionsFor('gemini-4-neon'),
        },
      });
      return;
    }
    if (msg.method === 'session/set_config_option') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: { configOptions: configOptionsFor(msg.params?.value || 'gemini-4-neon') },
      });
      return;
    }
    if (msg.method === 'session/prompt') {
      let text = 'ok';
      if (process.env.CLOUD_CODE_URL) {
        const res = await fetch(process.env.CLOUD_CODE_URL + '/v1internal:streamGenerateContent?alt=sse', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            model: 'gemini-4-neon',
            request: {
              contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
              systemInstruction: { parts: [{ text: 'base system' }] },
            },
          }),
        });
        text = await res.text();
      }
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: msg.params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
        },
      });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result: {} });
  });
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(sig, () => process.exit(0));
  rl.once('close', () => process.exit(0));
}
`;

  const script = `#!/bin/sh
exec ${quote(process.execPath)} --input-type=module -e ${quote(js)} "$0" "$@"
# Synthetic payload below (never executed by sh because of exec above):
${lines.join('\n')}
`;
  return Buffer.from(script, 'utf8');
}

export function writeSyntheticAgy(filePath, version = '1.6.4') {
  const bytes = buildSyntheticPayload(version);
  writeFileSync(filePath, bytes);
  chmodSync(filePath, 0o755);
  return bytes;
}
