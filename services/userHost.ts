/**
 * The users' own address, USER_HOST (e.g. sbx.<domain>): signing in, /activate and the API for /p9m:init, the
 * sandbox apps' sign-in. UI_HOST is then the admin's: a user who signs in there is sent here. Empty: sbx.<HOST_DOMAIN>;
 * "off" (or the same as UI_HOST): everyone uses UI_HOST.
 */
import { publicHost } from './publicPorts'
import { publicUrl } from './publicUrl'
import { userHostSetting } from './uiHost'

const bare = (host: string | null | undefined) => (host ?? '').toLowerCase().replace(/:\d+$/, '')

export function userHost(env: NodeJS.ProcessEnv = process.env): string | null {
  return userHostSetting(env)
}

/** The request's Host header names USER_HOST (port and case ignored). */
export function isUserHost(host: string | null | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  const h = userHost(env)
  return !!h && bare(host) === h
}

/** The address users are given: USER_HOST's, over PUBLIC_URL's scheme (the wildcard certificate covers both); else PUBLIC_URL. */
export function userUrl(env: NodeJS.ProcessEnv = process.env): string {
  const h = userHost(env)
  if (!h) return publicUrl(env)
  const scheme = new URL(publicUrl(env)).protocol === 'https:' ? 'https' : 'http'
  return `${scheme}://${publicHost(h, scheme, env)}`
}

/**
 * USER_CONSOLE: true (simple): users may sign in on UI_HOST too, and see the web UI's Simple view of their own
 * sandboxes; advanced: also its Advanced view, with what their own access token may call; anything else: off. Not set
 * is off too: docker-compose.yml has the default (advanced).
 */
export function userConsoleMode(env: NodeJS.ProcessEnv = process.env): 'off' | 'simple' | 'advanced' {
  const v = env.USER_CONSOLE?.trim().toLowerCase()
  return v === 'true' ? 'simple' : v === 'advanced' ? 'advanced' : 'off'
}

/** Users may sign in on UI_HOST too (USER_CONSOLE true or advanced). */
export function userConsole(env: NodeJS.ProcessEnv = process.env): boolean {
  return userConsoleMode(env) !== 'off'
}

/** A user's session may use the web UI on this host: USER_CONSOLE is on, and it is not the users' own address. */
export function onUserConsole(host: string | null | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  return userConsole(env) && !isUserHost(host, env)
}

/** As onUserConsole, with USER_CONSOLE=advanced: the Advanced view's pages too (the logs, the terminal, the settings). */
export function onAdvancedConsole(host: string | null | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  return userConsoleMode(env) === 'advanced' && !isUserHost(host, env)
}

/** With USER_HOST on, this request is to the admin's address (UI_HOST), not the users'. */
export function onAdminHost(req: Request, env: NodeJS.ProcessEnv = process.env): boolean {
  return !!userHost(env) && !isUserHost(req.headers.get('host'), env)
}
