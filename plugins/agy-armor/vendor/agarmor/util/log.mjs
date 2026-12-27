// 日志：本地时间戳；所有级别一律输出到 stderr，绝不污染 ACP 的 stdout 通道。
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 99 }
const cur = () => LEVELS[String(process.env.AGARMOR_LOG || 'warn').toLowerCase()] ?? LEVELS.warn

function stamp() {
  const d = new Date()
  const p = (n, w = 2) => String(n).padStart(w, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

export const localStamp = stamp

const emit = (level, args) => {
  if (LEVELS[level] < cur()) return
  process.stderr.write(`${stamp()} ${level.toUpperCase().padEnd(5)} ${args.join(' ')}\n`)
}

export const log = {
  debug: (...a) => emit('debug', a),
  info: (...a) => emit('info', a),
  warn: (...a) => emit('warn', a),
  error: (...a) => emit('error', a),
  ok: (...a) => emit('info', ['OK   ', ...a]),
  raw: (...a) => process.stderr.write(`${a.join(' ')}\n`),
}
