import { createHash } from 'node:crypto'

export type Outcome = 'ok' | 'denied' | 'failed'
export type Channel = 'api' | 'mcp' | 'script' | 'system'
export type Via = 'session' | 'token' | 'admin-token' | 'user-session' | 'one-time' | 'registry-password'
export interface Actor { sub: string; role?: 'user' | 'admin'; via?: Via; token_id?: string; scope?: string }
export interface Target { kind: string; name: string; owner?: string }
export type Detail = Record<string, string | number | boolean>
/** request: the id of the web's request that caused it (also in the executor's log) */
export interface EventInput { action: string; outcome: Outcome; status?: number; channel: Channel; actor: Actor; ip?: string; target?: Target; detail?: Detail; request?: string }
export interface AuditEvent extends EventInput { v: 1; seq: number; at: string; prev: string; hash: string }

export const ZERO_HASH = '0'.repeat(64)
export const SYSTEM: Actor = { sub: 'system' }
export const ANONYMOUS: Actor = { sub: 'anonymous' }

// JSON with object keys sorted at every level, no whitespace, undefined keys left out.
export function canonical(value: unknown): string {
  return JSON.stringify(sorted(value))
}

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value).sort()) out[key] = sorted((value as Record<string, unknown>)[key])
    return out
  }
  return value
}

export function hashOf(prev: string, withoutHash: Omit<AuditEvent, 'hash'>): string {
  return createHash('sha256').update(prev + '\n' + canonical(withoutHash)).digest('hex')
}

// 401, 403 and 423 (locked) are denied; any other status of 400 or more is failed.
export function outcomeOf(status: number): Outcome {
  if (status === 401 || status === 403 || status === 423) return 'denied'
  return status >= 400 ? 'failed' : 'ok'
}
