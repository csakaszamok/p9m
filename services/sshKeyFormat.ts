import crypto from 'node:crypto'

/** What an SSH public key looks like: for everyone who takes one, with no list of keys behind it. */

const TYPES = ['ssh-ed25519', 'ssh-rsa', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'sk-ssh-ed25519@openssh.com', 'sk-ecdsa-sha2-nistp256@openssh.com']

/** The shortest RSA key taken: NIST's minimum. DSA is not in TYPES at all; ed25519 and the ecdsa curves have one length */
const MIN_RSA_BITS = 2048

/** The most bytes a public key handed in may have (an RSA-16384 key is ~2.8 KB); a longer one is refused unread */
export const MAX_SSH_KEY = 8192

export interface ParsedKey { type: string; base64: string; comment: string; fingerprint: string; line: string }

/** One OpenSSH public key line, checked: its base64 data must start with the type it claims. */
export function parsePublicKey(text: string): ParsedKey | { error: string } {
  const line = text.trim()
  if (!line) return { error: 'key is empty' }
  if (line.includes('-----BEGIN')) return { error: 'that is a private key: paste the public one (the .pub file)' }
  if (/[\r\n]/.test(line)) return { error: 'one key per line' }
  const [type, base64, ...comment] = line.split(/\s+/)
  if (!TYPES.includes(type)) return { error: `unsupported key type ${type}: use ssh-ed25519, ssh-rsa or ecdsa` }
  if (!base64 || !/^[A-Za-z0-9+/]+={0,3}$/.test(base64)) return { error: 'not a public key: the base64 part is missing or broken' }
  const blob = Buffer.from(base64, 'base64')
  const n = blob.length >= 4 ? blob.readUInt32BE(0) : -1
  if (n < 0 || 4 + n > blob.length || blob.subarray(4, 4 + n).toString('latin1') !== type) {
    return { error: 'not a public key: its data does not match its type' }
  }
  if (type === 'ssh-rsa') {
    const bits = rsaBits(blob)
    if (bits === null) return { error: 'not a public key: its data is broken' }
    if (bits < MIN_RSA_BITS) return { error: `the RSA key has ${bits} bits, at least ${MIN_RSA_BITS} are needed: make a new one (ssh-keygen -t ed25519)` }
  }
  const fingerprint = fingerprintOf(blob)
  return { type, base64, comment: comment.join(' '), fingerprint, line: `${type} ${base64}` }
}

const fingerprintOf = (blob: Buffer) => `SHA256:${crypto.createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`

/** A line of authorized_keys for the log: its fingerprint, and its comment as far as it is short and plain */
export function keyForLog(line: string): string {
  const [, base64 = '', ...comment] = line.trim().split(/\s+/)
  // eslint-disable-next-line no-control-regex
  const said = comment.join(' ').replace(/[\u0000-\u001f\u007f-\u009f]/g, '').slice(0, 80)
  return fingerprintOf(Buffer.from(base64, 'base64')) + (said && ` (${said})`)
}

/** The length of an ssh-rsa key's modulus, the third of its fields (type, exponent, modulus); null when it is cut off */
function rsaBits(blob: Buffer): number | null {
  let at = 0, field: Buffer = blob
  for (let i = 0; i < 3; i++) {
    if (at + 4 > blob.length) return null
    const end = at + 4 + blob.readUInt32BE(at)
    if (end > blob.length) return null
    field = blob.subarray(at + 4, end)
    at = end
  }
  const hex = field.toString('hex').replace(/^0+/, '')
  return hex ? hex.length * 4 - (Math.clz32(parseInt(hex[0], 16)) - 28) : 0
}

/** A line for authorized_keys with an RSA key too short, from before such a key was refused */
export function isShortRsa(line: string): boolean {
  const [type, base64 = ''] = line.trim().split(/\s+/)
  return type === 'ssh-rsa' && (rsaBits(Buffer.from(base64, 'base64')) ?? MIN_RSA_BITS) < MIN_RSA_BITS
}
