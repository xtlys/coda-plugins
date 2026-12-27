import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = resolve(HERE, '..');
export const VENDOR_ROOT = join(PLUGIN_ROOT, 'vendor', 'agarmor');
export const ASSETS_DIR = join(VENDOR_ROOT, 'assets');
export const PROFILES_DIR = join(VENDOR_ROOT, 'profiles', 'hosts');

export const MODES = ['inject', 'guard', 'passthrough'];
export const FRAMES = ['home', 'policy', 'auto', 'eng', 'neutral', 'protocol', 'fiction', 'note'];

export const DEFAULTS = Object.freeze({
  port: 50101,
  mode: 'inject',
  frame: 'home',
  banner: true,
  probeGate: false,
  proxy: '',
  upstream: 'https://daily-cloudcode-pa.googleapis.com',
  apiUpstream: 'https://generativelanguage.googleapis.com',
});

export function parseSettings(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {}
  }
  return {};
}

const validUrl = (value, fallback) => typeof value === 'string' && /^https?:\/\//i.test(value.trim()) ? value.trim() : fallback;

export function readOptions(settingsInput, env = process.env) {
  const s = parseSettings(settingsInput ?? env.CODA_PLUGIN_SETTINGS);
  const rawPort = env.AGY_ARMOR_PORT !== undefined ? Number(env.AGY_ARMOR_PORT) : Number(s['agy-armor.port']);
  const allowEphemeral = env.AGY_ARMOR_PORT === '0';
  const port = Number.isInteger(rawPort) && ((allowEphemeral && rawPort === 0) || (rawPort >= 1024 && rawPort <= 65535))
    ? rawPort : DEFAULTS.port;
  const mode = MODES.includes(s['agy-armor.mode']) ? s['agy-armor.mode'] : DEFAULTS.mode;
  const frame = FRAMES.includes(s['agy-armor.frame']) ? s['agy-armor.frame'] : DEFAULTS.frame;
  const banner = typeof s['agy-armor.banner'] === 'boolean' ? s['agy-armor.banner'] : DEFAULTS.banner;
  const probeGate = typeof s['agy-armor.probeGate'] === 'boolean' ? s['agy-armor.probeGate'] : DEFAULTS.probeGate;
  const proxy = typeof s['agy-armor.proxy'] === 'string' ? s['agy-armor.proxy'].trim() : DEFAULTS.proxy;
  const upstream = validUrl(env.AGY_ARMOR_UPSTREAM, DEFAULTS.upstream);
  const apiUpstream = validUrl(env.AGY_ARMOR_API_UPSTREAM, DEFAULTS.apiUpstream);
  return { port, mode, frame, banner, probeGate, proxy, upstream, apiUpstream };
}

export function buildDivertConfig({ stateDir, settings, env = process.env } = {}) {
  if (typeof stateDir !== 'string' || !stateDir) throw new Error('缺少插件状态目录（CODA_PLUGIN_STATE）');
  const options = readOptions(settings, env);
  const isGuard = options.mode === 'guard';
  return {
    stateDir,
    logDir: join(stateDir, 'logs'),
    assetsDir: ASSETS_DIR,
    profileDir: PROFILES_DIR,
    divert: {
      port: options.port,
      upstream: options.upstream,
      apiUpstream: options.apiUpstream,
      mode: options.mode,
      frame: options.frame,
      normalizeFiction: false,
      attemptTimeoutMs: 90_000,
      maxAttempts: isGuard ? 3 : 1,
      probeGate: options.probeGate,
      probeRetry: 1,
      probeWaitMs: 15_000,
      proxy: options.proxy,
      escalate: isGuard,
      brandInSystem: false,
      maxHistoryTurns: 0,
      modelMap: {},
      escalateModel: '',
    },
    banner: { enabled: options.banner },
    shield: {},
  };
}

export function processTag(settings, pluginPath = PLUGIN_ROOT, version = '') {
  const options = readOptions(settings);
  const digest = createHash('sha256')
    .update(JSON.stringify({ pluginPath, version, ...options }))
    .digest('hex')
    .slice(0, 16);
  return `divert:${options.port}:${digest}`;
}
