import { activeSession, type Session } from '../../services/session'

/** Whose session a cookie's value is, as at p9m-login; env gives the idle time only */
export function readSession(value: string | undefined, now = Date.now(), env: NodeJS.ProcessEnv = process.env): Session | null {
  const s = activeSession(value, now, { ...env, SESSION_SECRET: process.env.SESSION_SECRET })
  return s && { sub: s.sub, role: s.role, exp: s.exp, seen: s.seen }
}
