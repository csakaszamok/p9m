import { isAddress, parseTarget, type Target } from './addresses'
import { neverBroken, onNeverList, pingAddressOk, type Entry, type Policy } from './decide'

/**
 * A change of a sandbox's outgoing rules: what a body may hold and what nobody (or no owner) may be given. Read by the
 * web (actions.ts), which answers the caller, and again by the executor (services/executor/egress.ts), which writes.
 */
export class EgressError extends Error {
  constructor(readonly status: number, message: string, readonly extra: Record<string, unknown> = {}) { super(message) }
}

/** Entries in one call, and in a sandbox (the spec names no cap: this one is ours) */
export const AT_ONCE = 200
export const PER_SANDBOX = 500
export const HOUR = 3600_000
const MAX_HOST = 300
export const MAX_REASON = 1000

export const NOT_FILTERED = "This sandbox's outgoing traffic is not filtered: it has no rules to change"

/** A target, or a ping entry's (ping: true, no port) */
export type Want = Target & { ping?: true }
export const text = (t: Want) => t.ping ? `ping ${t.host}` : t.port === undefined ? t.host : `${t.host}:${t.port}`
export const sameEntry = (e: Entry, t: Want) => e.host === t.host && e.port === t.port && !!e.ping === !!t.ping
const shown = (v: unknown) => String(v).slice(0, 100)
export const messageOf = (err: unknown) => err instanceof Error ? err.message : String(err)

export function only(b: Record<string, unknown>, keys: string[], what: string): void {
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

/** {entries: [{host, port?} or {host, ping: true}], for?: '1h'}: the targets, each once. Ping only an admin allows. */
export function allowOf(body: Record<string, unknown>, role: Entry['role']): { targets: Want[]; hour: boolean } {
  only(body, ['entries', 'for'], '{"entries": [{"host": "...", "port": 443}], "for": "1h"}, for optional')
  if (!Array.isArray(body.entries) || body.entries.length === 0 || body.entries.length > AT_ONCE) throw new EgressError(400, `entries: a list of 1 to ${AT_ONCE} {host, port?}`)
  if (body.for !== undefined && body.for !== '1h') throw new EgressError(400, 'for is "1h", or left out for an entry until it is removed')
  const targets = [...new Map(body.entries.map(wantOf).map(t => [text(t), t])).values()]
  if (targets.some(t => t.ping) && role !== 'admin') throw new EgressError(403, 'Only an admin allows ping')
  return { targets, hour: body.for === '1h' }
}

/** 503 when the never list cannot be read (decide refuses everything then): nothing can be judged. */
export function readableNever(p: Policy): void {
  if (neverBroken(p.never)) throw new EgressError(503, "The never list cannot be read (Purgatorium's log says why): every connection of every sandbox is refused until it is fixed, and nothing can be allowed now")
}

/** Throws for the first target that this role cannot allow here; needsAdmin: what an owner's entry may not open. */
export function mayAllow(targets: Want[], role: Entry['role'], p: Policy, needsAdmin: (t: Target) => boolean): void {
  for (const t of targets) {
    const where = { host: t.host, ...(t.port !== undefined ? { port: t.port } : {}), ...(t.ping ? { ping: true } : {}) }
    if (!t.ping && role !== 'admin' && needsAdmin(t)) throw new EgressError(403, 'An admin must allow this', where)
    if (onNeverList(t, p)) throw new EgressError(400, 'On the never list: nothing opens it (take it off the never list first)', where)
    if (t.ping && isAddress(t.host) && !pingAddressOk(t.host, p)) throw new EgressError(400, 'Ping goes to public addresses only: not to a private one or the host\'s', where)
  }
}

export interface ModeChange { mode?: 'block' | 'monitor'; base_list?: boolean; private_open?: boolean }

/** {mode?, base_list?, private_open?}, at least one. Private open only an admin sets. */
export function modeOf(body: Record<string, unknown>, role: Entry['role']): ModeChange {
  only(body, ['mode', 'base_list', 'private_open'], '{"mode": "block" | "monitor", "base_list": true | false, "private_open": true | false}, each optional')
  if (!Object.keys(body).length) throw new EgressError(400, 'Nothing to change: send mode, base_list or private_open')
  if (body.mode !== undefined && body.mode !== 'block' && body.mode !== 'monitor') throw new EgressError(400, 'mode is block or monitor')
  if (body.base_list !== undefined && typeof body.base_list !== 'boolean') throw new EgressError(400, 'base_list is true or false')
  if (body.private_open !== undefined && typeof body.private_open !== 'boolean') throw new EgressError(400, 'private_open is true or false')
  if (body.private_open !== undefined && role !== 'admin') throw new EgressError(403, 'Only an admin sets private open')
  return body as ModeChange
}

/** {gateway} alone, an admin's. */
export function gatewayWanted(body: Record<string, unknown>, role: Entry['role']): boolean {
  if (role !== 'admin') throw new EgressError(403, 'Only an admin takes a sandbox off its gateway or puts it back')
  only(body, ['gateway'], '{"gateway": true | false} alone')
  if (typeof body.gateway !== 'boolean') throw new EgressError(400, 'gateway is true or false')
  return body.gateway
}
