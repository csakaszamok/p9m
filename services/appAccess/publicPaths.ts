/**
 * p9m.public_paths: a few paths of a protected app (domain, owner) that anyone may fetch, for an installable app's
 * manifest and icons (the browser's installer fetches them without cookies). Strict on purpose: the check sees the raw
 * request path, the app may decode and normalise it, so only plain paths that cannot mean anything else match.
 */
const SEGMENT = /^[A-Za-z0-9._-]+$/
// A star needs a literal start (a letter or digit): never /*, *.json or .* (a whole folder, routes, dotfiles)
const LAST_WITH_STAR = /^[A-Za-z0-9][A-Za-z0-9._*-]*$/
const MAX = 20

function validPattern(p: string): boolean {
  if (!p.startsWith('/') || p === '/' || p.toLowerCase().startsWith('/__p9m')) return false
  const segments = p.slice(1).split('/')
  return segments.every((s, i) => s !== '.' && s !== '..' && (i === segments.length - 1 && s.includes('*') ? LAST_WITH_STAR.test(s) : SEGMENT.test(s)))
}

/** The label's paths; one invalid pattern (or more than 20) makes the whole label ignored */
export function parsePublicPaths(label: string | undefined): { paths: string[]; invalid: boolean } {
  const items = (label ?? '').split(',').map(s => s.trim()).filter(Boolean)
  if (!items.length) return { paths: [], invalid: false }
  if (items.length > MAX || !items.every(validPattern)) return { paths: [], invalid: true }
  return { paths: items, invalid: false }
}

const PLAIN_URI = /^\/[A-Za-z0-9._/-]*$/
const toRegex = (p: string) => new RegExp(`^${p.replace(/[.\\+?^${}()|[\]/-]/g, '\\$&').replace(/\*/g, '[A-Za-z0-9._-]+')}$`)

/** Whether this request (its method, its raw URI as the client sent it) is one of these public paths */
export function isPublicPath(method: string | undefined, rawUri: string, patterns: string[]): boolean {
  if (method !== 'GET' && method !== 'HEAD') return false
  if (!PLAIN_URI.test(rawUri) || rawUri.includes('//')) return false
  if (rawUri.split('/').some(s => s === '.' || s === '..')) return false
  return patterns.some(p => validPattern(p) && toRegex(p).test(rawUri))
}
