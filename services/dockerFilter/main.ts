/**
 * The docker-filter container's entry point (docker-compose.yml): Traefik, Sablier and Purgatorium's executor reach Docker through
 * it, each over its own Unix socket, in a volume only that client mounts.
 *   tsx services/dockerFilter/main.ts
 * Its health check is check.cjs.
 */
import { startFilter } from './proxy'
import { listeners, UPSTREAM } from './listeners'
import { modeOf } from './p9mProxy'
import { diskLimits } from './diskLimits'
import { dockerHost } from './p9mHost'
import { SYS_ADMIN_PROFILE } from '../helperCommands'
import { filterPrefixWarning } from '../otherPrefix'
import fs from 'node:fs'

const HOST = dockerHost({ upstream: UPSTREAM, env: process.env })
const LISTENERS = listeners(process.env, HOST)

async function main(): Promise<void> {
  const log = (line: string) => console.log(`[docker-filter] ${line}`)
  // p9m-quota's volume, read-only (services/diskQuota/main.ts). DISK_QUOTA=off: docker-compose.desktop.yml, whose disk has no quotas
  const quota = '/run/p9m-quota', off = process.env.DISK_QUOTA === 'off'
  const limits = !off && fs.existsSync(quota) ? diskLimits({ upstream: UPSTREAM, socket: `${quota}/quota.sock`, file: `${quota}/numbers.json`, log }) : undefined
  if (!off && !limits) log(`WARNING: ${quota} is not there (a docker-compose.yml from before this release?): new sandboxes get no hard disk limit`)
  if (limits && modeOf(process.env.DOCKER_RULES) === 'off') log('WARNING: with DOCKER_RULES=off new sandboxes get no hard disk limit')
  const filter = await startFilter({ upstream: UPSTREAM, listeners: LISTENERS, log, limits, before: () => HOST.makeOwnVolumes(log) })
  log(`listening for ${filter.clients.join(', ')}${filter.clients.includes('executor') ? `; rules for Purgatorium: ${modeOf(process.env.DOCKER_RULES)}` : ''}`)
  // Every new sandbox would be refused, and the refusal does not say why
  if (LISTENERS.some(l => l.client === 'executor' && l.mode === 'enforce' && !l.host.runtimeImages.length)) log('WARNING: no image found in /app/runtimes: sandboxes cannot be created')
  if (LISTENERS.some(l => l.client === 'executor' && l.mode === 'enforce' && l.host.sysAdminProfile === null)) log(`WARNING: ${SYS_ADMIN_PROFILE} cannot be read: backups and copies are refused`)
  { const prefix = filterPrefixWarning(); if (prefix) log(prefix) }
  // PID 1 gets no default signal handling: without these a stop waits for Docker's kill
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => { void filter.close().then(() => process.exit(0)) })
  }
}

main().catch(err => { console.error(`[docker-filter] ${err instanceof Error ? err.message : String(err)}`); process.exit(1) })
