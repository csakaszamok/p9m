import { createCipheriv, createDecipheriv, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, type KeyObject } from 'node:crypto'

/**
 * A text that only p9m-gateway can read, though the web carries it to there: a sandbox's Docker keys, from the executor.
 * It is sealed to the key that the gateway makes at each start (X25519), with another one used once (HKDF-SHA256,
 * AES-256-GCM): `<that one>.<IV, text and tag>`, both base64url. about: what the text is for; asked for anything else it
 * does not open. Who sealed it, it does not say.
 */

/** An X25519 key in SPKI, 44 bytes */
export const BOX_KEY = /^[A-Za-z0-9_-]{59}$/
const IV = 12, TAG = 16

const written = (publicKey: KeyObject): string => (publicKey.export({ type: 'spki', format: 'der' }) as Buffer).toString('base64url')
function read(text: string): KeyObject {
  const key = BOX_KEY.test(text) ? createPublicKey({ key: Buffer.from(text, 'base64url'), type: 'spki', format: 'der' }) : null
  if (key?.asymmetricKeyType !== 'x25519') throw new Error('not a key to seal to')
  return key
}
/** Both public keys go into it, so neither can be another one */
const secretOf = (privateKey: KeyObject, publicKey: KeyObject, from: string, to: string) =>
  Buffer.from(hkdfSync('sha256', diffieHellman({ privateKey, publicKey }), Buffer.alloc(0), `p9m-gateway ${from} ${to}`, 32))

export function sealTo(to: string, about: string, text: string): string {
  const once = generateKeyPairSync('x25519'), from = written(once.publicKey), iv = randomBytes(IV)
  const c = createCipheriv('aes-256-gcm', secretOf(once.privateKey, read(to), from, to), iv).setAAD(Buffer.from(about))
  return `${from}.${Buffer.concat([iv, c.update(text, 'utf8'), c.final(), c.getAuthTag()]).toString('base64url')}`
}

/** to: what others seal to; open throws for what was not sealed to it, about that */
export function newBox(): { to: string; open(sealed: string, about: string): string } {
  const own = generateKeyPairSync('x25519'), to = written(own.publicKey)
  return {
    to,
    open(sealed, about) {
      const [from, rest = ''] = sealed.split('.'), all = Buffer.from(rest, 'base64url')
      if (all.length < IV + TAG) throw new Error('nothing sealed')
      const d = createDecipheriv('aes-256-gcm', secretOf(own.privateKey, read(from), from, to), all.subarray(0, IV), { authTagLength: TAG }).setAAD(Buffer.from(about)).setAuthTag(all.subarray(-TAG))
      return Buffer.concat([d.update(all.subarray(IV, -TAG)), d.final()]).toString('utf8')
    },
  }
}
