import { sandboxDir } from './sandboxPaths'

/** Docker's DNS, both ways: an address's container names, and a container's addresses. Both reject when there are none */
export interface Names { reverse(ip: string): Promise<string[]>; resolve4(name: string): Promise<string[]> }
let docker: Names | null = null
async function dockerNames(): Promise<Names> {
  if (!docker) { const { promises } = await import('node:dns'); docker = new promises.Resolver({ timeout: 1000, tries: 2 }) }
  return docker
}

const PRIVATE = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/
/** What a sandbox needs outside goes through its socat, which only p9m-executor makes, under this name (runtimes/*.yaml) */
const SOCAT = /^([a-z0-9][a-z0-9_-]*)-socat\.traefik-net$/

/**
 * The sandbox whose own programs sent this, by the address Traefik saw; null: it came from anywhere else. A public
 * address's name is whatever its owner writes into the DNS, so only a private one is asked about, and the name has to
 * lead back to it.
 */
export async function callingSandbox(ip: string | null, names?: Names): Promise<string | null> {
  if (!ip || !PRIVATE.test(ip)) return null
  const dns = names ?? await dockerNames()
  const found = (await dns.reverse(ip).catch(() => [] as string[])).map(n => SOCAT.exec(n)?.[1]).find(n => n && sandboxDir(n))
  if (!found) return null
  return (await dns.resolve4(`${found}-socat.traefik-net`).catch(() => [] as string[])).includes(ip) ? found : null
}
