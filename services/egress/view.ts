import { executor } from '../executor'
import type { Principal } from '../principal'
import { readRuntime } from '../runtimeLoader'
import { egressOffWhy, egressStatus, gatewayOf } from './gateways'
import type { DroppedLine } from './dropped'
import { destinationsOf, namesFor, refusedOf, waitingCount, waitingOf, type Destination, type Refused, type Waiting } from './seen'
import { settings } from './settings'
import { cachedState, stateOf } from './state'

/** names: those the sandbox itself looked up for the address (seen.ts), left out when there are none */
export type Dropped = DroppedLine & { names?: string[] }

/**
 * A sandbox's outgoing traffic as its panel, a token and MCP see it. filtered: 'yes'; 'no-gateway' (the admin took it
 * off); 'off' (the firewall is off for this run: egressStatus); 'not-yet' (made before the firewall, the upgrade has not
 * reached it, also while the firewall is wanted but not ready); 'runtime' (a custom runtime without the gateway). Who made an entry is never told: by_admin only.
 * off_why: why the firewall is off (egressOffWhy), to an admin only: an owner is not told the server's details.
 */
export interface EgressView {
  filtered: 'yes' | 'no-gateway' | 'off' | 'not-yet' | 'runtime'
  off_why?: string
  mode: 'block' | 'monitor'; private_open: boolean; base_list: { on: boolean; entries: string[] }
  /** ping: an admin's entry that lets ping to host through, not connections */
  entries: { host: string; port?: number; ping?: true; until?: string; by_admin: boolean }[]
  waiting: Waiting[]
  /** Refused by hand (the Refuse button), with the tries since */
  refused: Refused[]
  destinations: Destination[]; may: { change: boolean; monitor: boolean; admin: boolean }
  /** What the gateway dropped by its own rules (dropped.ts): in GET's view only (egressViewRead), left out when it cannot be read */
  dropped?: Dropped[]
}

/** Whether a sandbox of this runtime gets the gateway: one made before runtimes existed ("") does, after the upgrade. */
function runtimeFiltered(runtime: string): boolean {
  if (runtime === '') return true
  try { return readRuntime(runtime).egress !== undefined } catch { return false }
}

function filteredOf(name: string, runtime: string, hasState: boolean, gatewayOn: boolean): EgressView['filtered'] {
  // Wanted but not ready (pending) is not off: what has a gateway is closed meanwhile, what has none waits for it
  const on = egressStatus() !== 'off'
  if (!hasState) return !runtimeFiltered(runtime) ? 'runtime' : on ? 'not-yet' : 'off'
  if (gatewayOf(name)) return 'yes'
  return !gatewayOn ? 'no-gateway' : on ? 'not-yet' : 'off'
}

export function egressView(name: string, runtime: string, p: Principal): EgressView {
  const state = stateOf(name)
  const filtered = filteredOf(name, runtime, state !== null, state?.gateway !== false)
  const change = p.via === 'session' && state !== null
  const may = { change, monitor: change && (p.role === 'admin' || settings().ownersMayMonitor), admin: change && p.role === 'admin' }
  const why = filtered === 'off' && p.role === 'admin' ? egressOffWhy() : null
  const offWhy = why ? { off_why: why } : {}
  // Without rules nothing is in force: the internet is as open as it was, nothing waits, nothing was seen
  if (!state) return { filtered, ...offWhy, mode: 'monitor', private_open: false, base_list: { on: false, entries: [] }, entries: [], waiting: [], refused: [], destinations: [], may }
  const now = Date.now()
  return {
    filtered,
    ...offWhy,
    mode: state.mode,
    private_open: state.privateOpen === true,
    base_list: { on: state.baseList, entries: settings().base },
    entries: state.entries.filter(e => e.until === undefined || Date.parse(e.until) > now)
      .map(e => ({ host: e.host, ...(e.port !== undefined ? { port: e.port } : {}), ...(e.ping ? { ping: true as const } : {}), ...(e.until !== undefined ? { until: e.until } : {}), by_admin: e.role === 'admin' })),
    waiting: waitingOf(name),
    refused: refusedOf(name),
    destinations: destinationsOf(name),
    may,
  }
}

/** GET's view: egressView, and what a filtered sandbox's gateway dropped when it can be read (dropped.ts). */
export async function egressViewRead(name: string, runtime: string, p: Principal): Promise<EgressView> {
  const v = egressView(name, runtime, p)
  if (v.filtered !== 'yes') return v
  const lines = await executor().call(p, 'egress.dropped', { name })
  if (!lines) return v
  const dropped = lines.map(l => {
    const names = namesFor(name, l.address)
    return names.length ? { ...l, names } : l
  })
  return { ...v, dropped }
}

/** For the sandbox list: its mode and how many lines wait; undefined for a sandbox without rules. */
export function egressBrief(name: string): { mode: 'block' | 'monitor'; waiting: number } | undefined {
  const s = cachedState(name)
  return s ? { mode: s.mode, waiting: waitingCount(name) } : undefined
}
