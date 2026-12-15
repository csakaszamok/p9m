/**
 * The docker-filter container's entry point (docker-compose.yml): Traefik, Sablier and Purgatorium reach Docker through
 * it, each over its own Unix socket, in a volume only that client mounts.
 *   tsx services/dockerFilter/main.ts
 * Its health check is check.cjs.
 */
import { startFilter, type Listener } from './proxy'
import { dockerHost } from './p9mHost'
import { modeOf } from './p9mProxy'

const UPSTREAM = '/var/run/docker.sock'
const LISTENERS: Listener[] = [
  { client: 'traefik', path: '/run/docker-filter/traefik/docker.sock' },
  { client: 'sablier', path: '/run/docker-filter/sablier/docker.sock' },
  { client: 'p9m', path: '/run/docker-filter/p9m/docker.sock', host: dockerHost({ upstream: UPSTREAM, env: process.env }), mode: modeOf(process.env.DOCKER_RULES), optional: true },
]

async function main(): Promise<void> {
  const log = (line: string) => console.log(`[docker-filter] ${line}`)
  const filter = await startFilter({ upstream: UPSTREAM, listeners: LISTENERS, log })
  log(`listening for ${filter.clients.join(', ')}${filter.clients.includes('p9m') ? `; rules for p9m: ${modeOf(process.env.DOCKER_RULES)}` : ''}`)
  // PID 1 gets no default signal handling: without these a stop waits for Docker's kill
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => { void filter.close().then(() => process.exit(0)) })
  }
}

main().catch(err => { console.error(`[docker-filter] ${err instanceof Error ? err.message : String(err)}`); process.exit(1) })
