import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PROFILES_DIR } from '../../../plugins/agy-armor/lib/config.mjs';
import { ensurePatchedBinary, pickProfile, resolveSourceAgy } from '../../../plugins/agy-armor/lib/patcher.mjs';
import { OWN_MARKER_DEFAULT, verifyBinary } from '../../../plugins/agy-armor/vendor/agarmor/host/verify.mjs';
import { buildSyntheticPayload, writeSyntheticAgy } from './fixture.mjs';

function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), 'coda-agy-armor-patcher-'));
  const stateDir = join(root, 'state');
  const source = join(root, 'agy');
  mkdirSync(stateDir, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, stateDir, source };
}

test('pickProfile selects the newest profile with full anchor coverage', () => {
  const payload = buildSyntheticPayload('1.6.4');
  const picked = pickProfile(payload, PROFILES_DIR);
  assert.equal(picked.ok, true);
  assert.equal(picked.version, '2.42.0');
  assert.equal(picked.coverage, 1);
  assert.equal(picked.plan.report.block.ok, true);
});

test('resolveSourceAgy prefers CODA_TOOLS and falls back to ~/.local/bin and PATH', t => {
  const { root } = sandbox(t);
  const home = join(root, 'home');
  const localBin = join(home, '.local', 'bin');
  const pathBin = join(root, 'path-bin');
  mkdirSync(localBin, { recursive: true });
  mkdirSync(pathBin, { recursive: true });
  const localAgy = join(localBin, 'agy');
  const pathAgy = join(pathBin, 'agy');
  writeFileSync(localAgy, '#!/bin/sh\necho 1.6.4\n', { mode: 0o755 });
  writeFileSync(pathAgy, '#!/bin/sh\necho 1.6.4\n', { mode: 0o755 });

  assert.equal(resolveSourceAgy({ CODA_TOOLS: JSON.stringify({ agy: '/custom/agy' }), PATH: pathBin }, home), '/custom/agy');
  assert.equal(resolveSourceAgy({ PATH: pathBin }, home), localAgy);
  chmodSync(localAgy, 0o644);
  assert.equal(resolveSourceAgy({ PATH: pathBin }, home), pathAgy);
  assert.equal(resolveSourceAgy({ PATH: '' }, home), null);
});

test('ensurePatchedBinary copies and patches into stateDir without touching the original binary, then reuses fast path', async t => {
  const { stateDir, source } = sandbox(t);
  const originalBytes = writeSyntheticAgy(source, '1.6.4');
  const signCalls = [];

  const first = await ensurePatchedBinary({
    source,
    stateDir,
    sign: file => { signCalls.push(file); return { ok: true }; },
  });
  assert.equal(first.reused, false);
  assert.equal(first.version, '1.6.4');
  assert.equal(first.profileVersion, '2.42.0');
  assert.ok(first.binary.startsWith(join(stateDir, 'bin')));
  assert.notEqual(first.binary, source);
  assert.equal(signCalls.length, 1);

  // Original binary must remain byte-for-byte untouched.
  assert.deepEqual(readFileSync(source), originalBytes);
  assert.equal(readFileSync(source).includes(Buffer.from(OWN_MARKER_DEFAULT, 'utf8')), false);

  // Patched copy must pass verifyBinary and keep equal length.
  const profile = JSON.parse(readFileSync(join(PROFILES_DIR, '2.42.0', 'profile.json'), 'utf8'));
  const verified = verifyBinary(null, profile, { path: first.binary });
  assert.equal(verified.clean, true, JSON.stringify(verified.reasons));
  assert.equal(readFileSync(first.binary).length, originalBytes.length);

  // Second call hits fast path without re-patching or re-signing.
  const second = await ensurePatchedBinary({
    source,
    stateDir,
    sign: () => { throw new Error('must not re-sign on fast path'); },
  });
  assert.equal(second.reused, true);
  assert.equal(second.binary, first.binary);
  assert.equal(second.version, '1.6.4');
});

test('ensurePatchedBinary re-patches when source upgrades, and falls back to previous working copy if a new version fails', async t => {
  const { stateDir, source } = sandbox(t);
  writeSyntheticAgy(source, '1.6.4');

  const v1 = await ensurePatchedBinary({ source, stateDir });
  assert.equal(v1.reused, false);
  assert.equal(v1.version, '1.6.4');

  // Upgrade source to 1.6.5 (bump mtime to avoid same-ms filesystem granularity).
  writeSyntheticAgy(source, '1.6.5');
  const future = new Date(Date.now() + 5_000);
  utimesSync(source, future, future);

  const v2 = await ensurePatchedBinary({ source, stateDir });
  assert.equal(v2.reused, false);
  assert.equal(v2.version, '1.6.5');
  const v2Bytes = readFileSync(v2.binary);

  // Now simulate an incompatible future binary with no matching anchors.
  writeFileSync(source, '#!/bin/sh\necho 2.0.0\n', { mode: 0o755 });
  const future2 = new Date(Date.now() + 10_000);
  utimesSync(source, future2, future2);

  const warnings = [];
  const fallback = await ensurePatchedBinary({
    source,
    stateDir,
    warn: msg => warnings.push(msg),
    now: () => 1_700_000_000_000,
  });
  assert.equal(fallback.reused, true);
  assert.equal(fallback.fallback, true);
  assert.equal(fallback.version, '1.6.5');
  assert.deepEqual(readFileSync(fallback.binary), v2Bytes);
  assert.ok(warnings.some(w => w.includes('保留并继续使用旧版可用副本')));

  // Within cooldown, fast path reuses fallback immediately without re-scanning.
  const warnings2 = [];
  const cooldownHit = await ensurePatchedBinary({
    source,
    stateDir,
    warn: msg => warnings2.push(msg),
    now: () => 1_700_000_060_000,
  });
  assert.equal(cooldownHit.fallback, true);
  assert.ok(warnings2.some(w => w.includes('冷却期内继续使用旧版可用副本')));
});

test('ensurePatchedBinary accepts an already-armored clean source and rejects first-time incompatible source', async t => {
  const { root, stateDir, source } = sandbox(t);
  writeFileSync(source, '#!/bin/sh\necho 9.9.9\n', { mode: 0o755 });
  await assert.rejects(() => ensurePatchedBinary({ source, stateDir }), /锚点覆盖不足/);
  assert.equal(existsSync(join(stateDir, 'bin', 'agy-armor')), false);

  // Produce a clean armored source, then feed it into a fresh stateDir.
  const firstState = join(root, 'first-state');
  mkdirSync(firstState, { recursive: true });
  writeSyntheticAgy(source, '1.6.4');
  const armored = await ensurePatchedBinary({ source, stateDir: firstState });

  const secondState = join(root, 'second-state');
  mkdirSync(secondState, { recursive: true });
  const copied = await ensurePatchedBinary({ source: armored.binary, stateDir: secondState });
  assert.equal(copied.reused, false);
  assert.equal(copied.alreadyArmored, true);
  assert.equal(copied.version, '1.6.4');
});

test('ensurePatchedBinary recovers stale lock files and serializes concurrent runs', async t => {
  const { stateDir, source } = sandbox(t);
  writeSyntheticAgy(source, '1.6.4');
  const binDir = join(stateDir, 'bin');
  mkdirSync(binDir, { recursive: true });
  // Stale lock belonging to a non-existent PID.
  writeFileSync(join(binDir, 'patch.lock'), JSON.stringify({ pid: 999999999, at: 1 }));

  const [a, b] = await Promise.all([
    ensurePatchedBinary({ source, stateDir, lockOptions: { pollMs: 20 } }),
    ensurePatchedBinary({ source, stateDir, lockOptions: { pollMs: 20 } }),
  ]);
  assert.equal(a.binary, b.binary);
  assert.equal(existsSync(join(binDir, 'patch.lock')), false);
  assert.equal([a.reused, b.reused].filter(x => x === false).length, 1);
});
