import crypto from 'node:crypto'
import { certificatesAsked, strictNow } from '../consoleTls'
import { shownNow } from '../login/context'
import { login } from '../login/index'

/**
 * With the switch on, the sandboxes' apps and the Hub open only to a browser with a valid certificate too, public apps
 * included. Which one counts is p9m-login's to say, at every request: a revoked one stops at once.
 */
/** owner: whose, of one for everything its owner may do; sandbox: of one for that sandbox alone; program: that one is for a program, which the registry takes too */
export interface VisitorsCertificate { required: boolean; owner: string | null; sandbox: string | null; program?: boolean }
export const NOT_ASKED: VisitorsCertificate = { required: false, owner: null, sandbox: null }

/** This request's. While the switch is off nobody is asked: the apps go on without the login service, but for one that
 * asks by itself (needed: p9m.access certificate). Throws LoginDownError */
export async function visitorsCertificate(needed = false): Promise<VisitorsCertificate> {
  if (!needed && !certificatesAsked()) return NOT_ASKED
  const { required, owner, sandbox, program } = await login().call('certificates.check', shownNow())
  return { required, owner, sandbox, program }
}

/**
 * Purgatorium's own requests to an app go through Traefik too (wake.ts: what opens a sandbox's idle timer, Portainer's
 * API), and have no certificate. They say whose they are instead: for one host, for half a minute, signed with a key of
 * this process alone. It stands for the certificate, never for a sign-in.
 */
export const OWN_HEADER = 'x-p9m-own'
const KEY = crypto.randomBytes(32)
const OWN_MS = 30_000
const signed = (what: string, host: string, until: string) => crypto.createHmac('sha256', KEY).update(`${what} ${until} ${host}`).digest('base64url')
const bare = (host: string) => host.replace(/:\d+$/, '').toLowerCase()

function sign(what: string, host: string, until: string): string { return `${until}.${signed(what, bare(host), until)}` }
function counts(what: string, host: string, sent: string | null | undefined, now: number): boolean {
  const [until, mac, more] = (sent ?? '').split('.')
  if (!mac || more !== undefined || !/^\d{1,15}$/.test(until) || Number(until) < now) return false
  const a = Buffer.from(mac), b = Buffer.from(signed(what, bare(host), until))
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}
export const ownRequest = (host: string, now = Date.now()): string => sign('own', host, String(now + OWN_MS))
export const isOwnRequest = (host: string, sent: string | null | undefined, now = Date.now()): boolean => counts('own', host, sent, now)

/**
 * The waiting page asks the console's /wake/ready whether its app answers. A browser shows no certificate in that request
 * (another origin's, without credentials), so the page, which was given out for one, has this in its question. The page
 * asks for 5 minutes at most (ui/waiting.js). In strict the question has to show a certificate all the same, to get past
 * Traefik: readyAsks tells the page to ask with credentials, and the answer names the page's origin (routes/wake/ready).
 */
export const readyAsks = (): boolean => strictNow()
export const readyKey = (host: string, now = Date.now()): string => sign('ready', host, String(now + 6 * 60_000))
export const mayAskReady = (host: string, key: string | null, now = Date.now()): boolean => !certificatesAsked() || counts('ready', host, key, now)
