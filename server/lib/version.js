// Version/commit discovery for the /healthz and /version endpoints.
// Nothing here exposes tokens or tunnel identifiers.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const ENV_COMMIT_KEYS = [
  'DSH_FORWARD_COMMIT',
  'SOURCE_VERSION',
  'GIT_COMMIT',
  'GITHUB_SHA',
  'VERCEL_GIT_COMMIT_SHA',
]

const packageJsonPath = fileURLToPath(new URL('../../package.json', import.meta.url))

function readPackageVersion() {
  try {
    const raw = JSON.parse(readFileSync(packageJsonPath, 'utf8'))
    return typeof raw.version === 'string' && raw.version.length > 0 ? raw.version : undefined
  } catch {
    return undefined
  }
}

/** Resolve the git commit from the checkout when running from source (local dev). */
function readGitCommit() {
  try {
    let dir = dirname(packageJsonPath)
    for (let depth = 0; depth < 6; depth += 1) {
      const gitDir = join(dir, '.git')
      let head
      try {
        head = readFileSync(join(gitDir, 'HEAD'), 'utf8').trim()
      } catch {
        dir = dirname(dir)
        continue
      }
      if (head.startsWith('ref:')) {
        const ref = head.slice('ref:'.length).trim()
        try {
          return readFileSync(join(gitDir, ref), 'utf8').trim()
        } catch {
          // Packed refs fallback.
          try {
            const packed = readFileSync(join(gitDir, 'packed-refs'), 'utf8')
            const line = packed.split('\n').find(entry => entry.endsWith(` ${ref}`))
            if (line) return line.split(' ')[0]
          } catch { /* ignore */ }
          return undefined
        }
      }
      return head
    }
  } catch { /* ignore */ }
  return undefined
}

export function resolveVersionInfo(env = process.env) {
  let commit
  for (const key of ENV_COMMIT_KEYS) {
    const value = env[key]
    if (typeof value === 'string' && value.trim().length > 0) {
      commit = value.trim()
      break
    }
  }
  if (!commit) commit = readGitCommit()
  return {
    version: (typeof env.DSH_FORWARD_VERSION === 'string' && env.DSH_FORWARD_VERSION.trim()) || readPackageVersion() || 'unknown',
    commit: commit || 'unknown',
  }
}
