import { PRIVATE_RANGES, METADATA_RANGE, parseTarget, isAddress, inRanges, nameMatches, normalName, type Target } from './addresses'

export interface Entry { host: string; port?: number; by: string; role: 'user' | 'admin'; at: string; until?: string }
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
