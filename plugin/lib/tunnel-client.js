// Outbound tunnel client used by the dsh-remote plugin and the standalone entry point.
import http from 'node:http'
import https from 'node:https'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import {
  encodeBinaryFrame,
  decodeBinaryFrame,
  TUNNEL_PATH,
  FRAME_HTTP_REQ_BODY,
  FRAME_HTTP_RES_BODY,
  FRAME_WS_TEXT,
  FRAME_WS_BINARY,
} from './protocol.js'

const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
])

const require = createRequire(import.meta.url)

function resolveWsModule() {
  try {
    return require('ws')
  } catch {
    // Repository checkout: the relay server already depends on `ws`; reuse it
    // for local tests instead of requiring a second install.
    try {
      const here = dirname(fileURLToPath(import.meta.url))
      const sibling = resolve(here, '../../server/node_modules/ws')
      return require(sibling)
    } catch {
      return undefined
    }
  }
}

function loadWs() {
  const mod = resolveWsModule()
  if (mod) return mod
  // Node >= 22 ships a WHATWG WebSocket client that accepts the same
  // `headers`/`protocols` options. Mark it so binary sends use the WHATWG form.
  if (typeof globalThis.WebSocket === 'function') {
    return { WebSocket: globalThis.WebSocket, builtin: true }
  }
  return undefined
}

function maskToken(token) {
  if (typeof token !== 'string' || token.length === 0) return '***'
  return `${token.slice(0, 3)}…(${token.length})`
}

function normalizeRelayUrl(value) {
  const url = new URL(String(value))
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('relayUrl must be http:// or https://')
  }
  url.pathname = url.pathname.replace(/\/+$/, '')
  url.search = ''
  url.hash = ''
  return url
}

function tunnelWsUrl(relayUrl, tunnelPath = TUNNEL_PATH) {
  const url = normalizeRelayUrl(relayUrl)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  const base = url.pathname.replace(/\/+$/, '')
  const suffix = tunnelPath.startsWith('/') ? tunnelPath : `/${tunnelPath}`
  url.pathname = `${base}${suffix}`
  return url.href
}

function buildUpstream(config) {
  const configured = typeof config.upstreamUrl === 'string' ? config.upstreamUrl.trim() : ''
  const raw = configured || `http://${config.upstreamHost ?? '127.0.0.1'}:${config.upstreamPort}`
  const url = new URL(raw)
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('upstreamUrl must be http:// or https://')
  }
  return {
    protocol: url.protocol,
    hostname: url.hostname,
    port: url.port ? Number(url.port) : (url.protocol === 'https:' ? 443 : 80),
    origin: url.origin,
    authority: url.host,
    basePath: url.pathname.replace(/\/+$/, ''),
  }
}

function prepareHeaders(rawHeaders, upstream, rewriteHost) {
  const out = {}
  for (const [name, value] of Object.entries(rawHeaders ?? {})) {
    const key = name.toLowerCase()
    if (HOP_BY_HOP.has(key) || key.startsWith('proxy-')) continue
    if (key.startsWith('sec-websocket-') || key === 'upgrade' || key === 'connection') continue
    if (value === undefined) continue
    out[key] = value
  }
  if (rewriteHost) {
    out.host = upstream.authority
    if (typeof out.origin === 'string' && out.origin.length > 0) {
      out.origin = upstream.origin
    }
    // Fetch metadata from the relay-facing page is same-origin for the relay but
    // cross-site relative to the loopback listener; the listener only sees the
    // rewritten Host, so drop markers that could name the external origin.
    delete out['sec-fetch-site']
    delete out['sec-fetch-mode']
    delete out['sec-fetch-dest']
    delete out.referer
  }
  return out
}

function prepareWsHeaders(rawHeaders, upstream, rewriteHost) {
  return prepareHeaders(rawHeaders, upstream, rewriteHost)
}

export class TunnelClient {
  constructor(config, options = {}) {
    this.meta = arguments[0]?.meta ?? undefined
    if (!config || typeof config !== 'object') throw new Error('TunnelClient requires a config object')
    if (typeof config.token !== 'string' || config.token.length === 0) throw new Error('TunnelClient requires a non-empty token')
    this.token = config.token
    this.relayUrl = normalizeRelayUrl(config.relayUrl)
    this.tunnelUrl = tunnelWsUrl(this.relayUrl, config.tunnelPath ?? TUNNEL_PATH)
    this.upstream = buildUpstream(config)
    this.rewriteHost = config.rewriteHost !== false
    this.log = options.logger ?? (() => {})
    this.reconnect = {
      minDelayMs: Number(config.reconnectMinDelayMs ?? 3000),
      maxDelayMs: Number(config.reconnectMaxDelayMs ?? 3000),
    }
    this.Ws = options.WebSocket ?? loadWs()
    this.streams = new Map()
    this.ws = undefined
    this.stopped = false
    this.registered = false
    this.reconnectAttempt = 0
    this.reconnectTimer = undefined
    this.heartbeatTimer = undefined
    this.lastSeen = Date.now()
    this.heartbeatIntervalMs = Number(config.heartbeatIntervalMs ?? 15000)
    this.heartbeatTimeoutMs = Number(config.heartbeatTimeoutMs ?? 45000)
    // Periodic registration refresh: a stateless relay may forget us on
    // restart; the plugin re-registers on a timer and reconnects if the socket
    // is no longer registered or gone.
    this.reregisterIntervalMs = Number(config.reregisterIntervalMs ?? 30000)
    this.reregisterTimer = undefined
  }

  start() {
    if (this.stopped) return
    this.connect()
  }

  stop() {
    this.stopped = true
    clearTimeout(this.reconnectTimer)
    clearInterval(this.heartbeatTimer)
    clearInterval(this.reregisterTimer)
    this.reconnectTimer = undefined
    this.heartbeatTimer = undefined
    this.reregisterTimer = undefined
    this.registered = false
    this.closeAllStreams()
    if (this.ws) {
      try { this.ws.close(1000, 'client stopping') } catch { /* ignore */ }
      this.ws = undefined
    }
  }

  scheduleReconnect() {
    if (this.stopped || this.reconnectTimer) return
    const base = Math.min(
      this.reconnect.maxDelayMs,
      this.reconnect.minDelayMs * 2 ** Math.min(this.reconnectAttempt, 8),
    )
    // Fixed cadence when min === max (e.g. retry every 3s); jitter only for backoff.
    const jitter = this.reconnect.maxDelayMs > this.reconnect.minDelayMs
      ? Math.floor(Math.random() * Math.max(1, base * 0.2))
      : 0
    const delay = Math.max(50, base + jitter)
    this.reconnectAttempt += 1
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined
      this.connect()
    }, delay)
    this.reconnectTimer.unref?.()
  }

  connect() {
    if (this.stopped) return
    if (!this.Ws) {
      this.log('error: no WebSocket implementation available (install the ws package)')
      this.stopped = true
      return
    }
    const WebSocketImpl = this.Ws.WebSocket ?? this.Ws
    let ws
    try {
      const wsOptions = this.Ws?.builtin === true
        ? { headers: { 'user-agent': 'dsh-remote-tunnel/1' } }
        : { headers: { 'user-agent': 'dsh-remote-tunnel/1' }, handshakeTimeout: 15000, perMessageDeflate: false }
      ws = new WebSocketImpl(this.tunnelUrl, wsOptions)
    } catch (error) {
      this.log(`connect failed: ${error?.message ?? error}`)
      this.scheduleReconnect()
      return
    }
    this.ws = ws
    this.registered = false
    let opened = false
    const onOpen = () => {
      opened = true
      this.lastSeen = Date.now()
      if (typeof ws.send === 'function') {
        ws.send(JSON.stringify({ type: 'register', token: this.token, meta: this.meta }))
      }
    }
    const onMessage = (data, isBinary) => this.onMessage(data, isBinary)
    const onClose = () => {
      if (this.ws === ws) this.ws = undefined
      clearInterval(this.heartbeatTimer)
      clearInterval(this.reregisterTimer)
      this.heartbeatTimer = undefined
      this.reregisterTimer = undefined
      this.registered = false
      this.closeAllStreams()
      if (opened) this.log('tunnel disconnected')
      this.scheduleReconnect()
    }
    const onError = (error) => {
      this.log(`tunnel error: ${error?.message ?? error?.code ?? error}`)
    }
    if (typeof ws.on === 'function') {
      ws.on('open', onOpen)
      ws.on('message', onMessage)
      ws.on('close', onClose)
      ws.on('error', onError)
    } else {
      ws.addEventListener('open', onOpen)
      ws.addEventListener('message', (event) => {
        const isBinary = typeof event.data !== 'string'
        const data = isBinary
          ? Buffer.from(event.data instanceof ArrayBuffer ? event.data : event.data)
          : event.data
        onMessage(data, isBinary)
      })
      ws.addEventListener('close', onClose)
      ws.addEventListener('error', onError)
    }
  }

  onMessage(data, isBinary) {
    this.lastSeen = Date.now()
    if (isBinary) {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data)
      const frame = decodeBinaryFrame(buf)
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
    switch (message.type) {
      case 'registered': {
        const first = !this.registered
        this.registered = true
        this.reconnectAttempt = 0
        this.startHeartbeat()
        this.startReregister()
        if (first) this.log(`connected to relay as ${maskToken(this.token)}`)
        break
      }
      case 'register.error':
        this.log(`registration rejected (${message.code ?? 'error'})`)
        break
      case 'ping':
        this.sendJson({ type: 'pong', ts: message.ts })
        break
      case 'pong':
        break
      case 'replaced':
        // A newer connection for the same token replaced us; reconnect after a delay.
        this.log('replaced by another connection for this token')
        break
      case 'http.request':
        this.handleHttpRequest(message)
        break
      case 'http.request.end':
        this.handleHttpRequestEnd(message)
        break
      case 'http.request.cancel':
        this.handleHttpRequestCancel(message)
        break
      case 'ws.open':
        this.handleWsOpen(message)
        break
      case 'ws.close':
        this.handleWsCloseFromRelay(message)
        break
      default:
        break
    }
  }

  sendJson(message) {
    const ws = this.ws
    if (!ws) return false
    try {
      if (typeof ws.send === 'function') ws.send(JSON.stringify(message))
      return true
    } catch {
      return false
    }
  }

  sendBinary(frame) {
    const ws = this.ws
    if (!ws) return false
    try {
      if (typeof ws.send === 'function') {
        if (ws.readyState === 1 || ws.readyState === undefined) {
          if (this.Ws?.builtin === true) ws.send(frame)
          else ws.send(frame, { binary: true })
          return true
        }
      }
      return false
    } catch {
      return false
    }
  }

  startReregister() {
    clearInterval(this.reregisterTimer)
    if (!(this.reregisterIntervalMs > 0)) return
    this.reregisterTimer = setInterval(() => {
      if (this.stopped) return
      const ws = this.ws
      if (!ws) {
        this.scheduleReconnect()
        return
      }
      // Wrong/closed socket, or the relay never confirmed our registration:
      // drop it and let the normal reconnect path re-register.
      if ((ws.readyState !== undefined && ws.readyState !== 1) || !this.registered) {
        try { ws.terminate?.() ?? ws.close() } catch { /* ignore */ }
        this.scheduleReconnect()
        return
      }
      this.sendJson({ type: 'register', token: this.token, meta: this.meta })
    }, this.reregisterIntervalMs)
    this.reregisterTimer.unref?.()
  }

  startHeartbeat() {
    clearInterval(this.heartbeatTimer)
    this.heartbeatTimer = setInterval(() => {
      if (this.stopped || !this.ws) return
      if (Date.now() - this.lastSeen > this.heartbeatTimeoutMs) {
        this.log('relay heartbeat timeout; reconnecting')
        try { this.ws.terminate?.() ?? this.ws.close() } catch { /* ignore */ }
        return
      }
      this.sendJson({ type: 'ping', ts: Date.now() })
    }, this.heartbeatIntervalMs)
    this.heartbeatTimer.unref?.()
  }

  closeAllStreams() {
    for (const [id, stream] of this.streams) {
      this.streams.delete(id)
      if (stream.kind === 'http') {
        try { stream.req.destroy() } catch { /* ignore */ }
        try { stream.res?.destroy() } catch { /* ignore */ }
      } else if (stream.kind === 'ws') {
        try { stream.ws.close(1011, 'tunnel disconnected') } catch { /* ignore */ }
      }
    }
  }

  handleBinaryFrame(frame) {
    if (frame.type === FRAME_HTTP_REQ_BODY) {
      const stream = this.streams.get(frame.id)
      if (!stream || stream.kind !== 'http' || !stream.req) return
      if (!stream.req.write(frame.payload)) {
        // Let Node's request buffer; chunks are small frames from the relay.
      }
      return
    }
    if (frame.type === FRAME_WS_TEXT || frame.type === FRAME_WS_BINARY) {
      const stream = this.streams.get(frame.id)
      if (!stream || stream.kind !== 'ws') return
      const ws = stream.ws
      if (!ws || ws.readyState !== 1) return
      try {
        if (this.Ws?.builtin === true) ws.send(frame.payload)
        else ws.send(frame.payload, { binary: frame.type === FRAME_WS_BINARY })
      } catch { /* ignore */ }
    }
  }

  handleHttpRequest(message) {
    const id = message.id
    if (typeof id !== 'number' || typeof message.method !== 'string' || typeof message.path !== 'string') return
    if (this.streams.has(id)) return
    const headers = prepareHeaders(message.headers, this.upstream, this.rewriteHost)
    const path = `${this.upstream.basePath}${message.path.startsWith('/') ? message.path : `/${message.path}`}`
    const mod = this.upstream.protocol === 'https:' ? https : http
    const stream = { kind: 'http', id, req: undefined, res: undefined, cancelled: false }
    this.streams.set(id, stream)
    let req
    try {
      req = mod.request({
        protocol: this.upstream.protocol,
        hostname: this.upstream.hostname,
        port: this.upstream.port,
        method: message.method,
        path,
        headers,
      })
    } catch (error) {
      this.streams.delete(id)
      this.sendJson({ type: 'http.response.error', id, message: 'upstream request creation failed' })
      return
    }
    stream.req = req
    req.on('response', (res) => {
      stream.res = res
      if (stream.cancelled) {
        res.destroy()
        return
      }
      const responseHeaders = {}
      for (const [name, value] of Object.entries(res.headers)) {
        if (value === undefined) continue
        responseHeaders[name] = value
      }
      this.sendJson({
        type: 'http.response',
        id,
        status: res.statusCode ?? 502,
        statusMessage: res.statusMessage ?? '',
        headers: responseHeaders,
      })
      res.on('data', (chunk) => {
        if (stream.cancelled) return
        this.sendBinaryWithBackpressure(encodeBinaryFrame(FRAME_HTTP_RES_BODY, id, chunk), res)
      })
      res.on('end', () => {
        if (!stream.cancelled) this.sendJson({ type: 'http.response.end', id })
        if (this.streams.get(id) === stream) this.streams.delete(id)
      })
      res.on('error', () => {
        if (!stream.cancelled) this.sendJson({ type: 'http.response.error', id, message: 'upstream response failed' })
        if (this.streams.get(id) === stream) this.streams.delete(id)
      })
    })
    req.on('error', () => {
      if (!stream.cancelled) {
        this.sendJson({ type: 'http.response.error', id, message: 'upstream request failed' })
      }
      if (this.streams.get(id) === stream) this.streams.delete(id)
    })
  }

  sendBinaryWithBackpressure(frame, res) {
    const ws = this.ws
    if (!ws) return
    const highWater = 4 * 1024 * 1024
    if (typeof ws.bufferedAmount === 'number' && ws.bufferedAmount > highWater && typeof res.pause === 'function') {
      res.pause()
      const poll = () => {
        if (this.stopped || !this.ws) return
        if (!ws.bufferedAmount || ws.bufferedAmount <= highWater / 2) {
          res.resume()
        } else {
          setTimeout(poll, 5).unref?.()
        }
      }
      setTimeout(poll, 5).unref?.()
    }
    try {
      if (typeof ws.send === 'function') {
        if (this.Ws?.builtin === true) ws.send(frame)
        else ws.send(frame, { binary: true })
      }
    } catch { /* ignore */ }
  }

  handleHttpRequestEnd(message) {
    const stream = this.streams.get(message.id)
    if (!stream || stream.kind !== 'http') return
    try { stream.req.end() } catch { /* ignore */ }
  }

  handleHttpRequestCancel(message) {
    const stream = this.streams.get(message.id)
    if (!stream) return
    stream.cancelled = true
    this.streams.delete(message.id)
    if (stream.kind === 'http') {
      try { stream.req.destroy() } catch { /* ignore */ }
      try { stream.res?.destroy() } catch { /* ignore */ }
    } else if (stream.kind === 'ws') {
      try { stream.ws.close(1000, 'cancelled') } catch { /* ignore */ }
    }
  }

  handleWsOpen(message) {
    const id = message.id
    if (typeof id !== 'number' || typeof message.path !== 'string') return
    if (this.streams.has(id)) return
    if (!this.Ws) {
      this.sendJson({ type: 'ws.open.error', id })
      return
    }
    const WebSocketImpl = this.Ws.WebSocket ?? this.Ws
    const headers = prepareWsHeaders(message.headers, this.upstream, this.rewriteHost)
    const url = new URL(message.path.startsWith('/') ? message.path : `/${message.path}`, this.upstream.origin)
    const protocols = Array.isArray(message.protocols) ? message.protocols.filter(Boolean) : []
    const options = this.Ws?.builtin === true
      ? { headers }
      : { headers, handshakeTimeout: 15000, perMessageDeflate: false }
    if (protocols.length > 0) options.protocols = protocols
    let ws
    try {
      ws = new WebSocketImpl(url.href, options)
    } catch (error) {
      this.sendJson({ type: 'ws.open.error', id })
      return
    }
    const stream = { kind: 'ws', id, ws, opened: false, closedByRelay: false }
    this.streams.set(id, stream)

    const finish = (code, reason, notify) => {
      if (this.streams.get(id) === stream) this.streams.delete(id)
      if (notify && !stream.closedByRelay) {
        this.sendJson({ type: 'ws.close', id, code, reason })
      }
    }

    const onOpen = () => {
      stream.opened = true
      this.sendJson({ type: 'ws.open.ok', id, protocol: ws.protocol ?? '' })
    }
    const onMessage = (data, isBinary) => {
      if (stream.closedByRelay) return
      const payload = Buffer.isBuffer(data) ? data : Buffer.from(data)
      this.sendBinary(encodeBinaryFrame(isBinary ? FRAME_WS_BINARY : FRAME_WS_TEXT, id, payload))
    }
    const onClose = (code, reasonBuf) => {
      const reason = reasonBuf ? String(reasonBuf) : ''
      if (!stream.opened) {
        if (this.streams.get(id) === stream) this.streams.delete(id)
        if (!stream.closedByRelay) this.sendJson({ type: 'ws.open.error', id })
        return
      }
      finish(code ?? 1000, reason, true)
    }
    const onError = (error) => {
      if (!stream.opened) {
        if (this.streams.get(id) === stream) this.streams.delete(id)
        if (!stream.closedByRelay) this.sendJson({ type: 'ws.open.error', id })
        return
      }
      if (this.log) this.log(`local websocket error: ${error?.message ?? error?.code ?? 'error'}`)
    }

    if (typeof ws.on === 'function') {
      ws.on('open', onOpen)
      ws.on('message', onMessage)
      ws.on('close', onClose)
      ws.on('error', onError)
    } else {
      ws.addEventListener('open', onOpen)
      ws.addEventListener('message', (event) => {
        const isBinary = typeof event.data !== 'string'
        const payload = isBinary
          ? Buffer.from(event.data instanceof ArrayBuffer ? event.data : event.data)
          : Buffer.from(event.data, 'utf8')
        onMessage(payload, isBinary)
      })
      ws.addEventListener('close', (event) => onClose(event.code, event.reason))
      ws.addEventListener('error', onError)
    }
  }

  handleWsCloseFromRelay(message) {
    const stream = this.streams.get(message.id)
    if (!stream || stream.kind !== 'ws') return
    stream.closedByRelay = true
    this.streams.delete(message.id)
    const code = Number.isInteger(message.code) && (message.code === 1000 || (message.code >= 3000 && message.code <= 4999))
      ? message.code : 1000
    try { stream.ws.close(code, typeof message.reason === 'string' ? message.reason : '') } catch { /* ignore */ }
  }
}
