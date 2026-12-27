// What the web writes about signing in and out: a line in the log ([login] <address>: …, e.g. for fail2ban) and an event
// in the audit log, from the login service's answer. Neither ever holds what was typed.
import { recordEvent, recordUnauthenticated } from './audit/index'
import { auditContext } from './audit/context'
import { ANONYMOUS } from './audit/event'
import type { Actor, Outcome } from './audit/event'
import { needsCertificate, type LoginOps } from './login/ops'

type AdminSignIn = LoginOps['adminSignIn']['out']

/** The admin's password sign-in (the portal's and the Hub's): null when it worked, else what to tell the browser. */
export function adminSignInEvent(address: string, user: string, r: AdminSignIn): string | null {
  // A password typed into the user field, a name made up to stand as someone: the admin (as everything the admin does
  // afterwards; the role only when signed in) when it is ADMIN_USER, else anonymous
  const isAdmin = r.ok || r.why === 'bad password' || (r.why !== 'unknown user' && !!user && user === process.env.ADMIN_USER)
  const actor: Actor = !isAdmin ? ANONYMOUS : r.ok ? { sub: 'admin', role: 'admin', via: 'session' } : { sub: 'admin', via: 'session' }
  signInEvent('login.admin', address, actor, r.ok ? 'ok' : 'denied', r.ok ? undefined : r.why)
  if (r.ok) {
    console.log(`[login] ${address}: admin signed in`)
    return null
  }
  if (r.why === 'off') {
    console.log(`[login] ${address}: admin sign-in refused (ADMIN_LOGIN is off)`)
    return 'Administrator sign-in is turned off'
  }
  if (r.why === 'certificate') {
    console.log(`[login] ${address}: admin sign-in refused (${r.of ? 'the client certificate of another user' : 'no valid client certificate'})`)
    return needsCertificate('admin', r.of ?? null)
  }
  if (r.why === 'throttled') {
    const wait = r.waitMs ?? 0
    console.log(`[login] ${address}: refused, too many failed sign-ins (${Math.ceil(wait / 1000)} s to wait)`)
    return `Too many failed sign-ins: try again in ${waitText(wait)}`
  }
  console.log(`[login] ${address}: failed admin sign-in`)
  return 'Invalid username or password'
}

// A refused sign-in can come from anyone: limited per address (the first one is always written at once)
function signInEvent(action: string, address: string, actor: Actor, outcome: Outcome, why?: string): void {
  try {
    const event = {
      action, outcome, channel: auditContext()?.channel ?? 'api', actor,
      ...(address && address !== 'unknown' ? { ip: address.slice(0, 100) } : {}),
      ...(why ? { detail: { why: why.slice(0, 200) } } : {}),
    }
    // One who signs out was signed in: never counted among those
    if (outcome === 'ok' || action === 'logout') void recordEvent(event)
    else recordUnauthenticated(event)
  } catch { /* the audit log never fails a sign-in */ }
}

/** An OIDC sign-in that worked (the portal's and the Hub's), for the audit log. */
export function oidcSignedIn(address: string, email: string, role?: 'user' | 'admin'): void {
  signInEvent('login.oidc', address, { sub: email, ...(role ? { role } : {}), via: 'session' }, 'ok')
}

/** A sign-out of the Hub, done or not (the login service did not answer), for the audit log (the portal's is its route's event). */
export function hubSignedOut(address: string, sub: string, done: boolean): void {
  signInEvent('logout', address, sub === 'admin' ? { sub, role: 'admin', via: 'session' } : { sub, via: 'session' }, done ? 'ok' : 'failed')
}

/**
 * An OIDC callback that did not sign anyone in: logged, never counted against its address. A callback cannot be
 * guessed (the provider's code, bound to the browser's flow cookie), and a whole room behind one company address
 * would lock itself out with a few wrong accounts or cancelled sign-ins.
 */
export function oidcSignInFailed(address: string, why: string): void {
  console.log(`[login] ${address}: failed sign-in with OIDC: ${why}`)
  signInEvent('login.oidc', address, ANONYMOUS, 'denied', why)
}

/** "3 minutes" / "1 hour", for a message. */
export function waitText(ms: number): string {
  const min = Math.ceil(ms / 60_000)
  return min >= 60 ? `${Math.ceil(min / 60)} hour${min > 60 ? 's' : ''}` : `${min} minute${min === 1 ? '' : 's'}`
}
