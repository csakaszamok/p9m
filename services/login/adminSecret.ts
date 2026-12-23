import crypto from 'node:crypto'
import bcrypt from 'bcryptjs'

/** The admin's two secrets, ADMIN_TOKEN and ADMIN_PASSWORD: how what someone gives is compared with them. */

/** Timing-safe admin token comparison using SHA256 hashes. */
export function isAdminToken(token: string, adminToken: string): boolean {
  const tokenHash = crypto.createHash('sha256').update(token).digest()
  const adminHash = crypto.createHash('sha256').update(adminToken).digest()
  return crypto.timingSafeEqual(tokenHash, adminHash)
}

export async function checkAdminLogin(user: string, password: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const expectedUser = env.ADMIN_USER
  const expected = env.ADMIN_PASSWORD
  if (!expectedUser || !expected || user !== expectedUser) return false
  if (/^\$2[aby]\$/.test(expected)) return bcrypt.compare(password, expected)
  const a = Buffer.from(password)
  const b = Buffer.from(expected)
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}
