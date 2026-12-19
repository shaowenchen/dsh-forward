// Token helpers. The relay keeps only an in-memory sha256 -> tunnel map and
// never persists tokens or digests: it is a stateless relay.
import { createHash } from 'node:crypto'

export function digestToken(token) {
  return createHash('sha256').update(String(token), 'utf8').digest('hex')
}

export function maskDigest(hash) {
  return typeof hash === 'string' ? hash.slice(0, 8) : '????????'
}

export function maskToken(token) {
  const value = String(token ?? '')
  if (value.length === 0) return '(empty)'
  return `${value.slice(0, 3)}…(${value.length})`
}
