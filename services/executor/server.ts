import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import type { Duplex } from 'node:stream'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { runAuditCall } from '../audit/context'
import { WEB_GID } from '../webUser'
import { callerClass, STREAM_OPS, type StreamOp } from './checks'
import { ExecutorError } from './errors'
import type { Carry } from './inner/carry'
import type { Executor, OpName } from './ops'
import type { ProofCheck } from './proof'
import type { Caller, ShellHandle } from './types'
import { decodeSystem, OP_SCHEMAS, toWireError, type WireError } from './wire'
import { bool, int, name as nameCheck, object, str, type Check } from './schema'

/**
 * The executor's server: typed operations over a Unix socket (a named pipe on Windows, in tests). POST /v1/<op> with
 * JSON; a terminal by an upgrade; files streamed both ways, logs as a JSON line for each event. Anything else is a 404 with an empty body: no Docker API, no
 * path tricks. A user is who their proof says (X-P9m-Proof, proof.ts); X-P9m-Principal names a system task, nobody else.
 * It answers whatever `exec` answers: the checks are checked()'s (checks.ts), which the caller wraps it in.
 */

/** caller: null when it was refused before anybody knew who it is */
export interface CallRecord { op: string; caller: Caller | null; requestId: string | null; status: number; ms: number; target?: string; rule?: string }

/** carry: who takes the web's inner.dial and inner.carry; without it both are a 404 */
export interface ServerOptions { path: string; exec: Executor; proofs: ProofCheck; onCall?: (e: CallRecord) => void; maxUpload: number; carry?: Carry }

/** A JSON body, at most */
export const MAX_BODY = 1024 * 1024
/** Terminals open at once */
export const MAX_SHELLS = 1000
/** How long a finished terminal's exit code waits to be asked for */
const EXIT_KEPT_MS = 60_000
const REQUEST_ID = /^[A-Za-z0-9-]{1,64}$/
const OP_PATH = /^\/v1\/([a-zA-Z]+\.[a-zA-Z]+)$/

const shellArgs = object<{ name: string; cols: number; rows: number }>({ name: nameCheck, cols: int(1, 1000), rows: int(1, 1000) })
const ID = str(/^[0-9a-f-]{36}$/, 36)
const shellId = object<{ id: string }>({ id: ID })
const resizeArgs = object<{ id: string; cols: number; rows: number }>({ id: ID, cols: int(1, 1000), rows: int(1, 1000) })

const logsArgs = object<{ name: string; container?: string; tail: number; follow: boolean }>({
  name: nameCheck, container: str(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/, 255), tail: int(0, 1000), follow: bool,
}, { optional: ['container'] })

/** error: why the web could not connect (an error's code) */
const carryArgs = object<{ id: string; error?: string }>({ id: str(/^[0-9a-f]{32}$/, 32), error: str(/^[A-Z0-9_]+$/, 40) }, { optional: ['error'] })

/** Only by an upgrade, and the protocol each asks for */
const UPGRADES = { 'sandbox.shell': 'p9m-shell', 'inner.dial': 'p9m-inner', 'inner.carry': 'p9m-inner' } as const
const isUpgrade = (op: string): op is keyof typeof UPGRADES => Object.hasOwn(UPGRADES, op)

type ByIdAlone = 'sandbox.shellResize' | 'sandbox.shellExit' | 'sandbox.shellKill'
/** Everything else must say who it is for, also one that nobody gave a class */
const byIdAlone = (op: OpName | StreamOp): op is ByIdAlone => callerClass(op) === 'none'

class TooLarge extends Error {}

/** The body as JSON, refused past max without reading the rest */
async function readJson(req: http.IncomingMessage, max: number): Promise<unknown> {
  const declared = Number(req.headers['content-length'])
  if (Number.isFinite(declared) && declared > max) throw new TooLarge()
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > max) throw new TooLarge()
    chunks.push(chunk)
  }
  if (!size) return {}
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { throw new ExecutorError(400, 'body: not JSON') }
}

/** The bytes of an upload, refused past max */
async function readBytes(req: http.IncomingMessage, max: number): Promise<Buffer> {
  const declared = Number(req.headers['content-length'])
  if (Number.isFinite(declared) && declared > max) throw new TooLarge()
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > max) throw new TooLarge()
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

const header = (req: http.IncomingMessage, h: string): string | undefined => {
  const v = req.headers[h]
  return Array.isArray(v) ? v[0] : v
}

async function* jsonLines(events: AsyncIterable<unknown>): AsyncGenerator<string> {
  for await (const e of events) yield `${JSON.stringify(e)}\n`
}

/** A header that says who it is: sent twice, it could be read as one here and as the other elsewhere */
function once(req: http.IncomingMessage, h: string): string | undefined {
  if (req.rawHeaders.filter((v, i) => i % 2 === 0 && v.toLowerCase() === h).length > 1) throw new ExecutorError(400, `${h.replace('x-p9m-', '')}: sent twice`)
  return header(req, h)
}

/** caller: who opened it, for the log: what comes after names only its id */
interface Shell { handle: ShellHandle; caller: Caller; socket: Duplex }

export async function startExecutorServer(o: ServerOptions): Promise<{ close(): Promise<void> }> {
  const shells = new Map<string, Shell>()
  const exits = new Map<string, { code: number | null; caller: Caller }>()
  const sockets = new Set<Duplex>()

  const record = (r: Omit<CallRecord, 'ms'>, start: number) => { try { o.onCall?.({ ...r, ms: Date.now() - start }) } catch { /* never in the way */ } }

  /** Before the body is read or anything opened. Checked here only: what a call began goes on after its proof ended */
  function who(req: http.IncomingMessage): Caller {
    const proof = once(req, 'x-p9m-proof'), principal = once(req, 'x-p9m-principal')
    if (principal === undefined) return o.proofs.check(proof)
    if (proof !== undefined) throw new ExecutorError(400, 'principal: with a proof')
    const task = decodeSystem(principal)
    if (!task) throw new ExecutorError(401, 'proof: missing')
    if ('rule' in task) throw new ExecutorError(400, task.rule)
    return task
  }

  function requestIdOf(req: http.IncomingMessage): string | null {
    const id = header(req, 'x-p9m-request')
    if (id !== undefined && !REQUEST_ID.test(id)) throw new ExecutorError(400, 'request: not of its form')
    return id ?? null
  }

  function answerError(res: http.ServerResponse, err: unknown): WireError {
    const w = err instanceof TooLarge ? { name: 'ExecutorError', message: 'body: too large', status: 413 } : toWireError(err)
    if (!res.headersSent) {
      res.writeHead(w.status, { 'content-type': 'application/json', ...(w.status === 413 ? { connection: 'close' } : {}) })
      res.end(JSON.stringify(w))
    } else res.destroy()
    return w
  }

  const notFound = (res: http.ServerResponse) => { res.writeHead(404, { 'content-length': '0' }); res.end() }

  /** The op a path names, or null: then it is a 404 with nothing in it */
  function opOf(req: http.IncomingMessage): OpName | StreamOp | null {
    if (req.method !== 'POST') return null
    // A target that is no address ('//') would throw here, where nobody catches it: the end of the executor
    if (!URL.canParse(req.url ?? '/', 'http://executor')) return null
    const url = new URL(req.url ?? '/', 'http://executor')
    // The raw path as sent: /v1/../x never matches
    const raw = (req.url ?? '').split('?')[0]
    const m = OP_PATH.exec(raw)
    if (!m || url.pathname !== raw) return null
    const op = m[1]
    if ((STREAM_OPS as readonly string[]).includes(op)) return op as StreamOp
    return Object.hasOwn(OP_SCHEMAS, op) ? op as OpName : null
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const start = Date.now()
    const op = opOf(req)
    if (!op || isUpgrade(op)) { req.resume(); return notFound(res) }
    let caller: Caller | null = null
    let requestId: string | null = null
    let target: string | undefined
    try {
      requestId = requestIdOf(req)
      if (byIdAlone(op)) {
        const args = await readJson(req, MAX_BODY)
        const answer = await shellOp(op, args, opener => { caller = opener })
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer ?? null))
        return record({ op, caller, requestId, status: 200 }, start)
      }
      const by = caller = who(req)
      if (op === 'files.upload') {
        const url = new URL(req.url ?? '/', 'http://executor')
        const args = { name: url.searchParams.get('name'), path: url.searchParams.get('path') }
        const shape = OP_SCHEMAS['files.mkdir'](args, 'args')
        if (!shape.ok) throw new ExecutorError(400, shape.rule)
        target = shape.value.name
        const data = await readBytes(req, o.maxUpload)
        await o.exec.upload(by, shape.value.name, shape.value.path, data)
        res.writeHead(200, { 'content-type': 'application/json' }).end('null')
      } else {
        const args = await readJson(req, MAX_BODY) as Record<string, unknown>
        if (typeof args?.name === 'string') target = args.name.slice(0, 80)
        if (op === 'files.download') {
          const shape = OP_SCHEMAS['files.list'](args, 'args')
          if (!shape.ok) throw new ExecutorError(400, shape.rule)
          const d = await o.exec.download(by, shape.value.name, shape.value.path)
          res.writeHead(200, { 'content-type': 'application/octet-stream', 'x-p9m-file-kind': d.kind, ...(d.size !== null ? { 'x-p9m-file-size': String(d.size) } : {}) })
          record({ op, caller, requestId, status: 200, target }, start)
          await pipeline(Readable.from(d.body), res).catch(() => res.destroy())
          return
        } else if (op === 'inner.logs') {
          const shape = logsArgs(args, 'args')
          if (!shape.ok) throw new ExecutorError(400, shape.rule)
          const { name, ...what } = shape.value
          // The web's end is theirs: also when nothing is written that would tell of it
          const gone = new AbortController()
          res.once('close', () => gone.abort())
          if (res.destroyed) return
          const events = await o.exec.logs(by, name, what, gone.signal)
          res.writeHead(200, { 'content-type': 'application/x-ndjson' }).flushHeaders()
          record({ op, caller, requestId, status: 200, target }, start)
          await pipeline(Readable.from(jsonLines(events), { objectMode: false }), res).catch(() => res.destroy())
          return
        } else {
          // What the executor's own code adds to the web's audit event goes back with the answer
          const scratch = { detail: {} as Record<string, unknown> }
          const answer = await runAuditCall(scratch, () => o.exec.call(by, op, args as never, { requestId: requestId ?? undefined }))
          const detail = Object.keys(scratch.detail).length ? { 'x-p9m-audit-detail': JSON.stringify(scratch.detail) } : {}
          res.writeHead(200, { 'content-type': 'application/json', ...detail }).end(JSON.stringify(answer ?? null))
        }
      }
      record({ op, caller, requestId, status: 200, target }, start)
    } catch (err) {
      const w = answerError(res, err)
      if (w.status === 413) req.destroy()
      record({ op, caller, requestId, status: w.status, target, ...(w.name === 'ExecutorError' ? { rule: w.message } : {}) }, start)
    }
  }

  /** opened: told who opened it, once it is found */
  async function shellOp(op: ByIdAlone, args: unknown, opened: (c: Caller) => void): Promise<unknown> {
    const shape = op === 'sandbox.shellResize' ? resizeArgs(args, 'args') : shellId(args, 'args')
    if (!shape.ok) throw new ExecutorError(400, shape.rule)
    const { id } = shape.value
    const size = 'cols' in shape.value ? shape.value as unknown as { cols: number; rows: number } : null
    const open = shells.get(id)
    const found = open ?? (op === 'sandbox.shellExit' ? exits.get(id) : undefined)
    if (found) opened(found.caller)
    if (op === 'sandbox.shellExit' && found) return { code: 'code' in found ? found.code : null }
    if (!open) throw new ExecutorError(404, 'shell: no such terminal')
    if (size) await open.handle.resize(size.cols, size.rows)
    else await open.handle.kill()
    return null
  }

  /** What an upgrade is given, in its header */
  function argsOf<T>(req: http.IncomingMessage, check: Check<T>): T {
    let args: unknown
    try { args = JSON.parse(header(req, 'x-p9m-args') ?? '') } catch { throw new ExecutorError(400, 'args: not JSON') }
    const shape = check(args, 'args')
    if (!shape.ok) throw new ExecutorError(400, shape.rule)
    return shape.value
  }

  /**
   * The web's own two (inner/carry.ts): no user stands behind them, and all they are told is whether an id is waited for.
   * Recorded only when not of their form: there is one for every connection to a sandbox's Docker.
   */
  function inner(op: 'inner.dial' | 'inner.carry', carry: Carry, req: http.IncomingMessage, socket: Duplex, head: Buffer, refuse: (status: number, body?: string) => void): void {
    const start = Date.now()
    const taken = () => { socket.write('HTTP/1.1 101 Switching Protocols\r\nconnection: Upgrade\r\nupgrade: p9m-inner\r\n\r\n') }
    if (head.length) socket.unshift(head)
    if (op === 'inner.dial') { taken(); return carry.control(socket) }
    try {
      const { id, error } = argsOf(req, carryArgs)
      if (error !== undefined) return refuse(carry.carried(id, { error }) ? 200 : 404)
      if (!carry.carried(id, socket)) return refuse(404)
      // Whoever waits for it goes on only after this function: the answer comes before their first byte
      taken()
    } catch (err) {
      const w = toWireError(err)
      refuse(w.status, JSON.stringify(w))
      record({ op, caller: null, requestId: null, status: w.status, ...(w.name === 'ExecutorError' ? { rule: w.message } : {}) }, start)
    }
  }

  /** A terminal: 101, then the exec stream both ways; its id in X-P9m-Shell for resize, exit and kill */
  async function upgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const start = Date.now()
    // Node's server has let go of it: from here on its error is ours
    socket.on('error', () => {})
    const refuse = (status: number, body = '') => {
      socket.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`, () => socket.destroy())
    }
    const op = opOf(req)
    if (!op || !isUpgrade(op) || String(header(req, 'upgrade')).toLowerCase() !== UPGRADES[op]) return refuse(404)
    if (op !== 'sandbox.shell') return o.carry ? inner(op, o.carry, req, socket, head, refuse) : refuse(404)
    let caller: Caller | null = null
    let requestId: string | null = null
    let target: string | undefined
    try {
      requestId = requestIdOf(req)
      const by = caller = who(req)
      const { name, cols, rows } = argsOf(req, shellArgs)
      target = name
      if (shells.size >= MAX_SHELLS) throw new ExecutorError(409, 'shell: too many terminals open')
      const handle = await o.exec.shell(by, name, { cols, rows })
      // Its connection went while the shell was made: its 'close' has been, and nobody else would end the shell
      if (socket.destroyed) {
        handle.stream.on('error', () => {})
        void handle.kill().catch(() => {})
        handle.stream.destroy()
        return
      }
      const id = crypto.randomUUID()
      shells.set(id, { handle, caller: by, socket })
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nconnection: Upgrade\r\nupgrade: p9m-shell\r\nx-p9m-shell: ${id}\r\n\r\n`)
      record({ op: 'sandbox.shell', caller, requestId, status: 101, target }, start)
      let ended = false
      // Its own end (the shell exited): its code kept for a while, then the socket ends
      handle.stream.once('end', () => {
        ended = true
        void handle.exitCode().catch(() => null).then(code => {
          exits.set(id, { code, caller: by })
          setTimeout(() => exits.delete(id), EXIT_KEPT_MS).unref()
          shells.delete(id)
          socket.end()
        })
      })
      // The web went away: the shell goes too
      socket.once('close', () => {
        if (!shells.has(id)) return
        shells.delete(id)
        if (!ended) void handle.kill().catch(() => {})
        handle.stream.destroy()
      })
      // The server's sockets stay half open (allowHalfOpen): the web's end is the end of it all
      socket.once('end', () => socket.end())
      handle.stream.on('error', () => socket.destroy())
      handle.stream.on('data', (chunk: Buffer) => { if (!socket.write(chunk)) { handle.stream.pause(); socket.once('drain', () => handle.stream.resume()) } })
      socket.on('data', (chunk: Buffer) => { if (!handle.stream.write(chunk)) { socket.pause(); handle.stream.once('drain', () => socket.resume()) } })
    } catch (err) {
      const w = toWireError(err)
      refuse(w.status, JSON.stringify(w))
      record({ op: 'sandbox.shell', caller, requestId, status: w.status, target, ...(w.name === 'ExecutorError' ? { rule: w.message } : {}) }, start)
    }
  }

  const server = http.createServer({ maxHeaderSize: 262_144 }, (req, res) => { void handle(req, res) })
  server.requestTimeout = 0
  server.headersTimeout = 60_000
  server.keepAliveTimeout = 5_000
  server.on('upgrade', (req, socket, head) => { void upgrade(req, socket, head) })
  server.on('connection', s => { sockets.add(s); s.once('close', () => sockets.delete(s)) })
  server.on('clientError', (_err, socket) => { try { socket.end('HTTP/1.1 400 Bad Request\r\ncontent-length: 0\r\nconnection: close\r\n\r\n') } catch { socket.destroy() } })

  const pipe = process.platform === 'win32' && o.path.startsWith('\\\\')
  if (!pipe) { try { fs.unlinkSync(o.path) } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err } }
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(o.path, () => { server.off('error', reject); resolve() }) })
  if (!pipe) {
    // The web is no root: it connects through this group
    try { fs.chownSync(o.path, fs.statSync(o.path).uid, WEB_GID) } catch (err) { console.warn(`[executor] its socket could not be given to the web's group ${WEB_GID} (${err instanceof Error ? err.message : err}): the web cannot reach it`) }
    fs.chmodSync(o.path, 0o660)
  }

  return {
    async close() {
      for (const s of shells.values()) { void s.handle.kill().catch(() => {}); s.socket.destroy() }
      shells.clear()
      await new Promise<void>(resolve => { server.close(() => resolve()); for (const s of sockets) s.destroy() })
    },
  }
}
