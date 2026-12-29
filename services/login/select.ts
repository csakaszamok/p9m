import { realRefuseDeps, type RefuseDeps as ExecutorRefuseDeps } from '../executor/select'

/**
 * No start without p9m-login: with a docker-compose.yml from before it, or a WEB_USER this release does not know, each of
 * Purgatorium's containers stops before any other module of it ran (required.ts, requiredExecutor.ts, requiredOnce.ts).
 */

export const NO_LOGIN = "this docker-compose.yml is from before 0.26.0: it has no p9m-login, and Purgatorium does not start without it. Download this release's docker-compose.yml, then docker compose up -d. Nothing in data/ was changed"

/** The web's user, the one its container always has (webUser.ts, which a refusal does not load; a test holds the two together) */
export const WEB_USER_ONLY = '10001:10001'

export type RefuseDeps = Pick<ExecutorRefuseDeps, 'log' | 'hold' | 'exit'>

function refuse(why: string, holdMs: number, o: RefuseDeps): void {
  o.log(`FATAL: ${why}`)
  if (holdMs) o.hold(holdMs)
  o.exit(1)
}

/** holdMs: REFUSED_HOLD_MS in the web and the executor, which are restarted; 0 in the one-shots, which compose waits for */
export function refuseWithoutLogin(setting: string | undefined, holdMs: number, o: RefuseDeps = realRefuseDeps): void {
  if (!setting) refuse(NO_LOGIN, holdMs, o)
}

export const NO_USERS = "this docker-compose.yml is from before 0.27.0: it does not say which of its services are root, and this release's image is not root by itself. Download this release's docker-compose.yml, then docker compose up -d. Nothing in data/ was changed"

/** What 0.26's docker-compose.yml, the only older one that says a release, gives its one-shots: they would run without root, and could not do their work */
export function refuseWithoutUsers(setting: string | undefined, holdMs: number, o: RefuseDeps = realRefuseDeps): void {
  if (setting === '0.26') refuse(NO_USERS, holdMs, o)
}

export const notRoot = (uid: number): string => `this service runs as ${uid}, not as root, as its line user: "0:0" is missing in docker-compose.yml. Put it back into every service that has it in this release's file (p9m-login-data, p9m-web-data, p9m-executor-data, p9m-executor, p9m-init, docker-filter, p9m-quota), or download that file, then docker compose up -d. This service changed nothing`

/** A one-shot of a compose file merged by hand, without that line: the image's own user could not do its work, and not every one would say so. The lines can be lost one by one, so a one-shot before it may have done its work: no word on data/. uid: undefined where there is none (Windows) */
export function refuseNotRoot(uid: number | undefined, holdMs: number, o: RefuseDeps = realRefuseDeps): void {
  if (uid) refuse(notRoot(uid), holdMs, o)
}

export const NO_GATEWAY = "this docker-compose.yml is from an older version: it has no p9m-gateway, and nobody would get to the sandboxes' TCP, SSH and Docker addresses. Download this release's docker-compose.yml, then docker compose up -d"

/** A docker-compose.yml from before p9m-gateway, which took those addresses out of the web */
export function refuseWithoutGateway(setting: string | undefined, holdMs: number, o: RefuseDeps = realRefuseDeps): void {
  if (!setting) refuse(NO_GATEWAY, holdMs, o)
}

/** WEB_USER of .env: 0.25 took 0:0 too. Not ignored: who set it wants something this release does not do */
export function refuseWebUser(setting: string | undefined, holdMs: number, o: RefuseDeps = realRefuseDeps): void {
  if (!setting || setting === WEB_USER_ONLY) return
  refuse(`WEB_USER=${setting} is not possible any more: from 0.26.0 on the web service always runs without root. Remove the WEB_USER line from .env, then docker compose up -d. Nothing in data/ was changed`, holdMs, o)
}

/** TOKEN on the p9m service, from an override file: until 0.26 nothing but /swagger and /mcp answered without it. Not ignored: who set it counts on that gate. Its value is never said */
export function refuseToken(setting: string | undefined, holdMs: number, o: RefuseDeps = realRefuseDeps): void {
  if (!setting) return
  refuse("TOKEN is not possible any more: from 0.26.0 on the web service has no gate of its own, signing in and access tokens protect it. Remove TOKEN from the p9m service in your compose override file, then docker compose up -d", holdMs, o)
}

/** Data of a version this one may not follow (versionStep.ts) */
export function refuseOldData(why: string | null, holdMs: number, o: RefuseDeps = realRefuseDeps): void {
  if (why) refuse(why, holdMs, o)
}
