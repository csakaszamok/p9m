// Where a request comes from, as its connection says: what the sign-in's limits, the audit log and the caps go by.
import type { IncomingMessage } from 'node:http'

const PRIVATE = /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1$|f[cd][0-9a-f]{2}:|fe80:)/i

// Traefik's addresses, by its service name. Docker's DNS answers a bare name from one network only, so each network
// Traefik shares with Purgatorium is asked by name too (traefik-net: the API, the wake; sablier-net: the internal port).
// No sandbox can take these names: every container and alias of a sandbox starts with the sandbox prefix (p9m-).
const TRAEFIK_NAMES = ['traefik', 'traefik.traefik-net', 'traefik.sablier-net']
/** An unknown private peer sending X-Forwarded-For looks the names up again, at most this often. */
export const TRAEFIK_LOOKUP_EVERY_MS = 5_000
/** And in the background, so a Traefik recreated by an upgrade is known before its first request. */
const TRAEFIK_REFRESH_MS = 60_000

/** One name's addresses; rejects when it does not resolve. */
type Lookup = (name: string) => Promise<string[]>
// c-ares, not getaddrinfo: no threadpool, its own timeout and tries, and no search domains (a company's
// traefik.<search domain> must not be taken for Traefik). It reads the container's resolv.conf: Docker's 127.0.0.11
let resolver: import('node:dns').promises.Resolver | null = null
const dnsLookup: Lookup = async name => {
  if (!resolver) { const { promises } = await import('node:dns'); resolver = new promises.Resolver({ timeout: 1000, tries: 2 }) }
  const r = resolver
  const [v4, v6] = await Promise.all([r.resolve4(name).catch(() => [] as string[]), r.resolve6(name).catch(() => [] as string[])])
  const all = [...v4, ...v6]
  if (!all.length) throw new Error(`${name} does not resolve`)
  return all
}
let traefikLookup: Lookup = dnsLookup
/** The last addresses each name resolved to (a name that fails one time keeps them) */
let byName = new Map<string, string[]>()
/** Null until a name resolved to a private address once: until then (and where there is no Traefik: dev, tests) any
 * private peer is believed. */
let traefik: Set<string> | null = null
let lastLookup = 0
let inFlight: Promise<void> | null = null

/** Looks Traefik's addresses up, name by name; a name that fails keeps its last ones. Only private addresses count. Never rejects. */
export function refreshTraefikAddresses(): Promise<void> {
  if (inFlight) return inFlight
  lastLookup = Date.now()
  const lookup = traefikLookup
  inFlight = Promise.all(TRAEFIK_NAMES.map(async name => {
    try {
      const found = (await lookup(name)).map(a => a.replace(/^::ffff:/, '')).filter(a => PRIVATE.test(a))
      if (found.length) byName.set(name, found)
    } catch { /* the last ones known stay */ }
  }))
    .then(() => {
      const all = [...byName.values()].flat()
      if (all.length) traefik = new Set(all)
    })
    .finally(() => { inFlight = null })
  return inFlight
}

/** The lookup under way, if any (tests). */
export function traefikLookupDone(): Promise<void> { return inFlight ?? Promise.resolve() }

/** Forgets Traefik's addresses; lookup: what to ask instead of DNS (tests). */
export function _resetTraefikAddresses(lookup: Lookup = dnsLookup): void {
  traefik = null; byName = new Map(); lastLookup = 0; inFlight = null; traefikLookup = lookup
}

let refreshTimer: ReturnType<typeof setInterval> | null = null
/** At start: the first lookup, then one every minute. */
export function startTraefikWatch(): void {
  void refreshTraefikAddresses()
  if (!refreshTimer) refreshTimer = setInterval(() => void refreshTraefikAddresses(), TRAEFIK_REFRESH_MS).unref()
}

/**
 * The connection is Traefik's own. For what counts from nobody else (a client certificate it passed on): unlike
 * clientAddress it takes no peer for Traefik that is not known to be, and waits for a lookup when there may be a new one.
 */
export async function fromTraefik(remote: string | undefined): Promise<boolean> {
  const own = (remote ?? '').replace(/^::ffff:/, '')
  if (!own || traefik?.has(own)) return !!own
  if (inFlight || Date.now() - lastLookup >= TRAEFIK_LOOKUP_EVERY_MS) await refreshTraefikAddresses()
  return !!traefik?.has(own)
}

/**
 * The client's address: the connection's own, or, when the connection is Traefik's, the last X-Forwarded-For entry,
 * the one Traefik added. Any other peer (the host on the published API port, from the Docker network's gateway; a
 * sandbox calling Purgatorium directly) gets its own address, whatever it sends. Until Traefik's name has resolved
 * once, any private peer counts as Traefik.
 */
export function clientAddress(remote: string | undefined, forwardedFor: string | undefined): string {
  const own = (remote ?? '').replace(/^::ffff:/, '')
  if (!PRIVATE.test(own) || !forwardedFor) return own || 'unknown'
  if (!traefik?.has(own)) {
    // Traefik recreated (new addresses), or not known yet: ask again, never waiting for it here
    if (Date.now() - lastLookup >= TRAEFIK_LOOKUP_EVERY_MS) void refreshTraefikAddresses()
    if (traefik) return own
  }
  const last = forwardedFor.split(',').map(s => s.trim()).filter(Boolean).pop()
  return last ? last.replace(/^::ffff:/, '') : own
}

const CERTIFICATE_HEADER = 'x-forwarded-tls-client-cert'

/**
 * The client certificate Traefik passed on. Taken off every request on every listener too, and nobody's when anyone else
 * sent it: Traefik drops a visitor's own header, and has seen that the browser holds the certificate's key.
 */
export async function takeCertificate(req: IncomingMessage): Promise<string | undefined> {
  const sent = req.headers[CERTIFICATE_HEADER]
  delete req.headers[CERTIFICATE_HEADER]
  return typeof sent === 'string' && sent && await fromTraefik(req.socket.remoteAddress) ? sent : undefined
}
