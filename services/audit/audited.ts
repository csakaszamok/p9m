import { getPrincipal } from '../principal'
import { ANONYMOUS, outcomeOf } from './event'
import type { Actor, Detail, EventInput, Target } from './event'
import { entryFor } from './actions'
import type { ActionEntry } from './actions'
import { auditContext, auditIp, runAuditCall } from './context'
import type { AuditScratch } from './context'
import { recordEvent, recordUnauthenticated } from './index'
import { sandboxOwner } from './owner'

export type Handler = (req: Request) => Response | Promise<Response>

type Audited = Exclude<ActionEntry, { audit: false }>

const MAX_LENGTH = 512

/** Only the allowed keys with a string, number or boolean value; strings cut to 512 characters (… marks a cut). */
export function cleanDetail(raw: Record<string, unknown>, allowed: string[]): Detail {
  const out: Detail = {}
  for (const key of allowed) {
    if (!Object.hasOwn(raw, key)) continue
    const v = raw[key]
    if (typeof v === 'string') out[key] = cut(v)
    else if ((typeof v === 'number' && Number.isFinite(v)) || typeof v === 'boolean') out[key] = v
  }
  return out
}

/**
 * The handler, recording one event per call as the route's ACTIONS entry says. Never reads the body; returns the
 * handler's own Response (or error), without waiting for the write. A synchronous handler stays synchronous.
 */
export function audited<H extends Handler>(route: string, handler: H): (req: Request) => ReturnType<H> {
  const wrapped = (req: Request): Response | Promise<Response> => {
    const entry = entryFor(route)
    if (!entry || 'audit' in entry) return handler(req)

    const how = entry.actor ?? 'principal'
    const actor = how === 'principal' ? principalActor(req) : ANONYMOUS
    const name = entry.target?.param ? paramOf(route, req, entry.target.param) : undefined
    const sandbox = entry.target?.kind === 'sandbox' && name !== undefined
    // Read before the handler may delete the sandbox; a GET deletes nothing, so it reads it only for an event it writes
    const ownerBefore = sandbox && req.method !== 'GET' ? sandboxOwner(name) : undefined

    const scratch: AuditScratch = { detail: {} }
    // A thrown error (no status) is always recorded; a status only when the entry's only() wants it
    const done = (status?: number): void => {
      if (status === undefined || (!scratch.skip && wanted(entry, status, req))) write(entry, req, scratch, actor, status, target())
    }
    let out: Response | Promise<Response>
    try {
      out = runAuditCall(scratch, () => handler(req))
    } catch (err) {
      done()
      throw err
    }
    if (out instanceof Response) { done(out.status); return out }
    return Promise.resolve(out).then(res => { done(res.status); return res }, (err: unknown) => { done(); throw err })

    function target(): Target | undefined {
      const set = scratch.target
      if (set) {
        // A sandbox the handler named (a create): its folder exists only now
        if (set.kind !== 'sandbox' || set.owner) return set
        const owner = sandboxOwner(set.name)
        return owner ? { ...set, owner } : set
      }
      if (!entry || 'audit' in entry || !entry.target || name === undefined) return undefined
      const owner = sandbox ? ownerBefore ?? sandboxOwner(name) : undefined
      return owner ? { kind: entry.target.kind, name, owner } : { kind: entry.target.kind, name }
    }
  }
  return wrapped as (req: Request) => ReturnType<H>
}

// The entry's only(status, url); a predicate that throws counts as yes (the event is kept, the request untouched)
function wanted(entry: Audited, status: number, req: Request): boolean {
  try { return !entry.only || entry.only(status, new URL(req.url)) } catch { return true }
}

const cut = (s: string): string => s.length > MAX_LENGTH ? s.slice(0, MAX_LENGTH) + '…' : s

function write(entry: Audited, req: Request, scratch: AuditScratch, actor: Actor, status: number | undefined, target: Target | undefined): void {
  try {
    const ctx = auditContext()
    const ip = auditIp(req)
    const detail = cleanDetail(scratch.detail, entry.detail ?? [])
    const who = scratch.actor ?? actor
    const event: EventInput = {
      action: scratch.action ?? entry.action,
      outcome: status === undefined ? 'failed' : outcomeOf(status),
      channel: ctx?.channel ?? 'api',
      actor: who,
    }
    if (status !== undefined) event.status = status
    if (ip) event.ip = cut(ip)
    if (target) event.target = target
    if (Object.keys(detail).length) event.detail = detail
    if (ctx?.requestId) event.request = ctx.requestId
    // Nobody identified: anyone on the internet can send such requests, so they are limited
    if (who.sub === ANONYMOUS.sub) recordUnauthenticated(event)
    else void recordEvent(event)
  } catch { /* an audit failure never fails the request */ }
}

// The caller as the request's credentials show it, read before the handler runs (a token may revoke itself)
function principalActor(req: Request): Actor {
  try {
    const p = getPrincipal(req)
    if (!p) return ANONYMOUS
    const actor: Actor = { sub: p.sub, role: p.role, via: p.via }
    if (p.tokenId) actor.token_id = p.tokenId
    if (p.sandbox) actor.scope = p.sandbox
    return actor
  } catch {
    return ANONYMOUS
  }
}

// The value of [param] in the request's path, matched segment by segment against the route ('POST sandboxes/[name]/stop')
function paramOf(route: string, req: Request, param: string): string | undefined {
  try {
    const pattern = route.slice(route.indexOf(' ') + 1).split('/')
    const parts = new URL(req.url).pathname.split('/').filter(Boolean)
    if (parts.length !== pattern.length) return undefined
    if (pattern.some((seg, i) => !seg.startsWith('[') && seg !== parts[i])) return undefined
    const i = pattern.indexOf(`[${param}]`)
    if (i >= 0) return decodeURIComponent(parts[i]).slice(0, MAX_LENGTH)
  } catch { /* a malformed path: no name */ }
  return undefined
}
