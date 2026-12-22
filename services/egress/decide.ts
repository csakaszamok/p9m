import { PRIVATE_RANGES, METADATA_RANGE, parseTarget, isAddress, inRanges, nameMatches, normalName, type Target } from './addresses'

/**
 * An entry: connections to host (on port, else 80 and 443). ping: true is another kind, an admin's alone and without a
 * port: ping to host (a name, *.name or one address) passes the gateway (services/egress/ping.ts); it opens no
 * connection.
 */
export interface Entry { host: string; port?: number; ping?: true; by: string; role: 'user' | 'admin'; at: string; until?: string }
export interface Policy { mode: 'block' | 'monitor'; privateOpen: boolean; entries: Entry[]; base: Target[]; never: string[]; hostRanges: string[] }
/** names: remembered for that address; looked: asked again after a lookup. */
export interface Connection { ip: string; port: number; sni?: string; names: string[]; looked?: true }
export type Reason = 'never' | 'private' | 'mismatch' | 'not-allowed'
/** lookup: resolve this name, add it to names when it gives ip, ask again. */
export type Verdict = { pass: true } | { pass: false; reason: Reason } | { lookup: string }

const REFUSED: Verdict = Object.freeze({ pass: false, reason: 'not-allowed' }) as Verdict
const NEVER: Verdict = Object.freeze({ pass: false, reason: 'never' }) as Verdict

/** Entries made by the owner or the admin that are still in force, and the base list, which counts as the admin's. */
function live(p: Policy, now: Date): Array<Target & { admin: boolean }> {
  const out: Array<Target & { admin: boolean }> = []
  for (const e of p.entries ?? []) {
    // Ping opens no connection
    if (e.ping) continue
    // An until that is not a date counts as run out: the entry is not used.
    if (e.until !== undefined && !(new Date(e.until).getTime() > now.getTime())) continue
    // A /0 entry would be everything: it does not count, whoever made it.
    if (typeof e.host === 'string' && isAddress(e.host) && e.host.endsWith('/0')) continue
    out.push({ host: e.host, port: e.port, admin: e.role === 'admin' })
  }
  // The base list is the admin's, but it never opens a private address.
  for (const t of p.base ?? []) out.push({ host: t.host, port: t.port, admin: false })
  return out
}

/** A port in an entry means exactly that port; no port means 80 and 443. */
function portOk(t: Target, port: number): boolean {
  return t.port === undefined ? port === 80 || port === 443 : t.port === port
}

function nameAllowed(t: Target, name: string, port: number | null): boolean {
  return !isAddress(t.host) && nameMatches(t.host, name) && (port === null || portOk(t, port))
}

function addressAllowed(t: Target, ip: string, port: number): boolean {
  return isAddress(t.host) && inRanges(ip, [t.host]) && portOk(t, port)
}

/** A never entry is an address, a range, a name or '*.name', without a port. One that is not is a broken list: nothing passes. */
export function neverBroken(never: unknown): boolean {
  if (!Array.isArray(never)) return true
  return never.some(n => typeof n !== 'string' || n.includes(':') || parseTarget(n) === null)
}

function neverName(never: string[], name: string): boolean {
  return never.some(n => !isAddress(n) && nameMatches(n, name))
}

function validIp(ip: unknown): ip is string {
  return typeof ip === 'string' && !ip.includes('/') && isAddress(ip)
}

function validPort(port: unknown): port is number {
  return typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535
}

/** Every connection a sandbox opens is asked here. IPv4 only: anything else, and anything unreadable, is refused. */
export function decide(c: Connection, p: Policy, now: Date): Verdict {
  try {
    if (!c || !validIp(c.ip) || !validPort(c.port)) return REFUSED
    const ip = c.ip
    const port = c.port
    if (c.sni !== undefined && typeof c.sni !== 'string') return REFUSED
    const sni = typeof c.sni === 'string' && c.sni !== '' ? normalName(c.sni) : undefined
    // A TLS name that is not a name at all: nothing to match it with.
    if (typeof c.sni === 'string' && c.sni !== '' && sni === null) return REFUSED
    const never = p.never
    if (neverBroken(never)) return NEVER
    const all = (Array.isArray(c.names) ? c.names : []).map(normalName).filter((n): n is string => n !== null)
    // Names remembered before they went on the never list do not count.
    const names = all.filter(n => !neverName(never, n))
    // An address this sandbox knows only under forbidden names.
    if (all.length > 0 && names.length === 0) return NEVER
    const entries = live(p, now)

    // 1. never
    if (inRanges(ip, [METADATA_RANGE])) return NEVER
    for (const n of never) {
      if (isAddress(n) ? inRanges(ip, [n]) : sni != null && nameMatches(n, sni)) return NEVER
    }

    // 2. a private address
    if (inRanges(ip, PRIVATE_RANGES) || inRanges(ip, p.hostRanges ?? [])) {
      const byAdmin = entries.some(t => t.admin && (addressAllowed(t, ip, port) || names.some(n => nameAllowed(t, n, port))))
      if (byAdmin) return { pass: true }
      if (p.mode === 'monitor' && p.privateOpen === true) return { pass: true }
      return { pass: false, reason: 'private' }
    }

    // 3. monitor mode
    if (p.mode === 'monitor') return { pass: true }

    // 4. the address itself is allowed
    if (entries.some(t => addressAllowed(t, ip, port))) return { pass: true }

    if (sni != null) {
      // 5. a TLS name
      if (!entries.some(t => nameAllowed(t, sni, port))) return REFUSED
      if (names.includes(sni)) return { pass: true }
      return c.looked ? { pass: false, reason: 'mismatch' } : { lookup: sni }
    }
    // 6. no TLS name
    if (names.some(n => entries.some(t => nameAllowed(t, n, port)))) return { pass: true }
    // 7. otherwise
    return REFUSED
  } catch {
    return REFUSED
  }
}

/** Waits for the decision in monitor mode whatever the policy: the gateway's own loopback. */
const LOOPBACK = '127.0.0.0/8'

/**
 * Where decide may refuse a connection in monitor mode by its address alone (steps 1 and 2: the metadata range, the
 * never list's addresses, the private ranges and the host's unless private open): there the gateway waits for the
 * decision before it connects (gateways.ts); everywhere else it connects at once, so a server that speaks first is
 * heard. A broken never list: everything waits, as decide refuses everything. Kept beside decide, whose steps it follows.
 */
export function carefulRanges(p: Policy): string[] {
  if (neverBroken(p.never)) return ['0.0.0.0/0']
  const closed = p.privateOpen === true ? [] : [...PRIVATE_RANGES, ...(p.hostRanges ?? [])]
  return [...new Set([METADATA_RANGE, LOOPBACK, ...p.never.filter(n => isAddress(n)), ...closed])]
}

/** An address or range that overlaps one of `ranges`. */
export function overlaps(t: Target, ranges: readonly string[]): boolean {
  if (!isAddress(t.host)) return false
  const base = t.host.split('/')[0]
  return ranges.some(r => isAddress(r) && (inRanges(base, [r]) || inRanges(r.split('/')[0], [t.host])))
}

/** A private address or one of the host's, or a range that holds one: only an admin allows it. */
export const privateTarget = (t: Target, p: Policy): boolean => overlaps(t, PRIVATE_RANGES) || overlaps(t, p.hostRanges ?? [])

/** On the never list (or the metadata range, which decide refuses by itself): nothing opens it. */
export function onNeverList(t: Target, p: Policy): boolean {
  if (isAddress(t.host)) return overlaps(t, [METADATA_RANGE, ...p.never])
  const name = t.host.startsWith('*.') ? 'x' + t.host.slice(1) : t.host
  return p.never.some(n => !isAddress(n) && nameMatches(n, name))
}

/** An entry that allows all of t: its host (name, pattern or the whole range) and its port. */
function covers(e: { host: unknown; port?: number }, t: Target): boolean {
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

/** What decide knows of a target beyond the policy: the addresses a name resolved to, and that it was refused as private. */
export interface Known { addresses?: string[]; private?: boolean }

/**
 * Would a connection to t pass now, as decide judges it? t as the waiting list and a request name it: a name, a
 * pattern, an address or a range, with a port or without (80 and 443). known.addresses: what the sandbox's lookups of
 * the name gave (remembered, the same that decide gets as a connection's names); known.private: it was refused as
 * private before (its addresses may be forgotten since). A name that resolves to a private address or one of the
 * host's passes only as decide lets such an address pass: an admin's entry, or private open in monitor mode; one
 * that resolves into the never list never. Where it cannot tell (decide passes an address entry for every address a
 * name has), it says no: the line then stays, which only asks an owner or admin once more.
 */
export function targetAllowed(t: Target, p: Policy, now: Date, known: Known = {}): boolean {
  try {
    if (neverBroken(p.never) || onNeverList(t, p)) return false
    const addresses = (Array.isArray(known.addresses) ? known.addresses : []).filter(validIp)
    const neverRanges = [METADATA_RANGE, ...p.never.filter(n => isAddress(n))]
    if (addresses.some(a => inRanges(a, neverRanges))) return false
    const priv = known.private === true || privateTarget(t, p) || addresses.some(a => inRanges(a, PRIVATE_RANGES) || inRanges(a, p.hostRanges ?? []))
    if (p.mode === 'monitor' && (!priv || p.privateOpen === true)) return true
    return live(p, now).some(e => (!priv || e.admin) && covers(e, t))
  } catch {
    return false
  }
}

/** May this name be resolved? A never name never; monitor mode any other; block mode when an entry or the base list names it, on any port. */
export function decideName(name: string, p: Policy, now: Date): boolean {
  try {
    const n = normalName(name)
    if (n === null) return false
    if (neverBroken(p.never) || neverName(p.never, n)) return false
    if (p.mode === 'monitor') return true
    return live(p, now).some(t => nameAllowed(t, n, null))
  } catch {
    return false
  }
}

/**
 * May this name be resolved for ping alone: an admin's ping entry names it (pingUntil), not a never name. dns.ts then
 * answers only its A records (ping needs the address), nothing else of it; its connections are decided as before.
 */
export function pingName(name: string, p: Policy, now: Date): boolean {
  try {
    const n = normalName(name)
    return n !== null && pingUntil({ name: n }, p, now) !== null
  } catch {
    return false
  }
}

/** An admin's ping entries in force, with when each ends (Infinity: until removed). */
function livePing(p: Policy, now: Date): Array<{ host: string; until: number }> {
  const out: Array<{ host: string; until: number }> = []
  for (const e of p.entries ?? []) {
    if (!e.ping || e.role !== 'admin' || typeof e.host !== 'string' || e.port !== undefined) continue
    const until = e.until === undefined ? Infinity : new Date(e.until).getTime()
    if (until > now.getTime()) out.push({ host: e.host, until })
  }
  return out
}

/**
 * Until when ping may go to what a name resolves to ({name}, by a name or *.name entry), or to an address ({address},
 * by its own entry): the latest of the ping entries for it, Infinity for one until removed; null for none. A name on
 * the never list, and anything while the never list cannot be read, has none. Whether an address may be pinged at all
 * is pingAddressOk's.
 */
export function pingUntil(t: { name: string } | { address: string }, p: Policy, now: Date): number | null {
  try {
    if (neverBroken(p.never)) return null
    let until: number | null = null
    if ('name' in t) {
      const n = normalName(t.name)
      if (n === null || neverName(p.never, n)) return null
      for (const e of livePing(p, now)) if (!isAddress(e.host) && nameMatches(e.host, n)) until = Math.max(until ?? 0, e.until)
    } else {
      if (!validIp(t.address)) return null
      for (const e of livePing(p, now)) if (e.host === t.address) until = Math.max(until ?? 0, e.until)
    }
    return until
  } catch {
    return null
  }
}

/** May ping go to this address at all: a plain IPv4 address, not private, not the host's, not on the never list. */
export function pingAddressOk(ip: string, p: Policy): boolean {
  try {
    if (!validIp(ip) || neverBroken(p.never)) return false
    return !inRanges(ip, [...PRIVATE_RANGES, METADATA_RANGE, ...(p.hostRanges ?? []), ...p.never.filter(n => isAddress(n))])
  } catch {
    return false
  }
}
