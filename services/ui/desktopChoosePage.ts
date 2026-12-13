// The /desktop/choose card (picking the sandbox of a Claude desktop session), shared by its GET and POST
import { activatePage } from './activatePage'
import { escapeHtml } from './layout'

const HEADING = 'Open a Claude session'

/** The card; body is HTML (escape what goes in it) */
export const choosePage = (body: string, status = 200) => activatePage(body, status, HEADING)
export const chooseMessage = (text: string, status = 200, cls = 'muted') => choosePage(`<p class="${cls}">${escapeHtml(text)}</p>`, status)

// 410, not 404: Traefik puts its own not-found page in place of every 404, and this text would be lost
export const chooseExpired = () => chooseMessage('This link has expired or is unknown: choose the p9m session item in the Claude desktop app again.', 410, 'error')
// Someone else's request: nothing of it is shown (a 404, which Traefik may swap for its own not-found page)
export const chooseNotYours = () => chooseMessage('There is nothing here for the account you are signed in with.', 404, 'error')

/** A request already picked for */
export function chooseDone(status: 'preparing' | 'ready' | 'failed', error?: string): Response {
  if (status === 'failed') return chooseMessage(`This session could not be started: ${error ?? 'failed'}`, 409, 'error')
  return chooseMessage(status === 'ready' ? 'This session has started: you can close this tab.' : 'This session is being started: you can close this tab.', 409)
}
