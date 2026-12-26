/**
 * What frps and socat, the containers beside a sandbox that pass its connections on, run as: a user of their own, no
 * capability and no way to one, whatever the runtime. The runtimes' files say it (runtimes/*.yaml), docker-filter lets
 * no other be made (dockerFilter/sandboxShape.ts), and a file of an earlier release gets it before its containers are
 * made (compose.ts, egress/renew.ts). They listen on ports below 1024 all the same: Docker lets any user in a container.
 *
 * Only Node's standard library: docker-filter loads it.
 */

/** frps in the web's group (webUser.ts): its frps.toml, with the tunnel's token, is readable to that group at most. socat reads no file */
export const BESIDE_USERS: Readonly<Record<string, string>> = { frps: '10004:10001', socat: '10005:10005' }
export const BESIDE_CAP_DROP: readonly string[] = ['ALL']
export const BESIDE_SECURITY: readonly string[] = ['no-new-privileges:true']

/** Gives them that in a parsed compose file's services, in place; which ones did not have it. only: just this one */
export function withBesideUsers(services: unknown, only?: string): string[] {
  if (typeof services !== 'object' || services === null) return []
  const changed: string[] = []
  for (const [service, user] of Object.entries(BESIDE_USERS)) {
    const s = (services as Record<string, unknown>)[service] as Record<string, unknown> | null | undefined
    if ((only !== undefined && service !== only) || typeof s !== 'object' || s === null) continue
    const want = { user, cap_drop: [...BESIDE_CAP_DROP], security_opt: [...BESIDE_SECURITY] }
    if (Object.entries(want).every(([key, v]) => JSON.stringify(s[key]) === JSON.stringify(v))) continue
    Object.assign(s, want)
    changed.push(service)
  }
  return changed
}
