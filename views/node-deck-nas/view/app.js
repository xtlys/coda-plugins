import { normalizeSnapshot, staleSnapshot } from './model.mjs';
const $ = id => document.getElementById(id),
  esc = s =>
    String(s ?? '').replace(
      /[&<>"']/g,
      c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
    );
const num = Number.isFinite,
  fmt = (v, n = 0, unit = '') => (num(v) ? v.toFixed(n) + unit : '—'),
  gib = v => (num(v) ? v / 1024 : null);
const sum = (a, k) => (a.length && a.every(x => num(x[k])) ? a.reduce((s, x) => s + x[k], 0) : null);
const clock = (v, sec = false) => new Date(v * 1000).toTimeString().slice(0, sec ? 8 : 5);
const ago = v =>
  v < 60
    ? Math.max(0, v) + ' 秒前'
    : v < 3600
      ? Math.floor(v / 60) + ' 分钟前'
      : v < 86400
        ? Math.floor(v / 3600) + ' 小时前'
        : Math.floor(v / 86400) + ' 天前';

const colors = ['#5fe2bd', '#88b6ff', '#bea6ff', '#f3be77'];
const paths = {
  chevron: 'M9 5l7 7-7 7',
  refresh: 'M20 10a8 8 0 1 0-1 7M20 4v6h-6',
  alert: 'M4 17h16l-2-4V9a6 6 0 0 0-12 0v4zM10 20q2 2 4 0M12 3V2',
  close: 'M5 5l14 14M5 19L19 5',
  chip: 'M5 5h14v14H5zM9 9h6v6H9zM9 2v3m6-3v3M9 19v3m6-3v3M2 9h3m-3 6h3m14-6h3m-3 6h3',
  node: 'M3 4h18v6H3zM3 14h18v6H3zM6 7h2m-2 10h2',
  power: 'M14 2 4 14h7l-1 8 10-13h-7z',
  memory: 'M2 5h20v13H2zM6 9v4m4-4v4m4-4v4m4-4v4M6 18v2m4-2v2m4-2v2m4-2v2',
  temp: 'M9 13V5a3 3 0 0 1 6 0v8a5 5 0 1 1-6 0ZM12 9v8m-1 0a1 1 0 1 0 2 0 1 1 0 1 0-2 0',
  fan: 'M12 10c-5-6-1-10 4-7s-3 7-3 8c6-5 10-1 8 4-2 4-7-2-8-2 5 6 1 10-4 8s2-7 2-8c-6 5-10 1-8-4s7 2 8 2z',
  drop: 'M12 2C9 7 5 10 5 15a7 7 0 0 0 14 0c0-5-4-8-7-13zM9 15q0 3 3 3',
  home: 'M2 11 12 3l10 8M5 10v11h14V10m-9 11v-7h4v7',
};
const icon = (id, size = 18) =>
  '<svg width="' +
  size +
  '" height="' +
  size +
  '" viewBox="0 0 24 24" aria-hidden="true" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" stroke-linecap="round" fill="none"><path d="' +
  paths[id] +
  '"/></svg>';
const row = (k, v) => '<div class="item"><span class="muted">' + esc(k) + '</span><span>' + esc(v) + '</span></div>';
const meter = (n, color) =>
  '<span class="meter"><i style="width:' +
  Math.max(0, Math.min(100, num(n) ? n : 0)) +
  '%;background:' +
  color +
  '"></i></span>';
let data,
  filter = '',
  win = 900,
  pending = null,
  flashes,
  stale = false,
  alertList = [],
  chartInfo;
const ranges = [
  [900, '15 分'],
  [3600, '1 时'],
  [21600, '6 时'],
  [86400, '24 时'],
  [604800, '7 天'],
];
const choices = (items, key, value) =>
  items
    .map(
      ([v, n]) =>
        '<button data-' +
        key +
        '="' +
        v +
        '" class="' +
        (value === v ? 'on' : '') +
        '" aria-pressed="' +
        (value === v) +
        '">' +
        n +
        '</button>',
    )
    .join('');
function toast(s) {
  $('toast').textContent = s;
  $('toast').hidden = false;
  clearTimeout(flashes);
  flashes = setTimeout(() => ($('toast').hidden = true), 4500);
}
function spark(a, col, k) {
  a = a.filter(num).slice(-48);
  if (a.length < 2) return '';
  const low = Math.min(...a),
    high = Math.max(...a),
    pad = Math.max(1, high * 0.02, (high - low) * 0.18);
  const points = a
    .map(
      (v, i) =>
        ((i * 100) / (a.length - 1)).toFixed(1) +
        ',' +
        (39 - (38 * (v - low + pad)) / (high - low + 2 * pad)).toFixed(1),
    )
    .join(' ');
  return (
    '<svg class="spark" aria-hidden="true" viewBox="0 0 100 42" preserveAspectRatio="none"><defs><linearGradient id="s' +
    k +
    '" x2="0" y2="1"><stop stop-color="' +
    col +
    '" stop-opacity=".27"/><stop offset="1" stop-color="' +
    col +
    '" stop-opacity="0"/></linearGradient></defs><polygon points="0,42 ' +
    points +
    ' 100,42" fill="url(#s' +
    k +
    ')"/><polyline points="' +
    points +
    '" fill="none" stroke="' +
    col +
    '" stroke-width="1.6" vector-effect="non-scaling-stroke"/></svg>'
  );
}
function history(nodes, k, fn) {
  if (!data.bucket) return [];
  const buckets = new Map();
  nodes.forEach(n =>
    n.history.forEach(p => {
      if (!num(p[k])) return;
      const i = Math.floor(p[0] / data.bucket);
      if (!buckets.has(i)) buckets.set(i, []);
      buckets.get(i).push([p[k], n]);
    }),
  );
  return [...buckets]
    .sort((a, b) => a[0] - b[0])
    .filter(([, v]) => v.length === nodes.length)
    .map(([, v]) => fn(v));
}
function stats() {
  const online = data.nodes.filter(n => n.online),
    cards = online.flatMap(n => n.sample.gpus),
    count = data.nodes.reduce((s, n) => s + n.expected, 0);
  const used = gib(sum(cards, 'mem_used_mib')),
    total = gib(sum(cards, 'mem_total_mib')),
    power = sum(cards, 'power_w'),
    limit = sum(cards, 'limit_w'),
    load = sum(cards, 'util_pct');
  const hottest = cards.filter(g => num(g.temp_c)).sort((a, b) => b.temp_c - a.temp_c)[0];
  const avg = (a, k) => {
    const v = a.map(([x, n]) => [x, k ? n.expected : sum(n.sample.gpus, 'mem_total_mib')]);
    if (!v.every(([, w]) => num(w) && w > 0)) return null;
    return v.reduce((s, [x, w]) => s + x * w, 0) / v.reduce((s, [, w]) => s + w, 0);
  };
  const line = (i, ic, label, txt, unit, desc, points) =>
    '<div class="stat"><div class="iconText"><span style="color:' +
    colors[i] +
    '">' +
    icon(ic, 19) +
    '</span>' +
    label +
    '</div><strong>' +
    txt +
    ' <span>' +
    unit +
    '</span></strong>' +
    spark(points, colors[i], i) +
    '<div class="bottom">' +
    desc +
    '</div></div>';
  $('stats').innerHTML =
    line(
      0,
      'chip',
      '平均 GPU 负载',
      fmt(num(load) ? load / cards.length : null, 1),
      '%',
      cards.length + ' / ' + count + ' 张 GPU 有读数',
      history(online, 3, a => avg(a, true)),
    ) +
    line(
      1,
      'memory',
      '已用显存',
      fmt(used, 1),
      'GiB',
      '共 ' + fmt(total, 1) + ' GiB　' + fmt(total && num(used) ? (100 * used) / total : null, 1, '%'),
      history(online, 4, a => avg(a, false)),
    ) +
    line(
      2,
      'power',
      cards.length === count ? 'GPU 总功耗' : '在线 GPU 功耗',
      fmt(power, 1),
      'W',
      '功率上限合计 ' + fmt(limit, 0, ' W'),
      history(online, 1, a => a.reduce((s, [v]) => s + v, 0)),
    ) +
    line(
      3,
      'temp',
      '最高核心温度',
      fmt(hottest?.temp_c, 1),
      '°C',
      hottest ? online.find(n => n.sample.gpus.includes(hottest)).id + ' · GPU ' + hottest.index : '暂无读数',
      history(online, 2, a => Math.max(...a.map(([v]) => v))),
    );
  $('context').textContent = online.length + ' / ' + data.nodes.length + ' 节点在线';
}
function gpuRow(g, n) {
  const mem = gib(g.mem_used_mib),
    total = gib(g.mem_total_mib),
    ratio = total && num(mem) ? (100 * mem) / total : null;
  const text = num(mem) && mem > 0 && mem < 0.05 ? '&lt;0.1' : fmt(mem, 1);
  return (
    '<button class="gpuRow" data-gpu="' +
    g.index +
    '" data-host="' +
    n.id +
    '" aria-label="' +
    n.id +
    ' GPU ' +
    g.index +
    ' 详情"><span class="idx">#' +
    String(g.index).padStart(2, '0') +
    '</span><span>' +
    fmt(g.util_pct, 0, '%') +
    meter(g.util_pct, 'var(--accent)') +
    '</span><span>' +
    text +
    '<em> / ' +
    fmt(total, 1) +
    '</em>' +
    meter(ratio, ratio > 90 ? 'var(--gold)' : 'var(--accent)') +
    '</span><span>' +
    fmt(g.temp_c, 0, '°') +
    '<em> / ' +
    fmt(g.vram_temp_c, 0, '°') +
    '</em></span><span>' +
    fmt(g.power_w, 1, ' W') +
    '</span><span>' +
    fmt(g.fan_pct, 0, '%') +
    '</span></button>'
  );
}
function nodeHTML(n) {
  const d = n.sample,
    g = d?.gpus || [],
    names = [...new Set(g.map(x => x.name.replace(/^NVIDIA /, '')))];
  const name = names.length ? g.length + ' × ' + names.map(esc).join(' / ') : '暂无 GPU 数据';
  const status = n.online
    ? '<span class="status green"><i class="dot"></i>在线</span>'
    : '<span class="status gold">' + (d ? '已过期' : '待上报') + '</span>';
  let html = `<article class="panel nodeCard" data-card="${n.id}" style="--accent:${colors[data.nodes.indexOf(n) % colors.length]}">
   <div class="nodeHead">
    <div class="nodeIcon">${icon('node', 21)}</div>
    <div class="nodeLabel">
     <div class="row"><h3><button type="button" aria-haspopup="dialog" aria-label="${n.id} 节点详情" data-node="${n.id}">${n.id}</button></h3>${status}</div>
     <span class="sub">${name}</span>
    </div>
    <div class="right nodeTotal">${n.online ? fmt(sum(g, 'power_w'), 1, ' W') : d ? '上次采样' : '待上报'}<span class="sub">${n.ts ? clock(n.ts, true) : '—'}</span></div>
    <span class="detail" aria-hidden="true"><span>详情</span>${icon('chevron', 16)}</span>
   </div>`;
  if (!d) return html + '</article>';
  html += '<div class="' + (!n.online ? 'stale' : '') + '">';
  if (!n.online)
    html +=
      '<div class="summary gold">最后数据来自 ' + (n.ts ? ago(data.now - n.ts) : '未知时间') + '，已从总览排除</div>';
  if (g.length)
    html +=
      '<div><div class="gpuRow"><span>GPU</span><span>负载</span><span>显存 · GiB</span><span>核心 / 显存<span class="long">温度</span></span><span>功耗</span><span>风扇</span></div>' +
      g.map(x => gpuRow(x, n)).join('') +
      '</div>';
  return (
    html +
    '<div class="summary"><span>CPU <b>' +
    fmt(d.cpu_pct, 1, '%') +
    ' · ' +
    fmt(d.cpu_temp_c, 0, '°C') +
    '</b></span><span>内存 <b>' +
    fmt(gib(d.ram_used_mib), 1) +
    ' / ' +
    fmt(gib(d.ram_total_mib)) +
    ' GiB</b></span><span>系统盘 <b>' +
    fmt(d.disk_total_gib && num(d.disk_used_gib) ? (d.disk_used_gib * 100) / d.disk_total_gib : null, 0, '%') +
    '</b></span><span>负载 1m <b>' +
    fmt(d.load1, 2) +
    '</b></span></div></div></article>'
  );
}
const labels = {
  REAR_FAN: '后风扇',
  FRONT_FAN: '前风扇',
  COOLER_FAN: '冷排风扇',
  FLOW_METER: '流量计',
  PUMP: '水泵',
};
function coolingNode(nodes) {
  const candidates = nodes.filter(n => n.sample?.cooling.length);
  return candidates.find(n => n.sample.cooling.some(f => f.kind === 'pump')) ?? candidates[0];
}
function cooling() {
  const n = coolingNode(data.nodes),
    d = n?.sample,
    c = d?.cooling || [];
  const pump = c.find(f => f.kind === 'pump' && f.name === 'CPU_FAN') || c.find(f => f.kind === 'pump');
  const fans = c.filter(
    f =>
      f.kind === 'flow' || (f.kind === 'fan' && (f.rpm > 0 || f.label || d.warnings.some(s => s.includes(f.name)))),
  );
  const alarms = (d?.warnings || []).filter(w => /BMC|pump|冷却|failsafe/i.test(w));
  let s =
    '<div class="sectionTitle"><h2>' +
    icon('fan', 20) +
    ' 散热系统</h2><small class="mono">' +
    (n ? n.id : '') +
    '</small></div>';
  if (!d) s += '<p class="muted">暂无散热采样</p>';
  else {
    if (!n.online)
      s +=
        '<p class="warnText">' +
        (stale ? '连接中断，显示上次采样' : '节点数据已过期') +
        ' · ' +
        (n.ts ? clock(n.ts, true) : '时间未知') +
        '</p>';
    s +=
      '<div class="' +
      (!n.online ? 'stale' : '') +
      '"><div class="pump"><div class="dial">' +
      icon('drop', 27) +
      '</div><div><small>水泵 · ' +
      esc(pump?.label || pump?.name || '转速') +
      '</small><strong>' +
      fmt(pump?.rpm) +
      ' <small>RPM</small></strong></div>' +
      spark(
        n.history.map(p => p[6]),
        colors[0],
        4,
      ) +
      '</div>';
    for (const f of fans) {
      const warn = alarms.some(w => w.includes(f.name));
      s +=
        '<div class="fan ' +
        (warn ? 'warn' : '') +
        '"><span>' +
        icon(f.kind === 'flow' ? 'drop' : 'fan', 17) +
        esc(labels[f.label] || f.name) +
        (f.label ? '<small> · ' + esc(f.name) + '</small>' : '') +
        '</span><span>' +
        fmt(f.rpm) +
        ' <small>RPM</small></span></div>';
    }
    if (!fans.length) s += '<p class="muted small fanEmpty">暂无风扇转速</p>';
    if (fans.some(f => f.kind === 'flow')) s += '<p class="small muted fanEmpty">流量计为原始测速信号。</p>';
    s += '</div>';
    if (alarms.length) s += '<div class="warnText">' + alarms.map(esc).join('<br>') + '</div>';
    if (c.length)
      s += `<div class="actions"><button class="btn" data-action="fans" data-source="${n.id}">传感器详情 · ${c.length}</button></div>`;
  }
  $('cooling').innerHTML = s;
}
const modes = {
  cool: '制冷',
  off: '已关闭',
  heat: '制热',
  dry: '除湿',
  auto: '自动',
  fan_only: '送风',
  heat_cool: '冷暖',
};
function room() {
  const env = data.climate,
    ac = env?.ac,
    mode = ac?.mode,
    active = env?.configured;
  const state = stale && env ? '上次读取' : active ? '已接入' : '待接入';
  $('room').innerHTML =
    '<div class="sectionTitle"><h2>' +
    icon('home', 19) +
    ' 机房环境</h2><small class="' +
    (stale && env ? 'gold' : '') +
    '">' +
    state +
    '</small></div>' +
    '<div class="roomReading ' +
    (stale ? 'stale' : '') +
    '"><small>机房温度</small><strong>' +
    fmt(env?.room_c, 1) +
    ' <span>°C</span></strong></div>' +
    '<div class="ac ' +
    (stale ? 'stale' : '') +
    '"><div class="row">机房空调 <span class="' +
    (mode === 'cool' ? 'green' : 'muted') +
    '">' +
    (modes[mode] || '未连接') +
    '</span></div><p>' +
    (mode ? '设定 ' + fmt(ac.target_c, 1, ' °C') + '　当前 ' + fmt(ac.current_c, 1, ' °C') : '暂无空调读数') +
    '</p></div>' +
    (stale && env ? '<p class="warnText">连接中断，环境读数已过期。</p>' : '') +
    ((env?.warnings || []).length ? '<p class="warnText">' + env.warnings.map(esc).join('<br>') + '</p>' : '');
}
function render() {
  const focused = document.activeElement;
  const focusTarget = ['node', 'gpu', 'filter', 'win'].find(k => focused?.dataset?.[k] !== undefined);
  $('dashboard').hidden = false;
  $('loading').hidden = true;
  $('stamp').textContent = clock(data.now, true);
  $('live').className = stale ? 'gold' : data.nodes.some(n => n.online) ? 'green' : 'muted';
  $('live').innerHTML =
    '<i class="dot"></i>' + (stale ? '数据已过期' : data.nodes.some(n => n.online) ? '10 秒刷新' : '等待采样');
  $('meta').textContent = '历史保留 7 天 · NAS 直接提供';
  alertList = [];
  for (const n of data.nodes) {
    if (!n.online) alertList.push([n.id, n.ts ? '节点数据过期' : '尚未上报']);
    else {
      if (n.sample.gpus.length !== n.expected) alertList.push([n.id, 'GPU 读数不完整']);
      for (const w of n.sample.warnings)
        if (!/^(VRAM temperature unavailable|No public fan)/.test(w)) alertList.push([n.id, w]);
    }
  }
  if (data.climate?.configured) for (const w of data.climate.warnings) alertList.push(['机房', w]);
  $('alerts').disabled = false;
  $('alerts').innerHTML = icon('alert') + (alertList.length ? '<b>' + alertList.length + '</b>' : '');
  if (filter && !data.nodes.some(n => n.id === filter)) filter = '';
  stats();
  cooling();
  room();
  $('filters').innerHTML = choices([['', '全部'], ...data.nodes.map(n => [n.id, n.id])], 'filter', filter);
  const visible = data.nodes.filter(n => filter === '' || n.id === filter);
  $('nodes').innerHTML = visible.length
    ? visible.map(nodeHTML).join('')
    : '<div class="panel emptyState"><strong>暂无节点采样</strong><p>等待计算节点向 NAS 上报，收到后自动更新。</p></div>';
  $('range').innerHTML = choices(ranges, 'win', win);
  if (focusTarget) {
    const match = [...document.querySelectorAll('button[data-' + focusTarget + ']')].find(
      b => b.dataset[focusTarget] === focused.dataset[focusTarget] && b.dataset.host === focused.dataset.host,
    );
    match?.focus({ preventScroll: true });
  }
  draw();
  if ($('modal').open) updateDetail();
}
function draw() {
  if (!data || $('dashboard').hidden) return;
  const el = $('chart'),
    w = el.clientWidth,
    h = el.clientHeight,
    k = +$('metric').value,
    gap = (data.bucket || 10) * 2.6 + 10;
  if (w < 120 || h < 50) return;
  const series = data.nodes
    .map((n, i) => ({ ...n, color: colors[i % colors.length] }))
    .filter(n => (filter === '' || n.id === filter) && n.history.some(p => num(p[k])));
  const values = series.flatMap(n => n.history.map(p => p[k]).filter(num));
  if (!values.length) {
    el.innerHTML = '<p class="muted">当前时段没有此项读数</p>';
    $('legend').innerHTML = '';
    chartInfo = null;
    return;
  }
  const left = 44,
    right = w - 13,
    bottom = h - 28,
    top = 10,
    end = data.now,
    start = end - data.window;
  const max = Math.max(...values),
    unit = max > 2000 ? 500 : max > 500 ? 100 : max > 100 ? 25 : max > 20 ? 5 : max > 5 ? 2 : 1;
  const upper = Math.max(1, Math.ceil((max * 1.13) / unit)) * unit;
  const X = t => left + ((t - start) * (right - left)) / data.window,
    Y = v => bottom - ((bottom - top) * v) / upper;
  const out = ['<svg viewBox="0 0 ' + w + ' ' + h + '" role="img" aria-label="计算节点历史趋势">'];
  for (let i = 0; i <= 4; i++) {
    const v = (i * upper) / 4;
    out.push(
      '<path d="M' +
        left +
        ' ' +
        Y(v) +
        'H' +
        right +
        '" stroke="#2a3440" stroke-dasharray="3 4"/><text text-anchor="end" x="' +
        (left - 9) +
        '" y="' +
        (Y(v) + 4) +
        '">' +
        Number(v.toFixed(2)) +
        '</text>',
    );
  }
  const ticks = w < 480 ? 3 : 6;
  for (let i = 0; i <= ticks; i++) {
    const t = start + (i * data.window) / ticks;
    out.push(
      '<text text-anchor="' +
        (!i ? 'start' : i === ticks ? 'end' : 'middle') +
        '" x="' +
        X(t) +
        '" y="' +
        (h - 5) +
        '">' +
        (data.window === 604800
          ? new Date(t * 1000).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })
          : clock(t)) +
        '</text>',
    );
  }
  for (const n of series) {
    let prev,
      path = '',
      last;
    for (const p of n.history) {
      if (!num(p[k])) {
        prev = null;
        continue;
      }
      path += (!prev || p[0] - prev > gap ? 'M' : 'L') + X(Math.min(end, p[0])).toFixed(1) + ',' + Y(p[k]).toFixed(1);
      prev = p[0];
      last = p;
    }
    out.push(
      '<path d="' +
        path +
        '" stroke="' +
        n.color +
        '" stroke-width="2" stroke-linejoin="round" fill="none"/><circle cx="' +
        X(Math.min(end, last[0])) +
        '" cy="' +
        Y(last[k]) +
        '" r="3" fill="' +
        n.color +
        '"/>',
    );
  }
  out.push(
    '<line id="cursor" x1="0" x2="0" y1="8" y2="' +
      bottom +
      '" stroke="#758092" visibility="hidden"/></svg><div id="tip" hidden></div>',
  );
  el.innerHTML = out.join('');
  $('legend').innerHTML =
    series.map(n => '<span style="color:' + n.color + '"><i></i>' + n.id + '</span>').join('') +
    '<small class="right">' +
    (k === 2 ? '峰值' : '均值') +
    ' · ' +
    (data.bucket ? (data.bucket < 60 ? data.bucket + ' 秒' : data.bucket / 60 + ' 分钟') : '间隔未知') +
    '</small>';
  chartInfo = { start, left, right, series, k, gap };
}
$('chart').onpointermove = e => {
  if (!chartInfo) return;
  const { start, left, right, series, k, gap } = chartInfo,
    x = Math.min(right, Math.max(left, e.clientX - $('chart').getBoundingClientRect().left));
  const t = start + ((x - left) / (right - left)) * data.window;
  $('cursor').setAttribute('visibility', 'visible');
  $('cursor').setAttribute('x1', x);
  $('cursor').setAttribute('x2', x);
  $('tip').innerHTML =
    new Date(t * 1000).toLocaleString('zh-CN') +
    series
      .map(n => {
        const p = n.history.reduce((a, b) => (Math.abs(b[0] - t) < Math.abs(a[0] - t) ? b : a));
        return (
          '<div style="color:' +
          n.color +
          '">' +
          n.id +
          '　' +
          (Math.abs(p[0] - t) < gap / 2 ? fmt(p[k], k === 6 ? 0 : 1) : '—') +
          '</div>'
        );
      })
      .join('');
  $('tip').hidden = false;
  $('tip').style.left = Math.max(0, Math.min(x + 12, right - $('tip').offsetWidth)) + 'px';
};
$('chart').onpointerleave = () => {
  if ($('tip')) {
    $('tip').hidden = true;
    $('cursor').setAttribute('visibility', 'hidden');
  }
};
new ResizeObserver(draw).observe($('chart'));
$('metric').onchange = draw;
// Keep the selection, never a snapshot of the dialog's contents.
let detail = null;

function detailButton() {
  if (detail.kind === 'alerts') return $('alerts');
  if (detail.kind === 'fans') return document.querySelector('[data-action="fans"]');
  const { id, gpu } = detail;
  return document.querySelector(
    gpu === undefined
      ? `button[data-node="${CSS.escape(id)}"]`
      : `button[data-host="${CSS.escape(id)}"][data-gpu="${CSS.escape(gpu)}"]`,
  );
}

function updateDetail() {
  if (detail.kind === 'alerts') {
    const messages = alertList.map(([k, v]) => row(k, v)).join('');
    return modal('状态消息', messages || (stale ? '' : '当前没有硬件或采集告警。'));
  }
  const node = data.nodes.find(n => n.id === detail.id);
  if (detail.kind === 'fans') {
    const sensors = node?.sample?.cooling || [];
    const readings = sensors
      .map(f =>
        row(f.name + (f.label ? ' · ' + f.label : ''), fmt(f.rpm, 0, ' RPM') + (f.status ? ' · ' + f.status : '')),
      )
      .join('');
    const hint = readings ? '0 RPM 表示上报值为零，横线表示无读数。' : '暂无散热采样。';
    return modal(
      detail.id + ' · 散热读数',
      (node ? sampleTime(node) : '') + '<p class="muted small">' + hint + '</p>' + readings,
    );
  }
  if (!node) return modal(detail.id + ' · 节点详情', '当前列表中已无此节点。');
  showInfo(node, detail.gpu);
}

function modal(title, body) {
  const dialog = $('modal');
  const previous = dialog.open ? $('modalBody').scrollTop : 0;
  $('modalTitle').textContent = title;
  const warning = stale ? '<div class="warnText">连接中断，数据已过期。</div>' : '';
  $('modalBody').innerHTML = warning + body;
  if (!dialog.open) dialog.showModal();
  $('modalBody').scrollTop = previous;
}

function sampleTime(n) {
  const time = n.ts ? new Date(n.ts * 1000).toLocaleString('zh-CN', { hour12: false }) : '未知';
  const status = n.online ? '在线' : stale ? '上次采样' : '数据已过期';
  return `<div class="sampleTime"><span class="status ${n.online ? 'green' : 'gold'}"><i class="dot"></i>${status}</span><span>采样于 ${esc(time)}</span></div>`;
}

function nodeDetails(n) {
  const d = n.sample,
    cards = d.gpus;
  const usage = sum(cards, 'util_pct');
  const vram = gib(sum(cards, 'mem_used_mib')),
    capacity = gib(sum(cards, 'mem_total_mib'));
  const models = [...new Set(cards.map(g => g.name))].map(esc).join(' / ');
  const uptime = num(d.uptime_s)
    ? Math.floor(d.uptime_s / 86400) + ' 天 ' + Math.floor((d.uptime_s % 86400) / 3600) + ' 小时'
    : '—';
  const gauge = (label, value, unit, percent) =>
    `<div class="reading"><span>${label}</span><strong>${value} <small>${unit}</small></strong>${meter(percent, 'var(--accent)')}</div>`;
  const ratio = (x, y) => (num(x) && num(y) && y > 0 ? (100 * x) / y : null);
  const average = num(usage) ? usage / cards.length : null;
  const watts = sum(cards, 'power_w');
  const warnings = d.warnings.map(w =>
    esc(
      w
        .replace(/^VRAM temperature unavailable.*/, '驱动未提供显存温度')
        .replace(/^No public fan.*/, '未读取到主板风扇和水泵转速'),
    ),
  );
  if (cards.length !== n.expected) warnings.unshift('GPU 读数不完整');
  const sensors = d.sensors.map(s => row(s.name, fmt(s.temp_c, 1, ' °C'))).join('');
  const accent = colors[data.nodes.indexOf(n) % colors.length];
  return `${sampleTime(n)}
 <div class="nodeDetails" style="--accent:${accent}">
  <div class="modelLine">${icon('chip', 19)}<b>${cards.length} / ${n.expected} GPU</b><span>${models || '暂无 GPU 读数'}</span></div>
  <div class="gauges">
   ${gauge('平均 GPU 负载', fmt(average, 1), '%', average)}
   ${gauge('GPU 功耗', fmt(watts, 1), 'W', ratio(watts, sum(cards, 'limit_w')))}
   ${gauge('显存占用', fmt(vram, 1), 'GiB', ratio(vram, capacity))}
  </div>
  ${row('显存总量', fmt(capacity, 1, ' GiB'))}
  ${row('CPU 负载 / 温度', fmt(d.cpu_pct, 1, '%') + ' / ' + fmt(d.cpu_temp_c, 1, ' °C'))}
  ${row('内存使用', fmt(gib(d.ram_used_mib), 1) + ' / ' + fmt(gib(d.ram_total_mib), 1, ' GiB'))}
  ${row('系统盘使用', fmt(d.disk_used_gib, 1) + ' / ' + fmt(d.disk_total_gib, 1, ' GiB'))}
  ${row('1 分钟平均负载', fmt(d.load1, 2))}
  ${row('持续运行', uptime)}
  ${warnings.length ? '<div class="warnText">' + warnings.join('<br>') + '</div>' : ''}
  ${sensors ? '<h3>温度传感器</h3>' + sensors : ''}
 </div>`;
}

function showInfo(n, index) {
  const d = n.sample;
  if (!d) return modal(n.id + ' · 节点详情', '等待节点上报。');
  if (index !== undefined) {
    const time = sampleTime(n);
    const g = d.gpus.find(g => g.index === +index);
    if (!g) return modal(n.id + ' · GPU ' + index, '当前无此 GPU 读数。');
    modal(
      n.id + ' · GPU ' + index,
      '<p>' +
        esc(g.name) +
        '</p>' +
        row('计算负载', fmt(g.util_pct, 0, '%')) +
        row('显存已用', fmt(gib(g.mem_used_mib), 2, ' GiB')) +
        row(
          '可用显存',
          num(g.mem_total_mib) && num(g.mem_used_mib) ? fmt(gib(g.mem_total_mib - g.mem_used_mib), 2, ' GiB') : '—',
        ) +
        row('核心温度', fmt(g.temp_c, 1, ' °C')) +
        row('显存温度', fmt(g.vram_temp_c, 1, ' °C')) +
        row('功耗 / 上限', fmt(g.power_w, 1) + ' / ' + fmt(g.limit_w, 0, ' W')) +
        row('GPU 风扇', fmt(g.fan_pct, 0, '%')) +
        time,
    );
    return;
  }
  modal(n.id + ' · 节点详情', nodeDetails(n));
}

document.addEventListener('click', e => {
  if (!data) return;
  // GPU rows have their own action. All other surfaces open the node.
  const b = e.target.closest('button') || e.target.closest('[data-card]')?.querySelector('[data-node]');
  if (!b) return;
  const selected = b.dataset;
  if (selected.filter !== undefined) {
    filter = selected.filter;
    render();
  }
  if (selected.win) {
    win = +selected.win;
    refresh();
  }
  if (b === $('alerts')) detail = { kind: 'alerts' };
  else if (selected.action === 'fans') detail = { kind: 'fans', id: selected.source };
  else if (selected.node || selected.host)
    detail = { kind: 'node', id: selected.node || selected.host, gpu: selected.gpu };
  else return;
  updateDetail();
});
$('alerts').disabled = true;
$('close').onclick = () => $('modal').close();
$('close').innerHTML = icon('close');
$('refresh').innerHTML = icon('refresh');
$('refresh').onclick = () => refresh(true);
$('modal').addEventListener('click', e => {
  const dialog = $('modal');
  if (e.target !== dialog) return;
  const r = dialog.getBoundingClientRect();
  if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) dialog.close();
});
$('modal').addEventListener('close', () => {
  if ($('modal').open) return;
  if (detail) detailButton()?.focus({ preventScroll: true });
  detail = null;
});
async function refresh(manual = false) {
  pending?.abort();
  const current = new AbortController();
  pending = current;
  $('refresh').disabled = true;
  $('refresh').setAttribute('aria-busy', 'true');
  const timer = setTimeout(() => current.abort(), 8000);
  try {
    const response = await fetch('coda-view://service/panel/status?window=' + win, {
      method: 'GET',
      cache: 'no-store',
      signal: current.signal,
    });
    if (!response.ok) throw new Error(String(response.status));
    const fresh = normalizeSnapshot(await response.json());
    if (current !== pending) return;
    data = fresh;
    stale = false;
    $('failure').hidden = true;
    render();
    if (manual === true) toast('已刷新');
  } catch (error) {
    if (current !== pending) return;
    stale = true;
    $('loading').hidden = true;
    $('failure').textContent =
      error.message === '403'
        ? '请从NAS 所在的 Coda 空间打开计算中心。'
        : data
          ? '与NAS 的连接中断，以下为上次读数；实时汇总已暂停。'
          : '暂时无法读取NAS，请检查它的 Coda 空间连接。';
    $('failure').hidden = false;
    if (data) {
      data = staleSnapshot(data);
      render();
    }
  } finally {
    clearTimeout(timer);
    if (current === pending) {
      $('refresh').disabled = false;
      $('refresh').removeAttribute('aria-busy');
    }
  }
}
refresh();
setInterval(() => {
  if (!document.hidden) refresh();
}, 10000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refresh();
});
