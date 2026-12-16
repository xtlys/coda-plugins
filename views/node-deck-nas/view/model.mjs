// Display normalization only. Missing readings remain unknown; no storage or network calls.
const finite = value => (Number.isFinite(value) ? value : null);
const list = value => (Array.isArray(value) ? value : []);
const messages = value => list(value).filter(item => typeof item === 'string');
const object = value => (value && typeof value === 'object' && !Array.isArray(value) ? value : null);

export function normalizeSnapshot(value) {
  if (!object(value) || !Number.isFinite(value.now) || !Array.isArray(value.nodes)) throw new Error('invalid status');
  const nodes = value.nodes
    .filter(node => object(node) && typeof node.id === 'string' && /^[a-zA-Z0-9_-]+$/.test(node.id))
    .map(node => {
      const source = object(node.sample);
      const sample = source
        ? {
            ...source,
            gpus: list(source.gpus)
              .filter(object)
              .map(gpu => ({
                ...gpu,
                name: typeof gpu.name === 'string' ? gpu.name : 'GPU',
                index: Number.isInteger(gpu.index) ? gpu.index : 0,
              })),
            cooling: list(source.cooling)
              .filter(object)
              .map(sensor => ({
                ...sensor,
                name: String(sensor.name ?? ''),
                label: typeof sensor.label === 'string' ? sensor.label : '',
              })),
            sensors: list(source.sensors).filter(object),
            warnings: messages(source.warnings),
          }
        : null;
      return {
        id: node.id,
        expected: Number.isInteger(node.expected) && node.expected >= 0 ? node.expected : (sample?.gpus.length ?? 0),
        ts: finite(node.ts),
        online: node.online === true && sample !== null,
        sample,
        history: list(node.history)
          .filter(point => Array.isArray(point) && Number.isFinite(point[0]))
          .map(point => point.slice(0, 7).map(finite)),
      };
    });
  const environment = object(value.climate),
    ac = object(environment?.ac);
  const climate = environment
    ? {
        configured: environment.configured === true,
        ts: finite(environment.ts),
        room_c: finite(environment.room_c),
        ac: ac
          ? {
              mode: typeof ac.mode === 'string' ? ac.mode : null,
              current_c: finite(ac.current_c),
              target_c: finite(ac.target_c),
            }
          : null,
        warnings: messages(environment.warnings).filter(message => !/书房|study/i.test(message)),
      }
    : null;
  return {
    now: value.now,
    window: [900, 3600, 21600, 86400, 604800].includes(value.window) ? value.window : 900,
    bucket: Number.isFinite(value.bucket) && value.bucket > 0 ? value.bucket : null,
    nodes,
    climate,
    stale: false,
  };
}

export function staleSnapshot(value) {
  return { ...value, stale: true, nodes: value.nodes.map(node => ({ ...node, online: false })) };
}
