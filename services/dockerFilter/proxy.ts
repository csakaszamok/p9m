/**
 * The Docker filter: an HTTP proxy between one Unix socket per client and the Docker socket. Which socket a call comes
 * in on says who is calling; rules.ts says what that client may call and what the answer may hold.
 *
 * Only Node's standard library: this runs in the docker-filter container, beside the Docker socket.
 */
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import type { Duplex } from 'node:stream'
import { actsOn, verdict, ruleName, sentUrl, trimList, trimDetails, trimEvent, type Client } from './rules'
import { container, limitFirst, p9mHandler, p9mUpgrade, refusedBody, type Mode } from './p9mProxy'
import { NoLimit, type DiskLimits } from './diskLimits'
import { checkSablierTarget, type Host, type SablierHost } from './p9mRules'
import { Refused } from './refused'

/**
 * path: a Unix socket path (a named pipe in tests on Windows). The executor's socket (Purgatorium's Docker calls,
 * p9mProxy.ts) has its rules' view of the host and its mode with it, Sablier's what tells whose container it acts on.
 */
export type Listener = ({ client: 'traefik'; path: string } | { client: 'sablier'; path: string; host: SablierHost; mode: Mode } | { client: 'executor'; path: string; host: Host; mode: Mode }) & {
  /** Left out, with a line in the log, when the folder of its socket is not there (an older docker-compose.yml). */
  optional?: boolean
}
export type FilterOptions = { upstream: string; listeners: Listener[]; log: (line: string) => void; socketMode?: number
  /** What is done before the first socket is there; the sockets come all the same when it fails, or takes longer than beforeMs */
  before?: () => Promise<void>; beforeMs?: number
  /** The sandboxes' disk limits, set before a new container's first start, whoever starts it */
  limits?: DiskLimits }

const NOT_ALLOWED = JSON.stringify({ message: 'docker-filter: not allowed' })
const UNREACHABLE = JSON.stringify({ message: 'docker-filter: docker unreachable' })
const UNCHECKED = JSON.stringify({ message: 'docker-filter: could not check the call' })
const UNEXPECTED = JSON.stringify({ message: 'docker-filter: unexpected answer from docker' })
// A list or a container's details larger than this is not an answer of Docker's
const MAX_JSON = 64 * 1024 * 1024
// An event line longer than this is not an event
const MAX_EVENT_LINE = 1024 * 1024
// Not passed back: they describe Docker's connection to the filter, not the filter's to its client
const HOP_HEADERS = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-connection'])

/** The path for a log line: no query (it may hold names), nothing that could start a line of its own, 200 characters. */
function logPath(url: string): string {
  const q = url.indexOf('?')
  return (q < 0 ? url : url.slice(0, q)).replace(/[^\x21-\x7e]/g, '?').slice(0, 200)
}

function sendJson(res: http.ServerResponse, status: number, body: string): void {
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}

function passHeaders(headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {}
  for (const [name, value] of Object.entries(headers)) if (value !== undefined && !HOP_HEADERS.has(name)) out[name] = value
  return out
}

/** Docker's event stream, line by line: each line is one JSON event, judged whole. */
function passEvents(up: http.IncomingMessage, res: http.ServerResponse): void {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.flushHeaders()
  let carry: Buffer = Buffer.alloc(0)
  up.on('data', (chunk: Buffer) => {
    carry = carry.length ? Buffer.concat([carry, chunk]) : chunk
    let end: number
    while ((end = carry.indexOf(0x0a)) >= 0) {
      const line = carry.subarray(0, end).toString('utf8')
      carry = carry.subarray(end + 1)
      let event: unknown
      try { event = JSON.parse(line) } catch { continue }
      const passed = trimEvent(event)
      if (passed !== null) res.write(JSON.stringify(passed) + '\n')
    }
    if (carry.length > MAX_EVENT_LINE) { up.destroy(); res.destroy() }
  })
  up.on('end', () => res.end())
}

/** A list or a container's details: read whole, cut down, sent with its new length. */
function passJson(up: http.IncomingMessage, res: http.ServerResponse, trim: (body: unknown) => unknown, log: (line: string) => void): void {
  const chunks: Buffer[] = []
  let size = 0
  up.on('data', (chunk: Buffer) => {
    size += chunk.length
    if (size > MAX_JSON) { up.destroy(); if (!res.headersSent) sendJson(res, 502, UNEXPECTED); return }
    chunks.push(chunk)
  })
  up.on('end', () => {
    if (res.headersSent) return
    const raw = Buffer.concat(chunks)
    // Docker's error answers (no such container...) hold no container data: as they came
    if (up.statusCode !== 200) {
      res.writeHead(up.statusCode ?? 502, { ...passHeaders(up.headers), 'content-length': raw.length })
      res.end(raw)
      return
    }
    let body: unknown
    try { body = JSON.parse(raw.toString('utf8')) } catch {
      // A 200 that is not JSON where container data is due: not passed, whatever it is
      log('unexpected answer from docker')
      sendJson(res, 502, UNEXPECTED)
      return
    }
    const text = JSON.stringify(trim(body))
    res.writeHead(200, { ...passHeaders(up.headers), 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) })
    res.end(text)
  })
}

/**
 * The url to send for a call of Sablier's that starts, stops or waits for a container: a sandbox's only, under the id
 * Docker gave, so that its name cannot come to mean another meanwhile. Null: it has its answer. Sablier's API asks for no
 * password and the web is on its network: without this, whoever took over the web could stop Traefik, or the owner's own.
 * One inspect for each call, nothing kept: what one says of a container is a few milliseconds away.
 */
async function sablierUrl(o: FilterOptions, l: { host: SablierHost; mode: Mode }, act: { id: string; start: boolean }, method: string, url: string, res: http.ServerResponse): Promise<string | null> {
  try {
    const found = await container(o, act.id)
    if ('answer' in found) { sendJson(res, found.answer.status, JSON.stringify(found.answer.body ?? { message: 'not found' })); return null }
    await checkSablierTarget(found.labels, found.volumes, act.start, l.host)
    if (act.start) await limitFirst(o, found, l.host, res)
    return url.replace(`/containers/${act.id}/`, `/containers/${found.id}/`)
  } catch (err) {
    if (err instanceof NoLimit) {
      o.log(`stopped sablier ${method} ${logPath(url)}: ${err.message}`)
      sendJson(res, 500, JSON.stringify({ message: `docker-filter: ${err.message}` }))
      return null
    }
    if (!(err instanceof Refused)) {
      o.log(`error sablier ${method} ${logPath(url)}: ${err instanceof Error ? err.message.replace(/[^\x20-\x7e]/g, '?').slice(0, 200) : 'error'}`)
      sendJson(res, 502, UNCHECKED)
      return null
    }
    o.log(`${l.mode === 'report' ? 'would refuse' : 'refused'} sablier ${method} ${logPath(url)}: ${err.rule}: ${err.field}`)
    if (l.mode === 'report') return url
    sendJson(res, 403, JSON.stringify(refusedBody(err)))
    return null
  }
}

function handler(l: Exclude<Listener, { client: 'executor' }>, o: FilterOptions, first: Set<string>) {
  const client = l.client
  return (req: http.IncomingMessage, res: http.ServerResponse): void => {
    const method = req.method ?? ''
    const url = req.url ?? ''
    // A request body is never read or passed on: no allowed call has one
    req.resume()
    const v = req.headers.upgrade === undefined ? verdict(client, method, url) : { allow: false as const }
    if (!v.allow) {
      o.log(`refused ${client} ${method} ${logPath(url)}`)
      sendJson(res, 403, NOT_ALLOWED)
      return
    }
    const trim = v.trim
    const rule = `${client} ${ruleName(client, method, url)}`
    if (!first.has(rule)) { first.add(rule); o.log(`first ${rule}`) }

    const act = l.client === 'sablier' && l.mode !== 'off' ? actsOn(client, method, url) : null
    if (!act || l.client !== 'sablier') { send(sentUrl(client, method, url)); return }
    // A client that went away meanwhile wants nothing done any more
    void sablierUrl(o, l, act, method, url, res).then(to => { if (to !== null && !res.destroyed) send(to) })

    function send(path: string): void {
      const up = http.request({ socketPath: o.upstream, method, path, headers: { host: 'docker' }, agent: false }, answer => {
        answer.on('error', () => res.destroy())
        if (trim === 'list') passJson(answer, res, trimList, o.log)
        else if (trim === 'details') passJson(answer, res, trimDetails, o.log)
        else if (trim === 'events' && answer.statusCode === 200) passEvents(answer, res)
        else {
          res.writeHead(answer.statusCode ?? 502, passHeaders(answer.headers))
          answer.pipe(res)
        }
      })
      up.on('error', (err: NodeJS.ErrnoException) => {
        if (res.headersSent) { res.destroy(); return }
        o.log(`docker unreachable: ${String(err.code ?? 'error').replace(/\W/g, '_')}`)
        sendJson(res, 502, UNREACHABLE)
      })
      // The client went away (an event stream's, mostly): Docker's side is closed too
      res.on('close', () => up.destroy())
      up.end()
    }
  }
}

/** A connection upgrade (attach, exec) is never passed: answered by hand, as Node gives no response object for it. */
function refuseUpgrade(client: Client, o: FilterOptions) {
  return (req: http.IncomingMessage, socket: Duplex): void => {
    o.log(`refused ${client} ${req.method ?? ''} ${logPath(req.url ?? '')}`)
    socket.on('error', () => {})
    socket.end(`HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(NOT_ALLOWED)}\r\nConnection: close\r\n\r\n${NOT_ALLOWED}`)
  }
}

export async function startFilter(o: FilterOptions): Promise<{ close(): Promise<void>; clients: string[] }> {
  const servers: http.Server[] = []
  const clients: string[] = []
  const close = async (): Promise<void> => {
    await Promise.all(servers.map(s => new Promise<void>(resolve => { s.closeAllConnections(); s.close(() => resolve()) })))
  }
  if (o.before) {
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error('Docker takes too long to answer')), o.beforeMs ?? 15_000) })
    await Promise.race([o.before(), late]).catch((err: unknown) => o.log(`WARNING: Purgatorium's volumes were not all looked at (${err instanceof Error ? err.message : String(err)}): done when a sandbox needs one`)).finally(() => clearTimeout(timer))
  }
  try {
    for (const l of o.listeners) {
      if (l.optional && !fs.existsSync(path.dirname(l.path))) {
        o.log(`no socket for ${l.client}: ${path.dirname(l.path)} is not there (a docker-compose.yml from before this release?)`)
        continue
      }
      // A socket file left by an earlier run (the volume outlives the container) would keep this one from listening
      if (process.platform !== 'win32') fs.rmSync(l.path, { force: true })
      let server: http.Server
      if (l.client === 'executor') {
        const p9m = { upstream: o.upstream, host: l.host, mode: l.mode, log: o.log, limits: o.limits }
        const first = new Set<string>()
        // Node's http server takes half-open connections, and after an upgrade the socket is the filter's alone: a client
        // that has sent all its input (an upload, a command without a terminal) still reads the answer
        server = http.createServer(p9mHandler(p9m, first))
        server.on('upgrade', p9mUpgrade(p9m, first))
        // A terminal sits idle for hours, a backup's wait takes as long as the backup
        server.requestTimeout = 0; server.headersTimeout = 0; server.keepAliveTimeout = 0; server.timeout = 0
      } else {
        server = http.createServer(handler(l, o, new Set()))
        server.on('upgrade', refuseUpgrade(l.client, o))
      }
      await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(l.path, () => { server.off('error', reject); resolve() }) })
      servers.push(server)
      clients.push(l.client)
      if (process.platform !== 'win32') fs.chmodSync(l.path, o.socketMode ?? 0o666)
    }
  } catch (err) {
    await close()
    throw err
  }
  return { close, clients }
}
