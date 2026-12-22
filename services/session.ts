import crypto from 'node:crypto'
import { cookieHeader, SESSION_COOKIE, SESSION_MAX_AGE } from './cookies'
import { parseDuration } from './duration'

// Moved: whoever only handles cookies needs none of what signs a session
export { publicUrl } from './publicUrl'
export { cookieHeader, cookieName, getCookie, setsSessionCookie, SESSION_COOKIE, SESSION_MAX_AGE } from './cookies'

export type Role = 'user' | 'admin'
/** seen: when its user last did something (seconds); the session ends SESSION_IDLE_TIMEOUT after it */
export interface Session { sub: string; role: Role; exp: number; seen?: number }
/** id: this one sign-in, the same through every renewal; iat: when it was made (ms). What a sign-out is compared with */
export interface SignedSession extends Session { seen: number; id: string; iat: number }

export const DEFAULT_IDLE_TIMEOUT = '30m'

/** SESSION_IDLE_TIMEOUT in seconds (default 30m): signed out after that long without doing anything; null = off. */
export function idleTimeout(env: NodeJS.ProcessEnv = process.env): number | null {
  const v = (env.SESSION_IDLE_TIMEOUT ?? '').trim().toLowerCase()
  if (v === 'off' || v === '0') return null
  const ms = parseDuration(v || DEFAULT_IDLE_TIMEOUT, 'smhd') ?? parseDuration(DEFAULT_IDLE_TIMEOUT)!
  return Math.floor(ms / 1000)
}

let generatedSecret: string | undefined

function secret(env: NodeJS.ProcessEnv): string {
  if (env.SESSION_SECRET) return env.SESSION_SECRET
  if (!generatedSecret) {
    generatedSecret = crypto.randomBytes(32).toString('hex')
    console.warn('[session] SESSION_SECRET is not set; using a temporary one (everyone is signed out on restart)')
  }
  return generatedSecret
}

function mac(data: string, env: NodeJS.ProcessEnv): string {
  return crypto.createHmac('sha256', secret(env)).update(data).digest('base64url')
}

export function signValue(payload: object, env: NodeJS.ProcessEnv = process.env): string {
  const data = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `${data}.${mac(data, env)}`
}

export function verifyValue<T>(value: string | undefined, env: NodeJS.ProcessEnv = process.env): T | null {
  if (!value) return null
  const dot = value.lastIndexOf('.')
  if (dot < 1) return null
  const data = value.slice(0, dot)
  const sig = Buffer.from(value.slice(dot + 1))
  const expected = Buffer.from(mac(data, env))
  if (sig.length !== expected.length || !crypto.timingSafeEqual(sig, expected)) return null
  try {
    return JSON.parse(Buffer.from(data, 'base64url').toString('utf8')) as T
  } catch {
    return null
  }
}

export function createSession(sub: string, role: Role, now = Date.now(), env: NodeJS.ProcessEnv = process.env): string {
  const t = Math.floor(now / 1000)
  return signValue({ sub, role, exp: t + SESSION_MAX_AGE, seen: t, id: crypto.randomBytes(16).toString('hex'), iat: now }, env)
}

/**
 * A session from before 0.26 has no id: worked out of what its renewals do not change. Two sign-ins of one user in the
 * same second share it, so signing out of one ends both.
 */
export const oldId = (s: Session) => `old:${crypto.createHash('sha256').update(JSON.stringify([s.sub, s.role, s.exp])).digest('hex')}`

/** A session made before seen existed: as if last active when it was made. */
const seenOf = (s: Session) => typeof s.seen === 'number' ? s.seen : s.exp - SESSION_MAX_AGE

/** A session this server signed and whose 7 days are not over, however long its user did nothing (a sign-out takes those too) */
export function signedSession(value: string | undefined, now = Date.now(), env: NodeJS.ProcessEnv = process.env): SignedSession | null {
  const s = verifyValue<Session & { id?: unknown; iat?: unknown }>(value, env)
  if (!s || typeof s.sub !== 'string' || !s.sub || (s.role !== 'user' && s.role !== 'admin') || typeof s.exp !== 'number') return null
  if (s.exp <= Math.floor(now / 1000)) return null
  return {
    sub: s.sub, role: s.role, exp: s.exp, seen: seenOf(s),
    id: typeof s.id === 'string' && s.id ? s.id : oldId(s),
    iat: typeof s.iat === 'number' && Number.isFinite(s.iat) ? s.iat : (s.exp - SESSION_MAX_AGE) * 1000,
  }
}

/** Its user did nothing for SESSION_IDLE_TIMEOUT */
function isIdle(s: Session, now: number, env: NodeJS.ProcessEnv): boolean {
  const idle = idleTimeout(env)
  return idle !== null && Math.floor(now / 1000) - seenOf(s) >= idle
}

/** As signedSession, null once it is idle */
export function activeSession(value: string | undefined, now = Date.now(), env: NodeJS.ProcessEnv = process.env): SignedSession | null {
  const s = signedSession(value, now, env)
  return s && !isIdle(s, now, env) ? s : null
}

const renewed = (s: SignedSession, now: number, env: NodeJS.ProcessEnv) => signValue({ ...s, seen: Math.floor(now / 1000) }, env)

/**
 * Whose session it is, env giving the idle time only. Whether it was signed out is not looked at: only the login service
 * knows (login/sessions.ts).
 */
export function readSession(value: string | undefined, now = Date.now(), env: NodeJS.ProcessEnv = process.env): Session | null {
  const s = signedSession(value, now)
  return s && !isIdle(s, now, env) ? { sub: s.sub, role: s.role, exp: s.exp, seen: s.seen } : null
}

/** Seconds left before the session ends for doing nothing (null: no idle limit). */
export function idleLeft(s: Session, now = Date.now(), env: NodeJS.ProcessEnv = process.env): number | null {
  const idle = idleTimeout(env)
  return idle === null ? null : Math.max(0, seenOf(s) + idle - Math.floor(now / 1000))
}

/** The session's text again, its user active now; its id, its start and the 7-day end stay. Null for no valid session. */
export function renewedSession(value: string | undefined, now = Date.now(), env: NodeJS.ProcessEnv = process.env): string | null {
  const s = activeSession(value, now, env)
  return s && renewed(s, now, env)
}

/** The session cookie again, its user active now (the 7-day end stays); null for no valid session. */
export function touchedSessionCookie(value: string | undefined, now = Date.now(), env: NodeJS.ProcessEnv = process.env): string | null {
  const s = signedSession(value, now)
  return s && !isIdle(s, now, env) ? cookieHeader(SESSION_COOKIE, renewed(s, now, process.env), s.exp - Math.floor(now / 1000)) : null
}

/** The Hub's own sign-in. iat: when it was issued (ms), to compare with a sign-out; one from before 0.21.8 counts as issued SESSION_MAX_AGE before exp */
export interface HubSession { sub: string; name: string | null; exp: number; iat: number }

export function createHubSession(sub: string, name: string | null, now = Date.now(), env: NodeJS.ProcessEnv = process.env): string {
  return signValue({ hub: true, sub, name, iat: now, exp: Math.floor(now / 1000) + SESSION_MAX_AGE }, env)
}

export function readHubSession(value: string | undefined, now = Date.now(), env: NodeJS.ProcessEnv = process.env): HubSession | null {
  const s = verifyValue<HubSession & { hub?: boolean }>(value, env)
  // hub: true keeps a Purgatorium session value from being replayed here
  if (!s || s.hub !== true || typeof s.sub !== 'string' || !s.sub || typeof s.exp !== 'number') return null
  if (s.exp <= Math.floor(now / 1000)) return null
  const iat = typeof s.iat === 'number' && Number.isFinite(s.iat) ? s.iat : (s.exp - SESSION_MAX_AGE) * 1000
  return { sub: s.sub, name: typeof s.name === 'string' ? s.name : null, exp: s.exp, iat }
}
