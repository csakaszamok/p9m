import crypto from 'node:crypto'

/** What an SSH public key looks like: for everyone who takes one, with no list of keys behind it. */

const TYPES = ['ssh-ed25519', 'ssh-rsa', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'sk-ssh-ed25519@openssh.com', 'sk-ecdsa-sha2-nistp256@openssh.com']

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
  const fingerprint = `SHA256:${crypto.createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`
  return { type, base64, comment: comment.join(' '), fingerprint, line: `${type} ${base64}` }
}
