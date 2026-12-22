import { realSelectDeps, RETRIES, RETRY_MS, type SelectDeps } from '../executor/select'
import { createSocketLogin } from './client'
import type { LoginApi, LoginOps } from './ops'
import { socketPath } from './sockets'

/** The web's one way to the login service: p9m-login's socket. */

/** prove without waiting: only a core in the same process can, which only the tests have */
export type LoginProveNow = (a: LoginOps['prove']['in']) => LoginOps['prove']['out']

let current: LoginApi | null = null
let prover: LoginProveNow | null = null

/** While initLogin waits; null before it and after */
let starting: Promise<void> | null = null
/** What one call waits meanwhile: a page is better told "not just now" than left hanging */
const CALL_WAITS_MS = 5_000

function overTheSocket(): LoginApi {
  const socket = createSocketLogin({ path: socketPath() })
  return {
    call: async (op, args) => {
      if (starting) {
        let timer: NodeJS.Timeout | undefined
        await Promise.race([starting, new Promise<void>(r => { timer = setTimeout(r, CALL_WAITS_MS) })])
        clearTimeout(timer)
      }
      return socket.call(op, args)
    },
  }
}

export function login(): LoginApi { return current ??= overTheSocket() }

/**
 * At the web's start, which does not wait for it: p9m-login is coming up too, and calls made meanwhile wait a little.
 * One that does not answer never stops the web, which must wake the sandboxes for their visitors: signing in, the API
 * and the terminal say 503 until it is back.
 */
export function initLogin({ connect, sleep, log = s => console.error(s) }: Pick<SelectDeps, 'connect' | 'sleep' | 'log'> = realSelectDeps): Promise<void> {
  const at = socketPath()
  const wait = async () => {
    for (let attempt = 1; ; attempt++) {
      try { await connect(at); return } catch (err) {
        const why = err instanceof Error ? err.message : err
        if (attempt >= RETRIES) {
          log(`[login] WARNING: p9m-login does not answer after ${RETRIES} tries: sign-in, the API and the terminal answer 503 until it does; the apps and waking them go on. docker compose logs p9m-login says what is wrong`)
          return
        }
        if (attempt % 10 === 0) log(`[login] waiting for ${at} (${attempt} tries): ${why}. docker compose logs p9m-login says what is wrong`)
        await sleep(RETRY_MS)
      }
    }
  }
  return starting = wait().finally(() => { starting = null })
}

let round = 0
/** Tests: at the start of each (tests/setup.ts), and with another login service: no proof held before counts */
export function newTestRound(): void { round++ }
export const testRound = (): number => round

/** Tests: another one; null for the web's own again */
export function setLoginForTests(l: (LoginApi & { proveNow?: LoginProveNow }) | null): void {
  current = l
  prover = l?.proveNow ?? null
  round++
}

/** The tests' prover, for handlers they call outside a request; null when there is none, as in production */
export const proverForTests = (): LoginProveNow | null => prover
