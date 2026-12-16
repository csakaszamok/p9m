import fs from 'fs'
import path from 'path'
import { parseDuration } from '../duration'
import { eachLine } from '../../scripts/verify-audit.mjs'
import { lastEventOf } from './writer'

const MONTH_FILE = /^(\d{4})-(\d{2})\.jsonl$/
const DEFAULT_KEEP_MS = 365 * 86_400_000

export interface Pruned { file: string; first_seq: number; last_seq: number; last_hash: string }

/** AUDIT_KEEP: unset or empty is 365d, 'forever' is null (keep all), a duration is its milliseconds, anything else is 365d and invalid. */
export function parseKeep(raw: string | undefined): { ms: number | null; invalid: boolean } {
  const v = (raw ?? '').trim()
  if (v === '') return { ms: DEFAULT_KEEP_MS, invalid: false }
  if (v.toLowerCase() === 'forever') return { ms: null, invalid: false }
  const ms = parseDuration(v)
  return ms === null || ms <= 0 ? { ms: DEFAULT_KEEP_MS, invalid: true } : { ms, invalid: false }
}

/** The first and last seq and the last hash of a month file, read a line at a time; null when it holds no event. */
function summary(file: string): { first_seq: number; last_seq: number; last_hash: string } | null {
  let first: number | null = null, last = 0, hash = ''
  eachLine(file, text => {
    try {
      const e = JSON.parse(text)
      if (!e || !Number.isInteger(e.seq) || typeof e.hash !== 'string') return
      first ??= e.seq
      last = e.seq
      hash = e.hash
    } catch { /* a torn line: the last whole one counts */ }
  })
  return first === null ? null : { first_seq: first, last_seq: last, last_hash: hash }
}

/**
 * Removes the month files whose whole month ended more than keepMs before now (UTC); never the current month's, never
 * the newest file that holds an event, nor any after it (the writer's head is there, and the clock may be wrong: a newer
 * file may be empty, or named ahead of the clock). Returns what was removed.
 * A file that cannot be read, holds no event or cannot be removed is logged and left.
 */
export function pruneAudit(dir: string, keepMs: number | null, now: Date): Pruned[] {
  if (keepMs === null || !(keepMs > 0)) return []
  let names: string[]
  try { names = fs.readdirSync(dir) } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') log(`cannot prune ${dir}`, err)
    return []
  }
  const months = names.filter(n => validMonth(MONTH_FILE.exec(n))).sort()
  // The newest file whose last line is an event (read from its end); with none, the newest file
  let head = months.length - 1
  for (let i = months.length - 1; i >= 0; i--) if (lastEventOf(path.join(dir, months[i]))) { head = i; break }
  const removed: Pruned[] = []
  for (const name of months.slice(0, Math.max(0, head))) {
    const m = MONTH_FILE.exec(name)!
    const end = Date.UTC(+m[1], +m[2], 1)                       // the first instant of the next month
    if (now.getTime() - end <= keepMs || end > now.getTime()) continue
    const file = path.join(dir, name)
    try {
      const s = summary(file)
      if (!s) { log(`cannot prune ${name}`, new Error('no readable event')); continue }
      fs.unlinkSync(file)
      removed.push({ file: name, ...s })
    } catch (err) {
      log(`cannot prune ${name}`, err)
    }
  }
  return removed
}

function validMonth(m: RegExpExecArray | null): boolean {
  return !!m && +m[1] >= 1970 && +m[2] >= 1 && +m[2] <= 12
}

function log(what: string, err: unknown): void {
  try { console.error(`[audit] ${what}: ${err instanceof Error ? err.message : String(err)}`) } catch { /* never mind */ }
}
