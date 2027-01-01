import { appsDomain, hostDomain } from './domains'
import { ownHosts } from './uiHost'

/**
 * The link to another Purgatorium (docs/link.md): this server's sandboxes reach that one's, which may be behind a
 * firewall. That server connects out to this one (server-link-to there, server-link here: frp). Here LINK_DOMAIN is that
 * server's apps domain: its names count as this server's own for the sandboxes (egress/dns.ts), and Traefik's entrance
 * for the inside, that one alone, passes them into the tunnel with their TLS as it came (consoleTls.ts).
 */

/** Where server-link listens for the other server, its TLS ended by Traefik, and for what goes there (link/frps.toml) */
export const LINK_PORT = 7000
export const LINK_TLS_PORT = 8443
/** Its name for Traefik alone (docker-compose.yml). With dots: no sandbox can have it on another network of Traefik's */
export const LINK_NAME = 'link.p9m.internal'

const NAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/
const set = (env: NodeJS.ProcessEnv): string => (env.LINK_DOMAIN ?? '').trim().toLowerCase()

/** Why LINK_DOMAIN counts for nothing; null: it is empty or good */
export function linkProblem(env: NodeJS.ProcessEnv = process.env): string | null {
  const d = set(env)
  if (!d) return null
  if (!NAME.test(d) || /^[\d.]+$/.test(d)) return `"${d}" is not a domain`
  // Its names would take this server's own
  const own = [hostDomain(env), appsDomain(env), ...ownHosts(env)].find(o => o === d || o.endsWith(`.${d}`))
  return own ? `${d} holds this server's own ${own}` : null
}

/** The other server's apps domain; null without a link */
export const linkDomain = (env: NodeJS.ProcessEnv = process.env): string | null => linkProblem(env) === null ? set(env) || null : null

/** Where the other server connects to */
export const linkHost = (env: NodeJS.ProcessEnv = process.env): string => `link.${hostDomain(env)}`

/** One of the other server's names: one label below its domain, as every address of a sandbox is */
export function linkedHost(host: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const d = linkDomain(env)
  return d !== null && host.endsWith(`.${d}`) && /^[a-z0-9-]+$/.test(host.slice(0, -d.length - 1))
}
