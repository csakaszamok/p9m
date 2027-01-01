import fs from 'fs'
import { writeFileAtomic } from './atomicWrite'
import { wakeDone } from './metrics/counters'

/**
 * How long a sandbox's last wakes took, the last 5 from sleep (its containers stopped) and from deep sleep (none: made
 * anew) apart, as they differ a lot. A wake is measured from the start of its containers until they run (compose start
 * or up returned): its apps may still be starting then. Only a wake that succeeded counts.
 *
 * Kept in Purgatorium's data folder (data/wake-times.json, by sandbox name), not in the sandbox's own: they say how
 * fast this server wakes it, so they do not go with it into a backup or a copy, and nothing in the sandbox can write
 * them. A deleted sandbox's are forgotten.
 */

export type WakeKind = 'sleep' | 'deep_sleep'
type Times = Partial<Record<WakeKind, number[]>>

const KEEP = 5
const KINDS: WakeKind[] = ['sleep', 'deep_sleep']
const file = () => process.env.WAKE_TIMES_FILE ?? '/app/data/wake-times.json'

let all: Map<string, Times> | null = null

const durations = (v: unknown): number[] =>
  Array.isArray(v) ? v.filter((n): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0).slice(-KEEP) : []

function load(): Map<string, Times> {
  if (all) return all
  all = new Map()
  let data: unknown
  try { data = JSON.parse(fs.readFileSync(file(), 'utf8')) } catch { return all }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return all
  for (const [name, v] of Object.entries(data as Record<string, unknown>)) {
    if (!v || typeof v !== 'object') continue
    const times: Times = {}
    for (const kind of KINDS) { const d = durations((v as Record<string, unknown>)[kind]); if (d.length) times[kind] = d }
    if (Object.keys(times).length) all.set(name, times)
  }
  return all
}

function save(): void {
  try { writeFileAtomic(file(), JSON.stringify(Object.fromEntries(load()))) } catch (err) {
    // Only a hint in the console: never in the way of a wake
    console.error(`[wake] could not write ${file()} (${err instanceof Error ? err.message : err})`)
  }
}

/** Read the file again on the next use (as at Purgatorium's start). */
export function reloadWakeTimes(): void { all = null }

export function recordWake(name: string, kind: WakeKind, ms: number): void {
  if (!Number.isFinite(ms) || ms < 0) return
  wakeDone(kind, ms)
  const times = load().get(name) ?? {}
  times[kind] = [...(times[kind] ?? []), Math.round(ms)].slice(-KEEP)
  load().set(name, times)
  save()
}

/** Runs a wake (the start of its containers) and records how long it took, if it succeeded. */
export async function timedWake<T>(name: string, kind: WakeKind, wake: () => Promise<T>, now: () => number = Date.now): Promise<T> {
  const t0 = now()
  const result = await wake()
  recordWake(name, kind, now() - t0)
  return result
}

/** The mean of its last wakes of each kind in whole seconds (at least 1), a kind only once one was measured; null with none. */
export function wakeTimesOf(name: string): Partial<Record<WakeKind, number>> | null {
  const times = load().get(name)
  if (!times) return null
  const out: Partial<Record<WakeKind, number>> = {}
  for (const kind of KINDS) {
    const d = times[kind]
    if (d?.length) out[kind] = Math.max(1, Math.round(d.reduce((a, b) => a + b, 0) / d.length / 1000))
  }
  return Object.keys(out).length ? out : null
}

/** The sandbox was deleted: a new one of the same name starts with none. */
export function forgetWakeTimes(name: string): void {
  if (!load().delete(name)) return
  save()
}
