import http from 'node:http'
import { addAuditDetail, auditContext } from '../audit/context'
import type { Duplex } from 'node:stream'
import type { Executor, OpName, OpOut } from './ops'
import type { Caller, Download, ShellHandle } from './types'
import { encodeCaller, fromWireError, type WireError } from './wire'

/**
 * The web's executor over the executor's socket (server.ts): the same Executor as the in-process one, so the web does not
 * know which it has. Errors come back of their class (wire.ts). No timeout of its own: callers keep their own.
 */

export interface SocketExecutorOptions {
  path: string
  /** The web's request id, for the executor's log, when the call gives none */
  requestId?: () => string | null
  /** What the executor adds to the web's audit event (X-P9m-Audit-Detail); default: the current call's (audit/context) */
  onAuditDetail?: (d: Record<string, unknown>) => void
}

/** How long a list is answered from the client's cache, per caller (each wake request lists) */
export const LIST_CACHE_MS = 1000

class Unreadable extends Error {}

async function readAll(res: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const c of res as AsyncIterable<Buffer>) chunks.push(c)
  return Buffer.concat(chunks)
}

/** The error a refused answer carries; anything else that went wrong, as it is */
async function errorOf(res: http.IncomingMessage): Promise<Error> {
  const body = await readAll(res).catch(() => Buffer.alloc(0))
  try {
    const w = JSON.parse(body.toString('utf8')) as WireError
    if (typeof w?.name === 'string' && typeof w.message === 'string') return fromWireError(w)
  } catch { /* below */ }
  return new Unreadable(`executor: ${res.statusCode} ${body.toString('utf8').slice(0, 200)}`)
}

export function createSocketExecutor(o: SocketExecutorOptions): Executor {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 64 })
  const lists = new Map<string, { at: number; answer: Promise<unknown> }>()
  const detail = o.onAuditDetail ?? addAuditDetail

  function headers(caller: Caller, requestId?: string | null, more: Record<string, string> = {}): Record<string, string> {
    const id = requestId ?? o.requestId?.() ?? auditContext()?.requestId ?? null
    return { 'x-p9m-principal': encodeCaller(caller), ...(id ? { 'x-p9m-request': id } : {}), ...more }
  }

  function post(path: string, h: Record<string, string>, body: Buffer | string | null, signal?: AbortSignal): Promise<http.IncomingMessage> {
    return new Promise((resolve, reject) => {
      const req = http.request({ socketPath: o.path, method: 'POST', path, headers: h, agent, signal }, resolve)
      req.on('error', reject)
      req.end(body ?? undefined)
    })
  }

  function auditOf(res: http.IncomingMessage): void {
    const raw = res.headers['x-p9m-audit-detail']
    if (typeof raw !== 'string') return
    try { const d = JSON.parse(raw); if (d && typeof d === 'object' && !Array.isArray(d)) detail(d) } catch { /* not for us */ }
  }

  async function json(path: string, caller: Caller, args: unknown, opts?: { requestId?: string; signal?: AbortSignal }): Promise<unknown> {
    const res = await post(path, headers(caller, opts?.requestId, { 'content-type': 'application/json' }), JSON.stringify(args ?? {}), opts?.signal)
    if (res.statusCode !== 200) throw await errorOf(res)
    auditOf(res)
    const text = (await readAll(res)).toString('utf8')
    return text ? JSON.parse(text) : null
  }

  async function call<K extends OpName>(caller: Caller, op: K, args: unknown, opts?: { requestId?: string; signal?: AbortSignal }): Promise<OpOut<K>> {
    opts?.signal?.throwIfAborted()
    if (op !== 'sandboxes.list') { lists.clear(); return await json(`/v1/${op}`, caller, args, opts) as OpOut<K> }
    const key = `${encodeCaller(caller)}\n${JSON.stringify(args ?? {})}`
    const hit = lists.get(key)
    if (hit && Date.now() - hit.at < LIST_CACHE_MS) return await hit.answer as OpOut<K>
    const answer = json(`/v1/${op}`, caller, args, opts)
    lists.set(key, { at: Date.now(), answer })
    answer.catch(() => { if (lists.get(key)?.answer === answer) lists.delete(key) })
    return await answer as OpOut<K>
  }

  function shell(caller: Caller, name: string, size: { cols: number; rows: number }): Promise<ShellHandle> {
    return new Promise((resolve, reject) => {
      const req = http.request({
        socketPath: o.path, method: 'POST', path: '/v1/sandbox.shell', agent: false,
        headers: headers(caller, null, { connection: 'Upgrade', upgrade: 'p9m-shell', 'x-p9m-args': JSON.stringify({ name, ...size }) }),
      })
      req.on('upgrade', (res, socket: Duplex, head: Buffer) => {
        const id = res.headers['x-p9m-shell']
        if (typeof id !== 'string') { socket.destroy(); return reject(new Unreadable('executor: a terminal without its id')) }
        if (head.length) socket.unshift(head)
        const by = (op: string, more: Record<string, unknown> = {}) => json(`/v1/${op}`, caller, { id, ...more })
        resolve({
          stream: socket,
          resize: async (cols, rows) => { await by('sandbox.shellResize', { cols, rows }).catch(() => {}) },
          exitCode: async () => ((await by('sandbox.shellExit')) as { code: number | null }).code,
          kill: async () => { await by('sandbox.shellKill').catch(() => {}); socket.destroy() },
        })
      })
      req.on('response', res => { void errorOf(res).then(reject) })
      req.on('error', reject)
      req.end()
    })
  }

  async function download(caller: Caller, name: string, path: string): Promise<Download> {
    lists.clear()
    const res = await post('/v1/files.download', headers(caller, null, { 'content-type': 'application/json' }), JSON.stringify({ name, path }))
    if (res.statusCode !== 200) throw await errorOf(res)
    const kind = res.headers['x-p9m-file-kind'] === 'dir' ? 'dir' : 'file'
    const size = Number(res.headers['x-p9m-file-size'])
    return { kind, size: Number.isFinite(size) && res.headers['x-p9m-file-size'] !== undefined ? size : null, body: res as AsyncIterable<Uint8Array> }
  }

  async function upload(caller: Caller, name: string, path: string, data: Buffer): Promise<void> {
    lists.clear()
    const q = new URLSearchParams({ name, path })
    const res = await post(`/v1/files.upload?${q}`, headers(caller, null, { 'content-type': 'application/octet-stream', 'content-length': String(data.length) }), data)
    if (res.statusCode !== 200) throw await errorOf(res)
    res.resume()
  }

  return { call: call as Executor['call'], shell, download, upload }
}
