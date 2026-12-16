// This module has one destination, one method, one path and no persistent state.
import { request as httpRequest } from 'node:http';

const socketPath = '/run/node-deck/panel.sock';
const windows = new Set(['900', '3600', '21600', '86400', '604800']);
const maxBytes = 512 * 1024;
const finite = value => Number.isFinite(value) ? value : null;
const strings = value => Array.isArray(value) ? value.filter(item => typeof item === 'string') : [];
const json = (status, body = {}) => Response.json(body, {
  status,
  headers: {
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    ...(status === 405 ? { Allow: 'GET' } : {}),
  },
});

function climateForView(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const ac = value.ac && typeof value.ac === 'object' ? value.ac : {};
  return {
    configured: value.configured === true,
    ts: finite(value.ts),
    room_c: finite(value.room_c),
    ac: {
      mode: typeof ac.mode === 'string' ? ac.mode : null,
      target_c: finite(ac.target_c),
      current_c: finite(ac.current_c),
    },
    warnings: strings(value.warnings).filter(item => !/书房|study/i.test(item)),
  };
}

function readOnlySnapshot(body, window) {
  if (!body || typeof body !== 'object' || !Array.isArray(body.nodes) || !Number.isFinite(body.now)) {
    throw new Error('invalid snapshot');
  }
  return {
    now: body.now,
    window: Number(window),
    bucket: Number.isFinite(body.bucket) && body.bucket > 0 ? body.bucket : null,
    nodes: body.nodes,
    climate: climateForView(body.climate),
    can_control: false,
    cooler: null,
    events: [],
  };
}

function fromPanel(window, signal) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      socketPath,
      path: '/status?window=' + window,
      method: 'GET',
      agent: false,
      signal,
      headers: { Host: 'node-deck', Accept: 'application/json', 'Accept-Encoding': 'identity' },
    }, res => {
      const chunks = [];
      let size = 0;
      res.on('error', reject);
      res.on('aborted', () => reject(new Error('incomplete snapshot')));
      res.on('data', chunk => {
        size += chunk.length;
        if (size > maxBytes) {
          res.destroy(new Error('snapshot too large'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        try {
          if (res.statusCode !== 200 || (res.headers['content-encoding'] && res.headers['content-encoding'] !== 'identity')) {
            throw new Error('snapshot unavailable');
          }
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          resolve(json(200, readOnlySnapshot(body, window)));
        } catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
    req.end();
  });
}

export async function panel(request, { caller, signal } = {}) {
  if (caller?.role !== 'client' || typeof caller.device !== 'string' ||
      !/^space:[a-zA-Z0-9_-]{1,200}$/.test(caller.device) ||
      caller.local === true || caller.plugin !== undefined || caller.friend) return json(403);
  const url = new URL(request.url);
  if (url.origin !== 'http://service' || url.username || url.password || url.pathname !== '/status' || url.hash) return json(404);
  if (request.method !== 'GET') return json(405);
  const window = url.searchParams.get('window');
  if (url.searchParams.size !== 1 || !windows.has(window)) return json(400);
  const signals = [AbortSignal.timeout(6000), request.signal, ...(signal ? [signal] : [])];
  try {
    return await fromPanel(window, AbortSignal.any(signals));
  } catch {
    return json(503, { error: 'NAS 状态暂不可用' });
  }
}

export async function activate(coda) {
  // A module-backed page needs a provider even when all I/O uses coda.serve.
  coda.views.register('node-deck-nas', { open() {} });
  await coda.serve('panel', panel);
}
