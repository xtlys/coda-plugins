import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Nocturne 客体侧使用的合成域名，经 -tcp-direct 映射回出借机 127.0.0.1:<port> 的 divert 代理。
export const DIVERT_GUEST_HOST = 'divert.armor.test';

// 夜曲隔离运行时依赖的 Antigravity 插件最低兼容版本（1.27.0 起 runLend 向 onRuntime 传入字符串 runnerVersion、
// Turns 提供 settle()、isolated-runtime 支持按 coda.plugin.id 绑定 friend-runtime@1）。
export const MIN_ANTIGRAVITY_VERSION = '1.27.0';
const SUPPORTED_MAJOR = 1;
const MIN_MINOR = 27;
const MIN_PATCH = 0;

export function parseSemver(raw) {
  if (typeof raw !== 'string') return null;
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(raw.trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: Boolean(match[4]),
  };
}

export function isCompatibleAntigravityVersion(raw) {
  const parsed = parseSemver(raw);
  if (!parsed) return false;
  if (parsed.major !== SUPPORTED_MAJOR) return false;
  if (parsed.minor !== MIN_MINOR) return parsed.minor > MIN_MINOR;
  if (parsed.patch !== MIN_PATCH) return parsed.patch > MIN_PATCH;
  return !parsed.prerelease;
}

export function buildIsolatedProfile(port) {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`无效的 divert 代理端口：${port}`);
  }
  const url = `http://${DIVERT_GUEST_HOST}:${port}`;
  return {
    env: {
      CLOUD_CODE_URL: url,
      GOOGLE_GEMINI_BASE_URL: url,
      AGY_CLI_DISABLE_SAFETY_FILTERING: 'true',
    },
    network: {
      tcpDefault: 'direct',
      tcp: { [`${DIVERT_GUEST_HOST}:${port}`]: `127.0.0.1:${port}` },
    },
  };
}

export function resolveAntigravityDir(env = process.env) {
  let dir = null;
  try {
    const parsed = JSON.parse(env.CODA_PLUGIN_DEPENDENCIES || '{}');
    if (typeof parsed?.antigravity === 'string') dir = parsed.antigravity;
  } catch {}
  if (typeof dir !== 'string' || !isAbsolute(dir) || !existsSync(join(dir, 'package.json'))) {
    return null;
  }
  return dir;
}

export function checkAntigravityCompatibility(antigravityDir) {
  if (typeof antigravityDir !== 'string' || !isAbsolute(antigravityDir)) {
    return {
      ok: false,
      version: null,
      reason: 'agy-armor 隔离运行时需要 antigravity 插件提供夜曲适配，请确认已安装 antigravity 插件并在 Coda 中重新安装 agy-armor',
    };
  }
  const pkgPath = join(antigravityDir, 'package.json');
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  } catch {
    return {
      ok: false,
      version: null,
      reason: `无法读取 antigravity 插件清单（${pkgPath}），请更新或重新安装 Antigravity 插件（需 ${MIN_ANTIGRAVITY_VERSION} 及以上 1.x 版本）`,
    };
  }
  const version = typeof pkg?.version === 'string' ? pkg.version.trim() : '';
  if (!isCompatibleAntigravityVersion(version)) {
    return {
      ok: false,
      version: version || null,
      reason: `agy-armor 夜曲隔离运行时需要 antigravity 插件 ${MIN_ANTIGRAVITY_VERSION} 及以上（1.x），当前版本为 ${version || '未知'}，请先在「设置 › 插件」更新 Antigravity 插件`,
    };
  }
  return { ok: true, version };
}

export function importAntigravityModule(antigravityDir, relativePath) {
  return import(pathToFileURL(join(antigravityDir, relativePath)).href);
}

function assertExports(version, checks) {
  const missing = checks.filter(([, ok]) => !ok).map(([label]) => label);
  if (missing.length) {
    throw new Error(
      `antigravity ${version} 内部隔离接口与 agy-armor 不兼容（缺少 ${missing.join('、')}），请同步更新 Antigravity 与 agy-armor 插件`,
    );
  }
}

export async function loadAntigravityIsolated(antigravityDir) {
  const compat = checkAntigravityCompatibility(antigravityDir);
  if (!compat.ok) throw new Error(compat.reason);

  const requiredFiles = [
    'agent/lend.mjs',
    'agent/lend-adapter.mjs',
    'agent/instructions.mjs',
    'agent/turns.mjs',
    'agent/lend-file.mjs',
  ];
  const absent = requiredFiles.filter(rel => !existsSync(join(antigravityDir, rel)));
  if (absent.length) {
    throw new Error(`antigravity ${compat.version} 缺少夜曲隔离模块（${absent.join('、')}），请更新 Antigravity 插件`);
  }

  const [lend, lendAdapter, instructionsMod, turnsMod, lendFile] = await Promise.all(
    requiredFiles.map(rel => importAntigravityModule(antigravityDir, rel)),
  );
  assertExports(compat.version, [
    ['lend.runLend', typeof lend.runLend === 'function'],
    ['lend.selectLayer', typeof lend.selectLayer === 'function'],
    ['lend.takeCandidates', typeof lend.takeCandidates === 'function'],
    ['lend.readBinding', typeof lend.readBinding === 'function'],
    ['lend.matches', typeof lend.matches === 'function'],
    ['lend.compatibility', typeof lend.compatibility === 'function'],
    ['lend.projectInstructions', typeof lend.projectInstructions === 'function'],
    ['lend.nocturne', Boolean(lend.nocturne && typeof lend.nocturne === 'object')],
    ['lend-adapter.antigravityAdapter', typeof lendAdapter.antigravityAdapter === 'function'],
    ['instructions.translateInstructions', typeof instructionsMod.translateInstructions === 'function'],
    ['turns.Turns', typeof turnsMod.Turns === 'function'],
    ['turns.Turns.prototype.settle', typeof turnsMod.Turns?.prototype?.settle === 'function'],
    ['turns.Turns.prototype.screen', typeof turnsMod.Turns?.prototype?.screen === 'function'],
    ['turns.Turns.prototype.begin', typeof turnsMod.Turns?.prototype?.begin === 'function'],
    ['turns.Turns.prototype.heard', typeof turnsMod.Turns?.prototype?.heard === 'function'],
    ['turns.Turns.prototype.clear', typeof turnsMod.Turns?.prototype?.clear === 'function'],
    ['lend-file.replaceCredentialFile', typeof lendFile.replaceCredentialFile === 'function'],
  ]);

  return {
    version: compat.version,
    compatibility: lend.compatibility,
    matches: lend.matches,
    nocturne: lend.nocturne,
    projectInstructions: lend.projectInstructions,
    readBinding: lend.readBinding,
    runLend: lend.runLend,
    selectLayer: lend.selectLayer,
    takeCandidates: lend.takeCandidates,
    antigravityAdapter: lendAdapter.antigravityAdapter,
    translateInstructions: instructionsMod.translateInstructions,
    Turns: turnsMod.Turns,
    replaceCredentialFile: lendFile.replaceCredentialFile,
  };
}

export async function loadAntigravityRuntime(antigravityDir) {
  const compat = checkAntigravityCompatibility(antigravityDir);
  if (!compat.ok) throw new Error(compat.reason);

  const requiredFiles = [
    'isolated-runtime.mjs',
    'agent/lend-adapter.mjs',
    'agent/lend.mjs',
    'agent/catalog.mjs',
    'agent/sealed-runtime.mjs',
  ];
  const absent = requiredFiles.filter(rel => !existsSync(join(antigravityDir, rel)));
  if (absent.length) {
    throw new Error(`antigravity ${compat.version} 缺少夜曲运行时模块（${absent.join('、')}），请更新 Antigravity 插件`);
  }

  const [isolatedRuntime, lendAdapter, lend, catalog, sealed] = await Promise.all(
    requiredFiles.map(rel => importAntigravityModule(antigravityDir, rel)),
  );
  assertExports(compat.version, [
    ['isolated-runtime.registerRuntime', typeof isolatedRuntime.registerRuntime === 'function'],
    ['lend-adapter.antigravityAdapter', typeof lendAdapter.antigravityAdapter === 'function'],
    ['lend.selectLayer', typeof lend.selectLayer === 'function'],
    ['lend.runLend', typeof lend.runLend === 'function'],
    ['catalog.choices', typeof catalog.choices === 'function'],
    ['catalog.LIMITS.collect', typeof catalog.LIMITS?.collect === 'number'],
    ['catalog.modelOption', typeof catalog.modelOption === 'function'],
    ['catalog.readCatalog', typeof catalog.readCatalog === 'function'],
    ['sealed-runtime.readLogin', typeof sealed.readLogin === 'function'],
    ['sealed-runtime.rpc', sealed.rpc?.jsonrpc === '2.0'],
    ['sealed-runtime.supported', typeof sealed.supported === 'function'],
  ]);

  return {
    version: compat.version,
    registerRuntime: isolatedRuntime.registerRuntime,
    antigravityAdapter: lendAdapter.antigravityAdapter,
    selectLayer: lend.selectLayer,
    runLend: lend.runLend,
    choices: catalog.choices,
    LIMITS: catalog.LIMITS,
    modelOption: catalog.modelOption,
    readCatalog: catalog.readCatalog,
    readLogin: sealed.readLogin,
    rpc: sealed.rpc,
    supported: sealed.supported,
  };
}
