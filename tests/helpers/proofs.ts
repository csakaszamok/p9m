import type { ProofCheck } from '../../services/executor/proof'
import { proofCheck } from '../../services/executor/proof'
import type { Caller } from '../../services/executor/types'
import { newKeyPair, signKeys, signPass, signProof, type DockerPass } from '../../services/login/seal'
import type { Principal } from '../../services/principal'

/** A login service of a test's own: its key, what it signs, and the executor's check of it */
export function testProofs(): { proofs: ProofCheck; prove: (c: Caller, atMs?: number) => string; keysOf: (owner: string, lines: string[], atMs?: number) => string; passOf: (p: DockerPass, atMs?: number) => string; proofFor: (p: Principal) => Promise<string> } {
  const { privateKey, publicPem } = newKeyPair()
  const prove = (c: Caller, atMs?: number) => signProof(c as Principal, privateKey, atMs)
  return {
    proofs: proofCheck({ keyFile: '(a test)', read: () => publicPem, stat: () => 'one' }),
    prove, keysOf: (owner, lines, atMs) => signKeys(owner, lines, privateKey, atMs),
    passOf: (p, atMs) => signPass(p, privateKey, atMs),
    proofFor: async p => prove(p),
  }
}
