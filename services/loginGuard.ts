// Sign-in against guessing: the admin's password sign-in is off unless ADMIN_LOGIN=on (an emergency door, not the
// everyday way in), and failed sign-ins are limited per client address, with a cap on the admin's across all of them.
import { checkAdminLogin } from './login/adminSecret'
import { recordEvent, recordUnauthenticated } from './audit/index'
import { auditContext } from './audit/context'
import { ANONYMOUS } from './audit/event'
import type { Actor, Outcome } from './audit/event'

/** ADMIN_LOGIN=on: the local admin (ADMIN_USER / ADMIN_PASSWORD) may sign in on the sign-in page. Off by default. */
export function adminLoginEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return ['on', 'true', '1', 'yes'].includes((env.ADMIN_LOGIN ?? '').trim().toLowerCase())
    && !!env.ADMIN_USER && !!env.ADMIN_PASSWORD
}

/** Failed sign-ins from one address before it has to wait */
export const FREE_FAILURES = 5
/** Failures further apart than this start the count again */
export const FAILURE_WINDOW_MS = 15 * 60_000
/** The first wait; it doubles with each further failure, up to MAX_WAIT_MS */
export const FIRST_WAIT_MS = 60_000
export const MAX_WAIT_MS = 60 * 60_000
/** Failed admin sign-ins from all addresses together in an hour: above it, the admin's sign-in waits for everyone */
export const ADMIN_FAILURES_PER_HOUR = 30
const HOUR = 60 * 60_000

interface Strikes { n: number; last: number; until: number }

export class LoginLimiter {
  private byAddress = new Map<string, Strikes>()
  private adminFailures: number[] = []
  constructor(private now: () => number = Date.now) {}

  /** Milliseconds this address still has to wait (0: it may try). */
  waitFor(address: string): number {
    const s = this.byAddress.get(address)
    return s ? Math.max(0, s.until - this.now()) : 0
  }

  /** Milliseconds until the admin's password sign-in may be tried again by anyone (0: now). */
  adminWait(): number {
    const now = this.now()
    this.adminFailures = this.adminFailures.filter(t => now - t < HOUR)
    return this.adminFailures.length >= ADMIN_FAILURES_PER_HOUR ? this.adminFailures[0] + HOUR - now : 0
  }

  /** A failed sign-in: from the FREE_FAILURES-th on, the address waits 1 min, then 2, 4… up to an hour. */
  failed(address: string, admin = false): void {
    const now = this.now()
    if (admin) this.adminFailures.push(now)
    const s = this.byAddress.get(address)
    const n = s && now - s.last <= Math.max(FAILURE_WINDOW_MS, s.until - s.last) ? s.n + 1 : 1
    const until = n >= FREE_FAILURES ? now + Math.min(MAX_WAIT_MS, FIRST_WAIT_MS * 2 ** (n - FREE_FAILURES)) : 0
    this.byAddress.set(address, { n, last: now, until })
    this.prune(now)
  }

  /** A sign-in that worked: the address starts again from nothing. */
  succeeded(address: string): void { this.byAddress.delete(address) }

  /** Forget every failure (tests). */
  reset(): void { this.byAddress.clear(); this.adminFailures = [] }

  // Many addresses (a spread-out attack) must not grow the map without end
  private prune(now: number): void {
    if (this.byAddress.size < 10_000) return
    for (const [a, s] of this.byAddress) if (now - s.last > FAILURE_WINDOW_MS && s.until <= now) this.byAddress.delete(a)
  }
}

export const loginLimiter = new LoginLimiter()

export { CLIENT_IP_HEADER } from './clientIp'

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

/**
 * The admin's password sign-in (the portal's and the Hub's): null when it worked, else what to tell the browser.
 * Off, or waiting: the password is not even looked at.
 */
export async function adminSignIn(address: string, user: string, password: string, check = checkAdminLogin, limiter = loginLimiter): Promise<string | null> {
  if (!adminLoginEnabled()) {
    console.log(`[login] ${address}: admin sign-in refused (ADMIN_LOGIN is off)`)
    adminEvent(address, user, 'off')
    return 'Administrator sign-in is turned off'
  }
  const wait = Math.max(limiter.waitFor(address), limiter.adminWait())
  if (wait > 0) {
    console.log(`[login] ${address}: refused, too many failed sign-ins (${Math.ceil(wait / 1000)} s to wait)`)
    adminEvent(address, user, 'throttled')
    return `Too many failed sign-ins: try again in ${waitText(wait)}`
  }
  if (!(await check(user, password))) {
    limiter.failed(address, true)
    console.log(`[login] ${address}: failed admin sign-in`)
    adminEvent(address, user, user === process.env.ADMIN_USER ? 'bad password' : 'unknown user')
    return 'Invalid username or password'
  }
  limiter.succeeded(address)
  console.log(`[login] ${address}: admin signed in`)
  adminEvent(address, user)
  return null
}

// The audit log never holds what was typed (a password typed into the user field, a name made up to stand as someone):
// the admin when it is ADMIN_USER (as everything the admin does afterwards; the role only when signed in), else
// anonymous, and why it was refused.
function adminEvent(address: string, user: string, why?: 'bad password' | 'unknown user' | 'throttled' | 'off'): void {
  const isAdmin = !!user && user === process.env.ADMIN_USER
  const actor: Actor = !isAdmin ? ANONYMOUS : why ? { sub: 'admin', via: 'session' } : { sub: 'admin', role: 'admin', via: 'session' }
  signInEvent('login.admin', address, actor, why ? 'denied' : 'ok', !isAdmin && why === 'bad password' ? 'unknown user' : why)
}

// A refused sign-in can come from anyone: limited per address (the first one is always written at once)
function signInEvent(action: string, address: string, actor: Actor, outcome: Outcome, why?: string): void {
  try {
    const event = {
      action, outcome, channel: auditContext()?.channel ?? 'api', actor,
      ...(address && address !== 'unknown' ? { ip: address.slice(0, 100) } : {}),
      ...(why ? { detail: { why: why.slice(0, 200) } } : {}),
    }
    if (outcome === 'ok') void recordEvent(event)
    else recordUnauthenticated(event)
  } catch { /* the audit log never fails a sign-in */ }
}

/** An OIDC sign-in that worked (the portal's and the Hub's), for the audit log. */
export function oidcSignedIn(address: string, email: string, role?: 'user' | 'admin'): void {
  signInEvent('login.oidc', address, { sub: email, ...(role ? { role } : {}), via: 'session' }, 'ok')
}

/** A sign-out of the Hub, for the audit log (the portal's is its route's event). */
export function hubSignedOut(address: string, sub: string): void {
  signInEvent('logout', address, sub === 'admin' ? { sub, role: 'admin', via: 'session' } : { sub, via: 'session' }, 'ok')
}

/**
 * An OIDC callback that did not sign anyone in: logged, never counted against its address. A callback cannot be
 * guessed (the provider's code, bound to the browser's flow cookie), and a whole room behind one company address
 * would lock itself out with a few wrong accounts or cancelled sign-ins.
 */
export function oidcSignInFailed(address: string, err: unknown): void {
  console.log(`[login] ${address}: failed sign-in with OIDC: ${err instanceof Error ? err.message : err}`)
  signInEvent('login.oidc', address, ANONYMOUS, 'denied', err instanceof Error ? err.message : String(err))
}

/** "3 minutes" / "1 hour", for a message. */
export function waitText(ms: number): string {
  const min = Math.ceil(ms / 60_000)
  return min >= 60 ? `${Math.ceil(min / 60)} hour${min > 60 ? 's' : ''}` : `${min} minute${min === 1 ? '' : 's'}`
}
