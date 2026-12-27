import crypto from 'node:crypto'
import { certificatesAsked } from '../consoleTls'
import { shownNow } from '../login/context'
import { login } from '../login/index'

/**
 * With the switch on, the sandboxes' apps and the Hub open only to a browser with a valid certificate too, public apps
 * included. Which one counts is p9m-login's to say, at every request: a revoked one stops at once.
 */
export interface VisitorsCertificate { required: boolean; owner: string | null }
export const NOT_ASKED: VisitorsCertificate = { required: false, owner: null }

/** This request's. While the switch is off nobody is asked: the apps go on without the login service. Throws LoginDownError */
export async function visitorsCertificate(): Promise<VisitorsCertificate> {
  if (!certificatesAsked()) return NOT_ASKED
  const { required, owner } = await login().call('certificates.check', shownNow())
  return { required, owner }
}

/**
 * Purgatorium's own requests to an app go through Traefik too (wake.ts: what opens a sandbox's idle timer, Portainer's
 * API), and have no certificate. They say whose they are instead: for one host, for half a minute, signed with a key of
 * this process alone. It stands for the certificate, never for a sign-in.
 */
export const OWN_HEADER = 'x-p9m-own'
const KEY = crypto.randomBytes(32)
const OWN_MS = 30_000
const signed = (host: string, until: string) => crypto.createHmac('sha256', KEY).update(`${until} ${host}`).digest('base64url')
const bare = (host: string) => host.replace(/:\d+$/, '').toLowerCase()

export function ownRequest(host: string, now = Date.now()): string {
  const until = String(now + OWN_MS)
  return `${until}.${signed(bare(host), until)}`
}
export function isOwnRequest(host: string, sent: string | null | undefined, now = Date.now()): boolean {
  const [until, mac, more] = (sent ?? '').split('.')
  if (!mac || more !== undefined || !/^\d{1,15}$/.test(until) || Number(until) < now) return false
  const a = Buffer.from(mac), b = Buffer.from(signed(bare(host), until))
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}
