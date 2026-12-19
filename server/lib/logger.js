const LEVELS = { error: 0, warn: 1, info: 2, debug: 3 }

export function createLogger(level = 'info') {
  const threshold = LEVELS[level] ?? LEVELS.info
  const emit = (name, method) => (...args) => {
    if (LEVELS[name] > threshold) return
    const line = args.map(arg => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' ')
    const stamp = new Date().toISOString()
    if (method === 'error') console.error(`[relay ${stamp}] ${line}`)
    else console.log(`[relay ${stamp}] ${line}`)
  }
  return {
    error: emit('error', 'error'),
    warn: emit('warn', 'warn'),
    info: emit('info', 'log'),
    debug: emit('debug', 'log'),
  }
}
