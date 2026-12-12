import fs from 'fs'
import path from 'path'
import { sandboxDir } from './sandboxPaths'
import { writeFileAtomic } from './atomicWrite'

/**
 * Whether the sandbox was put to sleep on purpose (Sleep in the UI, the API, a swap), kept in its directory until it
 * is started again by any path. A sandbox that never sleeps (idle_timeout off) and is stopped without it was stopped
 * by something else (Docker, a host restart, a migration): the session watch starts it again.
 */
const FILE = 'slept-by-hand.json'

const fileOf = (name: string, dir: string | null) => dir ? path.join(dir, FILE) : null

export function markSleptByHand(name: string, dir: string | null = sandboxDir(name), now = new Date()): void {
  const f = fileOf(name, dir)
  if (!f) return
  try { writeFileAtomic(f, JSON.stringify({ at: now.toISOString() })) } catch { /* the sandbox's directory is gone */ }
}

export function clearSleptByHand(name: string, dir: string | null = sandboxDir(name)): void {
  const f = fileOf(name, dir)
  if (f) fs.rmSync(f, { force: true })
}

export function sleptByHand(name: string, dir: string | null = sandboxDir(name)): boolean {
  const f = fileOf(name, dir)
  return f !== null && fs.existsSync(f)
}
