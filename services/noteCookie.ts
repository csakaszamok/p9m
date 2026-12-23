import crypto from 'node:crypto'

/**
 * A short note from one page to the next, in a cookie signed with a key of the web's own, made at its start: it signs
 * nobody in, and one lost with a restart is no harm.
 */
const key = crypto.randomBytes(32)
const mac = (data: string) => crypto.createHmac('sha256', key).update(data).digest('base64url')

export function signNote(payload: object): string {
  const data = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `${data}.${mac(data)}`
}

export function readNote<T>(value?: string): T | null {
  const dot = value?.lastIndexOf('.') ?? -1
  if (!value || dot < 1) return null
  const data = value.slice(0, dot)
  const said = Buffer.from(value.slice(dot + 1)), right = Buffer.from(mac(data))
  if (said.length !== right.length || !crypto.timingSafeEqual(said, right)) return null
  try { return JSON.parse(Buffer.from(data, 'base64url').toString('utf8')) as T } catch { return null }
}
