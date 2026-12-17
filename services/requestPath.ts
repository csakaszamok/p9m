/**
 * The path of a request's raw target, or null (400) when new URL() reads another one from it. The router goes by the
 * raw text, the routes and the lists of what a limited token or a user's session may call by new URL(): it cuts at a
 * "#", turns "\" into "/" and takes "%2e%2e" for "..", so such a target would be checked as one route and run as
 * another. Browsers and HTTP clients never send one.
 */
export function requestPath(target: string): string | null {
  const path = target.split('?')[0]
  try { return new URL(target, 'http://localhost').pathname === path ? path : null } catch { return null }
}
