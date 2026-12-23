import crypto from 'node:crypto'

/** How a password is kept: a salt and its scrypt hash. The sandboxes' registry passwords; the executor's only */

export async function hashPassword(password: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(16).toString('hex')
    crypto.scrypt(password, salt, 32, (err, hash) => {
      if (err) reject(err)
      else resolve(`${salt}:${hash.toString('hex')}`)
    })
  })
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const [salt, hashHex = ''] = stored.split(':')
    crypto.scrypt(password, salt, 32, (err, derived) => {
      if (err) reject(err)
      else {
        try { resolve(crypto.timingSafeEqual(derived, Buffer.from(hashHex, 'hex'))) }
        catch { resolve(false) }
      }
    })
  })
}
