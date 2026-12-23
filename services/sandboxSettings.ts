import fs from 'fs'
import { parseDuration } from './duration'
import { executor } from './executor'
import type { Caller } from './executor/types'
import { cleanPath, hostMountRoots, parseHostMountRoots, WHOLE_ROOT, MountError, mountsOf, ownTargets, readMounts, validateMount, type HostMount } from './hostMounts'
import { turns } from './inTurn'
import { openSleepSession, primeSablierSession } from './sleepSession'
import { composePathOf, type SleepSettings } from './sleepSettings'
import { sleepTimes } from './sleepTimes'

/** Changing a sandbox's settings, as the web does it: what is asked is checked, the executor writes it, its sleep session follows. */

/**
 * A running Sablier session keeps the expiry it was opened with (10 years while sleep was off) until a request
 * renews it: send one (as Reset does), and again while Traefik still serves the old middleware settings.
 */
export async function renewSession(name: string, idleTimeout: string | undefined): Promise<void> {
  const ms = idleTimeout && idleTimeout !== 'off' ? parseDuration(idleTimeout) : null
  if (ms === null) { await primeSablierSession(name, 3); return } // off: nothing to compare with
  const want = ms / 1000
  for (let i = 0; i < 10; i++) {
    await primeSablierSession(name, 3)
    const { stops_in } = await sleepTimes(name)
    // Just renewed with the new time: within a minute of it (shorter or longer than the old one alike)
    if (stops_in === null || Math.abs(stops_in - want) <= 60) return
    await new Promise(r => setTimeout(r, 1000))
  }
}

/** New sleep settings: all of them after the change. */
export async function setSleep(caller: Caller, name: string, changes: Partial<SleepSettings>): Promise<SleepSettings> {
  const { settings, renew } = await executor().call(caller, 'sandbox.setSleep', { name, changes })
  // The countdown should show the new time now, not after the next visit
  if (renew) await renewSession(name, settings.idle_timeout).catch(() => {})
  return settings
}

// One change of a sandbox's mounts at a time: the whole list is written, so the next must read what this one wrote
const inTurn = turns()

/** The sandbox container is made anew with them; one that ran counts down to sleep again, also when Docker refused them. */
async function setMounts(caller: Caller, name: string, status: string, mounts: HostMount[]): Promise<HostMount[]> {
  const madeAnew = () => { if (status === 'running') openSleepSession(name) }
  try {
    const now = await executor().call(caller, 'sandbox.setMounts', { name, mounts })
    madeAnew()
    return now
  } catch (err) {
    // 409: Docker refused them, and it was made anew as it had been. Any other refusal came before anything was done
    if (err instanceof MountError && err.status === 409) madeAnew()
    throw err
  }
}

/** Adds one mount (admin, HOST_MOUNT_ROOTS set): the new list. */
export async function addMount(caller: Caller, name: string, status: string, input: unknown): Promise<HostMount[]> {
  const roots = hostMountRoots()
  if (!roots.length && parseHostMountRoots(process.env.HOST_MOUNT_ROOTS).whole) throw new MountError(WHOLE_ROOT, 409)
  if (!roots.length) throw new MountError('host mounts are off on this server: set HOST_MOUNT_ROOTS to the host folders that may be mounted', 409)
  return inTurn(name, async () => {
    const text = fs.readFileSync(composePathOf(name), 'utf8')
    const existing = readMounts(text)
    const mount = validateMount(input, { roots, existing, own: ownTargets(text) })
    if (typeof mount === 'string') throw new MountError(mount, 400)
    return setMounts(caller, name, status, [...existing, mount])
  })
}

/**
 * Removes the mount on this target (also with the feature off: taking access away is always allowed): the new list, and
 * the others that went with it. deepSleep: it was asleep and has no containers since, as another of its mounts keeps it
 * from being made anew; why: what the list says of that.
 */
export async function removeMount(caller: Caller, name: string, status: string, target: string): Promise<{ mounts: HostMount[]; also: HostMount[]; deepSleep?: { why?: string } }> {
  return inTurn(name, async () => {
    const existing = mountsOf(name)
    const t = cleanPath(target) ?? target
    if (!existing.some(m => m.target === t)) throw new MountError(`no mount on ${target}`, 404)
    const rest = existing.filter(m => m.target !== t)
    const mounts = await setMounts(caller, name, status, rest)
    const also = rest.filter(m => !mounts.some(k => k.target === m.target))
    if (status === 'running' || status === 'deep_sleep') return { mounts, also }
    // The mount is gone either way: a list that fails now does not make it an error
    const [now] = await executor().call(caller, 'sandboxes.list', { name }).catch(() => [])
    return { mounts, also, ...(now?.status === 'deep_sleep' ? { deepSleep: now.not_moved ? { why: now.not_moved } : {} } : {}) }
  })
}
