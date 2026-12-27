import { publicHost } from './publicPorts'
import { uiHost } from './uiHost'

/** The UI's address, without a slash at its end. PUBLIC_URL is as its owner wrote it, a port of its own included. */
export function publicUrl(env: NodeJS.ProcessEnv = process.env): string {
  return (env.PUBLIC_URL ?? `http://${publicHost(uiHost(env), 'http', env)}`).replace(/\/+$/, '')
}
