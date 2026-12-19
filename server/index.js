#!/usr/bin/env node
// Relay entry point. Reads config from --config <file> and/or environment variables.
import { loadConfig } from './lib/config.js'
import { Relay } from './lib/relay.js'

const config = loadConfig()
const relay = new Relay(config)

try {
  await relay.listen()
} catch (error) {
  console.error(`relay: failed to start: ${error?.message ?? error}`)
  process.exit(1)
}

let shuttingDown = false
async function shutdown(signal) {
  if (shuttingDown) return
  shuttingDown = true
  relay.log.info(`shutting down (${signal})`)
  try {
    await Promise.race([
      relay.close(),
      new Promise(resolve => setTimeout(resolve, 5000)),
    ])
  } finally {
    process.exit(0)
  }
}

process.on('SIGINT', () => { void shutdown('SIGINT') })
process.on('SIGTERM', () => { void shutdown('SIGTERM') })
process.on('uncaughtException', (error) => {
  relay.log.error(`uncaught exception: ${error?.stack ?? error}`)
  process.exit(1)
})
process.on('unhandledRejection', (error) => {
  relay.log.error(`unhandled rejection: ${error?.stack ?? error}`)
  process.exit(1)
})
