import { realRefuseDeps, type RefuseDeps as ExecutorRefuseDeps } from '../executor/select'

/**
 * No start without p9m-login: with a docker-compose.yml from before it, or a WEB_USER this release does not know, each of
 * Purgatorium's containers stops before any other module of it ran (required.ts, requiredExecutor.ts, requiredOnce.ts).
 */

export const NO_LOGIN = "this docker-compose.yml is from before 0.26.0: it has no p9m-login, and Purgatorium does not start without it. Download this release's docker-compose.yml, then docker compose up -d. Nothing in data/ was changed"

/** The web's user, the one its container always has (webUser.ts, which a refusal does not load; a test holds the two together) */
export const WEB_USER_ONLY = '10001:10001'

/**
 * How long a one-shot stays after its refusal. compose stops Traefik before it makes a new p9m-init, starts it again a few
 * seconds later (once docker-filter is healthy), and starts nothing more once a one-shot has failed: one that failed at
 * once would leave every app without its address until the compose file is right.
 */
export const ONCE_HOLD_MS = 45_000

export type RefuseDeps = Pick<ExecutorRefuseDeps, 'log' | 'hold' | 'exit'>

function refuse(why: string, holdMs: number, o: RefuseDeps): void {
  // Before the wait: docker compose up -d is still waiting, and its log should say for what
  o.log(`FATAL: ${why} (this container stops in ${holdMs / 1000} s)`)
  o.hold(holdMs)
  o.exit(1)
}

/** holdMs: REFUSED_HOLD_MS in the web and the executor, which are restarted; ONCE_HOLD_MS in the one-shots, which compose waits for */
export function refuseWithoutLogin(setting: string | undefined, holdMs: number, o: RefuseDeps = realRefuseDeps): void {
  if (!setting) refuse(NO_LOGIN, holdMs, o)
}

/** WEB_USER of .env: 0.25 took 0:0 too. Not ignored: who set it wants something this release does not do */
export function refuseWebUser(setting: string | undefined, holdMs: number, o: RefuseDeps = realRefuseDeps): void {
  if (!setting || setting === WEB_USER_ONLY) return
  refuse(`WEB_USER=${setting} is not possible any more: from 0.26.0 on the web service always runs without root. Remove the WEB_USER line from .env, then docker compose up -d. Nothing in data/ was changed`, holdMs, o)
}
