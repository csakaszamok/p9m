import { throwSignIn } from '../login/asCaller'
import { RefusedError } from './access'

/** The HTTP status of each refusal */
const STATUS: Record<RefusedError['code'], number> = { OFF: 404, NOT_FOUND: 404, NO_BACKUP: 404, NOT_ALLOWED: 403, CONSENT_REQUIRED: 403, INVALID: 400, BUSY: 409, UNAVAILABLE: 503 }

/** The API's answer to a refusal; a sign-in that is over is thrown on, anything else is logged (its message only) and a 500. */
export function refusedAnswer(err: unknown, route: string): Response {
  throwSignIn(err)
  if (!(err instanceof RefusedError)) {
    console.error('[backup] %s:', route, err instanceof Error ? err.message : err)
    return Response.json({ error: 'That did not work: try again, or see the server log' }, { status: 500 })
  }
  // As copy-claim: the page the owner has to open
  if (err.code === 'CONSENT_REQUIRED') return Response.json({ error: 'consent_required', message: err.message, url: err.url }, { status: 403 })
  return Response.json({ error: err.message }, { status: STATUS[err.code] })
}
