import { uiHost } from './uiHost'

/** The UI's address, without a slash at its end. */
export function publicUrl(): string {
  return (process.env.PUBLIC_URL ?? `http://${uiHost()}`).replace(/\/+$/, '')
}
