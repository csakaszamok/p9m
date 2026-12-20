import fs from 'fs'
import path from 'path'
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

export function removeDynamicConfig(name: string): void {
  const dir = process.env.TRAEFIK_DYNAMIC_DIR ?? '/app/traefik-dynamic'
  const file = path.join(dir, `sandbox-${name}.yml`)
  try { fs.unlinkSync(file) } catch { /* already gone */ }
}

/** A stop of it, within which none of its session probes reaches its router: Sablier would start it again. */
export async function withoutProbes<T>(name: string, work: () => Promise<T>): Promise<T> {
  await cancelSablierPrime(name)
  try { return await work() } finally { sablierStopDone(name) }
}
