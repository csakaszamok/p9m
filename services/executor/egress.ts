import { turns } from '../inTurn'
import { allSandboxDirs, isNobodys, sandboxDir } from '../sandboxPaths'
import { isAddress, type Target } from '../egress/addresses'
import { onNeverList, pingAddressOk, pingUntil, privateTarget, type Entry } from '../egress/decide'
import { GATEWAY_SERVICE } from '../egress/envoyFile'
import { gatewayOf } from '../egress/gateways'
import { PING_FLUSH, PING_TIMEOUT_MAX_S, pingAddAll, pingDeleteAll, pingReplace } from '../egress/image'
import { policyBy, rangesStore } from '../egress/ranges'
import { allowOf, EgressError, gatewayWanted, HOUR, mayAllow, messageOf, modeOf, NOT_FILTERED, PER_SANDBOX, readableNever, sameEntry, text, wantOf } from '../egress/rules'
import { stateOf, type EgressState } from '../egress/state'
import { applyMode, writeState } from './egressFiles'
import type { EgressChange, OpOut, PingSet } from './ops'
import type { Caller } from './types'

type Changed = OpOut<'egress.change'>
interface Who { sub: string; role: Entry['role'] }

/** Gateways told at once of a new never list */
const APPLY_AT_ONCE = 4

// One at a time per sandbox: each reads its rules and writes them whole
const inTurn = turns()
export const serial = <T>(name: string, work: () => T | Promise<T>): Promise<T> => inTurn(name, async () => work())

const RETRY_MS = 20_000
const retrying = new Set<string>()

/** Again every 20 seconds, in the sandbox's turn, until its gateway is told (by whatever told it) or it is gone. A
 * sandbox made anew under its name meanwhile is told its own rules (applyMode reads them then), only if it needs them. */
function retryLater(name: string): void {
  if (retrying.has(name)) return
  retrying.add(name)
  const again = () => setTimeout(() => void serial(name, async () => {
    if (!sandboxDir(name) || !gatewayOf(name)) { retrying.delete(name); return }
    try { await applyMode(name) } catch { again(); return }
    retrying.delete(name)
    console.log(`[egress] ${name}: the gateway is told now`)
  }), RETRY_MS).unref()
  again()
}

/** applyMode; one that fails is also tried again later by itself. */
async function tellGateway(name: string): Promise<void> {
  try { await applyMode(name) } catch (err) {
    retryLater(name)
    throw err
  }
}

/** Its rules (409 without), apart the entries whose time is over, which the next write leaves out. */
function rulesNow(name: string, now: number): { state: EgressState; kept: Entry[]; expired: Target[] } {
  const state = stateOf(name)
  if (!state) throw new EgressError(409, NOT_FILTERED)
  const over = (e: Entry) => e.until !== undefined && !(Date.parse(e.until) > now)
  return {
    state,
    kept: state.entries.filter(e => !over(e)),
    expired: state.entries.filter(e => over(e) && !e.ping).map(e => ({ host: e.host, ...(e.port !== undefined ? { port: e.port } : {}) })),
  }
}

function allow(name: string, who: Who, body: Record<string, unknown>): Changed {
  const { targets, hour } = allowOf(body, who.role)
  const now = Date.now(), at = new Date(now).toISOString()
  const { state, kept, expired } = rulesNow(name, now)
  const p = policyBy(name, rangesStore.get())
  readableNever(p)
  mayAllow(targets, who.role, p, t => privateTarget(t, p) || onNeverList(t, p))
  const until = hour ? new Date(now + HOUR).toISOString() : undefined
  const entries = [
    ...kept.filter(e => !(e.role === who.role && targets.some(t => sameEntry(e, t)))),
    ...targets.map(t => ({ host: t.host, ...(t.port !== undefined ? { port: t.port } : {}), ...(t.ping ? { ping: true as const } : {}), by: who.sub, role: who.role, at, ...(until ? { until } : {}) })),
  ]
  if (entries.length > PER_SANDBOX) throw new EgressError(400, `At most ${PER_SANDBOX} entries in a sandbox: remove some first`)
  writeState(name, { ...state, entries }, now)
  return { expired, ...(until ? { until } : {}) }
}

function remove(name: string, who: Who, body: Record<string, unknown>): Changed {
  const t = wantOf(body)
  const now = Date.now()
  const { state, kept, expired } = rulesNow(name, now)
  const same = kept.filter(e => sameEntry(e, t))
  if (!same.length) throw new EgressError(404, `No such entry: ${text(t)}`)
  const gone = who.role === 'admin' ? same : same.filter(e => e.role !== 'admin')
  if (!gone.length) throw new EgressError(403, 'An admin made this entry: only an admin removes it')
  writeState(name, { ...state, entries: kept.filter(e => !gone.includes(e)) }, now)
  return { expired }
}

async function setMode(name: string, who: Who, body: Record<string, unknown>): Promise<Changed> {
  const b = modeOf(body, who.role)
  const now = Date.now()
  const { state, kept, expired } = rulesNow(name, now)
  const mode = b.mode ?? state.mode
  if (mode === 'monitor' && state.mode !== 'monitor' && who.role !== 'admin' && !rangesStore.get().ownersMayMonitor) throw new EgressError(403, 'Only an admin switches this sandbox to monitor mode')
  if (b.private_open === true && mode !== 'monitor') throw new EgressError(400, 'Private open is for monitor mode only')
  const was = state.privateOpen === true
  const open = mode === 'monitor' && (b.private_open ?? was)
  const { privateOpen: _, ...rest } = state
  writeState(name, { ...rest, mode, baseList: b.base_list ?? state.baseList, entries: kept, ...(open ? { privateOpen: true as const } : {}) }, now)
  const done: Changed = { expired, ...(was && !open ? { privateClosed: true as const } : {}) }
  // Asked for the mode it has too: its gateway may have missed it
  if ((b.mode === undefined && b.private_open === undefined) || !gatewayOf(name)) return done
  try { await tellGateway(name) } catch (err) {
    console.error(`[egress] ${name}: the gateway could not be told of its new mode (${messageOf(err)})`)
    return { ...done, warning: `The rules are saved and decide every connection, but the gateway could not be told (${messageOf(err)}): this is tried again every 20 seconds` }
  }
  return done
}

function expire(name: string): Changed {
  const now = Date.now()
  const { state, kept, expired } = rulesNow(name, now)
  if (kept.length !== state.entries.length) writeState(name, { ...state, entries: kept }, now)
  return { expired }
}

/**
 * One change of a sandbox's rules, checked here whatever the web checked. Who does it is the caller alone, a browser
 * session (no token changes rules); Purgatorium itself only drops what ran out.
 */
export async function changeRules(name: string, caller: Caller, change: EgressChange): Promise<Changed> {
  if (!change || typeof change !== 'object' || Object.keys(change).length !== 1) throw new EgressError(400, 'One change at a time')
  if (caller.role === 'system') {
    if (caller.task !== 'egress' || !('expire' in change)) throw new EgressError(403, 'Purgatorium itself changes no rules')
    return serial(name, () => expire(name))
  }
  if (caller.via !== 'session') throw new EgressError(403, 'Only a browser session changes outgoing traffic')
  const who: Who = { sub: caller.sub, role: caller.role === 'admin' ? 'admin' : 'user' }
  if ('allow' in change) return serial(name, () => allow(name, who, change.allow))
  if ('remove' in change) return serial(name, () => remove(name, who, change.remove))
  if ('mode' in change) return serial(name, () => setMode(name, who, change.mode))
  if ('gateway' in change) {
    const on = gatewayWanted(change.gateway, who.role)
    // Imported here: migration.ts uses this module's turns (setGateway takes the sandbox's)
    await (await import('../egress/migration')).setGateway(name, on)
    return { expired: [] }
  }
  throw new EgressError(400, 'No such change')
}

/**
 * Every sandbox with a gateway, a few at a time; one that fails does not stop the rest, and is in the list returned.
 * Those of the pool too, or the next one given would let out what the new list refuses; the list does not name them.
 */
export async function applyAll(): Promise<Array<{ sandbox: string; error: string }>> {
  const names = allSandboxDirs().map(e => e.name).filter(n => gatewayOf(n) !== null)
  const failed: Array<{ sandbox: string; error: string }> = []
  let next = 0
  const worker = async () => {
    while (next < names.length) {
      const n = names[next++]
      try { await serial(n, () => tellGateway(n)) } catch (err) {
        console.error(`[egress] ${n}: the gateway could not be told of the new never list (${messageOf(err)})`)
        if (!isNobodys(n)) failed.push({ sandbox: n, error: messageOf(err) })
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(APPLY_AT_ONCE, names.length) }, worker))
  return failed.sort((a, b) => a.sandbox.localeCompare(b.sandbox))
}

const PING_RUN_MS = 3000
const PING_OUTPUT = 64 * 1024

/**
 * The command for a change of the gateway's ping set. What goes in is checked against the sandbox's own rules: a public
 * address off the never list, with a live entry of an admin's for it, or for a name (which name gave the address only
 * the web knows), and no longer than that entry. What goes out is always let.
 */
export function pingCommand(name: string, set: PingSet, now = Date.now()): string[] {
  if ('flush' in set) return PING_FLUSH
  if ('delete' in set) return pingDeleteAll(set.delete)
  const p = policyBy(name, rangesStore.get())
  const at = new Date(now)
  const names = p.entries.filter(e => e.ping && e.role === 'admin' && !isAddress(e.host))
    .map(e => e.until === undefined ? Infinity : Date.parse(e.until)).filter(end => end > now)
  const list = ('replace' in set ? set.replace : set.add).map(e => {
    const end = Math.max(0, pingUntil({ address: e.ip }, p, at) ?? 0, ...names)
    if (end === 0 || !pingAddressOk(e.ip, p)) throw new EgressError(403, `Ping is not allowed to ${String(e.ip).slice(0, 50)}`)
    if (end === Infinity) return e
    return { ip: e.ip, timeoutS: Math.min(e.timeoutS ?? PING_TIMEOUT_MAX_S, Math.ceil((end - now) / 1000), PING_TIMEOUT_MAX_S) }
  })
  return 'replace' in set ? pingReplace(list) : pingAddAll(list)
}

/** Changes the set in the sandbox's gateway; throws for a failure (an exit code, no answer, an error). */
export async function setPing(name: string, set: PingSet): Promise<void> {
  const cmd = pingCommand(name, set)
  const { execRun } = await import('../docker')
  const r = await execRun(`${name}-${GATEWAY_SERVICE}`, cmd, { maxBytes: PING_OUTPUT, timeoutMs: PING_RUN_MS })
  if (r.code !== 0) throw new Error(`${cmd.slice(0, 3).join(' ')} ended with ${r.code}${r.stderr ? `: ${r.stderr.trim().slice(0, 200)}` : ''}`)
}

/** When its gateway last started, if it runs; null when it does not (or is not there) */
export async function gatewayStarted(name: string): Promise<string | null> {
  const { containerRunState } = await import('../docker')
  const s = await containerRunState(`${name}-${GATEWAY_SERVICE}`)
  return s?.running ? s.startedAt : null
}
