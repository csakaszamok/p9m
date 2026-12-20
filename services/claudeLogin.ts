import fs from 'node:fs'
import path from 'node:path'
import { sandboxParent } from './sandboxPaths'

/**
 * Whether a long-lived Claude login is stored in a sandbox: what /login leaves in ~/.claude/.credentials.json, with a
 * refresh token. Everything that runs in the sandbox can read it, so its panel says so and can remove it. The check
 * runs in the sandbox and answers yes, no or unknown: the login itself never comes to Purgatorium, and nothing the
 * sandbox prints is logged. Only a notice: root in the sandbox can hide the file.
 * The check and the removal: executor/claudeLogin.ts.
 */

export interface ClaudeLogin { stored: boolean; checked_at: string }

// p9m-claude-code: the Claude desktop app's; claude: /p9m:teleport's and the claude-code* templates'
export const CONTAINERS = ['p9m-claude-code', 'claude']

export const FILE = 'claude-login.json'
export const dirOf = (name: string) => path.join(sandboxParent(name), name)

// Per container, the last answer that was not unknown: one that is stopped does not change what is known of the other
export type Kept = { containers: Record<string, boolean>; checked_at: string }

export function readKept(name: string): Kept | null {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dirOf(name), FILE), 'utf8')) as Partial<Kept> | null
    if (!j || typeof j.checked_at !== 'string' || !j.containers || typeof j.containers !== 'object') return null
    return { containers: Object.fromEntries(Object.entries(j.containers).filter(([, v]) => typeof v === 'boolean')), checked_at: j.checked_at }
  } catch { return null }
}

/** What is known of the sandbox: stored in either container, in neither, or null while that cannot be told. */
export function claudeLoginOf(name: string): ClaudeLogin | null {
  const kept = readKept(name)
  if (!kept) return null
  if (CONTAINERS.some(c => kept.containers[c])) return { stored: true, checked_at: kept.checked_at }
  return CONTAINERS.every(c => kept.containers[c] === false) ? { stored: false, checked_at: kept.checked_at } : null
}
