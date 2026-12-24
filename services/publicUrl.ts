import { uiHost } from './uiHost'

/** The UI's address, without a slash at its end. */
export function publicUrl(env: NodeJS.ProcessEnv = process.env): string {
  return (env.PUBLIC_URL ?? `http://${uiHost(env)}`).replace(/\/+$/, '')
}
