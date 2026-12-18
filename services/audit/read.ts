import fs from 'fs'
import path from 'path'
import readline from 'readline'
import type { AuditEvent, Outcome } from './event'

export interface AuditFilter {
  from?: string; to?: string; actor?: string; action?: string; target?: string; owner?: string; outcome?: Outcome; ip?: string
  /** contains: actor, action, target, owner and ip match any part of the value, case ignored; a value in "quotes" the whole */
  match?: 'contains'
  /** hide: without the successful looks at the log itself (VIEWS), unless action names audit */
  views?: 'hide'
  /** Not from the query: what the sandbox route lets its caller see; exact whatever match says */
  scope?: { kind: string; name: string; owner?: string }
}

/**
 * What an admin did that a sandbox's owner is told only as "an admin": the lock and the outgoing rules (an owner sees
 * by_admin there, never who). Other admin acts show who, as before.
 */
const ADMIN_UNNAMED = (action: string) => action.startsWith('egress.') || action === 'sandbox.lock' || action === 'sandbox.unlock'

/** Whether this event's actor is hidden from `viewer`, a sandbox's owner who is not the admin. */
export function unnamedFor(e: AuditEvent, viewer: string): boolean {
  return e.actor.role === 'admin' && e.actor.sub.toLowerCase() !== viewer.toLowerCase() && ADMIN_UNNAMED(e.action)
}

/** The event as `viewer` sees it: an unnamed admin as the role only, without the address. */
export function shownTo(e: AuditEvent, viewer: string): AuditEvent {
  if (!unnamedFor(e, viewer)) return e
  const { ip: _ip, ...rest } = e
  return { ...rest, actor: { role: 'admin' } as AuditEvent['actor'] }
}

/** Looks at the log, which views=hide leaves out; an export is not one: the events leave the server */
const VIEWS = ['audit.read', 'audit.verify', 'sandbox.audit.read']

const MONTH_FILE = /^\d{4}-\d{2}\.jsonl$/
const MAX_VALUE = 200
const MAX_LIMIT = 500
const DEFAULT_LIMIT = 100
const TEXT_KEYS = ['actor', 'action', 'target', 'owner', 'ip'] as const
const OUTCOMES: Outcome[] = ['ok', 'denied', 'failed']
/** The order the filter is written in (an event's detail, the download's name) */
const KEYS = ['from', 'to', 'actor', 'action', 'target', 'owner', 'outcome', 'ip', 'match', 'views'] as const

/** from/to: ISO times (a date alone: from its start, to its end); action is a prefix when it ends with '.', else exact. */
export function parseFilter(q: URLSearchParams): AuditFilter | { error: string } {
  const f: AuditFilter = {}
  for (const key of ['from', 'to'] as const) {
    const raw = q.get(key)?.trim()
    if (!raw) continue
    const t = timeOf(raw, key === 'to')
    if (t === null) return { error: `${key}: not a date or ISO time` }
    f[key] = t
  }
  if (f.from && f.to && f.from > f.to) return { error: 'from is after to' }
  for (const key of TEXT_KEYS) {
    const v = q.get(key)?.trim()
    if (!v) continue
    if (v.length > MAX_VALUE) return { error: `${key}: longer than ${MAX_VALUE} characters` }
    f[key] = v
  }
  const outcome = q.get('outcome')?.trim()
  if (outcome) {
    if (!OUTCOMES.includes(outcome as Outcome)) return { error: 'outcome: ok, denied or failed' }
    f.outcome = outcome as Outcome
  }
  const match = q.get('match')?.trim()
  if (match && match !== 'exact' && match !== 'contains') return { error: 'match: exact or contains' }
  if (match === 'contains') f.match = match
  const views = q.get('views')?.trim()
  if (views && views !== 'show' && views !== 'hide') return { error: 'views: show or hide' }
  if (views === 'hide') f.views = views
  return f
}

function timeOf(raw: string, endOfDay: boolean): string | null {
  // A + not encoded in the query arrives as a space: 2026-11-05T10:00:00 02:00
  raw = raw.replace(/ (\d{2}:?\d{2})$/, '+$1')
  if (!/^\d{4}-\d{2}-\d{2}/.test(raw)) return null
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(raw)
  const d = new Date(dateOnly ? `${raw}T00:00:00.000Z` : raw)
  if (Number.isNaN(d.getTime())) return null
  // new Date() rolls 2026-02-31 over into March: a date that does not exist is refused
  if (dateOnly && d.toISOString().slice(0, 10) !== raw) return null
  return new Date(d.getTime() + (dateOnly && endOfDay ? 86_400_000 - 1 : 0)).toISOString()
}

/** Events a page at most over MCP: a tool's answer is cut beyond 100 000 bytes, which would break its JSON */
export const MCP_LIMIT = 100

type Parameter = { name: string; in: 'query'; description: string; schema: { type: 'string' | 'integer' } }
const q = (name: string, description: string, type: 'string' | 'integer' = 'string'): Parameter => ({ name, in: 'query', description, schema: { type } })
/** The filters and paging as OpenAPI parameters (the MCP tools' input), for the routes that read the log. */
export const AUDIT_PARAMETERS: Record<string, Parameter> = {
  from: q('from', 'From this ISO time or date (UTC)'),
  to: q('to', 'Up to this ISO time, or the end of this date (UTC)'),
  actor: q('actor', 'Who: an e-mail, admin, system or anonymous'),
  action: q('action', 'An action (token.create), or a prefix ending with a dot (token.)'),
  target: q('target', "The target's name, e.g. a sandbox's full name"),
  owner: q('owner', "The target's owner when the event was recorded"),
  outcome: q('outcome', 'ok, denied or failed'),
  ip: q('ip', 'The address the request came from'),
  match: q('match', 'exact (default), or contains: actor, action, target, owner and ip match any part of the value, case ignored; a value in "quotes" the whole'),
  views: q('views', 'show (default), or hide: without the successful reads and checks of the audit log itself, unless action names audit'),
  before: q('before', 'Only events with a seq below this (the next page)', 'integer'),
  limit: q('limit', `Events per page, 1 to 500 (default 100); over MCP at most ${MCP_LIMIT}: ask for the next page with before`, 'integer'),
}

/** before (a seq) and limit (1..500, default 100) from the query. */
export function parsePage(q: URLSearchParams): { before?: number; limit: number } | { error: string } {
  const page: { before?: number; limit: number } = { limit: DEFAULT_LIMIT }
  const limit = q.get('limit')
  if (limit !== null) {
    if (!/^\d+$/.test(limit) || +limit < 1 || +limit > MAX_LIMIT) return { error: `limit: 1 to ${MAX_LIMIT}` }
    page.limit = +limit
  }
  const before = q.get('before')
  if (before !== null) {
    if (!/^\d{1,15}$/.test(before) || +before < 1) return { error: 'before: a seq' }
    page.before = +before
  }
  return page
}

/** The filter as one short line, for the audit event of a read. */
export function filterText(f: AuditFilter): string {
  return KEYS.filter(k => f[k] !== undefined).map(k => `${k}=${f[k]}`).join('&')
}

/** match=contains: part of the value, or with the wanted text in quotes the whole value; case ignored */
function contains(value: string | undefined, wanted: string): boolean {
  const v = (value ?? '').toLowerCase(), w = wanted.toLowerCase()
  const quoted = /^"(.+)"$/.exec(w)
  return quoted ? v === quoted[1] : v.includes(w)
}

export function matches(e: AuditEvent, f: AuditFilter): boolean {
  // First, and never loosened by the query: a sandbox's owner sees only what is theirs
  if (f.scope) {
    if (e.target?.kind !== f.scope.kind || e.target.name !== f.scope.name) return false
    if (f.scope.owner !== undefined && e.target.owner?.toLowerCase() !== f.scope.owner.toLowerCase()) return false
  }
  if (f.from && e.at < f.from) return false
  if (f.to && e.at > f.to) return false
  if (f.outcome && e.outcome !== f.outcome) return false
  if (f.views === 'hide' && e.outcome === 'ok' && VIEWS.includes(e.action) && !f.action?.toLowerCase().includes('audit')) return false
  // An admin the owner is not told of is not found by who it was either
  if (f.actor && f.scope?.owner !== undefined && unnamedFor(e, f.scope.owner)) return false
  if (f.match === 'contains') {
    return (!f.actor || contains(e.actor.sub, f.actor)) && (!f.action || contains(e.action, f.action)) &&
      (!f.ip || contains(e.ip, f.ip)) && (!f.target || contains(e.target?.name, f.target)) && (!f.owner || contains(e.target?.owner, f.owner))
  }
  if (f.actor && e.actor.sub.toLowerCase() !== f.actor.toLowerCase()) return false
  if (f.action && !(f.action.endsWith('.') ? e.action.startsWith(f.action) : e.action === f.action)) return false
  if (f.ip && e.ip !== f.ip) return false
  if (f.target && e.target?.name !== f.target) return false
  if (f.owner && e.target?.owner?.toLowerCase() !== f.owner.toLowerCase()) return false
  return true
}

/**
 * The month files that can hold events from `from` on, oldest first; none when the directory is not there. A file never
 * holds an event of a later month than its name, but may hold earlier ones (the writer does not go back to an older
 * file when the clock is set back): so there is no upper bound by `to`.
 */
function monthFiles(dir: string, f: AuditFilter): string[] {
  let names: string[]
  try { names = fs.readdirSync(dir) } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw err
  }
  const first = f.from?.slice(0, 7)
  return names.filter(n => MONTH_FILE.test(n))
    .filter(n => !first || n.slice(0, 7) >= first)
    .sort()
    .map(n => path.join(dir, n))
}

/** The events of one file in its order, read a line at a time; a line that is not an event is skipped. */
async function* eventsOf(file: string): AsyncGenerator<AuditEvent> {
  const input = fs.createReadStream(file, { encoding: 'utf8' })
  const lines = readline.createInterface({ input, crlfDelay: Infinity })
  try {
    for await (const line of lines) {
      const e = parse(line)
      if (e) yield e
    }
  } finally {
    lines.close()
    input.destroy()
  }
}

function parse(line: string): AuditEvent | null {
  if (!line.startsWith('{')) return null
  try {
    const e = JSON.parse(line) as AuditEvent
    const ok = e && typeof e === 'object' && typeof e.seq === 'number' && typeof e.at === 'string' && typeof e.action === 'string' &&
      e.actor !== null && typeof e.actor === 'object' && typeof e.actor.sub === 'string'
    return ok ? e : null
  } catch {
    return null
  }
}

/**
 * One page, newest first: the events matching f with a seq below before. The month files are walked from the newest
 * back and the walk stops when the page is full; each file is read forward, keeping only the newest matches it needs.
 */
export async function readAudit(dir: string, f: AuditFilter, page: { before?: number; limit: number }): Promise<{ events: AuditEvent[]; next_before: number | null }> {
  const want = page.limit + 1                                  // one more: is there a next page?
  const found: AuditEvent[] = []
  for (const file of monthFiles(dir, f).reverse()) {
    const need = want - found.length
    const newest: AuditEvent[] = []
    for await (const e of eventsOf(file)) {
      if (page.before !== undefined && e.seq >= page.before) break   // a file's seqs only grow
      if (!matches(e, f)) continue
      newest.push(e)
      if (newest.length > need) newest.shift()
    }
    found.push(...newest.reverse())
    if (found.length >= want) break
  }
  const events = found.slice(0, page.limit)
  return { events, next_before: found.length > page.limit ? events[events.length - 1].seq : null }
}

export const CSV_COLUMNS = ['seq', 'at', 'action', 'outcome', 'status', 'channel', 'actor', 'via', 'token_id', 'ip', 'target_kind', 'target', 'owner', 'detail', 'hash']

// A cell a spreadsheet would take for a formula gets a leading '
const defuse = (s: string): string => /^[=+\-@\t\r]/.test(s) ? `'${s}` : s

/** One CSV record: every cell quoted, quotes doubled, formulas defused; CRLF at the end. */
export function csvRow(cells: unknown[]): string {
  return cells.map(c => `"${defuse(c === undefined || c === null ? '' : String(c)).replaceAll('"', '""')}"`).join(',') + '\r\n'
}

function csvOf(e: AuditEvent): string {
  const detail = e.detail && Object.keys(e.detail).length
    ? JSON.stringify(Object.fromEntries(Object.entries(e.detail).map(([k, v]) => [k, typeof v === 'string' ? defuse(v) : v])))
    : ''
  return csvRow([e.seq, e.at, e.action, e.outcome, e.status, e.channel, e.actor.sub, e.actor.via, e.actor.token_id, e.ip,
    e.target?.kind, e.target?.name, e.target?.owner, detail, e.hash])
}

const CHUNK = 64 * 1024

/** The whole filtered set, oldest first, as JSON lines or CSV; read as it is sent. */
export function streamAudit(dir: string, f: AuditFilter, format: 'jsonl' | 'csv'): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  async function* records(): AsyncGenerator<string> {
    if (format === 'csv') yield CSV_COLUMNS.join(',') + '\r\n'
    for (const file of monthFiles(dir, f)) {
      for await (const e of eventsOf(file)) {
        if (matches(e, f)) yield format === 'csv' ? csvOf(e) : JSON.stringify(e) + '\n'
      }
    }
  }
  let it: AsyncGenerator<string> | null = null
  // A read that fails midway is logged, and the stream errors: the download fails visibly instead of ending short
  const next = async (): Promise<IteratorResult<string>> => {
    try { return await it!.next() } catch (err) {
      try { console.error(`[audit] export failed: ${err instanceof Error ? err.message : String(err)}`) } catch { /* never mind */ }
      throw err
    }
  }
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      it ??= records()
      let out = ''
      while (out.length < CHUNK) {
        const n = await next()
        if (n.done) {
          if (out) controller.enqueue(encoder.encode(out))
          controller.close()
          return
        }
        out += n.value
      }
      controller.enqueue(encoder.encode(out))
    },
    async cancel() { await it?.return(undefined) },
  })
}
