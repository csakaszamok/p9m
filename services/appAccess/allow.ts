/**
 * p9m.allow: who may open an app whose level is invited, besides its owner and the admin. A comma list of email
 * addresses and whole domains (`@partner.org`, that domain only, not its subdomains). One entry that is not valid
 * makes the whole label count as empty: closed, not open.
 */
const DOMAIN = '[a-z0-9-]+(\\.[a-z0-9-]+)+'
// The local part as people have it, an apostrophe too (o'brien@…); never a star, a space or angle brackets
const EMAIL = new RegExp(`^[a-z0-9._%+'-]+@${DOMAIN}$`)
const AT_DOMAIN = new RegExp(`^@${DOMAIN}$`)
const MAX = 200

export function parseAllow(label: string | undefined): { allow: string[]; invalid: boolean } {
  const entries = (label ?? '').split(',').map(v => v.trim().toLowerCase()).filter(Boolean)
  if (entries.length > MAX || entries.some(e => !EMAIL.test(e) && !AT_DOMAIN.test(e))) return { allow: [], invalid: true }
  return { allow: entries, invalid: false }
}

export function allowedBy(sub: string, allow: string[]): boolean {
  const s = sub.trim().toLowerCase()
  const at = s.lastIndexOf('@')
  if (at <= 0) return false
  return allow.includes(s) || allow.includes(s.slice(at))
}
