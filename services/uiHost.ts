/** Purgatorium's own addresses: the UI at UI_HOST (p9m.<HOST_DOMAIN> by default), the users' USER_HOST (sbx.<HOST_DOMAIN>), the registry, the Hub, the invitations'. */
import { hubHost } from './hub/config'
import { appsDomain } from './domains'
import { linkDomain, linkHost } from './link'

const domain = (env: NodeJS.ProcessEnv) => (env.HOST_DOMAIN ?? 'lvh.me').toLowerCase()

export function uiHost(env: NodeJS.ProcessEnv = process.env): string {
  return (env.UI_HOST?.trim() || `p9m.${domain(env)}`).toLowerCase()
}

/** Where Docker clients reach the registry (its label in docker-compose.yml) */
export const registryHost = (env: NodeJS.ProcessEnv = process.env): string => `registry.${domain(env)}`

/** Where a link to a first certificate leads while nobody gets in without one (services/invite) */
export const inviteHost = (env: NodeJS.ProcessEnv = process.env): string => `invite.${domain(env)}`

/** USER_HOST as set, sbx.<HOST_DOMAIN> when empty; null when off ("off", or the same as UI_HOST). See userHost.ts. */
export function userHostSetting(env: NodeJS.ProcessEnv = process.env): string | null {
  const h = (env.USER_HOST?.trim() || `sbx.${domain(env)}`).toLowerCase()
  return h === 'off' || h === uiHost(env) ? null : h
}

/**
 * One of Purgatorium's own hosts that a sandbox of this raw name would take: its Traefik router matches
 * `<raw>-<anything>.<apps domain>` (see conflictingRawName), so a sandbox "console" would answer for a
 * UI_HOST of console-admin.<domain>. Null when none (always, with an APPS_DOMAIN of its own).
 */
export function ownHostTaken(rawName: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const d = appsDomain(env)
  const pattern = new RegExp(`^${rawName.replace(/[^a-z0-9]/g, c => `\\${c}`)}-[a-z0-9-]+\\.${d.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`)
  return ownHosts(env).find(h => pattern.test(h)) ?? null
}

/** Purgatorium's own hosts: the UI, the users' host (when on), the registry, the Hub, the invitations', and with a link where the other server connects. */
export function ownHosts(env: NodeJS.ProcessEnv = process.env): string[] {
  const user = userHostSetting(env)
  return [uiHost(env), ...(user ? [user] : []), `registry.${domain(env)}`, hubHost(env), inviteHost(env), ...(linkDomain(env) ? [linkHost(env)] : [])]
}
