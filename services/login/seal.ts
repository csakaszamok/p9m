import { generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto'
import type { Principal } from '../principal'
import type { Check } from '../executor/schema'

/**
 * What p9m-login signs: a proof of who is asking, a user's SSH keys, and what a client certificate opens. A sealed text is `<JSON>.<signature>`: the
 * JSON with every character past ASCII escaped (a header carries it; base64 would put a creator token's 3000 sandboxes
 * over the header limit), the signature Ed25519 over those bytes, base64url. Only types are taken from the web's and
 * the executor's side: the check of a principal's shape is passed in.
 */

export const PROOF_SECONDS = 60
/** A creator token's sandboxes at most: 3000 full names (at most 74 bytes each in JSON) stay under the executor's header limit, 256 KiB */
export const CREATOR_MAX = 3000
/** How far the signer's clock may be ahead of the checker's */
const AHEAD_MS = 5000
/** 64 bytes in base64url, without padding */
const SIGNATURE = /^[A-Za-z0-9_-]{86}$/
const ASCII = /^[\x20-\x7e]+$/

export type SealRefusal = 'missing' | 'malformed' | 'signature' | 'expired' | 'wrong use'
type Use = 'executor' | 'ssh-keys' | 'docker-keys'
type Refused = { refused: SealRefusal }

export function newKeyPair(): { privateKey: KeyObject; publicPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  return { privateKey, publicPem: publicKey.export({ type: 'spki', format: 'pem' }) as string }
}

function seal(body: object, use: Use, key: KeyObject, nowMs: number): string {
  const iat = Math.floor(nowMs / 1000)
  // Its use and times last: nothing in the body stands in for them
  const json = JSON.stringify({ ...body, iat, exp: iat + PROOF_SECONDS, for: use })
    .replace(/[\u007f-\uffff]/g, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`)
  return `${json}.${sign(null, Buffer.from(json), key).toString('base64url')}`
}

/** The two parts, or null. One spelling of a signature only: a text that merely decodes to the same bytes is not one */
function split(text: string): { payload: string; signature: Buffer } | null {
  const dot = text.lastIndexOf('.')
  const payload = text.slice(0, Math.max(dot, 0))
  const encoded = text.slice(dot + 1)
  // ASCII: other characters would not all reach the signed bytes as they are (a lone surrogate)
  if (!ASCII.test(payload) || !SIGNATURE.test(encoded)) return null
  const signature = Buffer.from(encoded, 'base64url')
  return signature.toString('base64url') === encoded ? { payload, signature } : null
}

function parse(payload: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(payload)
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : null
  } catch { return null }
}

/** Signature first, then use, then time; the body's shape is the caller's to check */
function open(text: string | undefined, use: Use, pub: KeyObject, nowMs: number): { body: Record<string, unknown>; exp: number } | Refused {
  if (text === undefined || text === '') return { refused: 'missing' }
  const parts = typeof text === 'string' ? split(text) : null
  if (!parts) return { refused: 'malformed' }
  // verify() throws without a key and takes one of another kind by that kind's rules
  if (pub?.asymmetricKeyType !== 'ed25519' || !verify(null, Buffer.from(parts.payload), pub, parts.signature)) return { refused: 'signature' }
  const said = parse(parts.payload)
  if (!said) return { refused: 'malformed' }
  const { iat, exp, for: saidUse, ...body } = said
  if (saidUse !== use) return { refused: 'wrong use' }
  if (!Number.isSafeInteger(iat) || !Number.isSafeInteger(exp) || (exp as number) - (iat as number) !== PROOF_SECONDS) return { refused: 'malformed' }
  if (nowMs >= (exp as number) * 1000 || (iat as number) * 1000 > nowMs + AHEAD_MS) return { refused: 'expired' }
  return { body, exp: exp as number }
}

export function signProof(p: Principal, key: KeyObject, nowMs = Date.now()): string {
  return seal(p, 'executor', key, nowMs)
}

export function verifyProof(text: string | undefined, pub: KeyObject, shape: Check<Principal>, nowMs = Date.now()): { principal: Principal; exp: number } | Refused {
  const opened = open(text, 'executor', pub, nowMs)
  if ('refused' in opened) return opened
  const r = shape(opened.body, 'principal')
  return r.ok ? { principal: r.value, exp: opened.exp } : { refused: 'malformed' }
}

/** A user's SSH keys as authorized_keys lines. It ends like a proof: an old one must not bring back a removed key */
export function signKeys(owner: string, lines: string[], key: KeyObject, nowMs = Date.now()): string {
  return seal({ owner, lines }, 'ssh-keys', key, nowMs)
}

export function verifyKeys(text: string, pub: KeyObject, nowMs = Date.now()): { owner: string; lines: string[] } | Refused {
  const opened = open(text, 'ssh-keys', pub, nowMs)
  if ('refused' in opened) return opened
  const { owner, lines } = opened.body
  return typeof owner === 'string' && owner !== '' && Array.isArray(lines) && lines.every(l => typeof l === 'string')
    ? { owner, lines: lines as string[] }
    : { refused: 'malformed' }
}

/**
 * That a client certificate counts, and whose it is. program: it is for a program in that sandbox alone; the executor
 * looks whether the sandbox is its owner's, as nobody has for the login service. to: the key
 * of p9m-gateway, which it was shown to (box.ts): a sandbox's Docker keys go sealed to that one alone
 */
export interface DockerPass { to: string; sub: string; role: 'user' | 'admin'; program?: string }

export function signPass(p: DockerPass, key: KeyObject, nowMs = Date.now()): string {
  return seal(p, 'docker-keys', key, nowMs)
}

export function verifyPass(text: string, pub: KeyObject, nowMs = Date.now()): DockerPass | Refused {
  const opened = open(text, 'docker-keys', pub, nowMs)
  if ('refused' in opened) return opened
  const { to, sub, role, program } = opened.body, is = (v: unknown): v is string => typeof v === 'string' && v !== ''
  if (!is(to) || !is(sub) || (role !== 'user' && role !== 'admin') || (program !== undefined && !is(program))) return { refused: 'malformed' }
  return { to, sub, role, ...(program !== undefined ? { program } : {}) }
}

/**
 * What a sealed text says, with nothing checked: not the signature, nor its use, time and shape. For the web, which
 * has no key and decides nothing by it.
 */
export function peek<T>(text: string): T | null {
  const parts = typeof text === 'string' ? split(text) : null
  return parts ? parse(parts.payload) as T | null : null
}
