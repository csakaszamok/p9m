import type { IncomingMessage, ServerResponse } from 'node:http'
import { ExecutorError } from './executor/errors'
import { writeWebResponse } from './http'
import { answerLoginDown, answerSignedOut, renewSession, signedIn } from './login/context'

/** How server.ts sends an answer, and what an error becomes: the same for a route, /mcp and the Hub. A module of its own, for the tests. */

/** log: before the error in the log (never the path in a format string: a % in the URL is no format directive); body: the 500's text for someone signed in; anyone else gets a general one, as the error may name a path or what Docker said. The general one goes to Basic credentials (docker login) too, and to everyone on /wake, where nobody is asked who they are */
export interface Failure { log: string[]; body: (err: unknown) => string }
/** renewFor: the request, when it may be a page opened by someone signed in: that is doing something, so the idle time starts again (a background poll is no page) */
export interface Made { response: Response; renewFor?: Request }

/** A body over the cap (readBody): 413, and the connection closed so the rest is not read. */
function tooLarge(err: unknown, res: ServerResponse): boolean {
  if ((err as { status?: number } | null)?.status !== 413 || res.headersSent) return false
  res.writeHead(413, { 'Content-Type': 'application/json', Connection: 'close' }).end(JSON.stringify({ error: 'Request body too large' }))
  return true
}

/** Aborts when the client goes away before it had its whole answer: for a request's signal */
export function goneSignal(res: ServerResponse): AbortSignal {
  const gone = new AbortController()
  // It may have left already: reading the request takes a while
  if (res.destroyed && !res.writableFinished) gone.abort()
  res.once('close', () => { if (!res.writableFinished) gone.abort() })
  return gone.signal
}

/** make gives null when it has answered by itself */
export async function answerWith(req: IncomingMessage, res: ServerResponse, failure: Failure, make: () => Promise<Made | null>): Promise<void> {
  try {
    const made = await make()
    if (!made) return
    if (made.renewFor) renewSession(made.renewFor, made.response)
    await writeWebResponse(made.response, res)
  } catch (err) {
    if (tooLarge(err, res) || answerLoginDown(err, req, res) || answerSignedOut(err, req, res)) return
    // Nobody is there to answer, and it is no fault
    if (res.destroyed && err instanceof Error && err.name === 'AbortError') return
    console.error(...failure.log, err)
    // What the executor cannot do or tell just now, in its words
    if (err instanceof ExecutorError && err.status === 503 && signedIn() && !res.headersSent) { res.writeHead(503, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: err.message })); return }
    if (!res.headersSent) res.writeHead(500).end(signedIn() ? failure.body(err) : 'Internal Server Error')
  }
}
