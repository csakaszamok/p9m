import { addAuditDetail, skipAuditEvent } from '../audit/context'
import { listSandboxDirs } from '../sandboxPaths'
import { isAddress, parseTarget, type Target } from './addresses'
import { neverBroken, pingAddressOk, type Entry } from './decide'
import { applyMode, egressOffWhy, egressStatus, gatewayOf, type EgressStatus } from './gateways'
import { ask, cleanReason, dropAllowed, hide, needsAdminIn, onNeverList, onlyWas, waitAgain, waitingOf, type Waiting } from './seen'
import { requestAllowance } from './audit'
import { pingChanged, pingSettingsChanged } from './ping'
import { fixedNever, policyOf, settings, settingsProblem, writeSettings } from './settings'
import { cachedState, stateOf, writeState, type EgressState } from './state'

/**
 * What the egress routes do. Every check comes before anything is written; who may call which is the routes' (only a
 * browser session changes anything), what an owner may do here: never what only an admin gives (needsAdmin, shared with
 * the waiting list), never an admin's entry.
 */
export class EgressError extends Error {
  constructor(readonly status: number, message: string, readonly extra: Record<string, unknown> = {}) { super(message) }
}

export interface Who { sub: string; role: 'user' | 'admin' }

/** Entries in one call, and in a sandbox (the spec names no cap: this one is ours) */
export const AT_ONCE = 200
export const PER_SANDBOX = 500
const HOUR = 3600_000
const MAX_HOST = 300
export const MAX_REASON = 1000
/** Gateways told at once of a new never list */
const APPLY_AT_ONCE = 4

export const NOT_FILTERED = "This sandbox's outgoing traffic is not filtered: it has no rules to change"

/** A target, or a ping entry's (ping: true, no port) */
type Want = Target & { ping?: true }
const text = (t: Want) => t.ping ? `ping ${t.host}` : t.port === undefined ? t.host : `${t.host}:${t.port}`
const sameEntry = (e: Entry, t: Want) => e.host === t.host && e.port === t.port && !!e.ping === !!t.ping
const shown = (v: unknown) => String(v).slice(0, 100)
const messageOf = (err: unknown) => err instanceof Error ? err.message : String(err)

// One change of a sandbox's rules (or of the settings) at a time: each reads its file and writes it whole
const queues = new Map<string, Promise<unknown>>()
export function serial<T>(key: string, fn: () => T | Promise<T>): Promise<T> {
  const run = (queues.get(key) ?? Promise.resolve()).then(fn)
  const tail = run.then(() => {}, () => {})
  queues.set(key, tail)
  void tail.then(() => { if (queues.get(key) === tail) queues.delete(key) })
  return run
}

function only(b: Record<string, unknown>, keys: string[], what: string): void {
  if (Object.keys(b).some(k => !keys.includes(k))) throw new EgressError(400, `Send ${what}`)
}

/** {host, port?} as a target, normalised; 400 naming it when it is none. */
export function targetOf(x: unknown): Target {
  const b = x as Record<string, unknown> | null
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw new EgressError(400, 'An entry is {"host": "...", "port": 443}, the port optional')
  only(b, ['host', 'port'], 'an entry as {"host": "...", "port": 443}, the port optional')
  const ok = typeof b.host === 'string' && b.host.length <= MAX_HOST && !b.host.includes(':') && (b.port === undefined || (typeof b.port === 'number' && Number.isInteger(b.port)))
  const t = ok ? parseTarget(b.port === undefined ? b.host as string : `${b.host}:${b.port}`) : null
  if (!t) throw new EgressError(400, `Not a host, address or range (with a port from 1 to 65535): ${shown(b.host)}${b.port === undefined ? '' : `, port ${shown(b.port)}`}`)
  return t
}

/**
 * {host, port?} as targetOf reads it, or {host, ping: true}: ping to a name, *.name or one address (no port, no
 * range). 400 naming it when it is neither.
 */
export function wantOf(x: unknown): Want {
  const b = x as Record<string, unknown> | null
  if (!b || typeof b !== 'object' || Array.isArray(b) || !('ping' in b)) return targetOf(x)
  only(b, ['host', 'ping'], 'a ping entry as {"host": "...", "ping": true}, without a port')
  if (b.ping !== true) throw new EgressError(400, 'ping is true, or left out for connections')
  const t = targetOf({ host: b.host })
  if (t.host.includes('/')) throw new EgressError(400, `Ping goes to a name, *.name or one address, not a range: ${shown(b.host)}`)
  return { host: t.host, ping: true }
}

/** The sandbox's rules; 409 for one without (not filtered). */
function filteredState(name: string): EgressState {
  const s = stateOf(name)
  if (!s) throw new EgressError(409, NOT_FILTERED)
  return s
}

/** What a 503 says to anyone but the admin's browser session: nothing of the file, its path or what is wrong in it */
export const SETTINGS_UNAVAILABLE = "This server's outgoing traffic settings need its admin: nothing can be changed or asked for now. Try again later."

/**
 * 503 while data/egress.json is damaged: what is in force then is not what the admin's file says, so nothing changes.
 * full: the admin's browser session (allow, remove, refuse and mode are a session's only), who is told what is wrong:
 * the file's path and its error, which may quote the file. Anyone else, a sandbox's agent's token included: a fixed text.
 */
function settingsReadable(full: boolean): void {
  const problem = settingsProblem()
  if (problem) throw new EgressError(503, full ? problem : SETTINGS_UNAVAILABLE)
}

/** For the audit log: the count first, as a detail is cut at 512 characters (the list may be cut, the count never). */
const counted = (list: string[]) => `${list.length}: ${list.join(', ')}`

/** The policy, to judge what needs an admin; 503 when its never list cannot be read (decide refuses everything then). */
function readablePolicy(name: string) {
  const p = policyOf(name)
  if (neverBroken(p.never)) throw new EgressError(503, "The never list cannot be read (Purgatorium's log says why): every connection of every sandbox is refused until it is fixed, and nothing can be allowed now")
  return p
}

const live = (entries: Entry[], now: number) => entries.filter(e => e.until === undefined || Date.parse(e.until) > now)

/**
 * The entries whose time is over leave the sandbox's rules, and their addresses wait again (not a ping entry: what it
 * let out shows among the dropped). In the sandbox's queue, before anything else writes the rules (writeState leaves
 * such entries out without a word).
 */
function dropExpired(name: string): void {
  const now = Date.now()
  // A look without a copy first: this is asked of every sandbox, and hardly ever finds one
  if (!cachedState(name)?.entries.some(e => e.until !== undefined && Date.parse(e.until) <= now)) return
  const state = stateOf(name)!
  const over = state.entries.filter(e => e.until !== undefined && Date.parse(e.until) <= now)
  writeState(name, { ...state, entries: state.entries.filter(e => !over.includes(e)) })
  for (const e of over) if (!e.ping) waitAgain(name, e, 'expired')
}

/** Every sandbox's, to be called every 20 seconds. A damaged settings file stops it until it is fixed. Never rejects. */
export async function expireEntries(): Promise<void> {
  if (settingsProblem()) return
  for (const { name } of listSandboxDirs()) {
    try { await serial(name, () => dropExpired(name)) } catch (err) {
      console.error(`[egress] ${name}: entries whose time is over could not be taken out (${messageOf(err)}); they allow nothing`)
    }
  }
}

/**
 * POST entries: {entries: [{host, port?} or {host, ping: true}], for?: '1h'}. An owner's entry never replaces an
 * admin's: both stay. Ping only an admin allows, never to a private address (the gateway is then told, ping.ts).
 */
export async function allow(name: string, who: Who, body: Record<string, unknown>): Promise<void> {
  only(body, ['entries', 'for'], '{"entries": [{"host": "...", "port": 443}], "for": "1h"}, for optional')
  if (!Array.isArray(body.entries) || body.entries.length === 0 || body.entries.length > AT_ONCE) throw new EgressError(400, `entries: a list of 1 to ${AT_ONCE} {host, port?}`)
  if (body.for !== undefined && body.for !== '1h') throw new EgressError(400, 'for is "1h", or left out for an entry until it is removed')
  const targets = [...new Map(body.entries.map(wantOf).map(t => [text(t), t])).values()]
  const pings = targets.some(t => t.ping)
  if (pings && who.role !== 'admin') throw new EgressError(403, 'Only an admin allows ping')
  const role: Entry['role'] = who.role === 'admin' ? 'admin' : 'user'
  await serial(name, () => {
    settingsReadable(who.role === 'admin')
    dropExpired(name)
    const state = filteredState(name)
    const p = readablePolicy(name)
    for (const t of targets) {
      const where = { host: t.host, ...(t.port !== undefined ? { port: t.port } : {}), ...(t.ping ? { ping: true } : {}) }
      // A name too that resolved to a private address here: an owner's entry would open nothing (decide refuses it)
      if (!t.ping && role !== 'admin' && needsAdminIn(name, t, p)) throw new EgressError(403, 'An admin must allow this', where)
      if (onNeverList(t, p)) throw new EgressError(400, 'On the never list: nothing opens it (take it off the never list first)', where)
      if (t.ping && isAddress(t.host) && !pingAddressOk(t.host, p)) throw new EgressError(400, 'Ping goes to public addresses only: not to a private one or the host\'s', where)
    }
    const now = Date.now(), at = new Date(now).toISOString()
    const until = body.for === '1h' ? new Date(now + HOUR).toISOString() : undefined
    const kept = live(state.entries, now).filter(e => !(e.role === role && targets.some(t => sameEntry(e, t))))
    const entries = [...kept, ...targets.map(t => ({ host: t.host, ...(t.port !== undefined ? { port: t.port } : {}), ...(t.ping ? { ping: true as const } : {}), by: who.sub, role, at, ...(until ? { until } : {}) }))]
    if (entries.length > PER_SANDBOX) throw new EgressError(400, `At most ${PER_SANDBOX} entries in a sandbox: remove some first`)
    writeState(name, { ...state, entries })
    dropAllowed(name, targets.filter(t => !t.ping).map(t => t.host))
    addAuditDetail({ entries: counted(targets.map(text)), ...(until ? { for: '1h' } : {}) })
  })
  if (pings) void pingChanged(name)
}

/**
 * DELETE entries: {host, port?} or {host, ping: true}. The owner removes their own entry; an admin's only an admin.
 * Its address then waits again (waitAgain), unless something else allows it.
 */
export async function remove(name: string, who: Who, body: Record<string, unknown>): Promise<void> {
  const t = wantOf(body)
  await serial(name, () => {
    settingsReadable(who.role === 'admin')
    dropExpired(name)
    const state = filteredState(name)
    const same = state.entries.filter(e => sameEntry(e, t))
    if (!same.length) throw new EgressError(404, `No such entry: ${text(t)}`)
    const gone = who.role === 'admin' ? same : same.filter(e => e.role !== 'admin')
    if (!gone.length) throw new EgressError(403, 'An admin made this entry: only an admin removes it')
    writeState(name, { ...state, entries: state.entries.filter(e => !gone.includes(e)) })
    if (!t.ping) waitAgain(name, t, 'removed')
    addAuditDetail({ host: text(t) })
  })
  if (t.ping) void pingChanged(name)
}

/**
 * POST refuse: {host, port?}: off the waiting list until it is asked for again. The owner may also refuse a line only
 * an admin could open: it is their sandbox, and they may not want it; it then leaves the admin's list too.
 */
export async function refuse(name: string, body: Record<string, unknown>, who?: Who): Promise<void> {
  const t = targetOf(body)
  await serial(name, () => {
    settingsReadable(who?.role === 'admin')
    filteredState(name)
    hide(name, t)
    addAuditDetail({ host: text(t) })
  })
}

/**
 * PATCH: {mode?, base_list?, private_open?}. Private open only by an admin and only in monitor mode; switching to block
 * ends it. Monitor by an owner only while the admin lets owners. The gateway is told of a new mode or private open;
 * when that fails the change stays (decide reads it) and the warning returned says so.
 */
export async function setMode(name: string, who: Who, body: Record<string, unknown>): Promise<string | undefined> {
  only(body, ['mode', 'base_list', 'private_open'], '{"mode": "block" | "monitor", "base_list": true | false, "private_open": true | false}, each optional')
  if (!Object.keys(body).length) throw new EgressError(400, 'Nothing to change: send mode, base_list or private_open')
  if (body.mode !== undefined && body.mode !== 'block' && body.mode !== 'monitor') throw new EgressError(400, 'mode is block or monitor')
  if (body.base_list !== undefined && typeof body.base_list !== 'boolean') throw new EgressError(400, 'base_list is true or false')
  if (body.private_open !== undefined && typeof body.private_open !== 'boolean') throw new EgressError(400, 'private_open is true or false')
  if (body.private_open !== undefined && who.role !== 'admin') throw new EgressError(403, 'Only an admin sets private open')
  return serial(name, async () => {
    settingsReadable(who.role === 'admin')
    dropExpired(name)
    const state = filteredState(name)
    const mode = (body.mode as EgressState['mode'] | undefined) ?? state.mode
    if (mode === 'monitor' && state.mode !== 'monitor' && who.role !== 'admin' && !settings().ownersMayMonitor) throw new EgressError(403, 'Only an admin switches this sandbox to monitor mode')
    if (body.private_open === true && mode !== 'monitor') throw new EgressError(400, 'Private open is for monitor mode only')
    const was = state.privateOpen === true
    const open = mode === 'monitor' && ((body.private_open as boolean | undefined) ?? was)
    const { privateOpen: _, ...rest } = state
    writeState(name, { ...rest, mode, baseList: (body.base_list as boolean | undefined) ?? state.baseList, ...(open ? { privateOpen: true as const } : {}) })
    addAuditDetail({ ...body, ...(was && !open ? { private_open: false } : {}) })
    if ((mode === state.mode && open === was) || !gatewayOf(name)) return undefined
    try { await applyMode(name) } catch (err) {
      console.error(`[egress] ${name}: the gateway could not be told of its new mode (${messageOf(err)})`)
      return `The rules are saved and decide every connection, but the gateway could not be told (${messageOf(err)}): it takes the mode at its next start`
    }
    return undefined
  })
}

/**
 * POST requests: {host, port?, reason}. Opens nothing: the line waits for the owner (or an admin). Its event is written
 * only for a new request, and at most 50 a day for a sandbox (audit.ts): an agent may ask in a loop.
 */
export function request(name: string, body: Record<string, unknown>, full = false): ReturnType<typeof ask> {
  let written = false
  try {
    only(body, ['host', 'port', 'reason'], '{"host": "...", "port": 443, "reason": "..."}, the port optional')
    if (typeof body.reason !== 'string' || body.reason.length > MAX_REASON) throw new EgressError(400, `reason: why it is needed, at most ${MAX_REASON} characters`)
    const t = targetOf({ host: body.host, ...(body.port !== undefined ? { port: body.port } : {}) })
    settingsReadable(full)
    filteredState(name)
    const out = ask(name, t, body.reason, 'api')
    if (out === 'asked' && requestAllowance(name)) {
      written = true
      addAuditDetail({ host: text(t), reason: cleanReason(body.reason), by: 'api' })
    }
    return out
  } finally {
    // A call that asks nothing new writes no event, a refused body included: an agent may ask in a loop
    if (!written) skipAuditEvent()
  }
}

/**
 * PATCH {gateway}: No gateway, or back behind one (migration.ts setGateway). Only an admin, signed in (the route refuses
 * every token, as for private open); the body nothing else.
 */
export async function changeGateway(name: string, who: Who, body: Record<string, unknown>): Promise<void> {
  if (who.role !== 'admin') throw new EgressError(403, 'Only an admin takes a sandbox off its gateway or puts it back')
  only(body, ['gateway'], '{"gateway": true | false} alone')
  if (typeof body.gateway !== 'boolean') throw new EgressError(400, 'gateway is true or false')
  addAuditDetail({ gateway: body.gateway })
  // Imported here: migration.ts uses this module's queue
  const { setGateway } = await import('./migration')
  await setGateway(name, body.gateway)
}

export interface SettingsView { base: string[]; never: string[]; fixed_never: string[]; new_mode: 'block' | 'monitor'; owners_may_monitor: boolean; problem?: string; firewall: { status: EgressStatus; why?: string } }

/** The admin's settings; the fixed never ranges apart from the admin's own; whether the firewall works this run, and why not. */
export function settingsView(): SettingsView {
  const s = settings()
  // What is shown is what is in force: while the file is damaged, the settings read last (or nothing open at all)
  let fixed: string[] = [], problem = settingsProblem() ?? undefined
  try { fixed = fixedNever() } catch (err) { problem ??= `The never list cannot be read (${messageOf(err)}): every connection of every sandbox is refused until it is fixed` }
  const status = egressStatus(), why = egressOffWhy()
  const firewall = { status, ...(status !== 'active' && why ? { why } : {}) }
  return { base: s.base, never: s.never, fixed_never: fixed, new_mode: s.newMode, owners_may_monitor: s.ownersMayMonitor, ...(problem ? { problem } : {}), firewall }
}

/** Every sandbox with a gateway, a few at a time; one that fails does not stop the rest, and is in the list returned. */
async function applyAll(): Promise<Array<{ sandbox: string; error: string }>> {
  const names = listSandboxDirs().map(e => e.name).filter(n => gatewayOf(n) !== null)
  const failed: Array<{ sandbox: string; error: string }> = []
  let next = 0
  const worker = async () => {
    while (next < names.length) {
      const n = names[next++]
      try { await serial(n, () => applyMode(n)) } catch (err) {
        console.error(`[egress] ${n}: the gateway could not be told of the new never list (${messageOf(err)})`)
        failed.push({ sandbox: n, error: messageOf(err) })
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(APPLY_AT_ONCE, names.length) }, worker))
  return failed.sort((a, b) => a.sandbox.localeCompare(b.sandbox))
}

/** PUT settings: the whole of it. 400 naming a line that does not parse; a fixed never range given is left out. */
export async function saveSettings(body: Record<string, unknown>): Promise<Array<{ sandbox: string; error: string }>> {
  const keys = ['base', 'never', 'new_mode', 'owners_may_monitor']
  only(body, keys, '{"base": [...], "never": [...], "new_mode": "block" | "monitor", "owners_may_monitor": true | false}')
  if (keys.some(k => body[k] === undefined)) throw new EgressError(400, `Send all of ${keys.join(', ')}`)
  if (body.new_mode !== 'block' && body.new_mode !== 'monitor') throw new EgressError(400, 'new_mode is block or monitor')
  if (typeof body.owners_may_monitor !== 'boolean') throw new EgressError(400, 'owners_may_monitor is true or false')
  let fixed: string[] = []
  try { fixed = fixedNever() } catch { /* nothing to leave out */ }
  const never = Array.isArray(body.never) ? body.never.filter(n => !(typeof n === 'string' && fixed.includes(parseTarget(n)?.host ?? ''))) : body.never
  // A key no sandbox name can be (it has a slash)
  return serial('settings/', async () => {
    // A repair: what the gateways were given came from what was in force meanwhile (CLOSED, after a start with a
    // damaged file), whatever the never list now saved
    const repair = settingsProblem() !== null
    const before = settings().never
    try {
      writeSettings({ base: body.base as string[], never: never as string[], newMode: body.new_mode as 'block' | 'monitor', ownersMayMonitor: body.owners_may_monitor as boolean })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code) throw err
      throw new EgressError(400, messageOf(err))
    }
    const after = settings()
    addAuditDetail({ base: after.base.length, never: counted(after.never), new_mode: after.newMode, owners_may_monitor: after.ownersMayMonitor })
    if (!repair && JSON.stringify(before) === JSON.stringify(after.never)) return []
    // Ping's sets hold no address of the never list (ping.ts): made anew, without the answer waiting for it
    void pingSettingsChanged()
    return applyAll()
  })
}

const WAITING_SHOWN = 1000

/** What only an admin can open, from every sandbox: the newest 1000; more: there are others. */
export function waitingForAdmin(): { waiting: Array<Waiting & { sandbox: string; owner: string }>; more: boolean } {
  const all = listSandboxDirs()
    .flatMap(e => waitingOf(e.name).filter(w => w.needs === 'admin' && !onlyWas(w)).map(w => ({ sandbox: e.name, owner: e.owner, ...w })))
    .sort((a, b) => b.last.localeCompare(a.last))
  return { waiting: all.slice(0, WAITING_SHOWN), more: all.length > WAITING_SHOWN }
}
