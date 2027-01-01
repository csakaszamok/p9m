import { InnerError, type InnerWhy } from './carry'

/**
 * What the executor and the reader (p9m-inner) say to each other: one line each way, then bytes. The executor asks
 * {op, name, owner, keys, args, by}; the answer's line is {"ok":true}, {why, cause} or {error}.
 */

export interface InnerKeys { ca: string; cert: string; key: string }
export type InnerOp = 'apps' | 'containers' | 'volumes' | 'working' | 'logs' | 'shell' | 'shellResize' | 'shellExit' | 'shellKill' | 'drop'
/** A sandbox, and what its Docker lets in. owner: whose, for the limits that are one user's */
export interface Asked { name: string; owner: string; keys: InnerKeys }
/** by: this start of the executor */
export interface Question extends Asked { op: InnerOp; args: Record<string, unknown>; by?: string }
export type FirstLine = { ok: true } | { why: InnerWhy; cause?: string } | { error: string; status?: 409 }

/** Of the answer's first line, and of an error's text in it */
export const LINE_MAX = 16 * 1024, TEXT_MAX = 2 * 1024
/**
 * The last byte of a list and of logs. A connection looks the same at the other end whether it was ended or its process
 * died: without this byte the rest is missing. No JSON has it in it
 */
export const END = 0

const WHYS: Record<InnerWhy, true> = { 'no web': true, 'no reader': true, timeout: true, refused: true, full: true, tls: true, 'too long': true, 'too slow': true }

/** Too much of something at once: a 409 for whoever asks */
export class TooMany extends Error {
  readonly status = 409
  override name = 'TooMany'
}

/** What went wrong, as the answer's line */
export function lineOf(err: unknown): FirstLine {
  if (err instanceof InnerError) {
    const cause: unknown = err.cause
    return { why: err.why, ...(typeof cause === 'string' ? { cause: cause.slice(0, 40) } : {}) }
  }
  const said: unknown = err instanceof Error ? err.message : err, text = typeof said === 'string' ? said : 'it gave no reason'
  return { error: text.length <= TEXT_MAX ? text : `${text.slice(0, TEXT_MAX - 1)}…`, ...(err instanceof TooMany ? { status: 409 as const } : {}) }
}

/** The answer's line read; null: it is not of its form */
export function readLine(line: string): FirstLine | null {
  let v: unknown
  try { v = JSON.parse(line) } catch { return null }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  const { ok, why, cause, error, status } = v as Record<string, unknown>
  if (ok === true) return { ok }
  if (typeof why === 'string' && Object.hasOwn(WHYS, why)) return { why: why as InnerWhy, ...(typeof cause === 'string' ? { cause: cause.slice(0, 40) } : {}) }
  if (typeof error === 'string') return { error: error.slice(0, TEXT_MAX), ...(status === 409 ? { status } : {}) }
  return null
}
