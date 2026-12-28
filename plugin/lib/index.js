// dsh-forward plugin: opens an outbound WebSocket tunnel to a relay and forwards
// relay HTTP/WS traffic to the local dsh web server on loopback.
//
// Cordis loads the module and calls apply(ctx, config). The plugin never opens
// a listening port; dsh itself stays on 127.0.0.1.
//
// Token discovery: dsh's launch token is private to the host-authentication-token
// plugin. That plugin contributes the authenticated entry URL to the synchronous
// `webserver/entry-url` event. We emit that event ourselves against the
// advertised app root and read the `?token=` entry back, so no log scraping or
// config-file access is needed. An explicit `token` / `tokenFile` config always
// wins over auto-discovery.

import { readFileSync } from 'node:fs'
import { hostname } from 'node:os'
import Schema from '@deepseek-ai/schemastery'
import { TunnelClient } from './tunnel-client.js'

export const name = 'dsh-forward'
export const inject = []

const DEFAULTS = {
  relayUrl: '',
  token: '',
  tokenFile: '',
  upstreamHost: '127.0.0.1',
  upstreamPort: 3080,
  upstreamUrl: '',
  tunnelPath: '/tunnel',
  rewriteHost: true,
  reconnectMinDelayMs: 3000,
  reconnectMaxDelayMs: 3000,
  heartbeatIntervalMs: 15000,
  heartbeatTimeoutMs: 45000,
  reregisterIntervalMs: 30000,
  debug: false,
}

// Schemastery schema for the plugin row's `config`. Every field is volatile so
// the dsh Settings/Plugins form can show and edit it without remounting the
// plugin; Loader commits the new values and emits `loader/volatile-update`.
//
// `dsh-forward-server` is the original, user-facing key and stays the primary
// way to set the relay. `relayUrl` is accepted as a fallback for standalone /
// older configurations. An empty relay leaves the plugin inactive with a warn.
export const Config = Schema.object({
  'dsh-forward-server': Schema.string()
    .default('')
    .volatile()
    .description('Relay domain or base URL, e.g. relay.example.com. A bare domain uses https://. Leave empty to disable the tunnel.'),
  relayUrl: Schema.string()
    .default('')
    .volatile()
    .description('Alias for dsh-forward-server, used only when dsh-forward-server is empty.'),
  token: Schema.string()
    .default('')
    .role('secret')
    .volatile()
    .description('Explicit dsh launch token. Auto-discovered from the local dsh web UI when empty.'),
  tokenFile: Schema.string()
    .default('')
    .volatile()
    .description('File containing the dsh token (or a JSON object with a token field).'),
  upstreamHost: Schema.string()
    .default(DEFAULTS.upstreamHost)
    .volatile()
    .description('Local dsh web host the tunnel forwards to.'),
  upstreamPort: Schema.number()
    .default(DEFAULTS.upstreamPort)
    .volatile()
    .description('Local dsh web port the tunnel forwards to.'),
  upstreamUrl: Schema.string()
    .default('')
    .volatile()
    .description('Full local dsh web URL; overrides upstreamHost/upstreamPort when set.'),
  tunnelPath: Schema.string()
    .default(DEFAULTS.tunnelPath)
    .volatile()
    .description('Relay WebSocket tunnel path.'),
  rewriteHost: Schema.boolean()
    .default(DEFAULTS.rewriteHost)
    .volatile()
    .description('Rewrite Host/Origin to the loopback upstream.'),
  reconnectMinDelayMs: Schema.number()
    .default(DEFAULTS.reconnectMinDelayMs)
    .volatile()
    .description('Minimum delay between tunnel reconnect attempts.'),
  reconnectMaxDelayMs: Schema.number()
    .default(DEFAULTS.reconnectMaxDelayMs)
    .volatile()
    .description('Maximum delay between tunnel reconnect attempts.'),
  heartbeatIntervalMs: Schema.number()
    .default(DEFAULTS.heartbeatIntervalMs)
    .volatile()
    .description('Tunnel heartbeat interval.'),
  heartbeatTimeoutMs: Schema.number()
    .default(DEFAULTS.heartbeatTimeoutMs)
    .volatile()
    .description('Tunnel heartbeat timeout before reconnecting.'),
  reregisterIntervalMs: Schema.number()
    .default(DEFAULTS.reregisterIntervalMs)
    .volatile()
    .description('How often the tunnel re-registers with the relay.'),
  debug: Schema.boolean()
    .default(DEFAULTS.debug)
    .volatile()
    .description('Log tunnel lifecycle messages to stderr.'),
})

function readConfigValue(config, key, fallback) {
  const raw = config?.[key]
  if (raw === undefined || raw === null) return fallback
  // Volatile config fields are stable references read with .get(); plain values
  // are still accepted so apply() also works when called directly in tests.
  if (typeof raw === 'object' && typeof raw.get === 'function') {
    const value = raw.get()
    return value === undefined || value === null ? fallback : value
  }
  return raw
}

function loadTokenFile(path) {
  if (!path || typeof path !== 'string') return undefined
  try {
    const raw = readFileSync(path, 'utf8').trim()
    if (raw.startsWith('{')) {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed.token === 'string') return parsed.token
    }
    return raw || undefined
  } catch {
    return undefined
  }
}

function resolveExplicitToken(config) {
  const explicit = readConfigValue(config, 'token', '')
  if (typeof explicit === 'string' && explicit.trim().length > 0) return explicit.trim()
  const tokenFile = readConfigValue(config, 'tokenFile', '')
  if (typeof tokenFile === 'string' && tokenFile.trim().length > 0) {
    const fromFile = loadTokenFile(tokenFile.trim())
    if (fromFile) return fromFile
  }
  const envToken = process.env.DSH_REMOTE_TOKEN
  if (typeof envToken === 'string' && envToken.trim().length > 0) return envToken.trim()
  return undefined
}

function extractTokenFromEntryUrl(url) {
  try {
    const parsed = new URL(url)
    const values = parsed.searchParams.getAll('token')
    if (values.length === 1 && values[0]) return values[0]
  } catch { /* ignore */ }
  return undefined
}

/**
 * Collect the authenticated entry URL contributed by dsh's token provider.
 * The event is synchronous and listeners mutate the entries array in place;
 * we emit it with our own array and inspect the result after all listeners ran.
 */
function discoverTokenFromWebApp(ctx) {
  try {
    const webServer = ctx.get?.('webServer')
    const webApp = ctx.get?.('webApp')
    if (!webServer || !webApp || typeof ctx.emit !== 'function') return undefined
    const baseUrl = webApp.getAdvertisedUrl()
    const entries = []
    discovering = true
    ctx.emit(webServer, 'webserver/entry-url', baseUrl, entries)
    discovering = false
    for (const entry of entries) {
      if (entry && typeof entry.url === 'string') {
        const token = extractTokenFromEntryUrl(entry.url)
        if (token) return token
      }
    }
  } catch { /* treat as not ready yet */ }
  discovering = false
  return undefined
}

let discovering = false

function resolveRelayUrl(config) {
  const serverUrl = readConfigValue(config, 'dsh-forward-server', '')
  if (typeof serverUrl === 'string' && serverUrl.trim().length > 0) return normalizeRelayUrl(serverUrl)
  const relayUrl = readConfigValue(config, 'relayUrl', '')
  if (typeof relayUrl === 'string' && relayUrl.trim().length > 0) return normalizeRelayUrl(relayUrl)
  return ''
}

/**
 * Accept either a full http(s) relay URL or a bare domain, normalizing the
 * latter to https:// and dropping a trailing slash/query/hash.
 */
export function normalizeRelayUrl(value) {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (!raw) return ''
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`
  try {
    const url = new URL(withScheme)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return raw
    url.pathname = url.pathname.replace(/\/+$/, '')
    url.search = ''
    url.hash = ''
    return url.href
  } catch {
    return raw
  }
}

export function apply(ctx, config = {}) {
  const resolved = {}
  for (const [key, fallback] of Object.entries(DEFAULTS)) {
    resolved[key] = readConfigValue(config, key, fallback)
  }
  resolved.relayUrl = resolveRelayUrl(config)

  if (!resolved.relayUrl) {
    ctx.logger?.warn?.('dsh-forward: dsh-forward-server is not configured; plugin inactive')
    return
  }

  let client
  let started = false
  let startupTimer
  let retryTimer
  let token = resolveExplicitToken(config)

  const log = (message) => {
    // Never log the token itself; the tunnel client masks it.
    if (resolved.debug) console.error(`dsh-forward: ${message}`)
    else ctx.logger?.debug?.(`dsh-forward: ${message}`)
  }

  const startClient = () => {
    if (started) return
    if (!token) return
    started = true
    log(`starting tunnel to ${resolved.relayUrl}`)
    clearTimeout(startupTimer)
    clearInterval(retryTimer)
    try {
      const meta = {
        hostname: hostname(),
        get upstreamUrl() {
          return resolved.upstreamUrl || `http://${resolved.upstreamHost}:${resolved.upstreamPort}`
        },
      }
      client = new TunnelClient({
        meta,
        relayUrl: resolved.relayUrl,
        token,
        tunnelPath: resolved.tunnelPath,
        upstreamHost: resolved.upstreamHost,
        upstreamPort: Number(resolved.upstreamPort),
        upstreamUrl: resolved.upstreamUrl,
        rewriteHost: resolved.rewriteHost,
        reconnectMinDelayMs: Number(resolved.reconnectMinDelayMs),
        reconnectMaxDelayMs: Number(resolved.reconnectMaxDelayMs),
        heartbeatIntervalMs: Number(resolved.heartbeatIntervalMs),
        heartbeatTimeoutMs: Number(resolved.heartbeatTimeoutMs),
        reregisterIntervalMs: Number(resolved.reregisterIntervalMs),
      }, { logger: log })
      client.start()
    } catch (error) {
      started = false
      log(`failed to start tunnel: ${error?.message ?? error}`)
    }
  }

  const stopClient = () => {
    clearTimeout(startupTimer)
    clearInterval(retryTimer)
    if (client) {
      try { client.stop() } catch { /* ignore */ }
      client = undefined
    }
    started = false
  }

  const discoverUpstreamUrl = () => {
    try {
      const webApp = ctx.get?.('webApp')
      const advertised = webApp?.getAdvertisedUrl?.()
      if (typeof advertised === 'string' && /^https?:\/\//.test(advertised)) return advertised
    } catch { /* ignore */ }
    return undefined
  }

  const tryDiscover = () => {
    if (started) return
    if (!token) token = discoverTokenFromWebApp(ctx)
    if (!resolved.upstreamUrl) {
      const discovered = discoverUpstreamUrl()
      if (discovered) resolved.upstreamUrl = discovered
    }
    if (token) {
      log('captured dsh launch token from web entry URL')
      startClient()
    }
  }

  // Wait for the web services to exist, then attempt discovery immediately and
  // poll briefly while the web app finishes announcing itself.
  const armDiscovery = () => {
    tryDiscover()
    if (started) return
    let attempts = 0
    retryTimer = setInterval(() => {
      attempts += 1
      tryDiscover()
      if (started || attempts >= 60) clearInterval(retryTimer)
    }, 500)
    retryTimer.unref?.()
  }

  const attach = () => {
    if (ctx.on) ctx.on('webserver/entry-url', () => {
      if (discovering) return
      tryDiscover()
    })
    armDiscovery()
  }

  startClient()
  if (!started) {
    if (typeof ctx.inject === 'function') {
      ctx.inject(['webServer', 'webApp'], () => { attach() })
    } else {
      attach()
    }
    // If dsh's web services never appear (e.g. a non-web profile), the plugin
    // simply stays idle; no port and no connections are opened.
    startupTimer = setTimeout(() => { if (!started) tryDiscover() }, 5000)
    startupTimer.unref?.()
  }

  // Settings edits commit volatile values into the running references and emit
  // this event. Reconnect only when the relay URL or explicit token changed;
  // an auto-discovered token is kept unless a new explicit one appears.
  const onVolatileUpdate = () => {
    const nextRelay = resolveRelayUrl(config)
    const nextToken = resolveExplicitToken(config)
    if (nextRelay === resolved.relayUrl && (nextToken === undefined || nextToken === token)) {
      // Copy the remaining live fields so later connections use them.
      for (const key of Object.keys(DEFAULTS)) {
        if (key === 'relayUrl' || key === 'token') continue
        resolved[key] = readConfigValue(config, key, resolved[key])
      }
      resolved.relayUrl = nextRelay
      return
    }
    log('configuration changed; reconnecting tunnel')
    stopClient()
    for (const key of Object.keys(DEFAULTS)) {
      if (key === 'relayUrl' || key === 'token') continue
      resolved[key] = readConfigValue(config, key, resolved[key])
    }
    resolved.relayUrl = nextRelay
    if (nextToken !== undefined) token = nextToken
    if (!resolved.relayUrl) {
      ctx.logger?.warn?.('dsh-forward: dsh-forward-server is not configured; plugin inactive')
      return
    }
    startClient()
    if (!started) armDiscovery()
  }
  ctx.on?.('loader/volatile-update', onVolatileUpdate)

  if (ctx.effect) {
    ctx.effect(() => () => {
      stopClient()
    }, 'dsh-forward: tunnel')
  }
}

export { TunnelClient, discoverTokenFromWebApp }
// Deliberately no default export: Cordis unwrapExports() prefers `exports.default`,
// so a default export would prevent apply() from being called.
