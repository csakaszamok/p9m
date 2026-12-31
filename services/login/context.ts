import { AsyncLocalStorage } from 'node:async_hooks'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { internalOnly } from '../appAccess/internal'
import { signedOutAt } from '../appAccess/signouts'
import { cookieHeader, cookieIn, SESSION_COOKIE, setsSessionCookie } from '../cookies'
import { ExecutorError } from '../executor/errors'
import type { Principal } from '../principal'
import { LoginDownError } from './client'
import { login, proverForTests, testRound } from './index'
import { CallRefused, type LoginOps, type Needs } from './ops'
import { peek, PROOF_SECONDS } from './seal'

/**
 * Who is asking, for one request of the web: the login service is asked once, before the request's work, and its
 * answer stays with that request alone, so getPrincipal(req) needs no await. Nothing is kept across requests: a
 * revoked token stops at once. An answer counts only for the credential it was given for, and a proof only for its
 * own principal: code that runs in another request's context by mistake gets nothing, never that one's rights.
 */

/** certificate, from, bare: as LoginOps['prove'] has them. scriptProof: what an admin script sent with its request ('' : nothing). Only the script socket sets it (services/scriptSocket.ts) */
export interface Asked { authorization?: string; session?: string; renew?: boolean; scriptProof?: string; certificate?: string; from?: string; bare?: boolean }
/** at: when it was asked (ms). What is made of the answer and lasts carries this time, so a sign-out since then ends it too */
export interface Proved { proof: string; principal: Principal; at: number; session?: { value?: string; exp: number; idleLeft: number | null } }

/** A proof older than this is asked for anew: it still has to reach the executor in its 60 seconds */
const FRESH_MS = 45_000

/** asked: the credential it came from; null for one the login service gave otherwise, which cannot be asked for again */
interface Held { asked: Asked | null; principal: Principal; proof: string; at: number; stale?: true; renewing?: Promise<void> }
/** staled: how often staleProofs was called; an answer asked for before the last time does not count as fresh */
interface Context { key: string | null; script?: true; certificate?: string; needs?: Needs; proved: Proved | null; failed?: { err: unknown }; held: Held[]; staled: number }

const contexts = new AsyncLocalStorage<Context>()
/** Handlers the tests call without a request around them; never used where there is no tests' prover */
let testContext: Context & { round: number } = { key: null, proved: null, held: [], staled: 0, round: 0 }
/** What one test's calls held does not serve the next one's */
function ofThisTest(): Context {
  if (testContext.round !== testRound()) testContext = { key: null, proved: null, held: [], staled: 0, round: testRound() }
  return testContext
}

function context(): Context {
  const c = contexts.getStore() ?? (proverForTests() ? ofThisTest() : null)
  if (!c) throw new Error('who is asking, outside a request (services/login/context.ts)')
  return c
}

/**
 * Takes the header off that a script's proof comes in (Node has it once, in lower case, whatever was sent). Done for
 * every request on every listener: a proof from anywhere but the script socket is nobody's, and no code after this
 * sees one.
 */
export function takeProof(req: IncomingMessage): string {
  const sent = req.headers['x-p9m-proof']
  delete req.headers['x-p9m-proof']
  return typeof sent === 'string' ? sent : ''
}

/** This request's, for a call to the login service: the field to add */
export function shownNow(): { certificate?: string } {
  const certificate = contexts.getStore()?.certificate
  return certificate ? { certificate } : {}
}

const isBearer = (authorization: string | null | undefined): authorization is string => !!authorization?.startsWith('Bearer ')

/** With a token the cookie does not count (core.ts), so it is not sent either */
function askedIn(authorization: string | null | undefined, cookie: string | null | undefined, renew: boolean): Asked {
  if (isBearer(authorization)) return { authorization }
  const session = cookieIn(cookie ?? '', SESSION_COOKIE)
  return session ? { session, ...(renew ? { renew } : {}) } : {}
}

/** Only opening a page and POST /me/active are doing something: a poll never keeps a session alive */
const renews = (method: string | undefined, path: string, mode: string | string[] | null | undefined): boolean =>
  (method === 'GET' && mode === 'navigate') || (method === 'POST' && path === '/me/active')

export function askedOf(req: IncomingMessage): Asked {
  return askedIn(req.headers.authorization, req.headers.cookie, renews(req.method, (req.url ?? '/').split('?')[0], req.headers['sec-fetch-mode']))
}
const askedOfWeb = (req: Request): Asked =>
  askedIn(req.headers.get('authorization'), req.headers.get('cookie'), renews(req.method, new URL(req.url).pathname, req.headers.get('sec-fetch-mode')))

/**
 * Nobody asks there who it is. Besides the call saved: a login service that hangs holds up no wake, and what a
 * visitor sends to an app (its own tokens) stays out of it. The registry's notifications carry a secret of their own, and
 * so does Prometheus (metrics/door.ts).
 */
const NOBODY_ASKS = /^\/(assets\/[^/]+|swagger|swagger\.json|wake|wake\/ready|registry\/notify|metrics)$/

/** As askedOf, for the server: nothing for a path where nobody asks */
export function askedFor(path: string, req: IncomingMessage): Asked {
  return NOBODY_ASKS.test(path) || internalOnly(path) ? {} : askedOf(req)
}

/** Who asks, for server.ts: with the script socket's proof ('' too: a script without one) nothing else of the request counts */
export function askedWith(path: string, req: IncomingMessage, scriptProof: string | undefined): Asked {
  return scriptProof === undefined ? askedFor(path, req) : { scriptProof }
}

/** Whether this request came from an admin script, on its own socket, with the admin's proof */
export function byAdminScript(): boolean {
  const c = contexts.getStore()
  return !!c?.script && !!c.proved
}

/** The credential as text, to tell whether two are the same; null: none */
function keyOf(a: Asked): string | null {
  if (isBearer(a.authorization)) return `token ${a.authorization.slice(7).trim()}`
  return a.session ? `session ${a.session}` : null
}

/** A credential too long for the service is nobody's */
async function ask(a: Asked, c?: Context): Promise<LoginOps['prove']['out']> {
  try {
    const out = await login().call('prove', a)
    if (c && !out.signedIn && out.needs) c.needs = out.needs
    return out
  } catch (err) {
    if (err instanceof CallRefused) return { signedIn: false }
    throw err
  }
}

const same = (a: Principal, b: Principal): boolean => a.sub === b.sub && a.via === b.via && a.tokenId === b.tokenId

/** Its answer, kept for proofFor. The principal is the service's own word, never read from a proof's text */
function hold(c: Context, a: Asked, out: LoginOps['prove']['out'], at: number, staled = c.staled): Proved | null {
  if (!out.signedIn) return null
  const { proof, principal, session } = out
  // Without renew: only the request itself keeps its session alive, not what it does later
  const { renew: _, ...again } = a
  c.held = [{ asked: again, principal, proof, at, ...(staled === c.staled ? {} : { stale: true as const }) }, ...c.held.filter(h => !same(h.principal, principal))]
  return { proof, principal, at, ...(session ? { session } : {}) }
}

const ADMIN_SCRIPT = { sub: 'admin', role: 'admin', via: 'admin-token' } as const satisfies Principal

/**
 * A script brings its own proof (web-call.mjs asked p9m-login's socket for the scripts), so nobody is asked. The web
 * cannot check it, the executor does; here it only has to say that it is the admin's own and nothing narrower, and the
 * script socket is what makes the request the admin's. There is no asking for another: it ends with its 60 seconds.
 */
function scriptContext(proof: string): Context {
  const c: Context = { key: null, script: true, proved: null, held: [], staled: 0 }
  const said = peek<Record<string, unknown>>(proof)
  if (!said || !Number.isSafeInteger(said.iat)) return c
  const { iat, exp: _exp, for: _for, ...who } = said
  const admin = Object.keys(who).length === 3 && who.sub === ADMIN_SCRIPT.sub && who.role === ADMIN_SCRIPT.role && who.via === ADMIN_SCRIPT.via
  if (!admin) return c
  const at = Math.min(Date.now(), (iat as number) * 1000)
  c.held = [{ asked: null, principal: ADMIN_SCRIPT, proof, at }]
  c.proved = { proof, principal: ADMIN_SCRIPT, at }
  return c
}

/** Asks once when there is a credential, then runs fn. login down: fn runs, and whoever asks who it is gets LoginDownError */
export async function withLogin<T>(a: Asked, fn: () => Promise<T>): Promise<T> {
  if (a.scriptProof !== undefined) return contexts.run(scriptContext(a.scriptProof), fn)
  const c: Context = { key: keyOf(a), proved: null, held: [], staled: 0, ...(a.certificate ? { certificate: a.certificate } : {}) }
  if (c.key !== null) {
    const at = Date.now()
    try { c.proved = hold(c, a, await ask(a, c), at) } catch (err) { c.failed = { err } }
  }
  return contexts.run(c, fn)
}

/** The answer for this request's own credential; null: not signed in. Throws LoginDownError */
export function provedOf(req: Request): Proved | null {
  const c = context()
  const a = askedOfWeb(req)
  const key = keyOf(a)
  // The script socket lets no other credential through
  if (key === null) return c.script ? c.proved : null
  if (c === testContext) return hold(c, a, proverForTests()!(a), Date.now())
  if (key !== c.key) return null
  if (c.failed) throw c.failed.err
  return c.proved
}

/** Whether this request's own credential is someone's: false where nobody asked, or the login service did not answer. Never throws */
export const signedIn = (): boolean => !!contexts.getStore()?.proved

/** What a refused request is told: a program that only lacks a certificate has to hear that */
export const whyUnauthorized = (): string => WHY[contexts.getStore()?.needs ?? 'nothing']
const WHY: Record<Needs | 'nothing', string> = {
  nothing: 'Unauthorized',
  'same user': 'Unauthorized: this server asks for the certificate of the user the token belongs to. The one sent with this request is of another user, or the token does not work (any more)',
  'same sandbox': 'Unauthorized: the certificate sent with this request is for a program in one sandbox. It counts only with an access token limited to that sandbox, of the same user. This one is another, or it does not work (any more)',
  certificate: 'Unauthorized: this server asks programs for a client certificate too. Make one for a program in the console, under Certificates, or ask the admin for an invitation link, and send it with the request (curl --cert)',
}

/** Another credential in the same request (docker login's password). Throws LoginDownError */
export async function proveAlso(a: Asked): Promise<Proved | null> {
  const c = context()
  const at = Date.now(), staled = c.staled
  return hold(c, a, await ask(a), at, staled)
}

/** Keeps a proof the login service gave otherwise (grant.use). again: the credential it is asked for anew with; without one it ends with its 60 seconds */
export function keepProof(proof: string, principal: Principal, again: Asked | null = null): void {
  const c = context()
  c.held = [{ asked: again, principal, proof, at: Date.now() }, ...c.held.filter(h => !same(h.principal, principal))]
}

/** A session's answer from before its user signed out, or everyone was: this session may be over */
function beforeSignOut(h: Held): boolean {
  if (!h.asked?.session) return false
  const at = signedOutAt(h.principal.sub)
  return at !== null && h.at <= at
}

const refused = (why: string) => new ExecutorError(401, `proof: ${why}`)

async function renew(h: Held, asked: Asked): Promise<void> {
  const at = Date.now()
  const out = await ask(asked)
  if (!out.signedIn || !same(out.principal, h.principal)) throw refused('not signed in any more')
  h.proof = out.proof
  h.at = at
  delete h.stale
}

/**
 * The proof to send for this caller: the one held, or a new one when it is older than 45 s, or its user signed out since
 * (in this browser: refused; in another: goes on), or when it is the one given as notTaken, which the executor refused.
 * Throws ExecutorError(401) when none fits. The role is not compared: a page may name a lower one than the proof says,
 * and then filters what it gets back itself.
 */
export async function proofFor(p: Principal, notTaken?: string): Promise<string> {
  const c = context()
  const old = notTaken === undefined ? undefined : c.held.find(x => same(x.principal, p) && x.proof === notTaken)
  if (old && !old.asked) throw refused('refused')
  if (old) old.stale = true
  // Once a call: with a clock set back, every new answer would be from before the sign-out too
  let askedAnew = false
  for (;;) {
    const h = c.held.find(x => same(x.principal, p))
    if (!h) throw refused('none for this caller')
    const age = Date.now() - h.at
    if (!h.asked) {
      // A second less: a proof's times are in whole seconds
      if (age >= (PROOF_SECONDS - 1) * 1000) throw refused('expired')
      return h.proof
    }
    if (!h.stale && age <= FRESH_MS && (askedAnew || !beforeSignOut(h))) return h.proof
    // Several calls of one request share the question; one that failed is dropped, so the next call asks again
    // (one already on its way may be from before the sign-out)
    if (!h.renewing) askedAnew = true
    await (h.renewing ??= renew(h, h.asked).finally(() => { delete h.renewing }))
    // Around once more: staleProofs meanwhile has put another entry in this one's place
  }
}

/** How often whileAllowed asks: what is revoked is over within 10 seconds, the answer's way and the closing included */
const LOOK_AGAIN_MS = 4_000

/**
 * For what stays open after the request that opened it (a terminal, logs being followed): asks again and again whether
 * its caller would still get it, and calls gone, once, when not: the certificate is revoked, or everyone is asked for one
 * now and this one came without; or the token is gone. The answer stops it, when it is over by itself. A session is not
 * asked for: one that ends while somebody watches a long build ends nothing here. Nor does a login service that is down.
 */
export function whileAllowed(p: Principal, gone: () => void, everyMs = LOOK_AGAIN_MS): () => void {
  const asked = contexts.getStore()?.held.find(h => same(h.principal, p))?.asked
  if (!asked) return () => {}
  const allowed = async (): Promise<boolean> => {
    if (isBearer(asked.authorization)) {
      const out = await ask(asked)
      return out.signedIn && same(out.principal, p)
    }
    const { required, owner } = await login().call('certificates.check', asked.certificate ? { certificate: asked.certificate } : {})
    return !required || owner === p.sub
  }
  let over = false
  let timer: NodeJS.Timeout | undefined
  const again = () => {
    timer = setTimeout(async () => {
      const still = await allowed().catch(() => true)
      if (over) return
      if (still) { again(); return }
      over = true
      gone()
    }, everyMs)
    timer.unref()
  }
  again()
  return () => { over = true; clearTimeout(timer) }
}

/** After tokens.addSandbox: the next proofFor asks again */
export function staleProofs(): void {
  const c = context()
  c.staled++
  // New entries: an answer already on its way is from before, and goes to the old one
  c.held = c.held.map(h => h.asked ? { asked: h.asked, principal: h.principal, proof: h.proof, at: h.at, stale: true } : h)
}

/** The session's cookie, its idle time started again; null unless this request asked for that. For its own browser only */
export function renewedCookie(req: Request): string | null {
  const s = provedOf(req)?.session
  return s?.value ? cookieHeader(SESSION_COOKIE, s.value, s.exp - Math.floor(Date.now() / 1000)) : null
}

/** A page was opened: its answer starts the session's idle time again. POST /me/active does that itself, once it has checked the origin */
export function renewSession(req: Request, res: Response): void {
  if (req.method !== 'GET' || setsSessionCookie(res.headers.getSetCookie())) return
  let cookie: string | null
  // The login service is down, and this page did not need it
  try { cookie = renewedCookie(req) } catch { return }
  // A Response.redirect() has immutable headers: that page is not opened, nothing to renew
  if (cookie) try { res.headers.append('set-cookie', cookie) } catch { /* immutable */ }
}

const DOWN_PAGE = (text: string) => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Sign-in is not available</title><link rel="stylesheet" href="/assets/style.css"></head><body class="login"><main class="card"><h1>Sign-in is not available</h1><p>${text}</p></main></body></html>`

/** The request needed the login service, and it did not answer: a 503, a page where one was opened. False: another error */
export function answerLoginDown(err: unknown, req: IncomingMessage, res: ServerResponse): boolean {
  if (!(err instanceof LoginDownError) || res.headersSent) return false
  const page = req.headers['sec-fetch-mode'] === 'navigate'
  res.writeHead(err.status, { 'Content-Type': page ? 'text/html; charset=utf-8' : 'application/json', 'Cache-Control': 'no-store' })
    .end(page ? DOWN_PAGE(err.message) : JSON.stringify({ error: err.message }))
  return true
}

/** Signed out, or the token revoked, while the request was at work: a 401, or the sign-in page where one was opened. False: another error */
export function answerSignedOut(err: unknown, req: IncomingMessage, res: ServerResponse): boolean {
  if (!(err instanceof ExecutorError) || err.status !== 401 || res.headersSent) return false
  if (req.headers['sec-fetch-mode'] === 'navigate') res.writeHead(303, { location: '/login', 'Cache-Control': 'no-store' }).end()
  else res.writeHead(401, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify({ error: 'Unauthorized' }))
  return true
}
