import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { Relay } from '../server/lib/relay.js'
import { WebSocket } from './helpers.js'
import {
  startRelay,
  startFakeUpstream,
  startTunnel,
  waitFor,
  waitForTunnel,
} from './helpers.js'

const TOKEN_A = 'test-token-EP64-AAAA-aaaaaaaaaaaaaaaaaaaaaaaaaaa'
const TOKEN_B = 'test-token-EP66-BBBB-bbbbbbbbbbbbbbbbbbbbbbbbbbb'

/**
 * Login through the relay's root entry: GET /?token=<dsh_token>, expect a 303
 * (or 200 in the fake-upstream case), then follow with the returned dsh cookie.
 * The fake upstream signs cookies for its loopback authority, exactly like dsh.
 */
async function loginWithToken(base, token) {
  const res = await fetch(`${base}/?token=${encodeURIComponent(token)}`, { redirect: 'manual' })
  assert.equal(res.status, 303, `login should redirect for token ${token.slice(0, 12)}…`)
  assert.equal(res.headers.get('location'), './')
  const cookies = res.headers.getSetCookie()
  const authCookie = cookies.find(c => /^dsh-auth-[A-Za-z0-9_-]+=/.test(c))
  assert.ok(authCookie, 'relay must pass through the dsh-auth cookie')
  assert.match(authCookie, /Path=\//)
  for (const c of cookies) assert.ok(!c.includes(token), 'token must not be echoed into set-cookie')
  return cookies.map(c => c.split(';')[0]).join('; ')
}

test('two tokens route to two different upstreams on the root path', async (t) => {
  const relayCtx = await startRelay()
  t.after(() => relayCtx.cleanup())
  const upstreamA = await startFakeUpstream({ label: 'dsh-A' })
  t.after(() => upstreamA.cleanup())
  const upstreamB = await startFakeUpstream({ label: 'dsh-B' })
  t.after(() => upstreamB.cleanup())
  const tunnelA = await startTunnel({ relayUrl: relayCtx.base, token: TOKEN_A, upstreamUrl: upstreamA.base })
  t.after(() => tunnelA.cleanup())
  const tunnelB = await startTunnel({ relayUrl: relayCtx.base, token: TOKEN_B, upstreamUrl: upstreamB.base })
  t.after(() => tunnelB.cleanup())
  await waitForTunnel(relayCtx.relay, TOKEN_A)
  await waitForTunnel(relayCtx.relay, TOKEN_B)

  // No token / no cookie -> 401 (dsh's own unauthenticated answer)
  const resRoot = await fetch(`${relayCtx.base}/`)
  assert.equal(resRoot.status, 401)
  assert.match(await resRoot.text(), /authentication required/)
  assert.ok(!(await (await fetch(`${relayCtx.base}/?token=not-a-real-token`)).text()).includes('dsh-'))

  // Unknown token on the root -> 401 without leaking any upstream identity
  const resUnknown = await fetch(`${relayCtx.base}/?token=not-a-known-token`, { redirect: 'manual' })
  assert.equal(resUnknown.status, 401)
  const unknownBody = await resUnknown.text()
  assert.ok(!unknownBody.includes('dsh-A') && !unknownBody.includes('dsh-B'))

  // Token A: login -> redirect to '/', then cookie routes every root path to A
  const cookieA = await loginWithToken(relayCtx.base, TOKEN_A)
  const pageA = await fetch(`${relayCtx.base}/`, { headers: { cookie: cookieA } })
  assert.equal(pageA.status, 200)
  assert.match(pageA.headers.get('content-type'), /text\/html/)
  const bodyA = await pageA.text()
  assert.match(bodyA, /dsh-A/)
  assert.match(bodyA, /assets\/app\.js/)
  assert.ok(!bodyA.includes('dsh-B'))

  // Token B: same root path, different tunnel
  const cookieB = await loginWithToken(relayCtx.base, TOKEN_B)
  const pageB = await fetch(`${relayCtx.base}/`, { headers: { cookie: cookieB } })
  assert.equal(pageB.status, 200)
  const bodyB = await pageB.text()
  assert.match(bodyB, /dsh-B/)
  assert.ok(!bodyB.includes('dsh-A'))

  // Asset + POST /api relative from the HTML page use the same cookie, no prefix
  const asset = await fetch(`${relayCtx.base}/assets/app.js`, { headers: { cookie: cookieA } })
  assert.equal(asset.status, 200)
  assert.match(await asset.text(), /__UPSTREAM__="dsh-A"/)

  const css = await fetch(`${relayCtx.base}/assets/app.css`, { headers: { cookie: cookieB } })
  assert.equal(css.status, 200)
  assert.match(await css.text(), /color:#111/)

  const ping = await fetch(`${relayCtx.base}/api/ping`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: cookieB },
    body: '{"hello":"world"}',
  })
  assert.equal(ping.status, 200)
  const pingJson = await ping.json()
  assert.equal(pingJson.upstream, 'dsh-B')
  assert.equal(pingJson.received, '{"hello":"world"}')

  // The upstream saw its own Host rewritten to loopback, not the relay host.
  const upstreamHit = upstreamA.hits.find(hit => hit.url === '/')
  assert.match(upstreamHit.host, /^127\.0\.0\.1:\d+$/)
})

test('legacy GET token entry routes to the tunnel without a cookie', async (t) => {
  const relayCtx = await startRelay()
  t.after(() => relayCtx.cleanup())
  const upstream = await startFakeUpstream({ label: 'dsh-A' })
  t.after(() => upstream.cleanup())
  const tunnel = await startTunnel({ relayUrl: relayCtx.base, token: TOKEN_A, upstreamUrl: upstream.base })
  t.after(() => tunnel.cleanup())
  await waitForTunnel(relayCtx.relay, TOKEN_A)

  for (const path of ['/legacy/?token=' + encodeURIComponent(TOKEN_A), '/legacy?token=' + encodeURIComponent(TOKEN_A)]) {
    const res = await fetch(relayCtx.base + path)
    assert.equal(res.status, 200, path)
    assert.match(await res.text(), /legacy-login:dsh-A/)
    const cookies = res.headers.getSetCookie()
    assert.ok(cookies.some(c => /^dsh-fwd=[0-9a-f]{64}/.test(c)), 'legacy entry must bind the relay cookie')
  }
  const unknown = await fetch(relayCtx.base + '/legacy/?token=not-a-known-token', { redirect: 'manual' })
  assert.equal(unknown.status, 401)
  const bare = await fetch(relayCtx.base + '/legacy/')
  assert.equal(bare.status, 401)
})

test('a browser can hold cookies for two dsh instances at once', async (t) => {
  const relayCtx = await startRelay()
  t.after(() => relayCtx.cleanup())
  const upstreamA = await startFakeUpstream({ label: 'dsh-multi-A' })
  t.after(() => upstreamA.cleanup())
  const upstreamB = await startFakeUpstream({ label: 'dsh-multi-B' })
  t.after(() => upstreamB.cleanup())
  const tunnelA = await startTunnel({ relayUrl: relayCtx.base, token: TOKEN_A, upstreamUrl: upstreamA.base })
  t.after(() => tunnelA.cleanup())
  const tunnelB = await startTunnel({ relayUrl: relayCtx.base, token: TOKEN_B, upstreamUrl: upstreamB.base })
  t.after(() => tunnelB.cleanup())
  await waitForTunnel(relayCtx.relay, TOKEN_A)
  await waitForTunnel(relayCtx.relay, TOKEN_B)

  // Simulate a browser cookie jar: same-named cookies overwrite, so the
  // relay's binding cookie always reflects the latest login.
  const jar = new Map()
  const learn = (cookie) => {
    for (const pair of cookie.split('; ')) {
      const at = pair.indexOf('=')
      jar.set(pair.slice(0, at), pair)
    }
  }
  const jarHeader = () => [...jar.values()].join('; ')

  learn(await loginWithToken(relayCtx.base, TOKEN_A))
  learn(await loginWithToken(relayCtx.base, TOKEN_B))
  // Most recent login wins, so reopening a token URL switches the browser.
  learn(await loginWithToken(relayCtx.base, TOKEN_A))
  const reA = await fetch(`${relayCtx.base}/`, { headers: { cookie: jarHeader() } })
  assert.equal(reA.status, 200)
  assert.match(await reA.text(), /dsh-multi-A/)

  const cookieB = await loginWithToken(relayCtx.base, TOKEN_B)
  learn(cookieB)
  const reB = await fetch(`${relayCtx.base}/`, { headers: { cookie: jarHeader() } })
  assert.equal(reB.status, 200)
  assert.match(await reB.text(), /dsh-multi-B/)

  // Each login alone (fresh jar) selects its own instance.
  const onlyB = await fetch(`${relayCtx.base}/`, { headers: { cookie: cookieB } })
  assert.match(await onlyB.text(), /dsh-multi-B/)
  const cookieA = await loginWithToken(relayCtx.base, TOKEN_A)
  const onlyA = await fetch(`${relayCtx.base}/`, { headers: { cookie: cookieA } })
  assert.match(await onlyA.text(), /dsh-multi-A/)
})

test('binary upload and download are byte-identical', async (t) => {
  const relayCtx = await startRelay()
  t.after(() => relayCtx.cleanup())
  const upstream = await startFakeUpstream({ label: 'dsh-bytes' })
  t.after(() => upstream.cleanup())
  const tunnel = await startTunnel({ relayUrl: relayCtx.base, token: TOKEN_A, upstreamUrl: upstream.base })
  t.after(() => tunnel.cleanup())
  await waitForTunnel(relayCtx.relay, TOKEN_A)
  const cookie = await loginWithToken(relayCtx.base, TOKEN_A)

  const upload = Buffer.alloc(256 * 1024 + 17)
  for (let i = 0; i < upload.length; i++) upload[i] = (i * 7 + 3) % 256
  const upRes = await fetch(`${relayCtx.base}/api/echo`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream', cookie },
    body: upload,
  })
  assert.equal(upRes.status, 200)
  assert.equal(upRes.headers.get('x-upstream'), 'dsh-bytes')
  const echoed = Buffer.from(await upRes.arrayBuffer())
  assert.equal(echoed.length, upload.length)
  assert.ok(echoed.equals(upload), 'uploaded bytes must round-trip unchanged')

  const downloadSize = 300 * 1024
  const downRes = await fetch(`${relayCtx.base}/api/download?size=${downloadSize}`, { headers: { cookie } })
  assert.equal(downRes.status, 200)
  assert.equal(Number(downRes.headers.get('content-length')), downloadSize)
  const downloaded = Buffer.from(await downRes.arrayBuffer())
  assert.equal(downloaded.length, downloadSize)
  for (let i = 0; i < downloadSize; i++) {
    if (downloaded[i] !== i % 251) assert.fail(`download byte ${i} mismatch`)
  }
})

test('SSE streams arrive incrementally, not buffered until end', async (t) => {
  const relayCtx = await startRelay()
  t.after(() => relayCtx.cleanup())
  const upstream = await startFakeUpstream({ label: 'dsh-sse' })
  t.after(() => upstream.cleanup())
  const tunnel = await startTunnel({ relayUrl: relayCtx.base, token: TOKEN_A, upstreamUrl: upstream.base })
  t.after(() => tunnel.cleanup())
  await waitForTunnel(relayCtx.relay, TOKEN_A)
  const cookie = await loginWithToken(relayCtx.base, TOKEN_A)

  const arrived = []
  const startedAt = Date.now()
  const res = await fetch(`${relayCtx.base}/api/sse?count=4`, { headers: { cookie } })
  assert.equal(res.status, 200)
  assert.match(res.headers.get('content-type'), /text\/event-stream/)
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    const chunk = decoder.decode(value, { stream: true })
    arrived.push({ at: Date.now() - startedAt, chunk })
    text += chunk
    if (text.includes('event: done')) break
  }
  assert.match(text, /dsh-sse:0:/)
  assert.match(text, /dsh-sse:3:/)
  assert.match(text, /event: done/)
  const tickChunks = arrived.filter(item => /event: tick/.test(item.chunk))
  assert.ok(arrived.length >= 3, `expected incremental chunks, got ${arrived.length}`)
  assert.ok(tickChunks.length >= 2, `expected multiple tick chunks, got ${tickChunks.length}`)
  const firstTick = arrived.findIndex(item => /event: tick/.test(item.chunk))
  const lastTick = arrived.findIndex((item, index) => index > firstTick && /event: tick/.test(item.chunk))
  assert.ok(lastTick > firstTick && arrived[lastTick].at - arrived[firstTick].at >= 60,
    `tick chunks should be spaced apart in time; got ${JSON.stringify(arrived.map(i => i.at))}`)
})

test('WebSocket messages pass bidirectionally (text + binary)', async (t) => {
  const relayCtx = await startRelay()
  t.after(() => relayCtx.cleanup())
  const upstream = await startFakeUpstream({ label: 'dsh-ws' })
  t.after(() => upstream.cleanup())
  const tunnel = await startTunnel({ relayUrl: relayCtx.base, token: TOKEN_A, upstreamUrl: upstream.base })
  t.after(() => tunnel.cleanup())
  await waitForTunnel(relayCtx.relay, TOKEN_A)
  const cookie = await loginWithToken(relayCtx.base, TOKEN_A)

  const ws = new WebSocket(`ws://127.0.0.1:${relayCtx.port}/api/ws-echo`, { headers: { cookie } })
  const messages = []
  ws.on('message', (data, isBinary) => messages.push({ isBinary, data: isBinary ? Buffer.from(data) : String(data) }))
  await new Promise((resolve, reject) => {
    ws.once('open', resolve)
    ws.once('error', reject)
  })
  await waitFor(() => messages.length >= 1, { message: 'welcome ws message' })
  const welcome = JSON.parse(messages[0].data)
  assert.equal(welcome.type, 'welcome')
  assert.equal(welcome.upstream, 'dsh-ws')
  assert.match(welcome.host, /^127\.0\.0\.1:\d+$/)

  ws.send('hello-through-tunnel')
  await waitFor(() => messages.length >= 2, { message: 'text echo' })
  const echo = JSON.parse(messages[1].data)
  assert.equal(echo.type, 'echo')
  assert.equal(echo.text, 'hello-through-tunnel')

  const binary = Buffer.from([9, 8, 7, 6, 5])
  ws.send(binary)
  await waitFor(() => messages.length >= 3, { message: 'binary echo' })
  assert.equal(messages[2].isBinary, true)
  assert.ok(messages[2].data.equals(Buffer.concat([Buffer.from([0x01]), binary])))

  ws.close()
  await new Promise(resolve => ws.once('close', resolve))
})

test('browser WebSocket receives protocol keepalive pings', async (t) => {
  const relayCtx = await startRelay({ browserHeartbeatIntervalMs: 100 })
  t.after(() => relayCtx.cleanup())
  const upstream = await startFakeUpstream({ label: 'dsh-ws' })
  t.after(() => upstream.cleanup())
  const tunnel = await startTunnel({ relayUrl: relayCtx.base, token: TOKEN_A, upstreamUrl: upstream.base })
  t.after(() => tunnel.cleanup())
  await waitForTunnel(relayCtx.relay, TOKEN_A)
  const cookie = await loginWithToken(relayCtx.base, TOKEN_A)

  const ws = new WebSocket(`ws://127.0.0.1:${relayCtx.port}/api/ws-echo`, { headers: { cookie } })
  let pings = 0
  ws.on('ping', () => { pings += 1 })
  await new Promise((resolve, reject) => {
    ws.once('open', resolve)
    ws.once('error', reject)
  })
  await waitFor(() => pings >= 1, { message: 'browser keepalive ping' })
  ws.close()
  await new Promise(resolve => ws.once('close', resolve))
})

test('a single token serves concurrent browser HTTP connections and streams', async (t) => {
  const relayCtx = await startRelay()
  t.after(() => relayCtx.cleanup())
  const upstream = await startFakeUpstream({ label: 'dsh-concurrent' })
  t.after(() => upstream.cleanup())
  const tunnel = await startTunnel({ relayUrl: relayCtx.base, token: TOKEN_A, upstreamUrl: upstream.base })
  t.after(() => tunnel.cleanup())
  await waitForTunnel(relayCtx.relay, TOKEN_A)
  const cookie = await loginWithToken(relayCtx.base, TOKEN_A)

  const results = await Promise.all(Array.from({ length: 12 }, async (_, i) => {
    const res = await fetch(`${relayCtx.base}/api/ping`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ i }),
    })
    assert.equal(res.status, 200)
    return res.json()
  }))
  for (let i = 0; i < results.length; i++) {
    assert.equal(results[i].upstream, 'dsh-concurrent')
    assert.equal(results[i].received, JSON.stringify({ i }))
  }
})

test('relay is stateless: token map lives only in memory, no token is persisted or logged', async (t) => {
  const relayLogs = []
  const relayCtx = await startRelay({
    logLevel: 'debug',
    logger: {
      error: (...a) => relayLogs.push(a.join(' ')),
      warn: (...a) => relayLogs.push(a.join(' ')),
      info: (...a) => relayLogs.push(a.join(' ')),
      debug: (...a) => relayLogs.push(a.join(' ')),
    },
  })
  t.after(() => relayCtx.cleanup())
  const upstream = await startFakeUpstream({ label: 'dsh-store' })
  t.after(() => upstream.cleanup())
  const tunnel = await startTunnel({ relayUrl: relayCtx.base, token: TOKEN_A, upstreamUrl: upstream.base })
  t.after(() => tunnel.cleanup())
  const tunnelHandle = await waitForTunnel(relayCtx.relay, TOKEN_A)

  // Mapping is an in-memory Map keyed by digest, with no persistence layer.
  const { digestToken } = await import('../server/lib/token.js')
  assert.equal(relayCtx.relay.tunnels.get(digestToken(TOKEN_A)), tunnelHandle)
  assert.equal(relayCtx.relay.store, undefined)
  assert.equal('dataDir' in relayCtx.config, false)
  assert.equal('tokenHashes' in relayCtx.config, false)

  // No data directory is created by the server module, and nothing on disk
  // contains the token or its digest.
  const { existsSync, readdirSync, readFileSync, statSync } = await import('node:fs')
  const repoRoot = new URL('..', import.meta.url).pathname
  assert.equal(existsSync(`${repoRoot}data`), false, 'relay must not create a data directory')
  for (const entry of readdirSync(`${repoRoot}server`)) {
    const full = `${repoRoot}server/${entry}`
    if (!statSync(full).isFile()) continue
    const raw = readFileSync(full, 'utf8')
    assert.ok(!raw.includes(TOKEN_A), `token leaked into ${entry}`)
  }

  // Plugin/server log lines mask the token.
  const logs = [...tunnel.messages, ...relayLogs].join('\n')
  assert.ok(!logs.includes(TOKEN_A), 'token must never appear in logs')
  assert.ok(logs.includes('connected to relay'), 'plugin reports the connection')
  assert.match(logs, /tunnel registered .*sha256=[0-9a-f]{8}/)
})

test('unknown token websocket upgrade is rejected and stale tunnel recovers after reconnect', async (t) => {
  const relayCtx = await startRelay()
  t.after(() => relayCtx.cleanup())
  const upstream = await startFakeUpstream({ label: 'dsh-reconnect' })
  t.after(() => upstream.cleanup())
  const tunnel = await startTunnel({ relayUrl: relayCtx.base, token: TOKEN_A, upstreamUrl: upstream.base })
  t.after(() => tunnel.cleanup())
  await waitForTunnel(relayCtx.relay, TOKEN_A)
  const cookie = await loginWithToken(relayCtx.base, TOKEN_A)

  // No cookie WS upgrade: rejected (401), never upgraded.
  const noCookieWs = new WebSocket(`ws://127.0.0.1:${relayCtx.port}/api/ws-echo`)
  const noCookieOutcome = await new Promise((resolve) => {
    noCookieWs.once('open', () => resolve('open'))
    noCookieWs.once('error', (error) => resolve(`error:${error.message}`))
  })
  assert.notEqual(noCookieOutcome, 'open')

  // Drop the upstream tunnel and reconnect; the same cookie/token works again.
  const { digestToken } = await import('../server/lib/token.js')
  const hash = digestToken(TOKEN_A)
  tunnel.client.ws.terminate()
  await waitFor(() => {
    const current = relayCtx.relay.tunnels.get(hash)
    return current === undefined || current.closed ? true : undefined
  }, { message: 'tunnel drop' })
  await waitForTunnel(relayCtx.relay, TOKEN_A, 8000)
  // The cookie was bound to the token hash, so it still routes once the tunnel is back.
  const res = await waitFor(async () => {
    const r = await fetch(`${relayCtx.base}/`, { headers: { cookie } })
    return r.status === 200 ? r : undefined
  }, { message: 'reconnected tunnel serves page' })
  assert.match(await res.text(), /dsh-reconnect/)
})

test('dsh-style token exchange returns 303 with root-path cookie', async (t) => {
  const relayCtx = await startRelay()
  t.after(() => relayCtx.cleanup())
  const tokens = { [TOKEN_A]: 'dsh-A', [TOKEN_B]: 'dsh-B' }
  const http = await import('node:http')
  const server = http.createServer((req, res) => {
    // Mimic dsh's host-authentication-token: cookie name derives from the Host
    // the plugin sends (loopback), and /?token= exchanges it for a 303.
    const host = req.headers.host ?? '127.0.0.1'
    const cookieName = 'dsh-auth-' + createHash('sha256').update(host).digest('base64')
      .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
    const url = new URL(req.url ?? '/', 'http://upstream.invalid')
    if (url.pathname === '/' && url.searchParams.has('token')) {
      const label = tokens[url.searchParams.get('token')]
      if (label) {
        res.writeHead(303, {
          location: './',
          'set-cookie': `${cookieName}=v1.${Buffer.from(JSON.stringify({ label, host })).toString('base64url')}.sig; Max-Age=3600; Path=/; HttpOnly; SameSite=Strict`,
        })
        res.end()
        return
      }
      res.writeHead(401, { 'content-type': 'text/plain' })
      res.end('dsh web authentication required; reopen the URL printed by dsh web.')
      return
    }
    const cookie = req.headers.cookie ?? ''
    if (!cookie.includes(`${cookieName}=v1.`)) {
      res.writeHead(401, { 'content-type': 'text/plain' })
      res.end('dsh web authentication required')
      return
    }
    if (url.pathname === '/' || url.pathname === '/index.html') {
      const match = new RegExp(`${cookieName}=v1\\.([^.]+)`).exec(cookie)
      const label = match ? JSON.parse(Buffer.from(match[1], 'base64url').toString()).label : 'cookie-session'
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><html><head><base href="./"></head><body>${label}</body></html>`)
      return
    }
    if (url.pathname === '/api/whoami') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ host, cookie: cookie.split(';')[0].split('=')[0] }))
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(() => resolve())))
  const upstreamUrl = `http://127.0.0.1:${server.address().port}`

  const tunnelA = await startTunnel({ relayUrl: relayCtx.base, token: TOKEN_A, upstreamUrl })
  t.after(() => tunnelA.cleanup())
  const tunnelB = await startTunnel({ relayUrl: relayCtx.base, token: TOKEN_B, upstreamUrl })
  t.after(() => tunnelB.cleanup())
  await waitForTunnel(relayCtx.relay, TOKEN_A)
  await waitForTunnel(relayCtx.relay, TOKEN_B)

  // Wrong token -> upstream 401 passes through as 401 without leaking details.
  const badLogin = await fetch(`${relayCtx.base}/?token=wrong-token-for-exchange`, { redirect: 'manual' })
  assert.equal(badLogin.status, 401)
  const badBody = await badLogin.text()
  assert.ok(!badBody.includes('dsh-A') && !badBody.includes('dsh-B'))

  // Token A login and page.
  const cookieA = await loginWithToken(relayCtx.base, TOKEN_A)
  const pageA = await fetch(`${relayCtx.base}/`, { headers: { cookie: cookieA } })
  assert.equal(pageA.status, 200)
  const pageBodyA = await pageA.text()
  assert.match(pageBodyA, /<base href="\.\/">/)
  assert.match(pageBodyA, /dsh-A/)

  // API call with cookie, no path prefix.
  const apiA = await fetch(`${relayCtx.base}/api/whoami`, { headers: { cookie: cookieA } })
  assert.equal(apiA.status, 200)
  assert.match((await apiA.json()).host, /^127\.0\.0\.1:\d+$/)

  // Token B login and page.
  const cookieB = await loginWithToken(relayCtx.base, TOKEN_B)
  const pageB = await fetch(`${relayCtx.base}/`, { headers: { cookie: cookieB } })
  assert.match(await pageB.text(), /dsh-B/)

  // Old prefixed URL form must not exist.
  const prefixed = await fetch(`${relayCtx.base}/t/${TOKEN_A}/`, { headers: { cookie: cookieA } })
  assert.equal(prefixed.status, 404)

  // Root without token or cookie -> 401 like dsh.
  const noAuth = await fetch(`${relayCtx.base}/`)
  assert.equal(noAuth.status, 401)
})

test('default port is 8080 and env/config fallbacks agree', async () => {
  const { loadConfig } = await import('../server/lib/config.js')
  const defaults = loadConfig({ argv: [], env: {} })
  assert.equal(defaults.port, 8080)
  assert.equal(defaults.host, '127.0.0.1')
  assert.equal(defaults.tokenPrefix, undefined)
  assert.equal(defaults.dataDir, undefined)
  assert.equal(defaults.tokenHashes, undefined)
  const fromEnv = loadConfig({ argv: [], env: { PORT: '4000' } })
  assert.equal(fromEnv.port, 4000)
  // When PORT is injected, the listener defaults to 0.0.0.0.
  assert.equal(fromEnv.host, '0.0.0.0')
  const explicitHost = loadConfig({ argv: [], env: { PORT: '4000', HOST: '127.0.0.1' } })
  assert.equal(explicitHost.host, '127.0.0.1')
  const { readFileSync } = await import('node:fs')
  const example = JSON.parse(readFileSync(new URL('../server/config.example.json', import.meta.url), 'utf8'))
  assert.equal(example.port, 8080)
  // Code defaults stay loopback unless PORT is injected.
  assert.equal(example.host, '0.0.0.0')
  // Zero-config: the default config needs no file/env at all.
  assert.equal(defaults.host, '127.0.0.1')
  assert.equal(defaults.tunnelPath, '/tunnel')
  assert.equal(defaults.publicUrl, '')
  assert.equal(defaults.tls, null)
})

test('credential-less manifest/icon requests are served, everything else needs a cookie', async (t) => {
  const relayCtx = await startRelay()
  t.after(() => relayCtx.cleanup())
  const upstream = await startFakeUpstream({ label: 'dsh-static' })
  t.after(() => upstream.cleanup())
  const tunnel = await startTunnel({ relayUrl: relayCtx.base, token: TOKEN_A, upstreamUrl: upstream.base })
  t.after(() => tunnel.cleanup())
  await waitForTunnel(relayCtx.relay, TOKEN_A)

  // Chrome fetches these without credentials; dsh serves them anonymously too.
  const manifest = await fetch(`${relayCtx.base}/manifest.webmanifest`)
  assert.equal(manifest.status, 200)
  assert.match(manifest.headers.get('content-type'), /manifest\+json/)

  const icon = await fetch(`${relayCtx.base}/icon-192.png`)
  assert.equal(icon.status, 200)

  // Any other root path without a cookie/token is 401 like dsh.
  for (const path of ['/', '/index.html', '/assets/app.js', '/api/ping', '/plugins/foo.js']) {
    const res = await fetch(`${relayCtx.base}${path}`)
    assert.equal(res.status, 401, `${path} should require auth`)
  }

  // No live tunnel at all: anonymous static also fails without leaking anything.
  tunnel.client.stop()
  await waitFor(() => relayCtx.relay.tunnels.size === 0, { message: 'tunnel removed' })
  const offlineManifest = await fetch(`${relayCtx.base}/manifest.webmanifest`)
  assert.equal(offlineManifest.status, 503)
  assert.ok(!(await offlineManifest.text()).includes('dsh-static'))
})

test('relay restarts lose all state and the plugin re-registers on its own', async (t) => {
  const first = await startRelay()
  t.after(() => first.cleanup())
  const upstream = await startFakeUpstream({ label: 'dsh-restart' })
  t.after(() => upstream.cleanup())

  const tunnel = await startTunnel({
    relayUrl: first.base,
    token: TOKEN_A,
    upstreamUrl: upstream.base,
    reconnectMinDelayMs: 50,
    reconnectMaxDelayMs: 200,
    // Fast re-registration for the test; the plugin default is 30 s.
    reregisterIntervalMs: 150,
  })
  t.after(() => tunnel.cleanup())
  await waitForTunnel(first.relay, TOKEN_A)
  const cookie = await loginWithToken(first.base, TOKEN_A)
  const before = await fetch(`${first.base}/`, { headers: { cookie } })
  assert.equal(before.status, 200)
  assert.match(await before.text(), /dsh-restart/)

  // Simulate a stateless relay restart on the same port: all tunnels and cookie
  // bindings are gone, then the plugin's timer re-registers.
  await first.relay.close()
  const restarted = new Relay({ ...first.config, port: first.port })
  await restarted.listen()
  t.after(() => restarted.close())
  assert.notEqual(restarted.port, undefined)
  // Tunnel client reconnects to the original port; if the OS gave us a
  // different ephemeral port, spin up a relay there once.
  if (restarted.port !== first.port) {
    assert.fail('test relay must keep its port for this scenario')
  }
  assert.equal(restarted.tunnels.size, 0)
  const recovered = await waitFor(async () => {
    const tunnel = restarted.tunnels.get((await import('../server/lib/token.js')).digestToken(TOKEN_A))
    return tunnel && tunnel.registered ? tunnel : undefined
  }, { timeoutMs: 8000, message: 'plugin re-registration after relay restart' })
  assert.ok(recovered.registerCount >= 1)

  // After re-registration the old browser cookie still works: the relay
  // cookie carries the token digest, so no new login is needed.
  const afterRestart = await fetch(`http://127.0.0.1:${restarted.port}/`, { headers: { cookie } })
  assert.equal(afterRestart.status, 200)
  assert.match(await afterRestart.text(), /dsh-restart/)

  // Opening the token URL also still works.
  const cookie2 = await loginWithToken(`http://127.0.0.1:${restarted.port}`, TOKEN_A)
  const after = await fetch(`http://127.0.0.1:${restarted.port}/`, { headers: { cookie: cookie2 } })
  assert.equal(after.status, 200)
  assert.match(await after.text(), /dsh-restart/)
})

test('plugin refreshes its registration over a live tunnel on the re-register interval', async (t) => {
  const relayCtx = await startRelay()
  t.after(() => relayCtx.cleanup())
  const upstream = await startFakeUpstream({ label: 'dsh-refresh' })
  t.after(() => upstream.cleanup())
  const tunnel = await startTunnel({
    relayUrl: relayCtx.base,
    token: TOKEN_A,
    upstreamUrl: upstream.base,
    reregisterIntervalMs: 100,
  })
  t.after(() => tunnel.cleanup())
  const handle = await waitForTunnel(relayCtx.relay, TOKEN_A)
  await waitFor(() => handle.registerCount >= 3, { timeoutMs: 5000, message: 'periodic re-register' })
  assert.equal(relayCtx.relay.tunnels.get((await import('../server/lib/token.js')).digestToken(TOKEN_A)), handle,
    'refresh must keep the same tunnel object')
})

test('version/health endpoint reports version, commit, uptime and tunnel count without leaking tokens', async (t) => {
  const relayCtx = await startRelay({ versionInfo: { version: '9.9.9', commit: 'abcdef1234567890' } })
  t.after(() => relayCtx.cleanup())

  const empty = await fetch(`${relayCtx.base}/healthz`)
  assert.equal(empty.status, 200)
  const emptyJson = await empty.json()
  assert.equal(emptyJson.status, 'ok')
  assert.equal(emptyJson.version, '9.9.9')
  assert.equal(emptyJson.commit, 'abcdef1234567890')
  assert.equal(emptyJson.tunnels, 0)
  assert.equal(typeof emptyJson.uptimeSeconds, 'number')

  const upstream = await startFakeUpstream({ label: 'dsh-health' })
  t.after(() => upstream.cleanup())
  const tunnel = await startTunnel({ relayUrl: relayCtx.base, token: TOKEN_A, upstreamUrl: upstream.base })
  t.after(() => tunnel.cleanup())
  await waitForTunnel(relayCtx.relay, TOKEN_A)

  const res = await fetch(`${relayCtx.base}/version`)
  assert.equal(res.status, 200)
  const text = await res.text()
  const json = JSON.parse(text)
  assert.equal(json.status, 'ok')
  assert.equal(json.tunnels, 1)
  assert.ok(json.uptimeSeconds >= 0)
  // The probe must never disclose a token, a digest, or upstream identity.
  assert.ok(!text.includes(TOKEN_A))
  assert.ok(!text.toLowerCase().includes('token'))
  assert.ok(!text.includes('dsh-health'))
  assert.ok(!text.includes('sha256'))

  const head = await fetch(`${relayCtx.base}/healthz`, { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(await head.text(), '')

  // After the tunnel closes the count drops back to 0.
  tunnel.client.stop()
  await waitFor(async () => (await (await fetch(`${relayCtx.base}/healthz`)).json()).tunnels === 0,
    { message: 'tunnel count back to zero' })
})

test('page refresh survives tunnel reconnect; offline answers 503 then recovers', async (t) => {
  const relayCtx = await startRelay()
  t.after(() => relayCtx.cleanup())
  const upstream = await startFakeUpstream({ label: 'dsh-reconnect' })
  t.after(() => upstream.cleanup())
  let tunnel = await startTunnel({ relayUrl: relayCtx.base, token: TOKEN_A, upstreamUrl: upstream.base })
  await waitForTunnel(relayCtx.relay, TOKEN_A)
  const cookie = await loginWithToken(relayCtx.base, TOKEN_A)
  const before = await fetch(`${relayCtx.base}/`, { headers: { cookie } })
  assert.equal(before.status, 200)
  await before.text()

  // Simulate the plugin's WebSocket dropping (dsh still running, tunnel offline).
  tunnel.client.ws.close()
  await waitFor(() => relayCtx.relay.tunnels.size === 0, { message: 'tunnel removed after close' })
  const offline = await fetch(`${relayCtx.base}/`, { headers: { cookie } })
  assert.equal(offline.status, 503)
  assert.match(await offline.text(), /offline/i)

  // Reconnect with the same token: the existing cookie works again, no re-login.
  tunnel = await startTunnel({ relayUrl: relayCtx.base, token: TOKEN_A, upstreamUrl: upstream.base })
  t.after(() => tunnel.cleanup())
  await waitForTunnel(relayCtx.relay, TOKEN_A)
  const after = await fetch(`${relayCtx.base}/`, { headers: { cookie } })
  assert.equal(after.status, 200)
  await after.text()
})
