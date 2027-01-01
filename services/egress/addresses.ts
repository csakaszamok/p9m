import { domainToASCII } from 'node:url'

/** Addresses an owner may not allow: only an admin's entry opens them. Includes the cloud metadata range. */
export const PRIVATE_RANGES: string[] = [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12',
  '192.0.0.0/24', '192.168.0.0/16', '198.18.0.0/15', '224.0.0.0/4', '240.0.0.0/4',
]
export const METADATA_RANGE = '169.254.0.0/16'

/** host: a name, '*.name', an IPv4 address or a CIDR, normalised. */
export interface Target { host: string; port?: number }

/** Dotted decimal, no leading zeros, as an unsigned number; null for anything else (IPv6 included). */
function ipNumber(ip: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip)
  if (!m) return null
  let n = 0
  for (let i = 1; i <= 4; i++) {
    if (m[i].length > 1 && m[i][0] === '0') return null
    const part = Number(m[i])
    if (part > 255) return null
    n = n * 256 + part
  }
  return n
}

/** An address or CIDR as [first address, prefix length]; null when it is neither. */
function parseRange(text: string): [number, number] | null {
  const slash = text.indexOf('/')
  const addr = ipNumber(slash < 0 ? text : text.slice(0, slash))
  if (addr === null) return null
  if (slash < 0) return [addr, 32]
  const bits = text.slice(slash + 1)
  if (!/^\d{1,2}$/.test(bits)) return null
  const prefix = Number(bits)
  return prefix > 32 ? null : [addr, prefix]
}

export function isAddress(host: string): boolean {
  return typeof host === 'string' && parseRange(host) !== null
}

/** True when the plain IPv4 address `ip` lies in one of `ranges` (addresses or CIDRs). Anything unparseable matches nothing. */
export function inRanges(ip: string, ranges: string[]): boolean {
  if (typeof ip !== 'string') return false
  const n = ipNumber(ip)
  if (n === null) return false
  for (const r of ranges) {
    if (typeof r !== 'string') continue
    const range = parseRange(r)
    if (!range) continue
    const size = 2 ** (32 - range[1])
    if (Math.floor(n / size) === Math.floor(range[0] / size)) return true
  }
  return false
}

/** Lower case, no trailing dot, punycode; null when it is not a valid DNS name (or looks like an address). */
export function normalName(name: string): string | null {
  if (typeof name !== 'string') return null
  let s = name.toLowerCase()
  if (s.endsWith('.')) s = s.slice(0, -1)
  // domainToASCII is only for non-ASCII input: it would also read '0x7f.1' as an address.
  if (/[^\x00-\x7f]/.test(s)) {
    if (/[\x00-\x20\x7f]/.test(s)) return null
    s = domainToASCII(s)
  }
  if (s.length === 0 || s.length > 253) return null
  const labels = s.split('.')
  for (const label of labels) {
    if (label.length === 0 || label.length > 63 || !/^[a-z0-9_-]+$/.test(label)) return null
  }
  // A top-level label is never all digits: that is an address in disguise ('1.2.3', '010.0.0.1').
  if (/^\d+$/.test(labels[labels.length - 1])) return null
  return s
}

/**
 * A looked-up name there is nothing to allow for: nobody outside can have it, as its last label is never a public
 * top-level one (those are letters only, or xn--...; .invalid and .localhost are kept free for good). The Docker inside
 * a sandbox passes on what it does not know itself, so a container's name on one of its networks (db.shop_default)
 * comes here while that container is not running. Or it is apt's question before the real one (_http._tcp.NAME), which
 * asks for NAME right after. Not .local, .internal and the like: a company's own servers may have those.
 */
export function nobodysOutside(name: string): boolean {
  const last = name.slice(name.lastIndexOf('.') + 1)
  if (last === 'invalid' || last === 'localhost') return true
  return (!last.startsWith('xn--') && !/^[a-z]+$/.test(last)) || /^_https?\._tcp\./.test(name)
}

/** A host as an entry holds it: an address or CIDR, 'name' or '*.name' (at least two labels behind the star). */
function normalHost(host: string): string | null {
  if (isAddress(host)) return host
  if (host.startsWith('*.')) {
    const rest = normalName(host.slice(2))
    return rest !== null && rest.includes('.') ? '*.' + rest : null
  }
  return normalName(host)
}

/** 'host' or 'host:port'; null for anything else. A CIDR may carry a port too. */
export function parseTarget(text: string): Target | null {
  if (typeof text !== 'string') return null
  const parts = text.split(':')
  if (parts.length > 2) return null
  const host = normalHost(parts[0])
  if (host === null) return null
  // A /0 would be everything: never a target.
  if (isAddress(host) && host.endsWith('/0')) return null
  if (parts.length === 1) return { host }
  if (!/^\d{1,5}$/.test(parts[1])) return null
  const port = Number(parts[1])
  if (port < 1 || port > 65535) return null
  return { host, port }
}

/** '*.a.b' matches x.a.b and x.y.a.b, not a.b; a plain name matches itself. Never an address, on either side. */
export function nameMatches(pattern: string, name: string): boolean {
  const p = typeof pattern === 'string' ? normalHost(pattern) : null
  const n = normalName(name)
  if (p === null || n === null || isAddress(p)) return false
  return p.startsWith('*.') ? n.endsWith(p.slice(1)) : p === n
}
