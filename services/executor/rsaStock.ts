import crypto from 'node:crypto'
import { promisify } from 'node:util'
import forge from 'node-forge'
import { creatingAny } from './busy'

/**
 * RSA keys for the next sandboxes' Docker certificates, made ahead while no sandbox is being created: the three of one
 * create took 0.1 s, and 0.5 s on a busy host. Only in the executor's memory, each given out once.
 */
const SIZE = 6, LOOK_EVERY_MS = 1000, BITS = 2048

const stock: string[] = []
let making = false

const make = promisify(crypto.generateKeyPair) as unknown as (type: 'rsa', o: object) => Promise<{ privateKey: string }>

/** One at a time: a create that begins meanwhile waits for one key's worth of CPU at the most */
export async function fillStock(): Promise<void> {
  if (making || stock.length >= SIZE || creatingAny()) return
  making = true
  try {
    const { privateKey } = await make('rsa', { modulusLength: BITS, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs1', format: 'pem' } })
    stock.push(privateKey)
  } catch (err) { console.warn('[keys] no key was made ahead:', err instanceof Error ? err.message : err) } finally { making = false }
}

export function startRsaStock(): void { setInterval(() => void fillStock(), LOOK_EVERY_MS).unref() }

/** One of the stock, which is then gone from it; made now when there is none, or for another size */
export function rsaKeys(bits: number): forge.pki.rsa.KeyPair {
  const pem = bits === BITS ? stock.shift() : undefined
  if (!pem) return forge.pki.rsa.generateKeyPair(bits)
  const privateKey = forge.pki.privateKeyFromPem(pem) as forge.pki.rsa.PrivateKey
  return { privateKey, publicKey: forge.pki.setRsaPublicKey(privateKey.n, privateKey.e) }
}

export const stocked = (): number => stock.length
