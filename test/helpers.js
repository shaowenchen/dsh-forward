// Shared helpers for end-to-end tests: fake HTTP/WS upstreams, relay startup, tunnel clients.
import http from 'node:http'
import { createHash } from 'node:crypto'
import { WebSocketServer, WebSocket } from 'ws'
import { Relay } from '../server/lib/relay.js'
import { TunnelClient } from '../plugin/lib/tunnel-client.js'

export { WebSocket }

export async function startRelay(overrides = {}) {
  const config = {
    host: '127.0.0.1',
    port: 0,
    tunnelPath: '/tunnel',
    publicUrl: '',
    heartbeatIntervalMs: 1000,
    heartbeatTimeoutMs: 5000,
    maxBodyWindowBytes: 64 * 1024,
    tls: null,
    logLevel: 'error',
    ...overrides,
  }
  const relay = new Relay(config)
  await relay.listen()
  const base = `http://127.0.0.1:${relay.port}`
  return {
    relay,
    config,
    port: relay.port,
    base,
    cleanup: async () => {
      await relay.close()
    },
  }
}

/** A fake dsh-like upstream HTTP server with SSE, echo, upload/download, and a WebSocket echo. */
export async function startFakeUpstream({ label = 'upstream', html } = {}) {
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false })
  const hits = []
  // Mimic dsh's host-authentication-token: cookie name derives from the Host
  // the tunnel client sends (the loopback authority after host rewrite), and
  // GET /?token=<label> exchanges the valid token for a 303 + session cookie.
  const validTokens = new Set([label, 'dsh-A', 'dsh-B', 'dsh-multi-A', 'dsh-multi-B', 'dsh-bytes', 'dsh-sse', 'dsh-ws', 'dsh-concurrent', 'dsh-store', 'dsh-reconnect'])
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://upstream.invalid')
    hits.push({ method: req.method, url: url.pathname, search: url.search, host: req.headers.host, headers: req.headers })
    const host = req.headers.host ?? '127.0.0.1'
    const cookieName = 'dsh-auth-' + createHash('sha256').update(host).digest('base64')
      .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
    // Emulate dsh-web-legacy's /legacy/?token= login entry for relay tests.
    if ((url.pathname === '/legacy/' || url.pathname === '/legacy') && url.searchParams.has('token')) {
      const presented = url.searchParams.get('token') ?? ''
      const accepted = validTokens.has(presented) || presented.startsWith('test-token-') || presented.startsWith('ok-token-')
      if (accepted) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(`<!doctype html><html><body>legacy-login:${label}</body></html>`)
        return
      }
      res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('invalid token')
      return
    }
    if (url.pathname === '/' && url.searchParams.has('token')) {
      if (req.method === 'GET' && url.searchParams.getAll('token').length === 1) {
        // Any known fake label or explicit test token is accepted; unknown -> 401.
        const presented = url.searchParams.get('token') ?? ''
        const accepted = validTokens.has(presented) || presented.startsWith('test-token-') || presented.startsWith('ok-token-')
        if (accepted) {
          res.writeHead(303, {
            location: './',
            'set-cookie': `${cookieName}=v1.${Buffer.from(JSON.stringify({ label: presented })).toString('base64url')}.sig; Max-Age=3600; Path=/; HttpOnly; SameSite=Strict`,
          })
          res.end()
          return
        }
      }
      res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('dsh web authentication required; reopen the URL printed by dsh web.')
      return
    }
    const authed = (req.headers.cookie ?? '').includes(`${cookieName}=v1.`)
    if (url.pathname === '/' || url.pathname === '/index.html') {
      if (!authed) {
        res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('dsh web authentication required; reopen the URL printed by dsh web.')
        return
      }
      const body = html ?? `<!doctype html><html><head><base href="./"><title>${label}</title><link rel="stylesheet" href="./assets/app.css"></head><body><div id="app">${label}</div><script src="./assets/app.js"></script></body></html>`
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(body)
      return
    }
    if (url.pathname.startsWith('/api/') && !authed) {
      res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('dsh web authentication required')
      return
    }
    // dsh's frontend-static serves these anonymously (manifest/icons), no auth.
    if (url.pathname === '/manifest.webmanifest') {
      res.writeHead(200, { 'content-type': 'application/manifest+json' })
      res.end(JSON.stringify({ name: label, start_url: './', scope: './' }))
      return
    }
    if (url.pathname === '/favicon.ico' || url.pathname === '/favicon.svg' || url.pathname === '/icon-192.png' || url.pathname === '/icon-512.png') {
      res.writeHead(200, { 'content-type': url.pathname.endsWith('.svg') ? 'image/svg+xml' : url.pathname.endsWith('.png') ? 'image/png' : 'image/x-icon' })
      res.end('stub')
      return
    }
    if (url.pathname === '/assets/app.js') {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' })
      res.end(`window.__UPSTREAM__=${JSON.stringify(label)};fetch('./api/ping',{method:'POST',headers:{'content-type':'application/json'},body:'{"hello":"world"}'}).then(r=>r.json()).then(j=>{window.__PING__=j})`)
      return
    }
    if (url.pathname === '/assets/app.css') {
      res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' })
      res.end('body{color:#111}')
      return
    }
    if (url.pathname === '/api/ping' && req.method === 'POST') {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ upstream: label, received: raw, host: req.headers.host }))
      })
      return
    }
    if (url.pathname === '/api/echo') {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const body = Buffer.concat(chunks)
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'x-body-len': String(body.length),
          'x-upstream': label,
        })
        res.end(body)
      })
      return
    }
    if (url.pathname === '/api/download') {
      const size = Number(url.searchParams.get('size') ?? 1024)
      const data = Buffer.alloc(size)
      for (let i = 0; i < size; i++) data[i] = i % 251
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': String(size),
        'x-upstream': label,
      })
      res.end(data)
      return
    }
    if (url.pathname === '/api/sse') {
      const count = Number(url.searchParams.get('count') ?? 3)
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      })
      let i = 0
      const timer = setInterval(() => {
        if (i >= count) {
          clearInterval(timer)
          res.write('event: done\ndata: end\n\n')
          res.end()
          return
        }
        res.write(`event: tick\ndata: ${label}:${i}:${Date.now()}\n\n`)
        i += 1
      }, 120)
      req.on('close', () => clearInterval(timer))
      return
    }
    if (url.pathname === '/api/slow-upload') {
      let total = 0
      req.on('data', (c) => { total += c.length })
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ upstream: label, bytes: total }))
      })
      return
    }
    res.writeHead(404, { 'content-type': 'text/plain' })
    res.end(`not found: ${url.pathname}`)
  })
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://upstream.invalid')
    if (url.pathname !== '/api/ws-echo') {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
      return
    }
    const protocol = req.headers['sec-websocket-protocol']
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.send(JSON.stringify({ type: 'welcome', upstream: label, path: url.pathname, host: req.headers.host, protocol: protocol ?? '' }))
      ws.on('message', (data, isBinary) => {
        if (isBinary) {
          ws.send(Buffer.concat([Buffer.from([0x01]), Buffer.from(data)]), { binary: true })
        } else {
          ws.send(JSON.stringify({ type: 'echo', upstream: label, text: String(data) }))
        }
      })
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const base = `http://127.0.0.1:${port}`
  return {
    label,
    server,
    hits,
    port,
    base,
    cleanup: async () => {
      for (const client of wss.clients) {
        try { client.terminate() } catch { /* ignore */ }
      }
      await new Promise((resolve) => wss.close(() => resolve()))
      await new Promise((resolve) => server.close(() => resolve()))
    },
  }
}

export async function startTunnel({
  relayUrl,
  token,
  upstreamUrl,
  meta,
  reconnectMinDelayMs = 100,
  reconnectMaxDelayMs = 500,
  reregisterIntervalMs = 60000,
}) {
  const messages = []
  const client = new TunnelClient({
    meta,
    relayUrl,
    token,
    upstreamUrl,
    reconnectMinDelayMs,
    reconnectMaxDelayMs,
    heartbeatIntervalMs: 1000,
    heartbeatTimeoutMs: 5000,
    reregisterIntervalMs,
  }, {
    logger: (message) => messages.push(message),
  })
  client.start()
  return { client, messages, cleanup: () => client.stop() }
}

export async function waitFor(predicate, { timeoutMs = 5000, intervalMs = 25, message = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    try {
      const value = await predicate()
      if (value) return value
      last = value
    } catch (error) {
      last = error
    }
    await new Promise(resolve => setTimeout(resolve, intervalMs))
  }
  throw new Error(`timed out waiting for ${message} (last=${last instanceof Error ? last.message : last})`)
}

export async function waitForTunnel(relay, token, timeoutMs = 5000) {
  const { digestToken } = await import('../server/lib/token.js')
  const hash = digestToken(token)
  return await waitFor(() => {
    const tunnel = relay.tunnels.get(hash)
    return tunnel && tunnel.registered && !tunnel.closed ? tunnel : undefined
  }, { timeoutMs, message: `tunnel ${hash.slice(0, 8)}` })
}

export function readBody(res) {
  return new Promise((resolve, reject) => {
    const chunks = []
    res.on('data', (c) => chunks.push(c))
    res.on('end', () => resolve(Buffer.concat(chunks)))
    res.on('error', reject)
  })
}
