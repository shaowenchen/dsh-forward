#!/usr/bin/env node
// Standalone tunnel client. Useful for tests and for running outside dsh:
//   dsh-remote --relay http://127.0.0.1:8080 --upstream http://127.0.0.1:3080 --token <dsh_token>
// The token may also come from --token-file, DSH_REMOTE_TOKEN, or the `token` field of the file.
import { readFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { TunnelClient } from '../lib/tunnel-client.js'

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = () => {
      const value = argv[++i]
      if (value === undefined) throw new Error(`missing value for ${arg}`)
      return value
    }
    if (arg === '--relay' || arg === '-r') out.relay = next()
    else if (arg === '--relay-url') out.relay = next()
    else if (arg === '--upstream' || arg === '-u') out.upstream = next()
    else if (arg === '--upstream-url') out.upstream = next()
    else if (arg === '--token' || arg === '-t') out.token = next()
    else if (arg === '--token-file') out.tokenFile = next()
    else if (arg === '--host') out.upstreamHost = next()
    else if (arg === '--port') out.upstreamPort = next()
    else if (arg === '--tunnel-path') out.tunnelPath = next()
    else if (arg === '--config' || arg === '-c') out.config = next()
    else if (arg === '--debug') out.debug = true
    else if (arg === '--help' || arg === '-h') out.help = true
    else throw new Error(`unknown argument ${arg}`)
  }
  return out
}

function tokenFromFile(path) {
  const raw = readFileSync(path, 'utf8').trim()
  if (raw.startsWith('{')) {
    const parsed = JSON.parse(raw)
    if (typeof parsed.token === 'string') return parsed.token
  }
  return raw
}

const args = parseArgs(process.argv.slice(2))
if (args.help) {
  console.log(`Usage: dsh-remote --relay <http://relay:port> --upstream <http://127.0.0.1:3080> [--token <token> | --token-file <file>] [--debug]`)
  process.exit(0)
}

let config = {}
if (args.config) config = JSON.parse(readFileSync(args.config, 'utf8'))
const relayUrl = args.relay ?? config.relayUrl ?? process.env.DSH_REMOTE_RELAY
let token = args.token ?? config.token ?? process.env.DSH_REMOTE_TOKEN
if (!token && args.tokenFile) token = tokenFromFile(args.tokenFile)
if (!token && config.tokenFile) token = tokenFromFile(config.tokenFile)
let upstreamUrl = args.upstream ?? args.upstreamUrl ?? config.upstreamUrl ?? process.env.DSH_REMOTE_UPSTREAM
if (!upstreamUrl) {
  const host = args.host ?? args.upstreamHost ?? config.upstreamHost ?? '127.0.0.1'
  const port = args.port ?? args.upstreamPort ?? config.upstreamPort ?? 3080
  upstreamUrl = `http://${host}:${port}`
}
if (!relayUrl || !token) {
  console.error('dsh-remote: --relay and a token (--token, --token-file, or env) are required')
  process.exit(2)
}

const client = new TunnelClient({
  meta: { hostname: hostname(), upstreamUrl },
  relayUrl,
  token,
  upstreamUrl,
  tunnelPath: args.tunnelPath ?? config.tunnelPath ?? '/tunnel',
  reconnectMinDelayMs: config.reconnectMinDelayMs,
  reconnectMaxDelayMs: config.reconnectMaxDelayMs,
}, {
  logger: (message) => console.error(`[dsh-remote] ${message}`),
})
client.start()

const stop = () => {
  client.stop()
  process.exit(0)
}
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
process.on('uncaughtException', (error) => {
  console.error(`[dsh-remote] error: ${error?.message ?? error}`)
  process.exit(1)
})
