import { CREATOR_MAX } from '../login/seal'
import { arrayOf, name, object, oneOf, str } from './schema'

/** What a proof and a signed list of keys must say: apart from wire.ts, whose other shapes bring in half of the executor */

/** An email address, at most (RFC 5321), or the admin */
export const SUB = str(/^[^\u0000-\u001f\u007f]+$/, 320)

/** The shape of a user or admin caller, also what a proof must say (services/login/seal.ts) */
export const principalCheck = object<{ sub: string; role: 'user' | 'admin'; via: 'admin-token' | 'token' | 'session'; sandbox?: string; tokenId?: string; creator?: string[] }>({
  sub: SUB,
  role: oneOf('user', 'admin'),
  via: oneOf('admin-token', 'token', 'session'),
  sandbox: name,
  tokenId: str(/^[A-Za-z0-9_-]+$/, 64),
  creator: arrayOf(name, CREATOR_MAX),
}, { optional: ['sandbox', 'tokenId', 'creator'] })

/** An SSH public key line: a newline in one would be a key of its own in authorized_keys */
export const KEY = str(/^[^\u0000\r\n]+$/, 16 * 1024)
export const KEYS = arrayOf(KEY, 1000)
