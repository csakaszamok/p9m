import fs from 'fs'
import path from 'path'
import type { Run } from './executor/runs'
import { cancelSablierPrime, primeSablierSession, sablierStopDone } from './wake'

/** What the web does around a sandbox's start and stop: its Sablier session, and its own Traefik route. */

export { primeSablierSession }

/**
 * Sablier only puts a sandbox to sleep once it has a session, and only an HTTP request through
 * the sandbox router opens one. Opened here after every start, in the background, so a sandbox
 * nobody has opened yet still counts down and sleeps after its idle timeout.
 */
export function openSleepSession(name: string): void {
  // Up to 2.5 min: the router appears only once socat is healthy (the tunnel is up), which can take a while
  primeSablierSession(name, 150).catch(() => {})
}

/** The prime of each sandbox's latest run: the event worker's and its create's are one */
const runPrimes = new Map<string, { key: string; done: Promise<boolean> }>()
/** Prime loops running at once, at most (a resync of many sandboxes) */
const PRIME_PARALLEL = 32
let priming = 0
const primeQueue: Array<() => void> = []

/**
 * Opens the session of a run of the sandbox once, whoever asks: the first ask starts it, every other of the same run
 * gets the same answer. Quick tries for ~10 s (a create waits for those), then slower ones up to ~2.5 min.
 */
export function primeRun(name: string, run: Run): Promise<boolean> {
  const key = `${run.incarnation}/${run.revision}`
  const known = runPrimes.get(name)
  if (known?.key === key) return known.done
  const entry = { key, done: Promise.resolve(false) }
  // Still the sandbox's latest run: a stop, a removal or a newer run ends it, also while it waits for a place
  const current = () => runPrimes.get(name) === entry
  runPrimes.set(name, entry)
  entry.done = (async () => {
    if (priming >= PRIME_PARALLEL) await new Promise<void>(resolve => primeQueue.push(resolve))
    if (!current()) { primeQueue.shift()?.(); return false } // its place goes to the next one
    priming++
    try {
      return await primeSablierSession(name, 40, 250).catch(() => false) || (current() && await primeSablierSession(name, 140, 1000).catch(() => false))
    } finally { priming--; primeQueue.shift()?.() }
  })()
  return entry.done
}

/** A removed or stopped sandbox's: what waits to prime its run gives up; a new run (or one of its name) primes anew */
export function forgetRunPrime(name: string): void { runPrimes.delete(name) }

export function removeDynamicConfig(name: string): void {
  const dir = process.env.TRAEFIK_DYNAMIC_DIR ?? '/app/traefik-dynamic'
  const file = path.join(dir, `sandbox-${name}.yml`)
  // Gone already is fine; any other error is thrown, so that a removal's forget is tried again, not ACKed with a route left
  try { fs.unlinkSync(file) } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err }
}

/** A stop of it, within which none of its session probes reaches its router: Sablier would start it again. */
export async function withoutProbes<T>(name: string, work: () => Promise<T>): Promise<T> {
  await cancelSablierPrime(name)
  try { return await work() } finally { sablierStopDone(name) }
}
