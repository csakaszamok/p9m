import { sandboxDir } from './sandboxPaths'
import { readSandboxFileIfAny } from './sandboxFs'

/**
 * The owner's permission to copy a sandbox with scripts/clone-sandbox.mjs, and the record of the copies made. A rule and
 * a trace, not a lock: whoever runs the server's Docker can read a sandbox anyway (docs: copy-sandbox.md). In the
 * sandbox's directory on the host, which the sandbox itself cannot write; written in executor/copies.ts.
 */
export const CONSENT = 'copy-consent.json', LOG = 'copy-log.jsonl'
export const CONSENT_HOURS = 24

export interface CopyConsent { by: string; at: string; expires: string }
export interface CopyRecord { at: string; by: string; via: 'consent' | 'own' | 'no_consent'; reason?: string; what?: string }

export function dirOf(name: string): string {
  const dir = sandboxDir(name)
  if (!dir) throw new Error(`Sandbox not found: ${name}`)
  return dir
}

/** The permission in force, null when there is none or it has run out. */
export function copyConsent(name: string, now = Date.now()): CopyConsent | null {
  const text = readSandboxFileIfAny(dirOf(name), CONSENT)
  if (!text) return null
  try {
    const c = JSON.parse(text) as CopyConsent
    return typeof c.by === 'string' && Date.parse(c.expires) > now ? c : null
  } catch { return null }
}

/** The copies made, the newest first. */
export function copyHistory(name: string): CopyRecord[] {
  const text = readSandboxFileIfAny(dirOf(name), LOG, 1024 * 1024) ?? ''
  return text.split('\n').filter(Boolean).flatMap(line => {
    try { return [JSON.parse(line) as CopyRecord] } catch { return [] }
  }).reverse()
}
