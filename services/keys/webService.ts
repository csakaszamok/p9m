import http from 'node:http'
import https from 'node:https'
import { say, type Connect } from './forward'
import { addressText, serverOf, whyNot, type Server } from './p9m'
import type { Refusal } from './request'
import type { KeptOf, WebAuth } from './store'

/**
 * Any web service, as a sandbox reaches it at http://keys.p9m/web/<name>/…: whatever it asks under the address its owner gave,
 * with the token put on here. Which calls those are is not looked at: the token's own rights at the service are the limit.
 * The address is held to what p9m.ts holds another server's to.
 */

/** Claude's logins are nobody's to keep or pass on but its own apps': Anthropic's rules. Its API keys (sk-ant-api…) are */
export const CLAUDE_LOGIN = /sk-ant-(oat|ort|sid)/
/** Names that a token is never put on by: they say how the message goes, or are another's */
const NOT_FOR_TOKENS = /^(host|content-.*|transfer-encoding|connection|keep-alive|proxy-.*|te|trailer|upgrade|expect|cookie|forwarded|via|x-forwarded-.*)$/i
export const HEADER_NAME = /^[A-Za-z][A-Za-z0-9-]{0,63}$/
export const WEB_TOKEN_MAX = 8192

/** https://api.example.com or https://api.example.com/v1: nothing outside that path is asked */
export function webAddressOf(text: string): { server: Server; path: string } | { error: string } {
  const m = /^(https:\/\/[^\s/?#@\\]+)(\/[^\s?#\\]*)?$/i.exec(text.trim())
  if (!m) return { error: 'The address is https:// and the name of the service, and a path if its API is under one: https://api.example.com/v1' }
  const server = serverOf(m[1])
  if ('error' in server) return server
  const path = (m[2] ?? '').replace(/\/+$/, '')
  if (path && (!/^(\/[A-Za-z0-9._~-]+)+$/.test(path) || /\/\.{1,2}(\/|$)/.test(path))) return { error: 'The path of the address is of letters, numbers and . _ ~ - between slashes' }
  return { server, path }
}

/** Why this token is not taken, in words; null: it is */
export function webTokenProblem(server: Server, auth: WebAuth, token: string): string | null {
  if (!token) return 'The token is missing'
  if (token.length > WEB_TOKEN_MAX) return `A token has at most ${WEB_TOKEN_MAX} characters`
  if (auth.as === 'basic') {
    if (!auth.user || /[:\u0000-\u001f\u007f]/.test(auth.user)) return 'The user name is missing, or has a colon in it'
    if (/[\u0000-\u001f\u007f]/.test(token)) return 'The password has a line break or another control character in it'
  } else if (!/^[\x21-\x7e]([\x20-\x7e]*[\x21-\x7e])?$/.test(token)) return 'The token has a line break, a space at its end or a letter with an accent in it: copy it again'
  if (auth.as === 'header' && (!HEADER_NAME.test(auth.header) || NOT_FOR_TOKENS.test(auth.header))) return 'That is not the name of a header for a token, such as X-Api-Key'
  if (CLAUDE_LOGIN.test(token)) return "This is a Claude login, which Anthropic lets no other service keep or pass on. An API key from the Claude Console (sk-ant-api…) is taken"
  if (/(^|\s)p9m_[A-Za-z0-9_-]{43}$/.test(token)) return 'This is an access token of a Purgatorium server: give it as Another p9m server, which checks what it opens'
  if (/(^|\.)github(usercontent)?\.com$/.test(server.host) && /(^|\s)gh[a-z]_/.test(token)) return 'A classic GitHub token (ghp_…) opens everything its user can reach: make a fine-grained one (github_pat_…)'
  return null
}

/** The name and the rest of a request for /web/…; null: not one */
export function webPath(url: string): { name: string; rest: string } | null {
  const m = /^\/web\/([^/?]+)([/?][^]*)?$/.exec(url)
  return m && { name: m[1], rest: m[2] ?? '' }
}

/** The path and query at the service, under `base`; or why it is not asked */
export function webTarget(base: string, rest: string): { path: string } | Refusal {
  const bad: Refusal = { status: 400, error: 'Not a path that can be passed on' }
  if (/[^\x21-\x7e]|[#\\]/.test(rest)) return bad
  const at = rest.indexOf('?'), path = at < 0 ? rest : rest.slice(0, at)
  // However often it is packed: what the service makes of it is not to lead out of the path its owner gave
  let plain = path
  for (let i = 0; ; i++) {
    let next: string
    try { next = decodeURIComponent(plain) } catch { return bad }
    if (next === plain) break
    if (i === 4) return bad
    plain = next
  }
  if (/[\u0000-\u001f\u007f]/.test(plain) || plain.split(/[/\\]/).some(s => /^\.{1,2}(;.*)?$/.test(s))) return bad
  return { path: (base + path || '/') + (at < 0 ? '' : rest.slice(at)) }
}

const HOP = new Set(['connection', 'keep-alive', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'expect', 'host', 'proxy-authorization', 'proxy-authenticate', 'proxy-connection'])
const named = (h: http.IncomingHttpHeaders) => new Set(String(h.connection ?? '').toLowerCase().split(',').map(s => s.trim()))
/** To the service: all but who asks, and what would be taken for the token */
const upHeaders = (h: http.IncomingHttpHeaders) => {
  const gone = named(h)
  return Object.fromEntries(Object.entries(h).filter(([n, v]) => v !== undefined && !HOP.has(n) && !gone.has(n) && !/^(authorization|cookie|forwarded|via|x-real-ip|x-request-id|x-forwarded-.*|x-envoy-.*)$/.test(n)))
}
/** Back: all but a login of the service's, and what is between the two of them */
const downHeaders = (h: http.IncomingHttpHeaders) => {
  const gone = named(h)
  return Object.fromEntries(Object.entries(h).filter(([n, v]) => v !== undefined && !HOP.has(n) && !gone.has(n) && !/^(set-cookie|www-authenticate|strict-transport-security|alt-svc|clear-site-data)$/.test(n)))
}
function authOf(k: KeptOf<'web'>): http.OutgoingHttpHeaders {
  switch (k.auth.as) {
    case 'bearer': return { authorization: `Bearer ${k.token}` }
    case 'basic': return { authorization: `Basic ${Buffer.from(`${k.auth.user}:${k.token}`).toString('base64')}` }
    case 'header': return { [k.auth.header.toLowerCase()]: k.token }
  }
}

/** An answer that sends elsewhere: to the same service, it stays on this way; to another, it goes as it is, without a token */
export function locationOf(to: string, k: KeptOf<'web'>, name: string, asked: string): string {
  const own = addressText(k.server)
  try {
    const u = new URL(to, own + asked)
    if (u.origin !== new URL(own).origin || (k.path && u.pathname !== k.path && !u.pathname.startsWith(`${k.path}/`))) return u.href
    return `/web/${name}${u.pathname.slice(k.path.length)}${u.search}`
  } catch { return '' }
}

const QUIET_MS = 10 * 60_000
const TAKEN = "This key was removed or changed meanwhile: see Keys in Purgatorium"

/** The request to the service at `address` and its answer, both as they come, nothing kept whole. The status the sandbox
 * got; never rejects. taken: the owner took the key away, so it ends at once */
export function forwardWeb(k: KeptOf<'web'>, name: string, path: string, address: string, req: http.IncomingMessage, res: http.ServerResponse, connect: Connect = https.request, taken?: AbortSignal): Promise<number> {
  if (res.destroyed) return Promise.resolve(res.statusCode)
  return new Promise(resolve => {
    const end = (status: number, error: string) => resolve(say(res, status, error))
    const { server } = k
    const up = connect({
      // The address that was judged, not one looked up again; the certificate has to count for the name
      host: address, port: server.port, servername: server.host, rejectUnauthorized: true, method: req.method, path, agent: false,
      headers: { ...upHeaders(req.headers), host: server.port === 443 ? server.host : `${server.host}:${server.port}`, ...authOf(k) },
    })
    res.once('close', () => { up.destroy(); resolve(res.statusCode) })
    taken?.addEventListener('abort', () => {
      req.unpipe(up)
      req.resume()
      if (res.headersSent) res.destroy()
      end(403, TAKEN)
      up.destroy()
    })
    up.setTimeout(QUIET_MS, () => up.destroy(new Error('quiet for too long')))
    up.on('error', err => { if (res.headersSent) res.destroy(); end(502, whyNot(err, server)) })
    up.on('response', back => {
      const headers: http.OutgoingHttpHeaders = downHeaders(back.headers)
      if (typeof headers.location === 'string') headers.location = locationOf(headers.location, k, name, path)
      res.writeHead(back.statusCode ?? 502, headers)
      // An answer that comes bit by bit (an event stream) shows its head at once
      res.flushHeaders()
      back.on('error', () => res.destroy())
      back.on('aborted', () => res.destroy())
      back.pipe(res)
      res.once('finish', () => resolve(res.statusCode))
    })
    req.on('error', () => up.destroy())
    if (req.headers['content-length'] === undefined && req.headers['transfer-encoding'] === undefined) up.end()
    else req.pipe(up)
  })
}
