import { existsSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Nocturne 客体侧使用的合成域名，经 -tcp-direct 映射回出借机 127.0.0.1:<port> 的 divert 代理。
export const DIVERT_GUEST_HOST = 'divert.armor.test';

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
  if (typeof dir !== 'string' || !isAbsolute(dir) || !existsSync(join(dir, 'agent', 'lend.mjs'))) {
    return null;
  }
  return dir;
}

export function importAntigravityModule(antigravityDir, relativePath) {
  return import(pathToFileURL(join(antigravityDir, relativePath)).href);
}
