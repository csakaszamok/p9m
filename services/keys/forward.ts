import http from 'node:http'
import https from 'node:https'
import type { Ask } from './request'

/** Where GitHub's requests go, and nowhere else: no setting changes it */
export const GITHUB = { host: 'github.com', port: 443 }

/** To GitHub: what git itself sends. No Authorization, cookie or address of whoever asks */
const UP = ['accept', 'accept-encoding', 'accept-language', 'content-type', 'content-encoding', 'content-length', 'git-protocol', 'user-agent']
/** Back to git. GitHub's cookies and its question for a password stay here */
const DOWN = ['content-type', 'content-encoding', 'content-length', 'cache-control', 'expires', 'pragma']
/** What git sends to read: names of commits. Larger is something else */
const BODY_MAX = 64 * 1024 * 1024
/** Nothing in either direction for this long: GitHub packs a large repository before it sends the first byte */
const QUIET_MS = 5 * 60_000

const only = (from: http.IncomingHttpHeaders, names: string[]) => Object.fromEntries(names.flatMap(n => from[n] === undefined ? [] : [[n, from[n] as string]]))

export type Connect = (o: https.RequestOptions) => http.ClientRequest

export function say(res: http.ServerResponse, status: number, error: string): number {
  // Plain text: git shows its user that alone
  if (!res.headersSent && !res.destroyed) res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }).end(`${error}\n`)
  return status
}

export const NO_TOKEN = "GitHub shows this to nobody without a token. Is the repository on the list of the sandbox's Keys tab in Purgatorium? Its owner gives the token there, again after each restart of Purgatorium"
export const OLD_TOKEN = "GitHub does not take the token of this sandbox any more: its owner gives a new one on the sandbox's Keys tab in Purgatorium"

/** The request to GitHub at `address` and its answer back, both as they come. The status the sandbox got; never rejects */
export function forward(ask: Ask, token: string | null, address: string, req: http.IncomingMessage, res: http.ServerResponse, connect: Connect = https.request): Promise<number> {
  return new Promise(resolve => {
    const end = (status: number, error: string) => resolve(say(res, status, error))
    const up = connect({
      // The address that was judged, not one looked up again
      host: address, port: GITHUB.port, servername: GITHUB.host, method: req.method, path: ask.path, agent: false,
      headers: {
        ...only(req.headers, UP), host: GITHUB.host,
        ...(token === null ? {} : { authorization: `Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}` }),
      },
    })
    res.once('close', () => { up.destroy(); resolve(res.statusCode) })
    up.setTimeout(QUIET_MS, () => up.destroy(new Error('quiet for too long')))
    up.on('error', () => { if (res.headersSent) res.destroy(); end(502, 'GitHub could not be reached') })
    up.on('response', back => {
      const status = back.statusCode ?? 502
      if (status !== 200) {
        back.resume()
        if (status >= 300 && status < 400) return end(502, 'GitHub sent this elsewhere: has the repository another name now?')
        if (status === 401) return token === null ? end(403, NO_TOKEN) : end(502, OLD_TOKEN)
        return end(status >= 400 && status < 600 ? status : 502, `GitHub answered ${status}`)
      }
      res.writeHead(200, only(back.headers, DOWN))
      back.on('error', () => res.destroy())
      back.on('aborted', () => res.destroy())
      back.pipe(res)
      res.once('finish', () => resolve(200))
    })
    let size = 0
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > BODY_MAX) { req.unpipe(up); req.resume(); end(413, 'Too large to be a question of git'); up.destroy() }
    })
    req.on('error', () => up.destroy())
    req.pipe(up)
  })
}
