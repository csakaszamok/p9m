import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'

/** The executor the web uses: the p9m-executor container's socket. A docker-compose.yml from before it is refused. */

export const NO_EXECUTOR = "this docker-compose.yml is from before 0.24.0: it has no p9m-executor, and Purgatorium does not start without it. Download this release's docker-compose.yml, then docker compose up -d (docs: Upgrading). Until then running sandboxes fall asleep after their idle timeout and are not woken. Nothing in data/ was changed: to go back instead, set P9M_VERSION in .env to the version you had, then docker compose up -d"

export const EXECUTOR_SOCKET = (env: NodeJS.ProcessEnv = process.env): string => env.EXECUTOR_SOCKET ?? '/run/p9m-executor/executor.sock'
export const RETRY_MS = 1000
export const RETRIES = 120
/** How long the refusal stays the log's last line before the restart: a fast loop would bury it, and fill the disk */
export const REFUSED_HOLD_MS = 60_000

export interface SelectDeps {
  exists(p: string): boolean
  connect(p: string): Promise<void>
  sleep(ms: number): Promise<void>
  log?(line: string): void
  socket?: string
}

/** This docker-compose.yml has the executor: its socket, or the folder of the volume it makes it in */
const hasExecutor = (at: string, exists: (p: string) => boolean): boolean => exists(at) || exists(path.posix.dirname(at))

export interface RefuseDeps { socket?: string; exists(p: string): boolean; log(line: string): void; hold(ms: number): void; exit(code: number): void }

/** The real ones */
export const realRefuseDeps: RefuseDeps = {
  exists: p => fs.existsSync(p), log: s => console.error(s), exit: c => process.exit(c),
  hold: ms => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) },
}

/** An old docker-compose.yml: says what to do, waits, and exits; the container's restart says it again. Blocking: nothing else of the web runs meanwhile (required.ts). */
export function refuseOldCompose(o: RefuseDeps = realRefuseDeps): void {
  if (hasExecutor(o.socket ?? EXECUTOR_SOCKET(), o.exists)) return
  o.log(`FATAL: ${NO_EXECUTOR}`)
  o.hold(REFUSED_HOLD_MS)
  o.exit(1)
}

export const NO_INNER = "this docker-compose.yml has no p9m-inner, and Purgatorium does not start without it. Download this release's docker-compose.yml, then docker compose up -d. Nothing in data/ was changed"

/** The executor without the socket of the service that asks the sandboxes' Docker */
export function refuseWithoutInner(setting: string | undefined, holdMs: number, o: Pick<RefuseDeps, 'log' | 'hold' | 'exit'> = realRefuseDeps): void {
  if (setting) return
  o.log(`FATAL: ${NO_INNER}`)
  o.hold(holdMs)
  o.exit(1)
}

/**
 * The socket, or at least its folder, there: the executor is up or coming up (after a reboot the web may be first):
 * wait for it; after 2 minutes throw: the container restarts. Neither: an old docker-compose.yml, throw. The web
 * never does the Docker work itself, whatever socket it was given.
 */
export async function selectExecutor(o: SelectDeps): Promise<string> {
  const at = o.socket ?? EXECUTOR_SOCKET()
  const log = o.log ?? (s => console.error(s))
  if (!hasExecutor(at, o.exists)) throw new Error(NO_EXECUTOR)
  for (let attempt = 1; ; attempt++) {
    try { await o.connect(at); return at } catch (err) {
      if (attempt >= RETRIES) throw new Error(`the executor does not answer on ${at} after ${RETRIES} tries: ${err instanceof Error ? err.message : err}`)
      if (attempt % 10 === 0) log(`[executor] waiting for ${at} (${attempt} tries): ${err instanceof Error ? err.message : err}`)
      await o.sleep(RETRY_MS)
    }
  }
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
