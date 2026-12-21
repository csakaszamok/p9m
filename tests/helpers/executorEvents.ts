import type { Envelope } from '../../services/executor/events'

let seen: { boot: string; seq: number } | null = null

/** What the executor announced since the last call (in this test file) */
export async function announced(): Promise<Envelope[]> {
  const { announcedForTests } = await import('../../services/executor/events')
  const events = await announcedForTests(seen)
  if (events.length) seen = { boot: events.at(-1)!.boot, seq: events.at(-1)!.seq }
  return events
}

/** Does with them what the web's event worker would (services/executorEvents.ts), as the worker is not running in tests.
 * name: only that sandbox's (another test's sandboxes are of no concern here) */
export async function applyAnnounced(name?: string): Promise<Envelope[]> {
  const events = (await announced()).filter(e => name === undefined || e.name === name)
  const { applyEvent } = await import('../../services/executorEvents')
  for (const e of events) await applyEvent(e)
  return events
}
