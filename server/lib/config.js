// Relay configuration loading: file, environment variables, and built-in defaults.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

function hasValue(value) {
  return value !== undefined && value !== null && String(value).trim() !== ''
}

function parsePort(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  const n = Number(value)
  if (!Number.isInteger(n) || n < 0 || n > 65535) {
    throw new Error(`invalid port ${JSON.stringify(value)}`)
  }
  return n
}

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--config' || arg === '-c') out.config = argv[++i]
    else if (arg.startsWith('--config=')) out.config = arg.slice('--config='.length)
  }
  return out
}

export function loadConfig({ argv = process.argv.slice(2), env = process.env } = {}) {
  const args = parseArgs(argv)
  const configPath = args.config ?? env.DSH_FORWARD_CONFIG
  const fileConfig = configPath
    ? JSON.parse(readFileSync(resolve(configPath), 'utf8'))
    : {}

  return {
    // Default to loopback; when PORT is injected (container platforms) listen on
    // 0.0.0.0 so the port is reachable. HOST always wins when set.
    host: env.HOST ?? fileConfig.host ?? (hasValue(env.PORT) ? '0.0.0.0' : '127.0.0.1'),
    // PORT wins when set; 8080 is the default.
    port: parsePort(env.PORT ?? fileConfig.port, 8080),
    tunnelPath: env.TUNNEL_PATH ?? fileConfig.tunnelPath ?? '/tunnel',
    publicUrl: env.PUBLIC_URL ?? fileConfig.publicUrl ?? '',
    secureCookies: fileConfig.secureCookies === true || /^(1|true|yes|on)$/i.test(String(env.SECURE_COOKIES ?? '')),
    heartbeatIntervalMs: Number(env.HEARTBEAT_INTERVAL_MS ?? fileConfig.heartbeatIntervalMs ?? 15000),
    heartbeatTimeoutMs: Number(env.HEARTBEAT_TIMEOUT_MS ?? fileConfig.heartbeatTimeoutMs ?? 45000),
    browserHeartbeatIntervalMs: Number(env.BROWSER_HEARTBEAT_INTERVAL_MS ?? fileConfig.browserHeartbeatIntervalMs ?? 25000),
    maxBodyWindowBytes: Number(fileConfig.maxBodyWindowBytes ?? 256 * 1024),
    tls: fileConfig.tls ?? null,
    logLevel: env.LOG_LEVEL ?? fileConfig.logLevel ?? 'info',
  }
}
