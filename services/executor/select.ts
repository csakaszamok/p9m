import fs from 'node:fs'
import net from 'node:net'

/** Which executor the web uses: the p9m-executor container's socket, or (an old docker-compose.yml) its own process */

export const OLD_COMPOSE_WARNING = "[security] WARNING: this docker-compose.yml has no p9m-executor: Purgatorium's web service still holds Docker access (a break-in into it gives the host). The next release refuses to start with it. Download this release's docker-compose.yml, then docker compose up -d (docs: Upgrading)."
export const NO_EXECUTOR = "no executor socket and no Docker: download this release's docker-compose.yml (docs: Upgrading)"

export const EXECUTOR_SOCKET = (env: NodeJS.ProcessEnv = process.env): string => env.EXECUTOR_SOCKET ?? '/run/p9m-executor/executor.sock'
export const DOCKER_SOCKET = '/var/run/docker.sock'
/** Where this process would reach Docker (as services/dockerClient.ts, without loading Docker's client): DOCKER_HOST's unix path, else the usual one */
const dockerSocket = (env: NodeJS.ProcessEnv = process.env): string => env.DOCKER_HOST?.startsWith('unix://') ? env.DOCKER_HOST.slice('unix://'.length) : DOCKER_SOCKET
export const RETRY_MS = 1000
export const RETRIES = 120

export type Selected = { kind: 'socket'; path: string } | { kind: 'in-process'; warning: string }

export interface SelectDeps {
  exists(p: string): boolean
  connect(p: string): Promise<void>
  sleep(ms: number): Promise<void>
  log?(line: string): void
  socket?: string
  docker?: string
}

/**
 * The socket file there: the executor is (or is coming up): wait for it, never fall back (a web that took Docker
 * itself while the executor holds it would be what the split removes); after 2 minutes throw: the container restarts.
 * No socket file, Docker's there: an old docker-compose.yml, in-process with the warning. Neither: throw.
 */
export async function selectExecutor(o: SelectDeps): Promise<Selected> {
  const path = o.socket ?? EXECUTOR_SOCKET()
  const log = o.log ?? (s => console.error(s))
  if (o.exists(path)) {
    for (let attempt = 1; ; attempt++) {
      try { await o.connect(path); return { kind: 'socket', path } } catch (err) {
        if (attempt >= RETRIES) throw new Error(`the executor does not answer on ${path} after ${RETRIES} tries: ${err instanceof Error ? err.message : err}`)
        if (attempt % 10 === 0) log(`[executor] waiting for ${path} (${attempt} tries): ${err instanceof Error ? err.message : err}`)
        await o.sleep(RETRY_MS)
      }
    }
  }
  if (o.exists(o.docker ?? dockerSocket())) return { kind: 'in-process', warning: OLD_COMPOSE_WARNING }
  throw new Error(NO_EXECUTOR)
}

/** The real ones */
export const realSelectDeps: SelectDeps = {
  exists: p => fs.existsSync(p),
  connect: p => new Promise((resolve, reject) => {
    const s = net.connect({ path: p })
    s.once('connect', () => { s.end(); resolve() })
    s.once('error', reject)
  }),
  sleep: ms => new Promise(r => setTimeout(r, ms)),
}
