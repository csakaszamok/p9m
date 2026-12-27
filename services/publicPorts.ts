/**
 * The ports the server publishes (docker-compose.yml): Traefik's two and the API's. Inside, everything stays on 80, 443
 * and 3000. So a port belongs to an address only where it goes out to a user; names that are compared, stored or used
 * inside a sandbox (sessions, Sablier groups, cookies, TLS names) never have one.
 */
import { appsDomain } from './domains'

export interface PublicPorts { http: number; https: number; api: number }

function port(name: string, value: string | undefined, byDefault: number): number {
  if (!value) return byDefault
  const n = /^\d{1,5}$/.test(value) ? Number(value) : 0
  if (n < 1 || n > 65535) throw new Error(`${name} must be a port from 1 to 65535, not "${value}"`)
  return n
}

/** HTTP_PORT, HTTPS_PORT, P9M_API_PORT; empty: 80, 443, 8081. Throws an Error naming the variable for anything but 1-65535 */
export function publicPorts(env: NodeJS.ProcessEnv = process.env): PublicPorts {
  return { http: port('HTTP_PORT', env.HTTP_PORT, 80), https: port('HTTPS_PORT', env.HTTPS_PORT, 443), api: port('P9M_API_PORT', env.P9M_API_PORT, 8081) }
}

/** host as the user's browser needs it: with the port when it is not the scheme's own. A host that has a port keeps it */
export function publicHost(host: string, scheme: 'http' | 'https', env: NodeJS.ProcessEnv = process.env): string {
  if (/:\d+$/.test(host)) return host
  const p = publicPorts(env)[scheme]
  return p === (scheme === 'https' ? 443 : 80) ? host : `${host}:${p}`
}

/** The scheme of the apps' addresses: PUBLIC_URL's, as the wildcard certificate covers them all */
export function publicScheme(env: NodeJS.ProcessEnv = process.env): 'http' | 'https' {
  return (env.PUBLIC_URL ?? '').startsWith('https://') ? 'https' : 'http'
}

/** Whether the ports of the apps are the usual ones */
export function usualPorts(env: NodeJS.ProcessEnv = process.env): boolean {
  const { http, https } = publicPorts(env)
  return http === 80 && https === 443
}

/** The TCP and Docker addresses, all on the HTTPS port; always with it, as their clients have to be told */
export function publicTcp(host: string, env: NodeJS.ProcessEnv = process.env): string {
  return `${host}:${publicPorts(env).https}`
}

/** For an answer that gives a TCP host by its name alone: which port, when it is not 443 */
export function otherHttpsPort(env: NodeJS.ProcessEnv = process.env): { port?: number } {
  const { https } = publicPorts(env)
  return https === 443 ? {} : { port: https }
}

/** An address of a sandbox as Purgatorium keeps it (without a port), as it goes out. Any other text stays as it is */
export function withPublicPort(address: string, env: NodeJS.ProcessEnv = process.env): string {
  const m = /^(https?):\/\/([a-z0-9.-]+)(?=[/?#]|$)/i.exec(address)
  if (!m || !m[2].toLowerCase().endsWith(`.${appsDomain(env)}`)) return address
  const scheme = m[1].toLowerCase() as 'http' | 'https'
  return `${m[1]}://${publicHost(m[2], scheme, env)}${address.slice(m[0].length)}`
}

/** A sandbox as it goes out: its apps' names (tunnel_urls) and the addresses in its extras with their public port */
export function withPublicPorts<T extends { tunnel_urls?: string[]; extras?: Record<string, string> }>(sandbox: T, env: NodeJS.ProcessEnv = process.env): T {
  const { tunnel_urls, extras } = sandbox
  return {
    ...sandbox,
    ...(tunnel_urls ? { tunnel_urls: tunnel_urls.map(h => publicHost(h, publicScheme(env), env)) } : {}),
    ...(extras ? { extras: Object.fromEntries(Object.entries(extras).map(([k, v]) => [k, withPublicPort(v, env)])) } : {}),
  }
}
