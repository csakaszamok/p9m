import { createPublicKey, type KeyObject } from 'node:crypto'
import fs from 'node:fs'
import { verifyKeys, verifyPass, verifyProof, type DockerPass } from '../login/seal'
import type { Principal } from '../principal'
import { ExecutorError, NO_LOGIN_YET } from './errors'
import { KEYS, principalCheck } from './shapes'

/**
 * Who a user is, for the executor: only what the login service signed. The web cannot make a proof, so one that was
 * broken into acts for nobody but those who sign in meanwhile. The refusals name the reason, never what was sent.
 */

export interface ProofCheck {
  /** The caller a proof is for. ExecutorError: 401 `proof: <reason>`, 503 while there is no key */
  check(text: string | undefined): Principal
  /** The lines of a signed statement of that owner's SSH keys. ExecutorError: 403 `ownerKeys: <reason>`, 503 while there is no key */
  keys(text: string, owner: string): string[]
  /** Whose client certificate p9m-gateway was shown. ExecutorError: 403 `pass: <reason>`, 503 while there is no key */
  pass(text: string): DockerPass
}

export interface ProofCheckOptions {
  /** The login service's public key: a new one at each of its starts */
  keyFile: string
  now?: () => number
  read?: (f: string) => string
  /** What changes when the file does. Throws when it is not there */
  stat?: (f: string) => string
}

function stampOf(f: string): string {
  const s = fs.statSync(f, { bigint: true })
  return [s.ino, s.size, s.mtimeNs, s.ctimeNs].join(' ')
}

/** Anything but an ed25519 key is none: a proof would be checked by another kind's rules */
function ed25519(pem: string): KeyObject | null {
  try {
    const k = createPublicKey(pem)
    return k.asymmetricKeyType === 'ed25519' ? k : null
  } catch { return null }
}

export function proofCheck(o: ProofCheckOptions): ProofCheck {
  const now = o.now ?? (() => Date.now())
  const read = o.read ?? (f => fs.readFileSync(f, 'utf8'))
  const stat = o.stat ?? stampOf
  let key: KeyObject | undefined
  let stamp: string | null = null

  /** Reads the key file if it changed: whether there is another key now. One that cannot be used leaves the key there is */
  function load(): boolean {
    let at: string
    // Not there: not started yet, or just being replaced
    try { at = stat(o.keyFile) } catch { return false }
    if (at === stamp) return false
    let pem: string
    try { pem = read(o.keyFile) } catch { return false }
    // Taken before the read: what is written after it is seen as a change
    stamp = at
    const found = ed25519(pem)
    if (!found) {
      console.warn(`[executor] ${o.keyFile} holds no ed25519 key: ${key ? 'the one from before is kept' : 'no user can do anything'} until it does`)
      return false
    }
    key = found
    return true
  }

  /** A signature that does not fit may be of a login service that has just started: once more with its key, if there is one */
  function opened<T extends object>(verify: (k: KeyObject) => T | { refused: string }): T | { refused: string } {
    // seal.ts takes no key for a signature that does not fit
    let r = verify(key as KeyObject)
    if ('refused' in r && r.refused === 'signature' && load()) r = verify(key as KeyObject)
    if ('refused' in r && r.refused === 'signature' && !key) throw new ExecutorError(503, NO_LOGIN_YET)
    return r
  }

  return {
    check(text) {
      const r = opened(k => verifyProof(text, k, principalCheck, now()))
      if ('refused' in r) throw new ExecutorError(401, `proof: ${r.refused}`)
      return r.principal
    },
    keys(text, owner) {
      const r = opened(k => verifyKeys(text, k, now()))
      if ('refused' in r) throw new ExecutorError(403, `ownerKeys: ${r.refused}`)
      if (r.owner !== owner) throw new ExecutorError(403, "ownerKeys: another owner's")
      const lines = KEYS(r.lines, 'ownerKeys')
      if (!lines.ok) throw new ExecutorError(403, 'ownerKeys: malformed')
      return lines.value
    },
    pass(text) {
      const r = opened(k => verifyPass(text, k, now()))
      if ('refused' in r) throw new ExecutorError(403, `pass: ${r.refused}`)
      return r
    },
  }
}

let current: ProofCheck | null = null
/** The process's one, for the operations that take a signed statement (main.ts; tests/setup.ts) */
export function useProofs(p: ProofCheck): void { current = p }
export function proofs(): ProofCheck {
  if (!current) throw new Error('nothing checks proofs in this process (services/executor/proof.ts)')
  return current
}
