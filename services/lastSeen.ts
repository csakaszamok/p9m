import fs from 'fs'
import path from 'path'

/**
 * What a sandbox showed when it last ran (its apps, its TCP ports), kept in `<what>.json` in its directory:
 * asleep there is nothing to ask (frps and the inner Docker are down), and opening any of them wakes it.
 * Callers keep only a full answer: an empty one is what a sandbox gives right after a wake, before its apps are up.
 * The web cannot write a sandbox's directory (0.24.0): the executor writes it (sandbox.remember); the web reads the
 * value it sent at once from memory, and the file after a restart.
 */

export type SeenWhat = 'apps' | 'access' | 'allow' | 'tcp' | 'hub'

/** file → the JSON sent (written, or on its way) */
const written = new Map<string, string>()
let warned = false

export function rememberLastSeen(dir: string, what: SeenWhat, value: unknown): void {
  const file = `${dir}/${what}.json`
  const json = JSON.stringify(value)
  if (written.get(file) === json) return
  written.set(file, json)
  void (async () => {
    const { executor, systemCaller } = await import('./executor')
    await executor().call(systemCaller('last-seen'), 'sandbox.remember', { name: path.basename(dir), what, value: JSON.parse(json) as unknown })
  })().catch(err => {
    // Sent again with the next change, or after a restart; meanwhile this process has it in memory
    if (written.get(file) === json) written.delete(file)
    if (!warned) { warned = true; console.warn(`[apps] what ${path.basename(dir)} shows could not be kept for while it sleeps: ${err instanceof Error ? err.message : err}`) }
  })
}

/** The value last remembered, or null (never seen running since this was added, or unreadable). */
export function lastSeen(dir: string, what: SeenWhat): unknown {
  const sent = written.get(`${dir}/${what}.json`)
  if (sent !== undefined) return JSON.parse(sent) as unknown
  try { return JSON.parse(fs.readFileSync(`${dir}/${what}.json`, 'utf8')) } catch { return null }
}

/** A removed sandbox: what it showed is not a new one's of its name, whose folder can be the same one */
export function forgetLastSeen(name: string): void {
  for (const file of written.keys()) if (path.basename(path.dirname(file)) === name) written.delete(file)
}

/** Tests: forget what was sent */
export function _resetLastSeen(): void { written.clear(); warned = false }
