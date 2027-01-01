import { SYSTEM } from '../audit/event'
import { recordEvent } from '../audit/index'
import type { Pushed } from './wire'

/**
 * keys.github.push in the audit log: a program in the sandbox can repeat it at will, so it is counted for each sandbox and
 * day. What was not let through: once for each repository and result, at most 50. What went to GitHub: each one, at most 1000,
 * and the last one says so. The two have their own room: refusals cannot hide a push.
 */
const REFUSALS = 50, PUSHES = 1000, SANDBOXES = 10_000

interface Day { day: string; refused: Set<string>; pushes: number }
const days = new Map<string, Day>()

function today(name: string): Day {
  const day = new Date().toISOString().slice(0, 10)
  let d = days.get(name)
  if (!d || d.day !== day) {
    d = { day, refused: new Set(), pushes: 0 }
    days.delete(name)
    days.set(name, d)
    while (days.size > SANDBOXES) days.delete(days.keys().next().value!)
  }
  return d
}

export function notePush({ name, owner, repo, result }: Pushed): void {
  const d = today(name), went = result === 'sent' || result === 'broken off'
  let said: string = result
  if (went) {
    if (d.pushes >= PUSHES) return
    if (++d.pushes === PUSHES) said += '; more today are not recorded'
  } else {
    const key = `${repo} ${result}`
    if (d.refused.size >= REFUSALS || d.refused.has(key)) return
    d.refused.add(key)
  }
  void recordEvent({ action: 'keys.github.push', outcome: result === 'sent' ? 'ok' : went ? 'failed' : 'denied', channel: 'system', actor: SYSTEM, target: { kind: 'sandbox', name, owner }, detail: { repository: repo, result: said } })
}
