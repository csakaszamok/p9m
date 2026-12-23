import fs from 'node:fs'
import path from 'node:path'
import { writeFileDurable } from '../atomicWrite'
import { SESSION_MAX_AGE } from '../cookies'
import { loginFile } from '../dataPaths'
import { oldId, readHubSession, signedSession, type HubSession, type SignedSession } from '../session'

/**
 * Who has signed out, in data/login/sessions.json: a cookie is a signed text that stays right until its end, so what
 * ends one early is kept here. Read at each question and written in one synchronous step: no sign-out can fall between
 * another's read and write.
 */
interface SignOuts {
  /** Everything made until then is void (ms; "Sign everyone out") */
  before: number
  /** A session's id → its own end (seconds) */
  voided: Map<string, number>
  /** A user, in small letters → when they last signed out (ms): their Hub cookies from before it are over */
  signedOut: Map<string, number>
}

/** Kept this long past what it ends: a clock that ran ahead for a while must not drop a sign-out that still counts */
const SPARE_MS = 30 * 86_400_000

const file = (env: NodeJS.ProcessEnv) => loginFile('sessions.json', env)

const numbers = (v: unknown): Map<string, number> | null => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null
  const all = Object.entries(v)
  return all.every(([, n]) => Number.isFinite(n)) ? new Map(all as Array<[string, number]>) : null
}

/** The file's owner; the folder's when it cannot be entered */
function whose(f: string): string {
  for (const at of [f, path.dirname(f)]) try {
    const { uid, gid, mode } = fs.statSync(at)
    return `${at} belongs to ${uid}:${gid}, mode ${(mode & 0o777).toString(8)}`
  } catch { /* the folder's then */ }
  return 'its folder cannot be looked at either'
}

/** No file: nobody has signed out. One that is there and unreadable throws: as empty it would bring sessions back */
function load(env: NodeJS.ProcessEnv): SignOuts {
  const f = file(env)
  const broken = (why: string) => new Error(`${f} cannot be read (${why}). It says which sessions were signed out, so p9m-login does not go on without it: put it right, or delete it (sessions signed out in the last 7 days then work again)`)
  let text: string
  try { text = fs.readFileSync(f, 'utf8') } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return { before: 0, voided: new Map(), signedOut: new Map() }
    if (code === 'EACCES' || code === 'EPERM') throw new Error(`${f} cannot be read (${code}), if it is there: ${whose(f)}, and p9m-login runs as ${process.getuid?.()}:${process.getgid?.()}. docker compose up -d gives it its files; docker compose logs p9m-login-data says why it could not`)
    throw broken(code ?? 'error')
  }
  let v: unknown
  try { v = JSON.parse(text) } catch { throw broken('not JSON') }
  const said = (v ?? {}) as Record<string, unknown>
  const voided = numbers(said.voided), signedOut = numbers(said.signedOut)
  if (!Number.isFinite(said.before) || !voided || !signedOut) throw broken('not of its form')
  return { before: said.before as number, voided, signedOut }
}

/** Without what ends nothing any more: a session past its end, a sign-out older than any cookie. On the disk before it answers */
function save(s: SignOuts, now: number, env: NodeJS.ProcessEnv): void {
  for (const [id, exp] of s.voided) if (exp * 1000 + SPARE_MS <= now) s.voided.delete(id)
  for (const [sub, at] of s.signedOut) if (at + SESSION_MAX_AGE * 1000 + SPARE_MS <= now) s.signedOut.delete(sub)
  writeFileDurable(file(env), JSON.stringify({ before: s.before, voided: Object.fromEntries(s.voided), signedOut: Object.fromEntries(s.signedOut) }))
}

function noteSignOut(s: SignOuts, sub: string, now: number): void {
  const key = sub.toLowerCase()
  s.signedOut.set(key, Math.max(now, s.signedOut.get(key) ?? 0))
}

// Made in the same millisecond as the sign-out: over too
const isVoid = (s: SignedSession, o: SignOuts) => s.iat <= o.before || o.voided.has(s.id)
const hubIsVoid = (s: HubSession, o: SignOuts) => s.iat <= Math.max(o.before, o.signedOut.get(s.sub.toLowerCase()) ?? 0)

/** Throws when sessions.json is there and unreadable (at the start) */
export function checkSessions(env: NodeJS.ProcessEnv = process.env): void { load(env) }

/** Signed out: by its own id, or with everyone */
export function sessionIsVoid(s: SignedSession, env: NodeJS.ProcessEnv = process.env): boolean { return isVoid(s, load(env)) }

/** When everyone was last signed out (ms); 0: never */
export function everyoneOutAt(env: NodeJS.ProcessEnv = process.env): number { return load(env).before }

/** Its user signed out since, of the Hub or of Purgatorium, or everyone was */
export function hubSessionIsVoid(s: HubSession, env: NodeJS.ProcessEnv = process.env): boolean { return hubIsVoid(s, load(env)) }

/**
 * Ends this one session, whatever its text after a renewal, and the Hub cookies its user has. Whose it was; null when it
 * is no session, or over already (an old copy of a cookie cannot sign its user out of the Hub again). One past its
 * idle time is still theirs.
 */
export function voidSession(value: string, now = Date.now(), env: NodeJS.ProcessEnv = process.env): string | null {
  const s = signedSession(value, now, env)
  if (!s) return null
  const o = load(env)
  if (isVoid(s, o)) return null
  o.voided.set(s.id, s.exp)
  // 0.25 renews a session without its id: after a way back to it and forward again, that text is this session too
  o.voided.set(oldId(s), s.exp)
  noteSignOut(o, s.sub, now)
  save(o, now, env)
  return s.sub
}

/** Signs its user out of the Hub, everywhere; their Purgatorium sessions stay. Whose it was, null as above */
export function endHubSession(value: string, now = Date.now(), env: NodeJS.ProcessEnv = process.env): string | null {
  const s = readHubSession(value, now, env)
  if (!s) return null
  const o = load(env)
  if (hubIsVoid(s, o)) return null
  noteSignOut(o, s.sub, now)
  save(o, now, env)
  return s.sub
}

/** Signs everyone out: all sessions and Hub cookies made until now. The date that counts, which never goes back (a clock set back) */
export function voidAll(nowMs: number, env: NodeJS.ProcessEnv = process.env): number {
  const o = load(env)
  o.before = Math.max(o.before, nowMs)
  save(o, nowMs, env)
  return o.before
}
