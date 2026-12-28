// Bundle-level tests: the published entry point, Config schema, and plugin
// lifecycle through apply() without a full dsh boot.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import * as bundle from '../index.js'
import { Config } from '../plugin/lib/index.js'
import { startRelay, waitForTunnel } from './helpers.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

function createFakeCtx({ webUrl, token } = {}) {
  const cleanups = []
  const listeners = new Map()
  const ctx = {
    logger: { warn: () => {}, debug: () => {}, info: () => {}, error: () => {} },
    warnings: [],
    on(event, listener) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => {}
    },
    emit(_target, event, ...args) {
      for (const listener of listeners.get(event) ?? []) listener(...args)
      // Mimic the host-authentication-token plugin: it appends an entry URL.
      if (event === 'webserver/entry-url' && token) {
        const entries = args[1]
        entries.push({ url: `${webUrl}/?token=${token}` })
      }
    },
    effect(callback) {
      const dispose = callback()
      if (typeof dispose === 'function') cleanups.push(dispose)
      return dispose
    },
    get(name) {
      if (name === 'webServer') return webUrl ? { name: 'webServer' } : undefined
      if (name === 'webApp') return webUrl ? { getAdvertisedUrl: () => webUrl } : undefined
      return undefined
    },
    inject(_deps, callback) {
      // In the real Loader this runs once both web services exist. The fake
      // starts it immediately so tests exercise the discovery path.
      callback()
      return { dispose: () => {} }
    },
    cleanup() {
      for (const dispose of cleanups.splice(0)) {
        try { dispose() } catch { /* ignore */ }
      }
    },
  }
  const warn = ctx.logger.warn
  ctx.logger = {
    ...ctx.logger,
    warn: (message) => { ctx.warnings.push(message); warn(message) },
  }
  return ctx
}

test('published entry exports the Cordis plugin fields and subpaths', () => {
  assert.equal(bundle.name, 'dsh-forward')
  assert.equal(typeof bundle.apply, 'function')
  assert.deepEqual(bundle.inject, [])
  assert.ok(bundle.Config, 'Config schema is exported')
  assert.equal(typeof bundle.TunnelClient, 'function')
  assert.equal(typeof bundle.discoverTokenFromWebApp, 'function')
  assert.equal(typeof bundle.normalizeRelayUrl, 'function')
  assert.equal(bundle.apply.name, 'apply')
  assert.equal(bundle.default, undefined, 'no default export: Cordis unwrapExports would skip apply')
})

test('relay input accepts a bare domain and normalizes to an https URL', () => {
  assert.equal(bundle.normalizeRelayUrl('relay.example.com'), 'https://relay.example.com/')
  assert.equal(bundle.normalizeRelayUrl(' https://relay.example.com/ '), 'https://relay.example.com/')
  assert.equal(bundle.normalizeRelayUrl('http://127.0.0.1:8080/base/?x=1#y'), 'http://127.0.0.1:8080/base')
  assert.equal(bundle.normalizeRelayUrl(''), '')
})

test('Config schema has the legacy dsh-forward-server key, a secret token and defaults', () => {
  const value = Config({})
  assert.equal(value['dsh-forward-server'].get(), '')
  assert.equal(value.relayUrl.get(), '')
  assert.equal(value.token.get(), '')
  assert.equal(value.upstreamHost.get(), '127.0.0.1')
  assert.equal(value.upstreamPort.get(), 3080)
  assert.equal(value.tunnelPath.get(), '/tunnel')

  // The schema is a graph keyed by numeric ids; inspect the root dictionary
  // through the parsed form instead of walking internals.
  const parsed = JSON.parse(JSON.stringify(Config.toJSON()))
  const rootNode = parsed.refs[parsed.uid]
  assert.equal(rootNode.type, 'object')
  const dict = rootNode.dict
  assert.ok(dict['dsh-forward-server'], 'legacy key is declared in Config')
  assert.ok(dict.token, 'token is declared in Config')
  const tokenSchema = parsed.refs[dict.token]
  assert.equal(tokenSchema.meta.role, 'secret')
  assert.equal(tokenSchema.meta.default, '')
  assert.equal(tokenSchema.meta.volatile, true)
  const serverSchema = parsed.refs[dict['dsh-forward-server']]
  assert.equal(serverSchema.type, 'string')
  assert.equal(serverSchema.meta.volatile, true)
})

test('apply with no relay warns and does not throw or connect', () => {
  const ctx = createFakeCtx()
  assert.doesNotThrow(() => bundle.apply(ctx, {}))
  assert.equal(ctx.warnings.length, 1)
  assert.match(ctx.warnings[0], /dsh-forward-server is not configured/)
  ctx.cleanup()
})

test('apply with a relay and explicit token connects and registers', async (t) => {
  const relay = await startRelay()
  t.after(() => relay.cleanup())
  const ctx = createFakeCtx()
  t.after(() => ctx.cleanup())
  bundle.apply(ctx, {
    'dsh-forward-server': relay.base,
    token: 'test-token-bundle-1',
    upstreamHost: '127.0.0.1',
    upstreamPort: 3080,
    reconnectMinDelayMs: 50,
    reconnectMaxDelayMs: 100,
    heartbeatIntervalMs: 1000,
    heartbeatTimeoutMs: 5000,
  })
  const tunnel = await waitForTunnel(relay.relay, 'test-token-bundle-1', 5000)
  assert.ok(tunnel.registered)
})

test('apply discovers the dsh token from the web entry URL', async (t) => {
  const relay = await startRelay()
  t.after(() => relay.cleanup())
  const upstream = 'http://127.0.0.1:3080'
  const ctx = createFakeCtx({ webUrl: upstream, token: 'discovered-token-1' })
  t.after(() => ctx.cleanup())
  bundle.apply(ctx, {
    'dsh-forward-server': relay.base,
    reconnectMinDelayMs: 50,
    reconnectMaxDelayMs: 100,
    heartbeatIntervalMs: 1000,
    heartbeatTimeoutMs: 5000,
  })
  const tunnel = await waitForTunnel(relay.relay, 'discovered-token-1', 5000)
  assert.ok(tunnel.registered)
})

test('relayUrl is accepted as a fallback alias', async (t) => {
  const relay = await startRelay()
  t.after(() => relay.cleanup())
  const ctx = createFakeCtx()
  t.after(() => ctx.cleanup())
  bundle.apply(ctx, {
    relayUrl: relay.base,
    token: 'test-token-bundle-alias',
    reconnectMinDelayMs: 50,
    reconnectMaxDelayMs: 100,
    heartbeatIntervalMs: 1000,
    heartbeatTimeoutMs: 5000,
  })
  const tunnel = await waitForTunnel(relay.relay, 'test-token-bundle-alias', 5000)
  assert.ok(tunnel.registered)
})

test('apply accepts volatile config references from Cordis', async (t) => {
  const relay = await startRelay()
  t.after(() => relay.cleanup())
  const ctx = createFakeCtx()
  t.after(() => ctx.cleanup())
  const live = Config({
    'dsh-forward-server': relay.base,
    token: 'test-token-bundle-volatile',
    reconnectMinDelayMs: 50,
    reconnectMaxDelayMs: 100,
    heartbeatIntervalMs: 1000,
    heartbeatTimeoutMs: 5000,
  })
  bundle.apply(ctx, live)
  const tunnel = await waitForTunnel(relay.relay, 'test-token-bundle-volatile', 5000)
  assert.ok(tunnel.registered)
})

test('package manifest declares a dsh bundle with patch, engines and files', () => {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  assert.equal(manifest.name, 'dsh-forward')
  assert.equal(manifest.private, undefined)
  assert.equal(manifest.dsh?.bundle?.patch, './cordis.patch.yml')
  assert.match(manifest.engines.dsh, />=0\.3\.0-rc\.1 <0\.5\.0/)
  assert.equal(manifest.main, './index.js')
  assert.equal(manifest.bin['dsh-forward'], './plugin/bin/dsh-remote.js')
  assert.equal(manifest.exports['./client'], './client.js')
  assert.equal(manifest.dsh?.client?.platform, 'web')
  assert.ok(manifest.files.includes('client.js'))
  for (const file of ['index.js', 'cordis.patch.yml', 'locale/*.json', 'icon.svg', 'plugin/lib', 'plugin/bin']) {
    assert.ok(manifest.files.includes(file), `files includes ${file}`)
  }
  const patch = readFileSync(join(root, 'cordis.patch.yml'), 'utf8')
  assert.match(patch, /- insert:/)
  assert.match(patch, /id: dsh-forward/)
  assert.match(patch, /name: dsh-forward/)
  assert.match(patch, /dsh-forward-server: ''/)
})

test('plugin README and root README document the standard install', () => {
  const readme = readFileSync(join(root, 'README.md'), 'utf8')
  assert.match(readme, /dsh plugin --profile web add github:shaowenchen\/dsh-forward/)
  assert.match(readme, /dsh plugin --profile web update dsh-forward/)
  assert.doesNotMatch(readme, /npm publish|npm login/, 'no npm publication prerequisite')
  assert.doesNotMatch(readme, /releases\/download\//, 'no links to unpublished release assets')
  assert.match(readme, /dsh plugin --profile web remove dsh-forward/)
  assert.match(readme, /<tarball path or URL>/, 'future tarball install stays a one-line note')
  const pluginReadme = readFileSync(join(root, 'plugin/README.md'), 'utf8')
  assert.match(pluginReadme, /dsh plugin --profile web add github:shaowenchen\/dsh-forward/)
  assert.doesNotMatch(pluginReadme, /releases\/download\//, 'no links to unpublished release assets')
})

test('locale metadata uses the Forward display name', () => {
  for (const locale of ['en', 'zh']) {
    const meta = JSON.parse(readFileSync(join(root, 'locale', `${locale}.json`), 'utf8')).meta
    assert.equal(meta.title, 'Forward')
    assert.ok(meta.description.length > 0)
  }
})

test('release workflow publishes the packed tarball on v* tags without npm', () => {
  const workflow = readFileSync(join(root, '.github/workflows/release.yml'), 'utf8')
  assert.match(workflow, /tags:\s*\['v\*'\]/)
  assert.match(workflow, /workflow_dispatch:/)
  assert.match(workflow, /permissions:\s*\n\s*contents:\s*write/)
  assert.match(workflow, /npm pack/)
  assert.match(workflow, /gh release create|softprops\/action-gh-release/)
  assert.doesNotMatch(workflow, /NPM_TOKEN|npm publish|setup-node.*registry-url/)
})
