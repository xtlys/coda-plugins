import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { accessSync, chmodSync, constants, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { PROFILES_DIR } from './config.mjs';
import { planEdits } from '../vendor/agarmor/host/anchors.mjs';
import { OWN_MARKER_DEFAULT, verifyBinary } from '../vendor/agarmor/host/verify.mjs';
import { guidelineEdits, renameEdits } from '../vendor/agarmor/layers/guidelines.mjs';
import { applyEdits, changesWithin, diffRanges, resolveOverlaps } from '../vendor/agarmor/util/bytes.mjs';
import { atomicWrite, readJson, sha256 } from '../vendor/agarmor/util/fs.mjs';
import { IS_MAC, IS_WIN, adhocSignFile } from '../vendor/agarmor/util/platform.mjs';

export const LOCK_STALE_MS = 120_000;
export const LOCK_WAIT_MS = 60_000;
export const LOCK_POLL_MS = 150;
export const FAIL_COOLDOWN_MS = 5 * 60_000;

const MACHO_MAGICS = new Set([0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe, 0xcafebabe, 0xbebafeca]);

export function isMachO(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return false;
  return MACHO_MAGICS.has(buf.readUInt32BE(0));
}

function cmpVer(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff) return diff;
  }
  return 0;
}

export function listProfiles(profileDir = PROFILES_DIR) {
  if (!existsSync(profileDir)) return [];
  return readdirSync(profileDir)
    .filter(name => existsSync(join(profileDir, name, 'profile.json')))
    .sort((a, b) => cmpVer(b, a));
}

export function profilesFingerprint(profileDir = PROFILES_DIR) {
  const hash = createHash('sha256');
  for (const version of listProfiles(profileDir)) {
    hash.update(version);
    hash.update('\0');
    hash.update(readFileSync(join(profileDir, version, 'profile.json')));
    hash.update('\0');
  }
  return hash.digest('hex').slice(0, 16);
}

/** 从高版本到低版本挑出对目标二进制覆盖率最高的画像，命中 100% 且 block 可放立即短路。 */
export function pickProfile(buf, profileDir = PROFILES_DIR) {
  let best = null;
  for (const version of listProfiles(profileDir)) {
    const profile = readJson(join(profileDir, version, 'profile.json'), null);
    if (!profile) continue;
    let plan;
    try { plan = planEdits(buf, profile); } catch { continue; }
    if (!plan.total) continue;
    const coverage = plan.accomplished / plan.total;
    const viable = Boolean(plan.report?.block?.ok) && plan.covered > 0 && plan.edits.length > 0;
    if (!best || (viable && !best.viable) || (viable === best.viable && (coverage > best.coverage || (coverage === best.coverage && plan.total > best.plan.total)))) {
      best = { version, profile, plan, coverage, viable };
    }
    if (viable && coverage === 1) break;
  }
  return best && best.viable && best.coverage >= 0.9 ? { ok: true, ...best } : { ok: false, error: 'anchor-coverage-low', best };
}

/** 仅按只读方式定位原版 agy：优先 Coda 通过 CODA_TOOLS 交来的路径，否则查 ~/.local/bin/agy 与 PATH。 */
export function resolveSourceAgy(env = process.env, userHome = homedir()) {
  let fromTools = null;
  try { fromTools = JSON.parse(env.CODA_TOOLS || '{}').agy; } catch {}
  if (typeof fromTools === 'string' && fromTools) return fromTools;
  const names = IS_WIN ? ['agy.exe', 'agy'] : ['agy'];
  const dirs = [join(userHome, '.local', 'bin'), ...(env.PATH || '').split(delimiter).filter(Boolean)];
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = join(dir, name);
      try {
        if (!statSync(candidate).isFile()) continue;
        if (!IS_WIN) accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {}
    }
  }
  return null;
}

export function stampCheck(binPath, { timeoutMs = 20_000, env = process.env } = {}) {
  try {
    const out = execFileSync(binPath, ['--version'], {
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
    });
    const text = String(out || '').trim();
    const match = /(\d+\.\d+\.\d+)/.exec(text);
    return match ? { ok: true, version: match[1], out: text.split('\n')[0] }
      : { ok: false, error: `意外的 --version 输出：${text.slice(0, 100)}` };
  } catch (error) {
    const detail = String(error?.stderr || error?.message || error).trim().split('\n')[0] || '执行失败';
    return { ok: false, error: detail.slice(0, 200) };
  }
}

const pidAlive = pid => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
};

function statKey(st) {
  return `${st.size}:${st.mtimeMs}:${st.ino}`;
}

async function acquireLock(lockPath, { waitMs = LOCK_WAIT_MS, pollMs = LOCK_POLL_MS, staleMs = LOCK_STALE_MS } = {}) {
  const deadline = Date.now() + waitMs;
  const payload = JSON.stringify({ pid: process.pid, at: Date.now() });
  for (;;) {
    try {
      writeFileSync(lockPath, payload, { flag: 'wx', mode: 0o600 });
      return () => { try { rmSync(lockPath, { force: true }); } catch {} };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }
    const holder = readJson(lockPath, null);
    let stale = false;
    if (!holder || !pidAlive(holder.pid)) stale = true;
    else if (typeof holder.at === 'number' && Date.now() - holder.at > staleMs) stale = true;
    if (stale) {
      try { rmSync(lockPath, { force: true }); } catch {}
      continue;
    }
    if (Date.now() >= deadline) throw new Error(`等待补丁锁超时（>${Math.round(waitMs / 1000)}s）：${lockPath}`);
    await delay(pollMs);
  }
}

function existingUsable(patchedPath, meta) {
  if (!meta?.patched || !existsSync(patchedPath)) return null;
  try {
    const st = statSync(patchedPath);
    if (!st.isFile() || st.size !== meta.patched.size) return null;
    if (!IS_WIN) accessSync(patchedPath, constants.X_OK);
    return st;
  } catch { return null; }
}

function defaultSign(filePath, buf) {
  if (!IS_MAC || !isMachO(buf)) return { ok: true, skipped: true };
  return adhocSignFile(filePath);
}

/**
 * 按需将原版 agy 复制到 CODA_PLUGIN_STATE/bin/agy-armor 并打等长补丁（绝不修改原版 agy）。
 * - 源二进制未变动时走快路径直接复用（< 1ms）；
 * - 变动时加文件锁：补丁 → 校验 → macOS ad-hoc 重签 → --version 活体自检 → 原子换位；
 * - 若新版补丁失败但已有上一份可用副本，保留旧副本并带警告降级继续，不中断会话。
 */
export async function ensurePatchedBinary({
  source,
  stateDir,
  profileDir = PROFILES_DIR,
  sign = defaultSign,
  checkStamp = stampCheck,
  warn = msg => process.stderr.write(`agy-armor: ${msg}\n`),
  now = Date.now,
  lockOptions = {},
} = {}) {
  if (typeof source !== 'string' || !source) throw new Error('找不到原版 Antigravity CLI（agy）路径');
  if (typeof stateDir !== 'string' || !stateDir) throw new Error('缺少插件状态目录（CODA_PLUGIN_STATE）');

  const realSource = realpathSync(source);
  const srcStat = statSync(realSource);
  if (!srcStat.isFile()) throw new Error(`原版 agy 不是普通文件：${realSource}`);

  const binDir = join(stateDir, 'bin');
  mkdirSync(binDir, { recursive: true, mode: 0o700 });
  const patchedPath = join(binDir, IS_WIN ? 'agy-armor.exe' : 'agy-armor');
  const metaPath = join(binDir, 'meta.json');
  const lockPath = join(binDir, 'patch.lock');
  const profileSet = profilesFingerprint(profileDir);
  const srcKey = statKey(srcStat);

  const checkFast = () => {
    const meta = readJson(metaPath, null);
    const patchedStat = existingUsable(patchedPath, meta);
    if (!patchedStat) return null;
    if (meta.profileSet === profileSet
      && meta.source?.path === realSource
      && meta.source?.statKey === srcKey
      && patchedStat.mtimeMs === meta.patched.mtimeMs) {
      return { binary: patchedPath, reused: true, version: meta.patched.version ?? null, profileVersion: meta.profileVersion ?? null };
    }
    if (meta.lastFailed
      && meta.lastFailed.sourceStatKey === srcKey
      && meta.lastFailed.profileSet === profileSet
      && now() - meta.lastFailed.at < FAIL_COOLDOWN_MS) {
      warn(`新版 agy 补丁暂未适配（${meta.lastFailed.reason}），冷却期内继续使用旧版可用副本`);
      return { binary: patchedPath, reused: true, fallback: true, warning: meta.lastFailed.reason, version: meta.patched.version ?? null };
    }
    return null;
  };

  const fast = checkFast();
  if (fast) return fast;

  const release = await acquireLock(lockPath, lockOptions);
  try {
    const again = checkFast();
    if (again) return again;

    const prevMeta = readJson(metaPath, null);
    const prevUsable = existingUsable(patchedPath, prevMeta);
    const buf = readFileSync(realSource);
    const sourceSha = sha256(buf);

    // 源文件内容未变（仅路径/mtime 变动），直接刷新元信息复用现有副本
    if (prevUsable && prevMeta.source?.sha256 === sourceSha && prevMeta.profileSet === profileSet) {
      const updated = { ...prevMeta, source: { path: realSource, statKey: srcKey, size: srcStat.size, sha256: sourceSha }, lastFailed: undefined };
      atomicWrite(metaPath, JSON.stringify(updated, null, 2) + '\n');
      return { binary: patchedPath, reused: true, version: prevMeta.patched.version ?? null, profileVersion: prevMeta.profileVersion ?? null };
    }

    const tmpPath = join(binDir, `.agy-armor.${process.pid}.${randomUUID()}.tmp`);
    try {
      let profileVersion = null;
      let alreadyArmored = false;
      let appliedCount = 0;

      // 若源二进制本身已经带装甲标记且能通过校验，直接制作独立副本即可
      if (buf.includes(Buffer.from(OWN_MARKER_DEFAULT, 'utf8'))) {
        for (const v of listProfiles(profileDir)) {
          const prof = readJson(join(profileDir, v, 'profile.json'), null);
          if (!prof) continue;
          const vres = verifyBinary(null, prof, { path: realSource });
          if (vres.armored && vres.clean) {
            profileVersion = v;
            alreadyArmored = true;
            break;
          }
        }
        if (alreadyArmored) {
          copyFileSync(realSource, tmpPath);
          chmodSync(tmpPath, 0o755);
        } else {
          throw new Error('源 agy 已含未完全清理的装甲标记，无法安全叠加补丁，请先恢复官方原版 agy');
        }
      } else {
        const picked = pickProfile(buf, profileDir);
        if (!picked.ok) {
          const bestRatio = picked.best ? `${picked.best.plan.accomplished}/${picked.best.plan.total}` : '0/0';
          throw new Error(`内置画像对当前 agy 锚点覆盖不足（最佳 ${bestRatio}）`);
        }
        profileVersion = picked.version;
        const gd = guidelineEdits(buf);
        const rn = renameEdits(buf);
        const merged = resolveOverlaps([...picked.plan.edits, ...gd.edits, ...rn.edits]);
        if (!merged.edits.length) throw new Error('未生成任何补丁编辑');

        const { out, applied } = applyEdits(buf, merged.edits);
        appliedCount = applied;
        const diff = diffRanges(buf, out);
        if (!diff.sameLength) throw new Error('补丁破坏了等长不变式');
        const outside = changesWithin(diff, merged.edits);
        if (outside.length) throw new Error(`存在计划外字节改动（${outside.length} 处）`);

        writeFileSync(tmpPath, out);
        chmodSync(tmpPath, 0o755);

        const verified = verifyBinary(null, picked.profile, { path: tmpPath, planned: { original: buf, edits: merged.edits } });
        if (!verified.clean) throw new Error(`补丁自检未通过：${verified.reasons.slice(0, 3).join(', ')}`);
      }

      const signed = sign(tmpPath, buf);
      if (signed && signed.ok === false && !signed.skipped) {
        throw new Error(`macOS ad-hoc 签名失败：${signed.err || '未知错误'}`);
      }

      const stamped = checkStamp(tmpPath);
      if (!stamped.ok) throw new Error(`补丁副本 --version 活体自检失败：${stamped.error}`);

      renameSync(tmpPath, patchedPath);
      const patchedStat = statSync(patchedPath);
      const nextMeta = {
        source: { path: realSource, statKey: srcKey, size: srcStat.size, sha256: sourceSha },
        patched: { size: patchedStat.size, mtimeMs: patchedStat.mtimeMs, version: stamped.version },
        profileVersion,
        profileSet,
        alreadyArmored,
        appliedEdits: appliedCount,
        patchedAt: new Date(now()).toISOString(),
      };
      atomicWrite(metaPath, JSON.stringify(nextMeta, null, 2) + '\n');
      return { binary: patchedPath, reused: false, version: stamped.version, profileVersion, appliedEdits: appliedCount, alreadyArmored };
    } catch (error) {
      try { rmSync(tmpPath, { force: true }); } catch {}
      const reason = error?.message || String(error);
      if (prevUsable && prevMeta) {
        const nextMeta = {
          ...prevMeta,
          lastFailed: { sourceStatKey: srcKey, sourceSha, profileSet, reason, at: now() },
        };
        try { atomicWrite(metaPath, JSON.stringify(nextMeta, null, 2) + '\n'); } catch {}
        warn(`新版 agy 补丁失败（${reason}），已保留并继续使用旧版可用副本`);
        return { binary: patchedPath, reused: true, fallback: true, warning: reason, version: prevMeta.patched.version ?? null };
      }
      throw error;
    }
  } finally {
    release();
  }
}
