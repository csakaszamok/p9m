import type { ServerRanges } from '../executor/ops'
import type { Policy } from './decide'
import { CLOSED, fixedNever, hostAddresses, settings, settingsClosed } from './settings'
import { cachedState } from './state'

/**
 * What the executor needs of the server and the admin's settings, worked out where the networks and data/egress.json
 * are (the web). closed: as policyOf's CLOSED, nothing that can be read says what is never allowed. Never throws.
 */
export function serverRanges(): ServerRanges {
  const { newMode, ownersMayMonitor, never } = settings()
  try {
    if (!settingsClosed()) return { never: [...new Set([...fixedNever(), ...never])], hostRanges: [...new Set(hostAddresses())], closed: false, newMode, ownersMayMonitor }
  } catch { /* the pool or EGRESS_NET cannot be read: policyOf says so in the log */ }
  return { never: [...CLOSED.never], hostRanges: [], closed: true, newMode, ownersMayMonitor }
}

/** The ranges the executor goes by. In one process with the web: always what they are now, so there is nothing to set. */
export const rangesStore: { get(): ServerRanges; set(r: ServerRanges): void } = { get: serverRanges, set: () => {} }

/** A sandbox's policy by these ranges, without the base list: for its gateway and for what may be added to its rules. */
export function policyBy(name: string, r: ServerRanges): Policy {
  if (r.closed) return CLOSED
  const state = cachedState(name)
  return { mode: state?.mode ?? 'block', privateOpen: state?.privateOpen === true, entries: state?.entries ?? [], base: [], never: r.never, hostRanges: r.hostRanges }
}
