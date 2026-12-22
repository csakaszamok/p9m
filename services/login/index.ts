import { createLoginCore } from './core'
import type { LoginApi, LoginOps } from './ops'

/** The web's one way to the login service. */

/** prove without waiting: only a core in the same process can, which only the tests have */
export type LoginProveNow = (a: LoginOps['prove']['in']) => LoginOps['prove']['out']

let current: LoginApi | null = null
let prover: LoginProveNow | null = null

/** Until docker-compose.yml has p9m-login, the core runs in the web, on the web's files */
function inThisProcess(): LoginApi {
  process.env.LOGIN_DATA_DIR ||= '/app/data'
  return createLoginCore()
}

export function login(): LoginApi { return current ??= inThisProcess() }

let round = 0
/** Tests: at the start of each (tests/setup.ts), and with another login service: no proof held before counts */
export function newTestRound(): void { round++ }
export const testRound = (): number => round

/** Tests: another one; null for the usual one again */
export function setLoginForTests(l: (LoginApi & { proveNow?: LoginProveNow }) | null): void {
  current = l
  prover = l?.proveNow ?? null
  round++
}

/** The tests' prover, for handlers they call outside a request; null when there is none, as in production */
export const proverForTests = (): LoginProveNow | null => prover
