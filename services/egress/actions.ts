import { addAuditDetail, skipAuditEvent } from '../audit/context'
import { executor, systemCaller } from '../executor'
import type { EgressChange, OpOut } from '../executor/ops'
import type { Caller } from '../executor/types'
import { turns } from '../inTurn'
import type { Principal } from '../principal'
import { listSandboxDirs } from '../sandboxPaths'
import { parseTarget } from './addresses'
import { egressOffWhy, egressStatus, type EgressStatus } from './gateways'
import { ask, cleanReason, dropAllowed, hide, needsAdminIn, onlyWas, refusedOf, unhide, waitAgain, waitingOf, type Refused, type Waiting } from './seen'
import { requestAllowance } from './audit'
import { pingChanged, pingSettingsChanged } from './ping'
import { serverRanges } from './ranges'
import { allowOf, EgressError, gatewayWanted, MAX_REASON, mayAllow, messageOf, modeOf, NOT_FILTERED, only, readableNever, targetOf, text, wantOf } from './rules'
import { fixedNever, policyOf, settings, settingsProblem, writeSettings } from './settings'
import { cachedState, stateOf, type EgressState } from './state'

export * from './rules'

/**
 * What the egress routes do. Every check comes before anything is written; who may call which is the routes' (only a
 * browser session changes anything), what an owner may do here: never what only an admin gives (needsAdmin, shared with
 * the waiting list), never an admin's entry. The rules themselves are written by the executor (egress.change), which
 * checks again what it can; the waiting list, the admin's settings and the audit log are kept here.
 */
type Changed = OpOut<'egress.change'>

// One change of a sandbox's rules (or of the settings) at a time: what is checked is still so when it is written
const inTurn = turns()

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

/** A change carried out by the executor; what ran out meanwhile left the rules with it and waits again. */
async function change(name: string, caller: Caller, c: EgressChange): Promise<Changed> {
  const done = await executor().call(caller, 'egress.change', { name, change: c })
  for (const t of done.expired) waitAgain(name, t, 'expired')
  return done
}

/**
 * The entries whose time is over leave the sandbox's rules, and their addresses wait again (not a ping entry: what it
 * let out shows among the dropped). In the sandbox's turn.
 */
async function dropExpired(name: string): Promise<void> {
  const now = Date.now()
  // A look without a copy first: this is asked of every sandbox, and hardly ever finds one
  if (!cachedState(name)?.entries.some(e => e.until !== undefined && Date.parse(e.until) <= now)) return
  await change(name, systemCaller('egress'), { expire: true })
}

/** Every sandbox's, to be called every 20 seconds. A damaged settings file stops it until it is fixed. Never rejects. */
export async function expireEntries(): Promise<void> {
  if (settingsProblem()) return
  for (const { name } of listSandboxDirs()) {
    try { await inTurn(name, () => dropExpired(name)) } catch (err) {
      console.error(`[egress] ${name}: entries whose time is over could not be taken out (${messageOf(err)}); they allow nothing`)
    }
  }
}

/**
 * POST entries: {entries: [{host, port?} or {host, ping: true}], for?: '1h'}. An owner's entry never replaces an
 * admin's: both stay. Ping only an admin allows, never to a private address (the gateway is then told, ping.ts).
 */
export async function allow(name: string, who: Principal, body: Record<string, unknown>): Promise<void> {
  const { targets } = allowOf(body, who.role)
  await inTurn(name, async () => {
    settingsReadable(who.role === 'admin')
    await dropExpired(name)
    filteredState(name)
    const p = policyOf(name)
    readableNever(p)
    // A name too that resolved to a private address here: an owner's entry would open nothing (decide refuses it). Only
    // here are the names known; the rest is checked again where it is written
    mayAllow(targets, who.role, p, t => needsAdminIn(name, t, p))
    const { until } = await change(name, who, { allow: body })
    dropAllowed(name, targets.filter(t => !t.ping).map(t => t.host))
    addAuditDetail({ entries: counted(targets.map(text)), ...(until ? { for: '1h' } : {}) })
  })
  if (targets.some(t => t.ping)) void pingChanged(name)
}

/**
 * DELETE entries: {host, port?} or {host, ping: true}. The owner removes their own entry; an admin's only an admin.
 * Its address then waits again (waitAgain), unless something else allows it. false: there is no such entry (removed
 * already, in another window): done, with no event. Not a 404, whose text Traefik's not-found page would replace.
 */
export async function remove(name: string, who: Principal, body: Record<string, unknown>): Promise<boolean> {
  const t = wantOf(body)
  const removed = await inTurn(name, async () => {
    settingsReadable(who.role === 'admin')
    await dropExpired(name)
    try { await change(name, who, { remove: body }) } catch (err) {
      if (!(err instanceof EgressError) || err.status !== 404) throw err
      skipAuditEvent()
      return false
    }
    if (!t.ping) waitAgain(name, t, 'removed')
    addAuditDetail({ host: text(t) })
    return true
  })
  if (removed && t.ping) void pingChanged(name)
  return removed
}

/**
 * POST refuse: {host, port?}: off the waiting list, among the refused, until it is asked for again, allowed or
 * unrefused. The owner may also refuse a line only an admin could open: it is their sandbox, and they may not want it;
 * it then leaves the admin's waiting list too.
 */
export async function refuse(name: string, body: Record<string, unknown>, who?: Principal): Promise<void> {
  const t = targetOf(body)
  await inTurn(name, async () => {
    settingsReadable(who?.role === 'admin')
    filteredState(name)
    hide(name, t)
    addAuditDetail({ host: text(t) })
  })
}

/**
 * DELETE refuse: {host, port?}: the refusal is forgotten, nothing is opened: the next try waits again. Whoever may
 * refuse may do it, for a line only an admin could open too (it then waits in the admin's list again).
 * One that is not refused (forgotten already, in another window) is done too, with no event.
 */
export async function unrefuse(name: string, body: Record<string, unknown>, who?: Principal): Promise<void> {
  const t = targetOf(body)
  await inTurn(name, async () => {
    settingsReadable(who?.role === 'admin')
    filteredState(name)
    if (unhide(name, t)) addAuditDetail({ host: text(t) })
    else skipAuditEvent()
  })
}

/**
 * PATCH: {mode?, base_list?, private_open?}. Private open only by an admin and only in monitor mode; switching to block
 * ends it. Monitor by an owner only while the admin lets owners. The gateway is told of a new mode or private open;
 * when that fails the change stays (decide reads it) and the warning returned says so.
 */
export async function setMode(name: string, who: Principal, body: Record<string, unknown>): Promise<string | undefined> {
  modeOf(body, who.role)
  return inTurn(name, async () => {
    settingsReadable(who.role === 'admin')
    await dropExpired(name)
    const { warning, privateClosed } = await change(name, who, { mode: body })
    addAuditDetail({ ...body, ...(privateClosed ? { private_open: false } : {}) })
    return warning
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
export async function changeGateway(name: string, who: Principal, body: Record<string, unknown>): Promise<void> {
  addAuditDetail({ gateway: gatewayWanted(body, who.role) })
  await inTurn(name, () => change(name, who, { gateway: body }))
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
  return inTurn('settings/', async () => {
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
    // All of it, whatever changed: who may switch to monitor and the mode of a new sandbox too
    await executor().call(systemCaller('egress'), 'egress.setRanges', serverRanges())
    if (!repair && JSON.stringify(before) === JSON.stringify(after.never)) return []
    // Ping's sets hold no address of the never list (ping.ts): made anew, without the answer waiting for it
    void pingSettingsChanged()
    return executor().call(systemCaller('egress'), 'egress.applyAll', {})
  })
}

const WAITING_SHOWN = 1000

type Of<T> = T & { sandbox: string; owner: string }

/**
 * What only an admin can open, from every sandbox: the newest 1000 that wait, and the newest 1000 refused by hand;
 * more, refused_more: there are others.
 */
export function waitingForAdmin(): { waiting: Of<Waiting>[]; more: boolean; refused: Of<Refused>[]; refused_more: boolean } {
  const dirs = listSandboxDirs()
  const refused = dirs
    .flatMap(e => refusedOf(e.name).filter(x => x.needs === 'admin').map(x => ({ sandbox: e.name, owner: e.owner, ...x })))
    .sort((a, b) => b.at.localeCompare(a.at))
  const all = dirs
    .flatMap(e => waitingOf(e.name).filter(w => w.needs === 'admin' && !onlyWas(w)).map(w => ({ sandbox: e.name, owner: e.owner, ...w })))
    .sort((a, b) => b.last.localeCompare(a.last))
  return { waiting: all.slice(0, WAITING_SHOWN), more: all.length > WAITING_SHOWN, refused: refused.slice(0, WAITING_SHOWN), refused_more: refused.length > WAITING_SHOWN }
}
