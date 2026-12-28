// The relay server: token-routed HTTP/WebSocket reverse proxy over outbound tunnels.
import http from 'node:http'
import https from 'node:https'
import { readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocket, WebSocketServer } from 'ws'
import { digestToken, maskDigest, maskToken } from './token.js'
import { createLogger } from './logger.js'
import { resolveVersionInfo } from './version.js'
import {
  encodeBinaryFrame,
  decodeBinaryFrame,
  FRAME_HTTP_REQ_BODY,
  FRAME_HTTP_RES_BODY,
  FRAME_WS_TEXT,
  FRAME_WS_BINARY,
} from './protocol.js'

const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
])

const AUTH_COOKIE_PREFIX = 'dsh-auth-'
const RELAY_COOKIE_NAME = 'dsh-fwd'
const B64URL = /^[A-Za-z0-9_-]+$/

/** Encode/decode base64url exactly like dsh's browser-auth.ts. */
function encodeBase64Url(value) {
  return Buffer.from(value).toString('base64')
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/u, '')
}

function isAuthCookieName(name) {
  return name.startsWith(AUTH_COOKIE_PREFIX) && /^[A-Za-z0-9_-]{43}$/.test(name.slice(AUTH_COOKIE_PREFIX.length))
}

function cookiePairs(headerValue) {
  const pairs = []
  if (typeof headerValue !== 'string') return pairs
  for (const segment of headerValue.split(';')) {
    const at = segment.indexOf('=')
    if (at !== -1) pairs.push([segment.slice(0, at).trim(), segment.slice(at + 1).trim()])
  }
  return pairs
}

function parseRequestUrl(rawUrl) {
  try {
    return new URL(rawUrl ?? '/', 'http://relay.invalid')
  } catch {
    return undefined
  }
}

function filterRequestHeaders(headers) {
  const out = {}
  for (const [name, value] of Object.entries(headers ?? {})) {
    const key = name.toLowerCase()
    if (HOP_BY_HOP.has(key) || key.startsWith('proxy-')) continue
    if (value === undefined) continue
    out[key] = value
  }
  return out
}

function filterResponseHeaders(headers) {
  const out = {}
  for (const [name, value] of Object.entries(headers ?? {})) {
    const key = name.toLowerCase()
    if (HOP_BY_HOP.has(key) || key.startsWith('proxy-')) continue
    if (value === undefined) continue
    out[key] = value
  }
  return out
}

function rewriteSetCookie(headers, secure, cookiePath) {
  const raw = headers['set-cookie']
  if (raw === undefined) return headers
  const rewrite = (cookie) => {
    if (typeof cookie !== 'string') return cookie
    let out = cookie
    if (typeof cookiePath === 'string' && cookiePath.length > 0) {
      out = /;\s*path=/i.test(out)
        ? out.replace(/;\s*path=[^;]*/i, `; Path=${cookiePath}`)
        : `${out}; Path=${cookiePath}`
    }
    if (secure && !/;\s*secure\b/i.test(out)) out = `${out}; Secure`
    return out
  }
  headers['set-cookie'] = Array.isArray(raw) ? raw.map(rewrite) : rewrite(raw)
  return headers
}

function plain(res, status, body, extra = {}) {
  if (res.headersSent || res.destroyed) return
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    ...extra,
  })
  res.end(body)
}

function writeRawHttp(socket, status, reason, headers = {}) {
  if (socket.destroyed) return
  const lines = [`HTTP/1.1 ${status} ${reason}`]
  for (const [name, value] of Object.entries(headers)) lines.push(`${name}: ${value}`)
  lines.push('Connection: close')
  lines.push('Content-Length: 0')
  lines.push('', '')
  try {
    socket.end(lines.join('\r\n'))
  } catch {
    socket.destroy()
  }
}

class Tunnel {
  constructor(relay, ws) {
    this.relay = relay
    this.ws = ws
    this.registered = false
    this.hash = null
    this.nextStreamId = 1
    this.httpStreams = new Map()
    this.wsStreams = new Map()
    this.pendingWs = new Map()
    this.internalStreams = new Map()
    this.lastSeen = Date.now()
    this.heartbeatTimer = undefined
    this.registerTimer = undefined
    this.closed = false
    this.queuedBytes = 0
    this.socketPaused = false

    this.registerTimer = setTimeout(() => {
      if (!this.registered) this.ws.close(4008, 'register timeout')
    }, 10000)
    this.registerTimer.unref?.()
  }

  allocId() {
    const id = this.nextStreamId
    this.nextStreamId = this.nextStreamId >= 0xffffffff ? 1 : this.nextStreamId + 1
    return id
  }

  sendJson(message) {
    if (this.ws.readyState !== WebSocket.OPEN) return false
    this.ws.send(JSON.stringify(message))
    return true
  }

  sendBinary(frame) {
    if (this.ws.readyState !== WebSocket.OPEN) return false
    this.ws.send(frame, { binary: true })
    return true
  }

  async waitDrain() {
    const high = this.relay.config.maxBodyWindowBytes
    while (!this.closed && this.ws.readyState === WebSocket.OPEN && this.ws.bufferedAmount > high) {
      await delay(2)
    }
  }

  noteQueued(bytes) {
    this.queuedBytes += bytes
    const high = this.relay.config.maxBodyWindowBytes * 8
    if (!this.socketPaused && this.queuedBytes > high && this.ws._socket) {
      this.socketPaused = true
      try { this.ws._socket.pause() } catch { /* ignore */ }
    }
  }

  releaseQueued(bytes) {
    this.queuedBytes = Math.max(0, this.queuedBytes - bytes)
    const low = this.relay.config.maxBodyWindowBytes * 2
    if (this.socketPaused && this.queuedBytes < low && this.ws._socket) {
      this.socketPaused = false
      try { this.ws._socket.resume() } catch { /* ignore */ }
    }
  }

  startHeartbeat() {
    const interval = this.relay.config.heartbeatIntervalMs
    const timeout = this.relay.config.heartbeatTimeoutMs
    this.heartbeatTimer = setInterval(() => {
      if (this.closed) return
      if (Date.now() - this.lastSeen > timeout) {
        this.relay.log.warn(`tunnel heartbeat timeout ${maskDigest(this.hash)}`)
        try { this.ws.terminate() } catch { /* ignore */ }
        return
      }
      this.sendJson({ type: 'ping', ts: Date.now() })
    }, interval)
    this.heartbeatTimer.unref?.()
  }

  onMessage(data, isBinary) {
    this.lastSeen = Date.now()
    if (isBinary) {
      if (!this.registered) return
      const frame = decodeBinaryFrame(Buffer.isBuffer(data) ? data : Buffer.from(data))
      if (frame) this.handleBinaryFrame(frame)
      return
    }
    let message
    try {
      message = JSON.parse(Buffer.isBuffer(data) ? data.toString('utf8') : String(data))
    } catch {
      return
    }
    if (!message || typeof message !== 'object') return
    if (!this.registered) {
      this.handleRegister(message)
      return
    }
    this.handleControl(message)
  }

  handleRegister(message) {
    if (message.type !== 'register' || typeof message.token !== 'string' || message.token.length === 0) {
      this.sendJson({ type: 'register.error', code: 'invalid', message: 'invalid registration' })
      this.ws.close(4003, 'invalid registration')
      return
    }
    const hash = digestToken(message.token)
    const existing = this.relay.tunnels.get(hash)
    if (existing && existing !== this) {
      // A reconnecting instance replaces its stale tunnel; the old one is closed.
      this.relay.tunnels.delete(hash)
      existing.closeReplaced()
    }
    clearTimeout(this.registerTimer)
    this.registerTimer = undefined
    const previousHash = this.hash
    if (previousHash && previousHash !== hash && this.relay.tunnels.get(previousHash) === this) {
      this.relay.tunnels.delete(previousHash)
    }
    this.registerCount = (this.registerCount ?? 0) + 1
    this.registered = true
    this.hash = hash
    this.token = message.token
    this.relay.tunnels.set(hash, this)
    if (!this.heartbeatTimer) this.startHeartbeat()
    this.sendJson({ type: 'registered', protocol: 1 })
    const meta = message.meta && typeof message.meta === 'object' ? message.meta : {}
    this.meta = meta
    const where = this.ws._socket?.remoteAddress ?? '?'
    const dshInfo = [meta.upstreamUrl, meta.hostname].filter(Boolean).join(' ')
    // Re-registration on a live tunnel is a refresh, not a new connection.
    if (previousHash !== hash) {
      this.relay.log.info(
        `tunnel registered dsh=${dshInfo || '?'} token=${maskToken(message.token)} sha256=${maskDigest(hash)} from=${where}`,
      )
    } else {
      this.relay.log.debug(`tunnel refreshed ${maskDigest(hash)} (#${this.registerCount})`)
    }
  }

  handleControl(message) {
    switch (message.type) {
      case 'register':
        // Plugins periodically refresh their registration over the live tunnel.
        this.handleRegister(message)
        break
      case 'ping':
        this.sendJson({ type: 'pong', ts: message.ts })
        break
      case 'pong':
        break
      case 'http.response':
        this.relay.onHttpResponse(this, message)
        break
      case 'http.response.end':
        this.relay.onHttpResponseEnd(this, message)
        break
      case 'http.response.error':
        this.relay.onHttpResponseError(this, message)
        break
      case 'ws.open.ok':
        this.relay.onWsOpenOk(this, message)
        break
      case 'ws.open.error':
        this.relay.onWsOpenError(this, message)
        break
      case 'ws.close':
        this.relay.onWsClose(this, message)
        break
      default:
        break
    }
  }

  handleBinaryFrame(frame) {
    switch (frame.type) {
      case FRAME_HTTP_RES_BODY:
        this.relay.onHttpBody(this, frame.id, frame.payload)
        break
      case FRAME_WS_TEXT:
      case FRAME_WS_BINARY:
        this.relay.onWsMessage(this, frame.id, frame.type, frame.payload)
        break
      default:
        break
    }
  }

  closeReplaced() {
    this.sendJson({ type: 'replaced' })
    this.shutdown(4001, 'replaced by a newer connection')
  }

  closeAllStreams(errorMessage) {
    for (const stream of this.httpStreams.values()) {
      stream.cancelled = true
      if (!stream.res.headersSent) {
        plain(stream.res, 502, 'tunnel disconnected\n')
      } else if (!stream.res.destroyed) {
        stream.res.destroy()
      }
    }
    this.httpStreams.clear()
    for (const pending of this.pendingWs.values()) {
      clearTimeout(pending.timer)
      writeRawHttp(pending.socket, 502, 'Bad Gateway')
    }
    this.pendingWs.clear()
    for (const stream of this.wsStreams.values()) {
      try { stream.browserWs.close(1011, 'tunnel disconnected') } catch { /* ignore */ }
    }
    this.wsStreams.clear()
    for (const internal of this.internalStreams.values()) {
      internal.cancelled = true
      internal.reject(new Error(errorMessage))
    }
    this.internalStreams.clear()
  }

  shutdown(code, reason) {
    if (this.closed) return
    this.closed = true
    clearTimeout(this.registerTimer)
    clearInterval(this.heartbeatTimer)
    this.closeAllStreams('tunnel closed')
    try { this.ws.close(code, reason) } catch { /* ignore */ }
    try { this.ws.terminate?.() } catch { /* ignore */ }
  }

  onClose() {
    if (this.closed) return
    this.closed = true
    clearTimeout(this.registerTimer)
    clearInterval(this.heartbeatTimer)
    if (this.hash && this.relay.tunnels.get(this.hash) === this) {
      this.relay.tunnels.delete(this.hash)
      this.relay.recentOffline.set(this.hash, Date.now() + 120000)
    }
    // Cookie bindings stay bound to the token hash, not the socket: a dsh
    // instance that reconnects with the same token keeps its browser logins.
    this.closeAllStreams('tunnel closed')
    if (this.hash) this.relay.log.info(`tunnel closed ${maskDigest(this.hash)}`)
  }

  /** Internal request used for the token exchange; resolves with status/headers/body. */
  requestInternal({ method, path, headers, timeoutMs = 15000, maxBodyBytes = 1024 * 1024 }) {
    return new Promise((resolve, reject) => {
      if (this.closed || !this.registered) {
        reject(new Error('tunnel unavailable'))
        return
      }
      const id = this.allocId()
      const state = {
        id, cancelled: false, resolve, reject, status: undefined, statusMessage: undefined,
        headers: undefined, body: [], bodyBytes: 0, maxBodyBytes, timer: undefined, finished: false,
      }
      state.timer = setTimeout(() => {
        if (state.finished) return
        state.finished = true
        this.internalStreams.delete(id)
        reject(new Error('tunnel request timeout'))
      }, timeoutMs)
      state.timer.unref?.()
      this.internalStreams.set(id, state)
      if (!this.sendJson({ type: 'http.request', id, method, path, headers })) {
        clearTimeout(state.timer)
        this.internalStreams.delete(id)
        reject(new Error('tunnel unavailable'))
        return
      }
      this.sendJson({ type: 'http.request.end', id })
    })
  }
}

export class Relay {
  constructor(config) {
    this.config = config
    this.log = config.logger ?? createLogger(config.logLevel)
    // Stateless: the token->tunnel map and cookie bindings live in process
    // memory only. A relay restart is recovered by the plugins re-registering.
    this.tunnels = new Map()
    // `${cookieName}=${cookieValue}` -> tunnel token hash, established at login exchange.
    this.cookieBindings = new Map()
    // Recently-seen tunnel digests that went offline (temporary reconnect window).
    this.recentOffline = new Map()
    this.tunnelWss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 64 * 1024 * 1024 })
    this.browserWss = new WebSocketServer({ noServer: true, perMessageDeflate: false })
    this.sockets = new Set()
    this.closing = false
    this.startedAt = Date.now()
    this.versionInfo = { ...resolveVersionInfo(config.env), ...(config.versionInfo ?? {}) }

    const handler = (req, res) => this.handleHttp(req, res)
    if (config.tls) {
      this.server = https.createServer({
        cert: readFileSync(config.tls.certFile),
        key: readFileSync(config.tls.keyFile),
      }, handler)
    } else {
      this.server = http.createServer(handler)
    }
    this.server.on('connection', (socket) => {
      this.sockets.add(socket)
      socket.on('close', () => this.sockets.delete(socket))
    })
    this.server.on('upgrade', (req, socket, head) => this.handleUpgrade(req, socket, head))
    this.server.on('clientError', (err, socket) => {
      if (socket.writable && !socket.destroyed) {
        try { socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n') } catch { /* ignore */ }
      } else {
        socket.destroy()
      }
    })
    this.server.on('error', (error) => {
      this.log.error(`server error ${error?.code ?? ''}`)
    })
  }

  async listen() {
    await new Promise((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(this.config.port, this.config.host, () => {
        this.server.removeListener('error', reject)
        resolve()
      })
    })
    this.port = this.server.address().port
    this.log.info(`listening on ${this.config.host}:${this.port}`)
    return { host: this.config.host, port: this.port }
  }

  async close() {
    if (this.closing) return
    this.closing = true
    for (const ws of this.tunnelWss.clients) {
      try { ws.terminate() } catch { /* ignore */ }
    }
    for (const ws of this.browserWss.clients) {
      try { ws.terminate() } catch { /* ignore */ }
    }
    for (const tunnel of this.tunnels.values()) tunnel.closeAllStreams('relay closing')
    this.tunnels.clear()
    this.cookieBindings.clear()
    for (const socket of this.sockets) {
      try { socket.destroy() } catch { /* ignore */ }
    }
    this.sockets.clear()
    try { this.server.closeAllConnections?.() } catch { /* ignore */ }
    await new Promise((resolve) => this.server.close(() => resolve()))
    await Promise.allSettled([
      new Promise((resolve) => this.tunnelWss.close(() => resolve())),
      new Promise((resolve) => this.browserWss.close(() => resolve())),
    ])
  }

  isSecureRequest(req) {
    if (this.config.tls) return true
    if (this.config.secureCookies) return true
    if (typeof this.config.publicUrl === 'string' && this.config.publicUrl.startsWith('https://')) return true
    const forwarded = req.headers['x-forwarded-proto']
    if (typeof forwarded === 'string' && forwarded.split(',')[0].trim() === 'https') return true
    return false
  }

  /**
   * Resolve which tunnel an HTTP request belongs to.
   * 1) An explicit `?token=<dsh_token>` on the root path is the login entry:
   *    route by that token; if the tunnel is offline reject without echoing it.
   * 2) Otherwise route by the dsh session cookie the relay bound to a tunnel
   *    at login time. Cookies stay bound to one token/tunnel even when a
   *    browser has several dsh instances open on the same relay hostname.
   * 3) No cookie: dsh's own unauthenticated answer (401 login page / 404).
   */
  /** Monotonic position of a cookie binding; re-binding moves it to the end. */
  bindingOrder(key) {
    let index = 0
    for (const existing of this.cookieBindings.keys()) {
      if (existing === key) return index
      index += 1
    }
    return -1
  }

  resolveHttpTunnel(req, url) {
    // Root remains dsh's own token exchange; /legacy and /legacy/ accept the
    // same ?token= entry for the legacy UI's embedded login page (which then
    // performs the root token exchange itself and sets the dsh cookie).
    const loginEntryPath = url.pathname === '/' || url.pathname === '/legacy' || url.pathname === '/legacy/'
    if (loginEntryPath) {
      const tokens = url.searchParams.getAll('token')
      if (tokens.length > 0) {
        if (req.method !== 'GET' && req.method !== 'HEAD') return { kind: 'unauthorized' }
        if (tokens.length !== 1 || !tokens[0]) return { kind: 'bad-token' }
        const token = tokens[0]
        const tunnel = this.lookupTunnel(digestToken(token))
        // Unknown and offline tokens answer the same way; the relay is stateless
        // and keeps no list of previously seen digests.
        if (!tunnel) {
          const until = this.recentOffline.get(digestToken(token))
          return until && until > Date.now() ? { kind: 'offline' } : { kind: 'offline-token' }
        }
        return { kind: 'token', token, tunnel }
      }
    }
    // One browser can hold several dsh session cookies (different dsh
    // authorities/ports). All of them are sent on every request, so pick the
    // most recently established binding: reopening a token URL switches the
    // browser to that instance. Use separate browser profiles / cookie jars to
    // keep two instances active in parallel.
    // Relay-issued binding cookie: carries only the sha256 digest of the dsh
    // token, so the binding survives a relay restart (stateless). If the
    // tunnel is not connected yet, treat it as transiently offline rather than
    // asking the browser to log in again.
    let relayDigest
    for (const [name, value] of cookiePairs(req.headers?.cookie)) {
      if (name === RELAY_COOKIE_NAME && /^[0-9a-f]{64}$/.test(value)) relayDigest = value
    }
    if (relayDigest) {
      const tunnel = this.tunnels.get(relayDigest)
      if (tunnel && !tunnel.closed && tunnel.registered && tunnel.ws.readyState === WebSocket.OPEN) {
        return { kind: 'cookie', token: tunnel.token, tunnel }
      }
      // Right after a relay restart the plugin needs a few seconds to dial in;
      // after that an unknown digest means dsh got a new token (stale login).
      const grace = Date.now() - this.startedAt < 15000
        || ((this.recentOffline.get(relayDigest) ?? 0) > Date.now())
      return { kind: grace ? 'offline' : 'stale' }
    }
    let sawBoundOffline = false
    let sawStaleBinding = false
    let best
    for (const [name, value] of cookiePairs(req.headers?.cookie)) {
      if (!isAuthCookieName(name) || value.length === 0) continue
      const key = `${name}=${value}`
      const bound = this.cookieBindings.get(key)
      if (!bound) continue
      const tunnel = this.tunnels.get(bound)
      if (tunnel && !tunnel.closed && tunnel.registered && tunnel.ws.readyState === WebSocket.OPEN) {
        // Later logins are re-inserted at the end of cookieBindings.
        if (best === undefined || this.bindingOrder(key) >= this.bindingOrder(best.key)) {
          best = { key, token: tunnel.token, tunnel }
        }
      } else if (tunnel || ((this.recentOffline.get(bound) ?? 0) > Date.now())) {
        // Tunnel is reconnecting (or just dropped): transient, a refresh works.
        sawBoundOffline = true
      } else {
        // Binding refers to a tunnel that no longer exists (e.g. dsh restarted
        // with a new token): the session is stale and must log in again.
        sawStaleBinding = true
      }
    }
    if (best) return { kind: 'cookie', token: best.token, tunnel: best.tunnel }
    if (sawBoundOffline) return { kind: 'offline' }
    if (sawStaleBinding) return { kind: 'stale' }
    // Chrome fetches the web app manifest without credentials even for a
    // same-origin page (dsh itself serves it anonymously). Serve those few
    // credential-less static files from any live tunnel; they are identical
    // across instances (app name/icons from the shared frontend dist).
    if (this.isAnonymousStaticPath(url.pathname)) {
      for (const tunnel of this.tunnels.values()) {
        if (tunnel && !tunnel.closed && tunnel.registered && tunnel.ws.readyState === WebSocket.OPEN) {
          return { kind: 'cookie', token: tunnel.token, tunnel, anonymous: true }
        }
      }
      return { kind: 'offline' }
    }
    return { kind: 'nocookie' }
  }

  /** Paths dsh serves without authentication and whose content is instance-independent. */
  isAnonymousStaticPath(pathname) {
    return pathname === '/manifest.webmanifest'
      || pathname === '/favicon.ico'
      || pathname === '/favicon.svg'
      || pathname === '/icon-192.png'
      || pathname === '/icon-512.png'
  }

  handleHttp(req, res) {
    if (this.closing) {
      plain(res, 503, 'relay shutting down\n')
      return
    }
    const url = parseRequestUrl(req.url)
    if (!url) {
      plain(res, 400, 'bad request\n')
      return
    }
    if ((url.pathname === '/healthz' || url.pathname === '/version')
      && (req.method === 'GET' || req.method === 'HEAD')) {
      // Version/health probe: safe to call unauthenticated, never exposes tokens
      // or tunnel identifiers (only a count).
      let liveTunnels = 0
      for (const tunnel of this.tunnels.values()) {
        if (tunnel && !tunnel.closed && tunnel.registered && tunnel.ws.readyState === WebSocket.OPEN) liveTunnels += 1
      }
      const body = JSON.stringify({
        status: 'ok',
        ok: true,
        version: this.versionInfo.version,
        commit: this.versionInfo.commit,
        uptimeSeconds: Math.round((Date.now() - this.startedAt) / 1000),
        tunnels: liveTunnels,
      })
      const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
      res.writeHead(200, headers)
      res.end(req.method === 'HEAD' ? undefined : body)
      return
    }
    const resolved = this.resolveHttpTunnel(req, url)
    if (resolved.kind === 'token') {
      this.proxyHttp(resolved.tunnel, resolved.token, `/${url.pathname.slice(1)}${url.search}`, req, res, { loginEntry: true })
      return
    }
    if (resolved.kind === 'cookie') {
      this.proxyHttp(resolved.tunnel, resolved.token, `${url.pathname}${url.search}`, req, res)
      return
    }
    if (resolved.kind === 'offline') {
      // The dsh plugin is temporarily disconnected (reconnecting); retry shortly.
      res.writeHead(503, {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
        'retry-after': '3',
      })
      res.end('dsh instance is offline (reconnecting); refresh in a moment.\n')
      return
    }
    if (resolved.kind === 'offline-token' || resolved.kind === 'stale' || resolved.kind === 'unknown-token') {
      // dsh itself answers unknown/expired credentials with 401; keep details out.
      res.writeHead(401, {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
        'www-authenticate': 'Bearer',
      })
      res.end('dsh web authentication required; reopen the URL with a valid token.\n')
      return
    }
    if (resolved.kind === 'nocookie') {
      res.writeHead(401, {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
      })
      res.end('dsh web authentication required; open the URL printed by the relay or the token link.\n')
      return
    }
    if (resolved.kind === 'bad-token') {
      res.writeHead(401, {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
      })
      res.end('invalid token\n')
      return
    }
    plain(res, 401, 'dsh web authentication required\n')
  }

  lookupTunnel(hash) {
    const tunnel = this.tunnels.get(hash)
    if (!tunnel || tunnel.closed || !tunnel.registered || tunnel.ws.readyState !== WebSocket.OPEN) return undefined
    return tunnel
  }

  handleUpgrade(req, socket, head) {
    if (this.closing) {
      writeRawHttp(socket, 503, 'Service Unavailable')
      return
    }
    const url = parseRequestUrl(req.url)
    if (!url) {
      writeRawHttp(socket, 400, 'Bad Request')
      return
    }
    if (url.pathname === this.config.tunnelPath || url.pathname === '/tunnel') {
      this.tunnelWss.handleUpgrade(req, socket, head, (ws) => this.handleTunnelConnection(ws))
      return
    }
    const resolved = this.resolveHttpTunnel(req, url)
    if (resolved.kind !== 'cookie') {
      writeRawHttp(socket, resolved.kind === 'offline' ? 503 : 401,
        resolved.kind === 'offline' ? 'Service Unavailable' : 'Unauthorized')
      return
    }
    const tunnel = resolved.tunnel
    const id = tunnel.allocId()
    const headers = filterRequestHeaders(req.headers)
    // WebSocket handshake headers are relay-generated; never forward them.
    for (const key of ['sec-websocket-key', 'sec-websocket-version', 'sec-websocket-extensions', 'sec-websocket-protocol', 'upgrade', 'connection']) {
      delete headers[key]
    }
    const requestedProtocols = String(req.headers['sec-websocket-protocol'] ?? '')
      .split(',').map(item => item.trim()).filter(Boolean)
    const pending = { id, req, socket, head, tunnel, timer: undefined, requestedProtocols }
    pending.timer = setTimeout(() => {
      if (!tunnel.pendingWs.has(id)) return
      tunnel.pendingWs.delete(id)
      writeRawHttp(socket, 504, 'Gateway Timeout')
    }, 15000)
    pending.timer.unref?.()
    tunnel.pendingWs.set(id, pending)
    const sent = tunnel.sendJson({
      type: 'ws.open',
      id,
      path: `${url.pathname}${url.search}`,
      headers,
      protocols: requestedProtocols,
    })
    if (!sent) {
      clearTimeout(pending.timer)
      tunnel.pendingWs.delete(id)
      writeRawHttp(socket, 502, 'Bad Gateway')
    }
  }

  handleTunnelConnection(ws) {
    ws.isAlive = true
    const tunnel = new Tunnel(this, ws)
    ws.on('message', (data, isBinary) => tunnel.onMessage(data, isBinary))
    ws.on('close', () => tunnel.onClose())
    ws.on('error', (error) => {
      this.log.debug(`tunnel socket error ${error?.code ?? ''}`)
    })
  }

  // -------------------------------------------------------------------------
  // HTTP proxying
  // -------------------------------------------------------------------------

  proxyHttp(tunnel, token, upstreamPath, req, res, options = {}) {
    const id = tunnel.allocId()
    const headers = filterRequestHeaders(req.headers)
    const stream = {
      kind: 'http',
      id,
      req,
      res,
      tunnel,
      token,
      upstreamPath,
      headersSent: false,
      ended: false,
      paused: false,
      flushing: false,
      queue: [],
      queuedBytes: 0,
      cancelled: false,
      finished: false,
      loginEntry: options.loginEntry === true,
      drainHandler: undefined,
    }
    tunnel.httpStreams.set(id, stream)
    const onClose = () => {
      if (stream.finished) return
      stream.cancelled = true
      if (!stream.res.writableEnded) {
        tunnel.sendJson({ type: 'http.request.cancel', id })
      }
      this.dropHttpStream(tunnel, stream)
    }
    res.on('close', onClose)

    const safeUrl = String(req.url).replace(/([?&]token=)[^&]*/gi, '$1<redacted>')
    this.log.info(`http ${req.method} ${safeUrl} -> ${maskDigest(tunnel.hash)}`)
    if (!tunnel.sendJson({ type: 'http.request', id, method: req.method, path: upstreamPath, headers })) {
      this.finishHttpStream(tunnel, stream)
      plain(res, 502, 'tunnel unavailable\n')
      return
    }
    void this.forwardRequestBody(tunnel, stream)
  }

  async forwardRequestBody(tunnel, stream) {
    const { req, id } = stream
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD'
    if (!hasBody) {
      // Still drain any unexpected body bytes before ending the tunnel request.
    }
    try {
      for await (const chunk of req) {
        if (stream.cancelled || stream.finished) return
        await tunnel.waitDrain()
        if (stream.cancelled || stream.finished) return
        if (!tunnel.sendBinary(encodeBinaryFrame(FRAME_HTTP_REQ_BODY, id, chunk))) {
          throw new Error('tunnel unavailable')
        }
      }
      if (!stream.cancelled && !stream.finished) {
        tunnel.sendJson({ type: 'http.request.end', id })
      }
    } catch {
      if (!stream.cancelled && !stream.finished) {
        tunnel.sendJson({ type: 'http.request.cancel', id })
        this.finishHttpStream(tunnel, stream)
        plain(stream.res, 502, 'request forwarding failed\n')
      }
    }
  }

  dropHttpStream(tunnel, stream) {
    if (stream.finished) return
    stream.finished = true
    tunnel.httpStreams.delete(stream.id)
    tunnel.releaseQueued(stream.queuedBytes)
    stream.queuedBytes = 0
    stream.queue.length = 0
  }

  finishHttpStream(tunnel, stream) {
    if (stream.finished) return
    const res = stream.res
    if (!res.writableEnded && !res.destroyed) {
      // If the stream is paused with queued data, the queue flush ends it later.
      if (!stream.paused && stream.queue.length === 0) res.end()
      else stream.ended = true
    }
    if (stream.paused && res.listenerCount('drain') > 0) {
      // The drain handler owns cleanup; keep the stream record until queue drains.
      stream.ended = true
      return
    }
    this.dropHttpStream(tunnel, stream)
  }

  writeResponseHead(stream, message) {
    if (stream.headersSent || stream.res.destroyed) return
    const status = Number(message.status) || 502
    const headers = filterResponseHeaders(message.headers)
    rewriteSetCookie(headers, this.isSecureRequest(stream.req), '/')
    if (stream.loginEntry && status < 400) {
      // Bind the relay cookie on any successful login-entry answer (root token
      // exchange 303 or the legacy /legacy/?token= login page 200), so the
      // session keeps
      // working after a relay restart (no in-memory cookie binding needed).
      const digest = digestToken(stream.token)
      const secure = this.isSecureRequest(stream.req) ? '; Secure' : ''
      const relayCookie = `${RELAY_COOKIE_NAME}=${digest}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000${secure}`
      const existing = headers['set-cookie']
      headers['set-cookie'] = existing === undefined
        ? [relayCookie]
        : (Array.isArray(existing) ? [...existing, relayCookie] : [existing, relayCookie])
    }
    if (!headers['cache-control'] && (stream.upstreamPath.startsWith('/assets/') || stream.upstreamPath.startsWith('/plugins/'))) {
      // leave upstream cache headers untouched
    }
    try {
      if (message.statusMessage) stream.res.writeHead(status, String(message.statusMessage), headers)
      else stream.res.writeHead(status, headers)
      stream.headersSent = true
      stream.res.flushHeaders?.()
    } catch (error) {
      this.log.warn(`invalid upstream response headers: ${error?.message ?? ''}`)
      stream.res.destroy()
      this.dropHttpStream(stream.tunnel, stream)
    }
  }

  onHttpResponse(tunnel, message) {
    const stream = tunnel.httpStreams.get(message.id)
    if (!stream || stream.finished) {
      const internal = tunnel.internalStreams.get(message.id)
      if (internal && !internal.finished) {
        internal.status = Number(message.status) || 502
        internal.statusMessage = message.statusMessage
        internal.headers = filterResponseHeaders(message.headers)
      }
      return
    }
    const status = Number(message.status) || 502
    if (stream.loginEntry && status >= 300 && status < 400) {
      this.captureLoginCookies(stream, message)
    }
    if (stream.res.destroyed) {
      tunnel.sendJson({ type: 'http.request.cancel', id: stream.id })
      this.dropHttpStream(tunnel, stream)
      return
    }
    this.writeResponseHead(stream, message)
  }

  onHttpBody(tunnel, id, payload) {
    const stream = tunnel.httpStreams.get(id)
    if (!stream || stream.finished) {
      const internal = tunnel.internalStreams.get(id)
      if (internal && !internal.cancelled && !internal.finished) {
        if (internal.bodyBytes + payload.length <= internal.maxBodyBytes) {
          internal.body.push(Buffer.from(payload))
          internal.bodyBytes += payload.length
        }
      }
      return
    }
    const res = stream.res
    if (res.destroyed || res.writableEnded) return
    if (stream.paused || stream.queue.length > 0 || stream.flushing) {
      const copy = Buffer.from(payload)
      stream.queue.push(copy)
      stream.queuedBytes += copy.length
      tunnel.noteQueued(copy.length)
      return
    }
    const ok = res.write(payload)
    if (!ok) {
      stream.paused = true
      this.armDrain(tunnel, stream)
    }
  }

  armDrain(tunnel, stream) {
    if (stream.drainHandler) return
    const res = stream.res
    const handler = () => {
      if (stream.drainHandler === handler) {
        stream.drainHandler = undefined
        stream.paused = false
      }
      this.flushHttpQueue(tunnel, stream)
    }
    stream.drainHandler = handler
    res.once('drain', handler)
  }

  flushHttpQueue(tunnel, stream) {
    const res = stream.res
    if (stream.flushing) return
    if (stream.paused) return
    stream.flushing = true
    while (!res.destroyed && stream.queue.length > 0) {
      const buf = stream.queue.shift()
      stream.queuedBytes -= buf.length
      tunnel.releaseQueued(buf.length)
      if (!res.write(buf)) {
        stream.flushing = false
        stream.paused = true
        this.armDrain(tunnel, stream)
        return
      }
    }
    stream.flushing = false
    if (stream.ended) {
      if (!res.writableEnded && !res.destroyed) res.end()
      this.dropHttpStream(tunnel, stream)
    }
  }

  onHttpResponseEnd(tunnel, message) {
    const stream = tunnel.httpStreams.get(message.id)
    if (!stream || stream.finished) {
      const internal = tunnel.internalStreams.get(message.id)
      if (internal && !internal.finished) {
        internal.finished = true
        clearTimeout(internal.timer)
        tunnel.internalStreams.delete(internal.id)
        internal.resolve({
          status: internal.status,
          statusMessage: internal.statusMessage,
          headers: internal.headers,
          body: Buffer.concat(internal.body),
        })
      }
      return
    }
    stream.ended = true
    if (stream.paused || stream.queue.length > 0 || stream.drainHandler) {
      if (!stream.paused) this.flushHttpQueue(tunnel, stream)
      if (stream.finished) return
      if (stream.paused || stream.queue.length > 0 || stream.drainHandler) return
    }
    if (!stream.res.writableEnded && !stream.res.destroyed) stream.res.end()
    this.dropHttpStream(tunnel, stream)
  }

  onHttpResponseError(tunnel, message) {
    const stream = tunnel.httpStreams.get(message.id)
    if (!stream || stream.finished) {
      const internal = tunnel.internalStreams.get(message.id)
      if (internal && !internal.finished) {
        internal.finished = true
        clearTimeout(internal.timer)
        tunnel.internalStreams.delete(internal.id)
        internal.reject(new Error('upstream request failed'))
      }
      return
    }
    if (!stream.headersSent) plain(stream.res, 502, 'upstream request failed\n')
    else if (!stream.res.destroyed) stream.res.destroy()
    this.dropHttpStream(tunnel, stream)
  }

  /** Bind the dsh session cookie from a successful token exchange to this tunnel. */
  captureLoginCookies(stream, message) {
    const raw = message.headers?.['set-cookie']
    if (raw === undefined) return
    const cookies = Array.isArray(raw) ? raw : [raw]
    for (const cookie of cookies) {
      if (typeof cookie !== 'string') continue
      const pair = cookie.split(';', 1)[0]
      const at = pair.indexOf('=')
      if (at === -1) continue
      const name = pair.slice(0, at).trim()
      const value = pair.slice(at + 1).trim()
      if (!isAuthCookieName(name) || value.length === 0) continue
      const hash = digestToken(stream.token)
      const key = `${name}=${value}`
      // Delete first so a fresh login moves the binding to the newest position.
      this.cookieBindings.delete(key)
      this.cookieBindings.set(key, hash)
      this.log.debug(`cookie bound ${maskDigest(hash)}`)
    }
  }

  // -------------------------------------------------------------------------
  // WebSocket proxying
  // -------------------------------------------------------------------------

  onWsOpenOk(tunnel, message) {
    const pending = tunnel.pendingWs.get(message.id)
    if (!pending) return
    clearTimeout(pending.timer)
    tunnel.pendingWs.delete(message.id)
    this.browserWss.handleUpgrade(pending.req, pending.socket, pending.head, (browserWs) => {
      const stream = { id: message.id, browserWs, tunnel }
      tunnel.wsStreams.set(message.id, stream)
      this.startBrowserHeartbeat(browserWs)
      browserWs.on('message', (data, isBinary) => {
        if (tunnel.closed || tunnel.ws.readyState !== WebSocket.OPEN) return
        const payload = Buffer.isBuffer(data) ? data : Buffer.from(data)
        if (!isBinary) {
          const preview = payload.toString('utf8').replace(/\s+/g, ' ').slice(0, 200)
          this.log.info(`ws input ${maskDigest(tunnel.hash)} ${payload.length}B ${preview}`)
        } else {
          this.log.info(`ws input ${maskDigest(tunnel.hash)} ${payload.length}B <binary>`)
        }
        tunnel.sendBinary(encodeBinaryFrame(isBinary ? FRAME_WS_BINARY : FRAME_WS_TEXT, message.id, payload))
      })
      browserWs.on('close', (code, reason) => {
        tunnel.wsStreams.delete(message.id)
        if (!tunnel.closed) {
          tunnel.sendJson({ type: 'ws.close', id: message.id, code, reason: reason ? String(reason) : '' })
        }
      })
      browserWs.on('error', () => {
        tunnel.wsStreams.delete(message.id)
      })
    })
  }

  // DSH's own WebSocket pings terminate at the tunnel client, so the browser
  // leg would otherwise stay completely idle and can be dropped by mobile
  // networks or a reverse proxy. Send protocol-level pings to keep it alive.
  startBrowserHeartbeat(browserWs) {
    const interval = Number(this.config.browserHeartbeatIntervalMs)
    if (!Number.isFinite(interval) || interval <= 0) return
    const timer = setInterval(() => {
      if (browserWs.readyState !== WebSocket.OPEN) return
      try { browserWs.ping() } catch { /* ignore */ }
    }, interval)
    timer.unref?.()
    const stop = () => clearInterval(timer)
    browserWs.once('close', stop)
    browserWs.once('error', stop)
  }

  onWsOpenError(tunnel, message) {
    const pending = tunnel.pendingWs.get(message.id)
    if (!pending) return
    clearTimeout(pending.timer)
    tunnel.pendingWs.delete(message.id)
    writeRawHttp(pending.socket, 502, 'Bad Gateway')
  }

  onWsMessage(tunnel, id, frameType, payload) {
    const stream = tunnel.wsStreams.get(id)
    if (!stream) return
    if (stream.browserWs.readyState !== WebSocket.OPEN) return
    try {
      stream.browserWs.send(payload, { binary: frameType === FRAME_WS_BINARY })
    } catch { /* ignore */ }
  }

  onWsClose(tunnel, message) {
    const stream = tunnel.wsStreams.get(message.id)
    if (stream) {
      tunnel.wsStreams.delete(message.id)
      const code = Number.isInteger(message.code) && (message.code === 1000 || (message.code >= 3000 && message.code <= 4999))
        ? message.code : 1000
      try { stream.browserWs.close(code, typeof message.reason === 'string' ? message.reason : '') } catch { /* ignore */ }
    }
    const pending = tunnel.pendingWs.get(message.id)
    if (pending) {
      clearTimeout(pending.timer)
      tunnel.pendingWs.delete(message.id)
      writeRawHttp(pending.socket, 502, 'Bad Gateway')
    }
  }
}
