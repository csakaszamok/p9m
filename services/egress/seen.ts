import fs from 'fs'
import path from 'path'
import { writeSandboxFileAtomic } from '../sandboxFs'
import { SANDBOX_NAME, sandboxDir } from '../sandboxPaths'
import { METADATA_RANGE, PRIVATE_RANGES, inRanges, isAddress, nameMatches, normalName, parseTarget, type Target } from './addresses'
import type { Policy, Reason } from './decide'
import { forgetBlocked, noteBlocked } from './audit'
import { policyOf } from './settings'

/**
 * What a sandbox's gateway saw, per sandbox in data/egress/<sandbox>.json: the waiting list, where it talked to, and
 * the addresses its names resolved to. All of it is caused by a program in the sandbox, which may be hostile: every
 * list has a cap, every string a length, and nothing here writes to disk but flushSeen.
 */
export interface Waiting { host: string; port?: number; count: number; first: string; last: string; needs: 'owner' | 'admin'; asked?: { reason: string; by: 'inside' | 'api'; at: string }; folded?: number }
export interface Destination { host: string; port: number; first: string; last: string; connections: number; sent: number; received: number }

const WAITING = 200
/** More names than this under the same last two labels become one line, *.x.y */
const FOLD_AFTER = 20
const OPEN_REQUESTS = 20
const REASON = 200
const HIDDEN = 200
const DESTINATIONS = 1000
const DESTINATION_MS = 30 * 24 * 3600_000
const NAME_MS = 24 * 3600_000
const ADDRESSES = 5000
const NAMES_PER_ADDRESS = 20
/**
 * The remembered names' share of the file: each pair costs its address, its name and about 24 bytes of JSON. With the
 * other caps at their worst (1000 destinations and 200 waiting and 200 hidden lines, each with a 253-character name,
 * 20 reasons of 200 characters) the file stays under 1 MB.
 */
const NAME_BYTES = 250_000
const pairBytes = (ip: string, host: string) => ip.length + host.length + 24
const ADDRESSES_PER_ANSWER = 32
const MAX_TIME = 64
const MAX_FILE = 1024 * 1024

interface Seen {
  /** host|port → line, the least recently seen first */
  waiting: Map<string, Waiting>
  /** Refused with the Refuse button: host|port → when */
  hidden: Map<string, string>
  /** host|port → destination, the least recently seen first */
  destinations: Map<string, Destination>
  /** 'ip id' → when it was last given, the oldest first. Names go by a number: keys of up to 253 characters, made
   * anew for every address of every answer, made a flood of lookups cost seconds */
  pairs: Map<string, number>
  /** ip → its names' numbers, the least recently given first; the addresses, the least recently given first */
  byIp: Map<string, Set<number>>
  /** name → its number, and back with how many pairs use it */
  ids: Map<string, number>
  names: Map<number, { host: string; pairs: number }>
  nextId: number
  /** Last two labels → how many lines under them could still be folded (not asked for, not folded) */
  under: Map<string, number>
  /** What the pairs cost in the file (pairBytes), at most NAME_BYTES */
  nameBytes: number
}

const seenDir = () => process.env.EGRESS_SEEN_DIR ?? '/app/data/egress'
const fileOf = (name: string) => path.join(seenDir(), `${name}.json`)

const records = new Map<string, Seen>()
const dirty = new Set<string>()

const keyOf = (t: Target) => `${t.host}|${t.port ?? ''}`
const iso = (ms: number) => new Date(ms).toISOString()
const validIp = (ip: unknown): ip is string => typeof ip === 'string' && !ip.includes('/') && isAddress(ip)
const validPort = (p: unknown): p is number => typeof p === 'number' && Number.isInteger(p) && p >= 1 && p <= 65535
const validTime = (s: unknown): s is string => typeof s === 'string' && s.length <= MAX_TIME
const byteCount = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), Number.MAX_SAFE_INTEGER) : 0

/** A target as parseTarget gives it, or null. */
function target(t: unknown): Target | null {
  const x = t as Partial<Target> | null
  if (!x || typeof x.host !== 'string' || (x.port !== undefined && !validPort(x.port))) return null
  return parseTarget(x.port === undefined ? x.host : `${x.host}:${x.port}`)
}

// Control characters, the bidi controls and the zero-width ones (a reason shown in the UI must read as it is), and
// half pairs
const UNSHOWN = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g

/** Written by a program: nothing unshown, at most 200 characters, never half a pair at the cut. */
export function cleanReason(s: unknown): string {
  const text = (typeof s === 'string' ? s : '').replace(UNSHOWN, '').slice(0, REASON)
  return /[\ud800-\udbff]$/.test(text) ? text.slice(0, -1) : text
}

/** Moves a key to the end: the most recently seen. */
function touch<K, V>(m: Map<K, V>, k: K, v: V): void {
  m.delete(k)
  m.set(k, v)
}

function empty(): Seen {
  return { waiting: new Map(), hidden: new Map(), destinations: new Map(), pairs: new Map(), byIp: new Map(), ids: new Map(), names: new Map(), nextId: 0, under: new Map(), nameBytes: 0 }
}

const lastTwo = (host: string): string | null => {
  if (isAddress(host) || host.startsWith('*.')) return null
  const labels = host.split('.')
  return labels.length >= 3 ? labels.slice(-2).join('.') : null
}

const foldable = (w: Waiting) => !w.asked && w.folded === undefined ? lastTwo(w.host) : null

/** Every change of the waiting list goes through these two, which keep `under` right. Put: as the most recent. */
function putLine(r: Seen, key: string, w: Waiting): void {
  dropLine(r, key)
  r.waiting.set(key, w)
  const d = foldable(w)
  if (d) r.under.set(d, (r.under.get(d) ?? 0) + 1)
}

function dropLine(r: Seen, key: string): void {
  const old = r.waiting.get(key)
  if (!old) return
  r.waiting.delete(key)
  const d = foldable(old)
  if (!d) return
  const n = (r.under.get(d) ?? 1) - 1
  if (n > 0) r.under.set(d, n)
  else r.under.delete(d)
}

function trimWaiting(r: Seen): void {
  while (r.waiting.size > WAITING) {
    let out: string | undefined
    for (const [k, w] of r.waiting) if (!w.asked) { out = k; break }
    if (out === undefined) return
    dropLine(r, out)
  }
}

function trimHidden(r: Seen): void {
  while (r.hidden.size > HIDDEN) r.hidden.delete(r.hidden.keys().next().value!)
}

function trimDestinations(r: Seen, now: number): void {
  while (r.destinations.size > DESTINATIONS) r.destinations.delete(r.destinations.keys().next().value!)
  for (const [k, d] of r.destinations) if (!(Date.parse(d.last) > now - DESTINATION_MS)) r.destinations.delete(k)
}

function dropPair(r: Seen, key: string): void {
  if (!r.pairs.delete(key)) return
  const space = key.indexOf(' ')
  const ip = key.slice(0, space), id = Number(key.slice(space + 1))
  const name = r.names.get(id)!
  r.nameBytes -= pairBytes(ip, name.host)
  if (--name.pairs === 0) { r.names.delete(id); r.ids.delete(name.host) }
  const ids = r.byIp.get(ip)
  ids?.delete(id)
  if (ids?.size === 0) r.byIp.delete(ip)
}

function idOf(r: Seen, host: string): number {
  let id = r.ids.get(host)
  if (id === undefined) {
    id = r.nextId++
    r.ids.set(host, id)
    r.names.set(id, { host, pairs: 0 })
  }
  return id
}

function addPair(r: Seen, ip: string, host: string, at: number): void {
  const id = idOf(r, host)
  const key = `${ip} ${id}`
  if (!r.pairs.has(key)) { r.nameBytes += pairBytes(ip, host); r.names.get(id)!.pairs++ }
  touch(r.pairs, key, at)
  const ids = r.byIp.get(ip) ?? new Set<number>()
  ids.delete(id)
  ids.add(id)
  touch(r.byIp, ip, ids)
  if (ids.size > NAMES_PER_ADDRESS) dropPair(r, `${ip} ${ids.values().next().value!}`)
  while (r.byIp.size > ADDRESSES) {
    const [oldIp, oldIds] = r.byIp.entries().next().value!
    for (const old of [...oldIds]) dropPair(r, `${oldIp} ${old}`)
    r.byIp.delete(oldIp)
  }
  while (r.nameBytes > NAME_BYTES) dropPair(r, r.pairs.keys().next().value!)
}

function prunePairs(r: Seen, now: number): void {
  for (const [k, at] of r.pairs) if (!(at > now - NAME_MS)) dropPair(r, k)
}

/** A time from the file: one in the future (a clock set back, a hand edit) is now. */
const notLater = (s: string, now: number) => Date.parse(s) <= now ? s : iso(now)

/** A line from the file, or null when it is not one. */
function waitingFrom(x: Partial<Waiting>, now: number): Waiting | null {
  const t = target(x)
  if (!t || !Number.isInteger(x.count) || x.count! < 0 || !validTime(x.first) || !validTime(x.last) || (x.needs !== 'owner' && x.needs !== 'admin')) return null
  if (x.folded !== undefined && (!Number.isInteger(x.folded) || x.folded < 0)) return null
  const a = x.asked
  if (a !== undefined && (!a || (a.by !== 'inside' && a.by !== 'api') || !validTime(a.at))) return null
  return {
    host: t.host, ...(t.port !== undefined ? { port: t.port } : {}), count: x.count!, first: notLater(x.first, now), last: notLater(x.last, now), needs: x.needs,
    ...(a ? { asked: { reason: cleanReason(a.reason), by: a.by, at: notLater(a.at, now) } } : {}), ...(x.folded !== undefined ? { folded: x.folded } : {}),
  }
}

function destinationFrom(x: Partial<Destination>, now: number): Destination | null {
  if (typeof x.host !== 'string' || !(validIp(x.host) || normalName(x.host) === x.host) || !validPort(x.port)) return null
  if (!validTime(x.first) || !validTime(x.last)) return null
  return { host: x.host, port: x.port, first: notLater(x.first, now), last: notLater(x.last, now), connections: byteCount(x.connections), sent: byteCount(x.sent), received: byteCount(x.received) }
}

function load(name: string): Seen {
  const r = empty()
  let st: fs.Stats
  try { st = fs.statSync(fileOf(name)) } catch { return r }
  try {
    if (!st.isFile() || st.size > MAX_FILE) throw new Error(`not a file of at most ${MAX_FILE} bytes`)
    const data = JSON.parse(fs.readFileSync(fileOf(name), 'utf8')) as { waiting?: unknown; hidden?: unknown; destinations?: unknown; names?: unknown }
    const now = Date.now()
    // Item by item: one that is not right is left out, the rest stays
    const each = (v: unknown, read: (x: Partial<Waiting & Destination> & { [k: string]: unknown }) => void) => {
      if (!Array.isArray(v)) return
      for (const x of v as unknown[]) {
        try { if (x && typeof x === 'object') read(x as Parameters<typeof read>[0]) } catch { /* left out */ }
      }
    }
    each(data.waiting, x => {
      const w = waitingFrom(x, now)
      if (w) putLine(r, keyOf(w), w)
    })
    each(data.hidden, x => {
      const t = target(x)
      if (t && validTime(x.at)) touch(r.hidden, keyOf(t), notLater(x.at, now))
    })
    each(data.destinations, x => {
      const d = destinationFrom(x, now)
      if (d) touch(r.destinations, `${d.host}|${d.port}`, d)
    })
    each(data.names, x => {
      if (!Array.isArray(x)) return
      const [ip, host, at] = x as unknown[]
      if (validIp(ip) && typeof host === 'string' && normalName(host) === host && typeof at === 'number') addPair(r, ip, host, Math.min(at, now))
    })
    trimWaiting(r); trimHidden(r); trimDestinations(r, now); prunePairs(r, now)
  } catch (err) {
    console.error(`[egress] ${fileOf(name)} is damaged (${err instanceof Error ? err.message : err}): starting it anew`)
    return empty()
  }
  return r
}

/**
 * The sandbox's record, read from its file the first time; null for a name that is not a sandbox's. Made only for a
 * sandbox whose directory is there: a late note after forget (the directory gone) brings nothing back.
 */
function recordOf(name: string): Seen | null {
  if (typeof name !== 'string' || !SANDBOX_NAME.test(name)) return null
  let r = records.get(name)
  if (!r) {
    if (!sandboxDir(name)) return null
    r = load(name)
    records.set(name, r)
  }
  return r
}

function note(r: Seen, t: Target, needs: Waiting['needs'], now: number): void {
  const key = keyOf(t)
  const at = iso(now)
  const line = r.waiting.get(key)
  if (line) {
    line.count++
    line.last = at
    if (needs === 'admin') line.needs = 'admin'
    putLine(r, key, line)
    return
  }
  if (r.hidden.has(key)) return
  const domain = lastTwo(t.host)
  if (domain) {
    const foldKey = keyOf({ host: `*.${domain}` })
    if (r.hidden.has(foldKey)) return
    const fold = r.waiting.get(foldKey)
    if (fold?.folded !== undefined) {
      fold.count++
      fold.folded++
      fold.last = at
      if (needs === 'admin') fold.needs = 'admin'
      putLine(r, foldKey, fold)
      return
    }
    if ((r.under.get(domain) ?? 0) + 1 > FOLD_AFTER) {
      const under = [...r.waiting].filter(([, w]) => foldable(w) === domain)
      for (const [k] of under) dropLine(r, k)
      if (fold) dropLine(r, foldKey)
      const into: Waiting = fold ?? { host: `*.${domain}`, count: 0, first: at, last: at, needs: 'owner' }
      into.count += 1 + under.reduce((n, [, w]) => n + w.count, 0)
      into.folded = under.length + 1
      into.first = under.reduce((first, [, w]) => w.first < first ? w.first : first, into.first)
      into.last = at
      if (needs === 'admin' || under.some(([, w]) => w.needs === 'admin')) into.needs = 'admin'
      putLine(r, foldKey, into)
      return
    }
  }
  putLine(r, key, { host: t.host, ...(t.port !== undefined ? { port: t.port } : {}), count: 1, first: at, last: at, needs })
  trimWaiting(r)
}

/** A refusal, for the audit log and the waiting list. One on the never list is not waiting: nobody can allow it. */
export function noteRefused(name: string, t: Target, reason: Reason): void {
  const r = recordOf(name)
  const tt = target(t)
  if (!r || !tt) return
  noteBlocked(name, tt, reason)
  if (reason !== 'not-allowed' && reason !== 'private') return
  note(r, tt, reason === 'private' ? 'admin' : 'owner', Date.now())
  dirty.add(name)
}

/** A connection the gateway closed: counts and bytes per host and port. */
export function noteConnection(name: string, t: { host: string; port: number; sent: number; received: number }): void {
  const r = recordOf(name)
  if (!r || !t || !validPort(t.port)) return
  const host = validIp(t.host) ? t.host : normalName(t.host)
  if (host === null) return
  const now = Date.now(), at = iso(now)
  const key = `${host}|${t.port}`
  const d = r.destinations.get(key) ?? { host, port: t.port, first: at, last: at, connections: 0, sent: 0, received: 0 }
  d.connections = Math.min(d.connections + 1, Number.MAX_SAFE_INTEGER)
  d.sent = Math.min(d.sent + byteCount(t.sent), Number.MAX_SAFE_INTEGER)
  d.received = Math.min(d.received + byteCount(t.received), Number.MAX_SAFE_INTEGER)
  d.last = at
  touch(r.destinations, key, d)
  while (r.destinations.size > DESTINATIONS) r.destinations.delete(r.destinations.keys().next().value!)
  dirty.add(name)
}

/** An address or range that overlaps one of `ranges`. */
function overlaps(t: Target, ranges: readonly string[]): boolean {
  if (!isAddress(t.host)) return false
  const base = t.host.split('/')[0]
  return ranges.some(r => isAddress(r) && (inRanges(base, [r]) || inRanges(r.split('/')[0], [t.host])))
}

/** A private address or one of the host's, or a range that holds one: only an admin allows it. */
const isPrivate = (t: Target, p: Policy) => overlaps(t, PRIVATE_RANGES) || overlaps(t, p.hostRanges)

/** On the never list (or the metadata range, which decide refuses by itself): nothing opens it. */
export function onNeverList(t: Target, p: Policy): boolean {
  if (isAddress(t.host)) return overlaps(t, [METADATA_RANGE, ...p.never])
  const name = t.host.startsWith('*.') ? 'x' + t.host.slice(1) : t.host
  return p.never.some(n => !isAddress(n) && nameMatches(n, name))
}

/**
 * What only an admin may allow, and what the waiting list marks so: a private address or one of the host's, a range
 * that holds one, or anything on the never list (which nobody opens). The one judgement the API and the list share.
 */
export const needsAdmin = (t: Target, p: Policy): boolean => isPrivate(t, p) || onNeverList(t, p)

/** An entry that allows all of t: its host (name, pattern or the whole range) and its port. */
function covers(e: Target, t: Target): boolean {
  const portOk = e.port === undefined ? t.port === undefined || t.port === 80 || t.port === 443 : e.port === t.port
  if (!portOk || typeof e.host !== 'string') return false
  if (isAddress(t.host)) {
    if (!isAddress(e.host)) return false
    const [base, bits = '32'] = t.host.split('/')
    return Number(e.host.split('/')[1] ?? '32') <= Number(bits) && inRanges(base, [e.host])
  }
  if (isAddress(e.host)) return false
  if (t.host.startsWith('*.')) return e.host.startsWith('*.') && nameMatches(e.host, 'x' + t.host.slice(1))
  return nameMatches(e.host, t.host)
}

function allowed(p: Policy, t: Target, now: number): boolean {
  if (onNeverList(t, p)) return false
  const priv = isPrivate(t, p)
  if (p.mode === 'monitor' && (!priv || p.privateOpen)) return true
  const live = p.entries.filter(e => e.until === undefined || Date.parse(e.until) > now)
  if (live.some(e => (!priv || e.role === 'admin') && covers(e, t))) return true
  return !priv && p.base.some(b => covers(b, t))
}

/**
 * A request for an address, from inside the sandbox or over the API. 'asked': a new request (the line was not asked
 * for, or the owner or an admin dealt with the last one); 'again': it was asked for already, its reason now this one;
 * 'allowed': it already is; 'limit': 20 requests are open already. Only 'asked' goes into the audit log. Throws for a
 * name that is not a sandbox's or a target that is not one.
 */
export function ask(name: string, t: Target, reason: string, by: 'inside' | 'api'): 'asked' | 'again' | 'allowed' | 'limit' {
  const r = recordOf(name)
  const tt = target(t)
  if (!r) throw new Error(`Not a sandbox name: ${name}`)
  if (!tt) throw new Error('Not a host, address or range')
  const now = Date.now()
  const policy = policyOf(name)
  if (allowed(policy, tt, now)) return 'allowed'
  const key = keyOf(tt)
  const line = r.waiting.get(key)
  if (!line?.asked && [...r.waiting.values()].filter(w => w.asked).length >= OPEN_REQUESTS) return 'limit'
  const again = line?.asked !== undefined
  const at = iso(now)
  dropLine(r, key)
  const w: Waiting = line ?? { host: tt.host, ...(tt.port !== undefined ? { port: tt.port } : {}), count: 0, first: at, last: at, needs: 'owner' }
  // Only an admin can open it, or (the never list) see that it was asked for
  if (needsAdmin(tt, policy)) w.needs = 'admin'
  w.asked = { reason: cleanReason(reason), by: by === 'inside' ? 'inside' : 'api', at }
  r.hidden.delete(key)
  putLine(r, key, w)
  trimWaiting(r)
  dirty.add(name)
  return again ? 'again' : 'asked'
}

/** The Refuse button: off the list, and kept off until it is asked for again. */
export function hide(name: string, t: Target): void {
  const r = recordOf(name)
  const tt = target(t)
  if (!r || !tt) return
  const key = keyOf(tt)
  dropLine(r, key)
  touch(r.hidden, key, iso(Date.now()))
  trimHidden(r)
  dirty.add(name)
}

/** After a change of the rules: the lines they now allow leave the list (a folded line, only when its pattern is allowed). */
export function dropAllowed(name: string): void {
  const r = recordOf(name)
  if (!r) return
  const policy = policyOf(name)
  const now = Date.now()
  let dropped = false
  for (const [k, w] of [...r.waiting]) {
    if (allowed(policy, { host: w.host, ...(w.port !== undefined ? { port: w.port } : {}) }, now)) { dropLine(r, k); dropped = true }
  }
  if (dropped) dirty.add(name)
}

/** How many lines wait, without copying them (the sandbox list asks for every sandbox). */
export function waitingCount(name: string): number {
  return recordOf(name)?.waiting.size ?? 0
}

/** The newest first. */
export function waitingOf(name: string): Waiting[] {
  const r = recordOf(name)
  return r ? [...r.waiting.values()].reverse().map(w => structuredClone(w)) : []
}

/** The last 30 days, the newest first. */
export function destinationsOf(name: string): Destination[] {
  const r = recordOf(name)
  if (!r) return []
  const since = Date.now() - DESTINATION_MS
  return [...r.destinations.values()].reverse().filter(d => Date.parse(d.last) > since).map(d => ({ ...d }))
}

/** What a lookup for host answered: those addresses are known under that name for 24 hours. */
export function rememberNames(name: string, host: string, ips: string[]): void {
  const r = recordOf(name)
  const h = normalName(host)
  if (!r || h === null || !Array.isArray(ips)) return
  const now = Date.now()
  for (const ip of ips.slice(0, ADDRESSES_PER_ANSWER)) if (validIp(ip)) addPair(r, ip, h, now)
  dirty.add(name)
}

/** The names this address was given for in the last 24 hours. */
export function namesFor(name: string, ip: string): string[] {
  const r = recordOf(name)
  const ids = r?.byIp.get(ip)
  if (!r || !ids) return []
  const since = Date.now() - NAME_MS
  return [...ids].filter(id => (r.pairs.get(`${ip} ${id}`) ?? 0) > since).map(id => r.names.get(id)!.host)
}

/** The sandbox was deleted: nothing of it stays for a new one of the same name. */
export function forget(name: string): void {
  if (typeof name !== 'string' || !SANDBOX_NAME.test(name)) return
  records.delete(name)
  dirty.delete(name)
  forgetBlocked(name)
  try { fs.rmSync(fileOf(name), { force: true }) } catch (err) {
    console.error(`[egress] ${name}: could not remove ${fileOf(name)} (${err instanceof Error ? err.message : err})`)
  }
}

/** Writes what changed since the last time; to be called every 60 s and at shutdown. */
export function flushSeen(): void {
  const now = Date.now()
  for (const name of [...dirty]) {
    const r = records.get(name)
    dirty.delete(name)
    if (!r) continue
    trimDestinations(r, now)
    prunePairs(r, now)
    const data = {
      waiting: [...r.waiting.values()],
      hidden: [...r.hidden].map(([k, at]) => { const [host, port] = k.split('|'); return { host, ...(port ? { port: Number(port) } : {}), at } }),
      destinations: [...r.destinations.values()],
      names: [...r.pairs].map(([k, at]) => { const [ip, id] = k.split(' '); return [ip, r.names.get(Number(id))!.host, at] }),
    }
    try {
      // Where each sandbox talked to: for Purgatorium only
      fs.mkdirSync(seenDir(), { recursive: true, mode: 0o700 })
      writeSandboxFileAtomic(seenDir(), `${name}.json`, JSON.stringify(data), 0o600)
    } catch (err) {
      dirty.add(name)
      console.error(`[egress] ${name}: could not write ${fileOf(name)} (${err instanceof Error ? err.message : err}); tried again at the next flush`)
    }
  }
}
