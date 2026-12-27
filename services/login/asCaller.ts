import { ExecutorError } from '../executor/errors'
import type { Principal } from '../principal'
import { LoginDownError } from './client'
import { proofFor } from './context'
import { CallRefused, ProofRefused } from './ops'

/** What a route answers when the login service does not do what its caller asked. */

const STORES = { tokens: 'Token store unreadable', 'ssh-keys': 'SSH key store unreadable', certificates: 'Certificate store unreadable' }

/** The proof does not hold (any more): signed out, or the token was revoked, since the request came */
export const signedOut = (err: unknown): boolean => err instanceof ProofRefused || (err instanceof ExecutorError && err.status === 401)

/**
 * First in a catch that makes an answer of its own of any error (not found, a failure): who is asking could not be told,
 * or no longer is, which says nothing about what they asked for. Thrown on: webAnswer.ts answers it, a 503 or a 401.
 */
export function throwSignIn(err: unknown): void {
  if (err instanceof LoginDownError || signedOut(err)) throw err
}

/**
 * work with this caller's proof: its result, or the answer to send instead. A login service that is down is thrown on
 * (server.ts answers it with a 503). store: whose list it reads; another failure is that list's then.
 */
export async function asCaller<T>(p: Principal, work: (proof: string) => Promise<T>, store?: keyof typeof STORES): Promise<T | Response> {
  try {
    return await work(await proofFor(p))
  } catch (err) {
    if (signedOut(err)) return Response.json({ error: 'Unauthorized' }, { status: 401 })
    if (err instanceof CallRefused) return Response.json({ error: err.message }, { status: 400 })
    if (err instanceof LoginDownError || !store) throw err
    console.error(`[${store}] store unreadable:`, err instanceof Error ? err.message : err)
    return Response.json({ error: STORES[store] }, { status: 500 })
  }
}

/** Not signed out since the request came: before anything that outlives the request and that the login service does not check itself */
export async function stillSignedIn(p: Principal): Promise<boolean> {
  try { await proofFor(p); return true } catch (err) {
    if (signedOut(err)) return false
    throw err
  }
}

/** A page's answer when it is over */
export const toSignIn = (): Response => new Response(null, { status: 303, headers: { location: '/login' } })
