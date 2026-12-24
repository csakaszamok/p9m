import fs from 'node:fs'
import path from 'node:path'
import type { ServerRanges } from '../executor/ops'
import type { Policy } from './decide'
import { CLOSED, fixedNever, hostAddresses, settings, settingsClosed } from './settings'
import { cachedState, type EgressState } from './state'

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

export interface RangesStore { get(): ServerRanges; set(r: ServerRanges): void }

/** Where they are known (the web, the tests): always what they are now, so there is nothing to set */
const live: RangesStore = { get: serverRanges, set: () => {} }

/** What nothing has said yet: closed, as policyOf's CLOSED (nothing may be added, the base list holds) */
const CLOSED_RANGES: ServerRanges = { never: [...CLOSED.never], hostRanges: [], closed: true, newMode: 'block', ownersMayMonitor: false }

/**
 * The executor's own, apart from the web (which has the networks and data/egress.json): what the web last set
 * (egress.setRanges), kept in a file of the executor's, so a restart goes on with it before the web says it again.
 * Closed until anything was set.
 */
export function persistedRangesStore(file: string): RangesStore {
  let now: ServerRanges | null = null
  const valid = (r: unknown): r is ServerRanges => {
    const x = r as ServerRanges | null
    return !!x && Array.isArray(x.never) && Array.isArray(x.hostRanges) && typeof x.closed === 'boolean' && (x.newMode === 'block' || x.newMode === 'monitor') && typeof x.ownersMayMonitor === 'boolean'
  }
  return {
    get() {
      if (now) return now
      try { const r = JSON.parse(fs.readFileSync(file, 'utf8')); if (valid(r)) return (now = r) } catch { /* nothing kept yet */ }
      return CLOSED_RANGES
    },
    set(r) {
      now = r
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
        const tmp = `${file}.${process.pid}.tmp`
        fs.writeFileSync(tmp, JSON.stringify(r), { mode: 0o600 })
        fs.renameSync(tmp, file)
      } catch (err) { console.error('[egress] the ranges were not kept:', err instanceof Error ? err.message : err) }
    },
  }
}

let store: RangesStore = live

/** The executor's entry point: its own store (persistedRangesStore); null: the web's live one again */
export function useRangesStore(s: RangesStore | null): void {
  store = s ?? live
}

/** The ranges the executor goes by */
export const rangesStore: RangesStore = { get: () => store.get(), set: r => store.set(r) }

/** The rules a new sandbox behind a gateway starts with */
export const newState = (): EgressState => ({ mode: rangesStore.get().newMode, baseList: true, gateway: true, entries: [] })

/** A sandbox's policy by these ranges, without the base list: for its gateway and for what may be added to its rules. */
export const policyBy = (name: string, r: ServerRanges): Policy => policyWith(cachedState(name), r)

/** The same for a sandbox with this state */
export function policyWith(state: EgressState | null, r: ServerRanges): Policy {
  if (r.closed) return CLOSED
  return { mode: state?.mode ?? 'block', privateOpen: state?.privateOpen === true, entries: state?.entries ?? [], base: [], never: r.never, hostRanges: r.hostRanges }
}
