import { createPrivateKey, X509Certificate } from 'node:crypto'
import http from 'node:http'
import https from 'node:https'
import { inRanges, isAddress, normalName, PRIVATE_RANGES } from '../egress/addresses'
import { say, type Connect } from './forward'
import type { Refusal } from './request'
import type { P9mGiven } from './wire'

/**
 * Another p9m server, as a sandbox reaches it at http://keys.p9m/p9m/<entry>: the calls below and its /mcp, with a token its
 * owner gave, which is limited to one sandbox there. The address is the owner's to choose, so it is held to a name, https,
 * a certificate that counts for it, and never a private address: this service is inside the server, the sandbox is not.
 */

/** An access token as p9m makes it (services/tokens.ts). ADMIN_TOKEN has no such form */
export const P9M_TOKEN = /^p9m_[A-Za-z0-9_-]{43}$/
export const ENTRY_NAME = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/
export const ENTRIES_MAX = 20
const SANDBOX = /^[a-z0-9][a-z0-9_-]{0,127}$/

export interface Server { host: string; port: number }
export const addressText = (s: Server): string => `https://${s.host}${s.port === 443 ? '' : `:${s.port}`}`

/** The address as it is typed, or why it is none */
export function serverOf(text: string): Server | { error: string } {
  const m = /^https:\/\/([^\s/?#@\\:]+)(?::(\d{1,5}))?\/?$/i.exec(text.trim())
  if (!m) return { error: 'The address is https:// and the name of the server, nothing after it: https://p9m.example.com' }
  const host = normalName(m[1]), port = m[2] === undefined ? 443 : Number(m[2])
  if (!host || !host.includes('.') || isAddress(host) || /^[\d.]+$/.test(host)) return { error: 'The address needs the name of the server, such as p9m.example.com, not a number: its certificate is checked for that name' }
  if (port < 1 || port > 65535) return { error: 'That is not a port' }
  return { host, port }
}

/** A program's client certificate and its key, in one text; null when it is good */
export function certificateProblem(pem: string, now = new Date()): string | null {
  try {
    const cert = new X509Certificate(pem)
    if (!cert.checkPrivateKey(createPrivateKey(pem))) return 'The key in the file is not of its certificate'
    return new Date(cert.validTo) < now ? 'The client certificate has ended' : null
  } catch { return 'Not a .pem file with a client certificate and its key' }
}

// What goes through. Not here: what would leave a lasting secret in the sandbox (the Docker keys with include_keys or a
// project link, an SSH key) and what changes the other sandbox's settings. A call that is not here is refused.
// [method, path after /sandboxes/<its sandbox>, MCP tool, may have ?path=]
const CALLS: Array<[string, RegExp, string | null, boolean?]> = [
  ['GET', /^$/, 'get_sandbox'],
  ['POST', /^\/start$/, 'wake_sandbox'],
  ['POST', /^\/stop$/, 'sleep_sandbox'],
  ['POST', /^\/deep-sleep$/, 'deep_sleep_sandbox'],
  ['POST', /^\/restart$/, 'restart_sandbox'],
  ['POST', /^\/keep-awake$/, 'keep_sandbox_awake'],
  // A way into its apps that are not public: an address for once, and a cookie for an hour
  ['POST', /^\/app-ticket$/, 'app_ticket'],
  ['GET', /^\/compose$/, 'get_sandbox_compose'],
  ['GET', /^\/logs\/stream$/, null],
  ['GET', /^\/containers$/, 'list_sandbox_containers'],
  ['GET', /^\/volumes$/, 'list_sandbox_volumes'],
  ['GET', /^\/registry$/, 'list_sandbox_images'],
  ['GET', /^\/files$/, 'list_sandbox_files', true],
  ['GET', /^\/files\/content$/, null, true],
  ['GET', /^\/files\/text$/, 'read_sandbox_file', true],
  ['PUT', /^\/files\/content$/, 'write_sandbox_file', true],
  ['POST', /^\/files\/mkdir$/, 'create_sandbox_folder'],
  ['DELETE', /^\/files$/, 'delete_sandbox_file', true],
  ['GET', /^\/egress$/, 'get_sandbox_egress'],
  ['POST', /^\/egress\/requests$/, 'request_sandbox_egress'],
]
const TOOLS = new Set([...CALLS.flatMap(c => c[2] ?? []), 'list_sandboxes', 'who_am_i'])
const MCP_METHODS = /^(initialize|ping|tools\/list|notifications\/[a-z_/]+)$/

/** The entry and the rest of a request for /p9m/…; null: not one */
export function p9mPath(url: string): { entry: string; rest: string } | null {
  const m = /^\/p9m\/([^/?]+)(\/[^]*)?$/.exec(url)
  return m && { entry: m[1], rest: m[2] ?? '/' }
}

const NOT_HERE: Refusal = { status: 403, error: 'Purgatorium does not pass this call on. What goes through is in its documentation (Tokens the sandbox never has)' }

/** The call made anew from its parts, for the sandbox the token is limited to; or why it does not go through */
export function callOf(method: string, rest: string, sandbox: string): { path: string; mcp: boolean } | Refusal {
  const at = rest.indexOf('?')
  const path = at < 0 ? rest : rest.slice(0, at), query = at < 0 ? null : rest.slice(at + 1)
  if (!/^\/[A-Za-z0-9._/-]*$/.test(path) || path.includes('//') || /\/\.{1,2}(\/|$)/.test(path)) return { status: 400, error: 'Not a path of the API' }
  if (path === '/mcp') return query !== null ? NOT_HERE : method === 'POST' ? { path, mcp: true } : { status: 405, error: 'POST only' }
  if (method === 'GET' && query === null && (path === '/me' || path === '/sandboxes')) return { path, mcp: false }
  const own = `/sandboxes/${sandbox}`
  if (path.startsWith('/sandboxes/') && path !== own && !path.startsWith(`${own}/`)) return { status: 404, error: `The token is for the sandbox ${sandbox} alone` }
  const call = path.startsWith(own) ? CALLS.find(([m, re]) => m === method && re.test(path.slice(own.length))) : undefined
  if (!call) return NOT_HERE
  if (query === null) return { path, mcp: false }
  const asked = new URLSearchParams(query)
  if (!call[3] || asked.size !== 1 || !asked.has('path')) return NOT_HERE
  return { path: `${path}?${new URLSearchParams({ path: asked.get('path')! })}`, mcp: false }
}

/** An MCP message as it goes on, written anew so that it is read there as it was here; or the answer that it does not */
export function mcpOf(text: string): { send: string } | { answer: string } {
  let m: unknown
  try { m = JSON.parse(text) } catch { m = null }
  const { id = null, method, params } = (m && typeof m === 'object' && !Array.isArray(m) ? m : {}) as { id?: unknown; method?: unknown; params?: { name?: unknown; arguments?: unknown } }
  const no = (code: number, message: string) => ({ answer: JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) })
  if (typeof method !== 'string') return no(-32600, 'One MCP message at a time')
  if (method === 'tools/call') {
    const args = params?.arguments
    if (typeof params?.name !== 'string' || !TOOLS.has(params.name) || (args && typeof args === 'object' && 'include_keys' in args)) return no(-32602, NOT_HERE.error)
  } else if (!MCP_METHODS.test(method)) return no(-32601, NOT_HERE.error)
  return { send: JSON.stringify(m) }
}

/** What goes to a server: where (host, judged and looked up just now), and as whom */
export interface To { server: Server; address: string; token: string; certificate: string | null }
const options = (to: To, method: string, path: string, headers: http.OutgoingHttpHeaders): https.RequestOptions => ({
  // The address that was judged, not one looked up again; the certificate has to count for the name
  host: to.address, port: to.server.port, servername: to.server.host, rejectUnauthorized: true, method, path, agent: false,
  ...(to.certificate === null ? {} : { cert: to.certificate, key: to.certificate }),
  headers: { ...headers, host: to.server.port === 443 ? to.server.host : `${to.server.host}:${to.server.port}`, authorization: `Bearer ${to.token}` },
})

/** Why a connection came to nothing. Only the error's code: its text can quote what the server sent */
function whyNot(err: unknown, s: Server): string {
  const code = String((err as { code?: unknown })?.code ?? '')
  if (/CERT|SELF_SIGNED|UNABLE_TO_|TLS_/.test(code) && !/^ERR_SSL_/.test(code)) return `The certificate of ${addressText(s)} does not count for that name here (${code.slice(0, 60)})`
  if (/^ERR_SSL_|ECONNRESET/.test(code)) return `${addressText(s)} ended the connection. If it lets nobody in without a client certificate, the entry needs a program's certificate too`
  return `${addressText(s)} could not be reached`
}

export type Reach = (server: Server, address: string) => Promise<boolean>
export interface Ways { lookup: (host: string) => Promise<string>; connect?: Connect }

/** The server's address now, if it may be reached; or why not */
export async function judged(server: Server, ways: Ways, allowed: Reach): Promise<{ address: string } | Refusal> {
  let address: string
  try { address = await ways.lookup(server.host) } catch { return { status: 502, error: `${server.host} could not be looked up` } }
  // Whatever the firewall says: from here it would be the server's own network
  if (!isAddress(address) || inRanges(address, PRIVATE_RANGES)) return { status: 403, error: `${server.host} has a private address here: only a server with a public one can be used` }
  if (!await allowed(server, address)) return { status: 403, error: `The firewall of this sandbox does not let it reach ${server.host}${server.port === 443 ? '' : ` at port ${server.port}`}: its owner allows it on the Outgoing tab in Purgatorium (an admin, if it is this server itself)` }
  return { address }
}

const CHECK_MS = 10_000, ME_MAX = 256 * 1024

/** Asks the server whose token it is. Only one limited to a sandbox is taken: any other does all its user can do there */
export async function checkGiven(given: P9mGiven, ways: Ways, allowed: Reach): Promise<{ server: Server; sandbox: string } | { error: string }> {
  const server = serverOf(given.address)
  if ('error' in server) return server
  const problem = given.certificate === null ? null : certificateProblem(given.certificate)
  if (problem) return { error: problem }
  const where = await judged(server, ways, allowed)
  if ('error' in where) return { error: where.error }
  const to: To = { server, address: where.address, token: given.token, certificate: given.certificate }
  return new Promise(resolve => {
    const done = (r: { server: Server; sandbox: string } | { error: string }) => { clearTimeout(late); resolve(r); req.destroy() }
    const req = (ways.connect ?? https.request)(options(to, 'GET', '/me', { accept: 'application/json' }))
    const late = setTimeout(() => done({ error: `${addressText(server)} did not answer in time` }), CHECK_MS)
    req.on('error', err => done({ error: whyNot(err, server) }))
    req.on('response', res => {
      const parts: Buffer[] = []
      let size = 0
      res.on('error', () => done({ error: `${addressText(server)} broke off its answer` }))
      res.on('data', (c: Buffer) => { size += c.length; if (size > ME_MAX) done({ error: `${addressText(server)} does not answer as a p9m server` }); else parts.push(c) })
      res.on('end', () => {
        if (res.statusCode === 401 || res.statusCode === 403) return done({ error: `${addressText(server)} does not take this token (${res.statusCode}). If the server asks for client certificates, the entry needs a program's certificate too` })
        let me: { via?: unknown; sandbox?: unknown; creator?: unknown } | null = null
        try { me = JSON.parse(Buffer.concat(parts).toString('utf8')) } catch { /* not a p9m server */ }
        if (res.statusCode !== 200 || !me || typeof me !== 'object' || me.via !== 'token') return done({ error: `${addressText(server)} does not answer as a p9m server` })
        if (typeof me.sandbox !== 'string' || !SANDBOX.test(me.sandbox) || me.creator) return done({ error: 'This token is not limited to one sandbox: it opens everything its user has on that server. Make one there with Access: that sandbox only' })
        done({ server, sandbox: me.sandbox })
      })
    })
    req.end()
  })
}

const UP = ['accept', 'accept-encoding', 'content-type', 'content-encoding', 'content-length', 'user-agent', 'mcp-protocol-version', 'mcp-session-id', 'last-event-id']
const DOWN = ['content-type', 'content-encoding', 'content-length', 'content-disposition', 'cache-control', 'retry-after', 'mcp-session-id']
// Held in memory whole, unlike a file over the API, which streams: 128 at once stay far under the container's limit
const MCP_MAX = 1024 * 1024
const QUIET_MS = 5 * 60_000
const only = (from: http.IncomingHttpHeaders, names: string[]) => Object.fromEntries(names.flatMap(n => from[n] === undefined ? [] : [[n, from[n] as string]]))

/** An MCP message, whole; null: too large, or broken off */
function messageOf(req: http.IncomingMessage): Promise<string | null> {
  return new Promise(resolve => {
    const parts: Buffer[] = []
    let size = 0
    req.on('data', (c: Buffer) => { size += c.length; if (size > MCP_MAX) { parts.length = 0; resolve(null) } else parts.push(c) })
    req.on('end', () => resolve(Buffer.concat(parts).toString('utf8')))
    req.on('close', () => resolve(null))
  })
}

const TAKEN = "The token for this server was removed or changed meanwhile: see the sandbox's Keys tab in Purgatorium"

/** The call to the server and its answer back. The status the sandbox got; never rejects.
 * taken: the owner took the entry away, so it ends at once */
export async function forwardP9m(call: { path: string; mcp: boolean }, to: To, req: http.IncomingMessage, res: http.ServerResponse, connect: Connect = https.request, taken?: AbortSignal): Promise<number> {
  // A question to read has no body: one that comes stays here
  const bare = req.method === 'GET'
  const headers: http.OutgoingHttpHeaders = only(req.headers, bare ? UP.filter(h => !h.startsWith('content-')) : UP)
  let body: string | null = null
  if (call.mcp) {
    if (req.headers['content-encoding']) return say(res, 415, 'Not packed, please')
    const text = await messageOf(req)
    if (text === null) return say(res, 413, 'Too large for a message')
    const m = mcpOf(text)
    if ('answer' in m) { res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(m.answer); return 200 }
    body = m.send
    headers['content-length'] = Buffer.byteLength(body)
  }
  // Its `close` is over already: nothing would end the request to the server
  if (res.destroyed) return res.statusCode
  if (taken?.aborted) return say(res, 403, TAKEN)
  return new Promise(resolve => {
    const end = (status: number, error: string) => resolve(say(res, status, error))
    const up = connect(options(to, req.method!, call.path, headers))
    res.once('close', () => { up.destroy(); resolve(res.statusCode) })
    taken?.addEventListener('abort', () => {
      req.unpipe(up)
      req.resume()
      if (res.headersSent) res.destroy()
      end(403, TAKEN)
      up.destroy()
    })
    up.setTimeout(QUIET_MS, () => up.destroy(new Error('quiet for too long')))
    up.on('error', err => { if (res.headersSent) res.destroy(); end(502, whyNot(err, to.server)) })
    up.on('response', back => {
      const status = back.statusCode ?? 502
      if (status < 200 || (status >= 300 && status < 400)) { back.resume(); return end(502, `${addressText(to.server)} sent this elsewhere: that is not followed`) }
      if (status === 401) { back.resume(); return end(502, `${addressText(to.server)} does not take the token any more: the sandbox's owner gives a new one on the Keys tab in Purgatorium`) }
      res.writeHead(status, only(back.headers, DOWN))
      back.on('error', () => res.destroy())
      back.on('aborted', () => res.destroy())
      back.pipe(res)
      res.once('finish', () => resolve(status))
    })
    if (body !== null) up.end(body)
    else if (bare) up.end()
    else { req.on('error', () => up.destroy()); req.pipe(up) }
  })
}
