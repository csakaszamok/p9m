import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import type { Actor, Target } from './event'
import { requestAddress } from '../clientIp'

/** requestId: one per request, in every audit event it causes, the executor's too (X-P9m-Request) */
export interface AuditRequestContext { ip: string | null; channel: 'api' | 'mcp'; requestId?: string }
/** What one audited call's handler adds to its event. */
export interface AuditScratch { detail: Record<string, unknown>; actor?: Actor; target?: Target; skip?: true; action?: string }

// Two stores: the request (set once by the server or the MCP endpoint) and each audited call within it
const requests = new AsyncLocalStorage<AuditRequestContext>()
const calls = new AsyncLocalStorage<AuditScratch>()

export function runWithAuditContext<T>(ctx: AuditRequestContext, fn: () => T): T {
  return requests.run({ ip: ctx.ip, channel: ctx.channel, requestId: ctx.requestId ?? randomUUID() }, fn)
}

export function auditContext(): AuditRequestContext | undefined {
  return requests.getStore()
}

/** The address for an event: the request context's (an MCP tool call's request has none of its own), else the one server.ts put on the request. */
export function auditIp(req: Request): string | null {
  const ctx = requests.getStore()
  return ctx ? ctx.ip : requestAddress(req)
}

/** Runs one audited call with a fresh scratch (audited.ts). */
export function runAuditCall<T>(scratch: AuditScratch, fn: () => T): T {
  return calls.run(scratch, fn)
}

/** Merged into the current call's event (only the keys its table entry lists are kept); outside a call: ignored. */
export function addAuditDetail(detail: Record<string, unknown>): void {
  const s = calls.getStore()
  if (s) Object.assign(s.detail, detail)
}

/** For routes that identify the caller themselves. */
export function setAuditActor(actor: Actor): void {
  const s = calls.getStore()
  if (s) s.actor = actor
}

/** For a target only the handler knows (a new sandbox's full name, a token's id). */
export function setAuditTarget(target: Target): void {
  const s = calls.getStore()
  if (s) s.target = target
}

/** For a call that changed nothing worth an event (a repeated request); a thrown error is recorded all the same. */
export function skipAuditEvent(): void {
  const s = calls.getStore()
  if (s) s.skip = true
}

/** For a route that does two acts of their own: this call's event is this action, not its table entry's (OTHER_ACTIONS). */
export function setAuditAction(action: string): void {
  const s = calls.getStore()
  if (s) s.action = action
}
