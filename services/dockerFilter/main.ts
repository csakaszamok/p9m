/**
 * The docker-filter container's entry point (docker-compose.yml): Traefik and Sablier reach Docker through it, each
 * over its own Unix socket, in a volume only that client mounts.
 *   tsx services/dockerFilter/main.ts           serve
 *   tsx services/dockerFilter/main.ts --check   the health check: 0 when both sockets answer /_ping
 */
import { startFilter, ping, type Listener } from './proxy'

const UPSTREAM = '/var/run/docker.sock'
const LISTENERS: Listener[] = [
  { client: 'traefik', path: '/run/docker-filter/traefik/docker.sock' },
  { client: 'sablier', path: '/run/docker-filter/sablier/docker.sock' },
]

async function main(): Promise<void> {
  if (process.argv.includes('--check')) {
    process.exit(await ping(LISTENERS.map(l => l.path)) ? 0 : 1)
  }
  const log = (line: string) => console.log(`[docker-filter] ${line}`)
  const filter = await startFilter({ upstream: UPSTREAM, listeners: LISTENERS, log })
  log(`listening for ${LISTENERS.map(l => l.client).join(' and ')}`)
  // PID 1 gets no default signal handling: without these a stop waits for Docker's kill
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => { void filter.close().then(() => process.exit(0)) })
  }
}

main().catch(err => { console.error(`[docker-filter] ${err instanceof Error ? err.message : String(err)}`); process.exit(1) })
