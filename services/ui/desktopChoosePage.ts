// The /desktop/choose card (picking the sandbox of a Claude desktop session), shared by its GET and POST
import { activatePage } from './activatePage'
import { escapeHtml } from './layout'

const HEADING = 'Open a Claude session'

/** The card; body is HTML (escape what goes in it) */
export const choosePage = (body: string, status = 200) => activatePage(body, status, HEADING)
export const chooseMessage = (text: string, status = 200, cls = 'muted') => choosePage(`<p class="${cls}">${escapeHtml(text)}</p>`, status)

// 410, not 404: Traefik puts its own not-found page in place of every 404, and this text would be lost
export const chooseExpired = () => chooseMessage('This link has expired or is unknown: choose the p9m session item in the Claude desktop app again.', 410, 'error')
/** This page's own address for a request id */
export const choosePath = (id: string) => `/desktop/choose?id=${encodeURIComponent(id)}`
/** An address Sign out may come back to after the next sign-in: this page's, for an id as the server makes them */
export const isChoosePath = (p: string) => /^\/desktop\/choose\?id=[A-Za-z0-9_-]{1,64}$/.test(p)
// Someone else's request: nothing of it is shown, not whose it is; who is signed in, and a Sign out that comes back here
// after the next sign-in. 403, not 404: Traefik puts its own not-found page in place of every 404
export const chooseNotYours = (signedInAs: string, id: string) => choosePage(`<p class="error">This request comes from a Claude desktop app set up with another account, not ${escapeHtml(signedInAs)}, the one you are signed in with.</p>
    <p>Sign out, then sign in with the account the Claude desktop app is set up with: you come back here to pick the sandbox.</p>
    <form method="post" action="/logout">
      <input type="hidden" name="next" value="${isChoosePath(choosePath(id)) ? escapeHtml(choosePath(id)) : ''}">
      <div class="actions"><button class="primary">Sign out</button></div>
    </form>`, 403)

/** A request already picked for */
export function chooseDone(status: 'preparing' | 'ready' | 'failed', error?: string): Response {
  if (status === 'failed') return chooseMessage(`This session could not be started: ${error ?? 'failed'}`, 409, 'error')
  return chooseMessage(status === 'ready' ? 'This session has started: you can close this tab.' : 'This session is being started: you can close this tab.', 409)
}
