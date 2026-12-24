import crypto from 'node:crypto'
import http from 'node:http'
import { addAuditDetail, auditContext } from '../audit/context'
import { concurrency } from '../concurrency'
import { latest } from '../latest'
import { finished, type Duplex } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import type { LogEvent } from '../innerTypes'
import { LoginDownError } from '../login/client'
import { proofFor } from '../login/context'
import type { Principal } from '../principal'
import { ExecutorError, NO_LOGIN_YET } from './errors'
import type { Executor, OpIn, OpName, OpOut } from './ops'
import type { Caller, Download, ShellHandle } from './types'
import { encodeCaller, fromWireError, type WireError } from './wire'

/**
 * The web's executor over the executor's socket (server.ts): the same Executor as the in-process one, so the web does not
 * know which it has. Errors come back of their class (wire.ts). No timeout of its own: callers keep their own. A user's
 * call carries their proof, asked for as it is sent: one after a long create has a new one, and so has one that waited
 * for its turn.
 */

export interface SocketExecutorOptions {
  path: string
  /** The web's request id, for the executor's log, when the call gives none */
  requestId?: () => string | null
  /** What the executor adds to the web's audit event (X-P9m-Audit-Detail); default: the current call's (audit/context) */
  onAuditDetail?: (d: Record<string, unknown>) => void
  /** A user's proof; refused: the one the executor did not take. Default: the request's (login/context) */
  proofFor?: (p: Principal, refused?: string) => Promise<string>
}

/** How long a list is answered from the client's cache, per caller (each wake request lists) */
export const LIST_CACHE_MS = 1000

/** Calls under way at once, of the users, of the system tasks and downloads each: a user's long work holds up no wake, a slow reader no other call */
const AT_ONCE = 64
/**
 * Checks of a registry password under way at once, apart from the system tasks: anybody on the internet can ask for them.
 * The executor holds at most two different passwords for each of 50 names (registryToken.ts) and answers the rest at once,
 * also one it knows: so a line here is short, and one that came in a burst of wrong ones waits rather than being refused.
 * More than fit in the line are "too many".
 */
const PASSWORDS_AT_ONCE = 100
const PASSWORDS_IN_LINE = 1000

/**
 * An unused connection goes after this long: before the executor closes it (KEEP_ALIVE_MS, server.ts), so no call is sent
 * into one that is closing. It would fail: whether it was done is not known then, so it is not sent again. A call under
 * way is not ended by this, however long nothing comes.
 */
const UNUSED_MS = 4_000

/** What a sandbox's own Docker is asked for the tabs of its details */
const TAB_LISTS: ReadonlySet<OpName> = new Set<OpName>(['inner.containers', 'inner.volumes'])
/** A shared question's own end: past the 30 s the executor gives a sandbox's Docker */
const APPS_MS = 35_000

/** Of a log's event as a line of JSON: the longest there is, 8192 characters that are all written as \\u0000, has less */
const LINE_MAX = 64 * 1024

/** Of them for one sandbox: whoever has many tokens takes no more places with a slow one */
const TABS_EACH = 2

class Unreadable extends Error {}

/** A shared answer, for one who may give up before it comes */
function unless<T>(signal: AbortSignal | undefined, answer: Promise<T>): Promise<T> {
  if (!signal) return answer
  return new Promise((resolve, reject) => {
    const gone = () => { reject(signal.reason as Error) }
    signal.addEventListener('abort', gone, { once: true })
    answer.then(resolve, reject).finally(() => { signal.removeEventListener('abort', gone) })
  })
}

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

/** Ends quietly when signal ended it, with an error when it broke off */
async function* jsonLines(res: http.IncomingMessage, signal: AbortSignal): AsyncGenerator<unknown> {
  const decoder = new StringDecoder('utf8')
  let rest = ''
  try {
    for await (const c of res as AsyncIterable<Buffer>) {
      const lines = (rest + decoder.write(c)).split('\n')
      rest = lines.pop()!
      for (const l of lines) yield JSON.parse(l)
      // No reader of ours writes that, and it would be kept whole. Its connection ends with this too
      if (rest.length > LINE_MAX) throw new Unreadable('executor: a line of the logs without an end')
    }
  } catch (err) { if (!signal.aborted) throw err }
}

/** The executor did not take the proof: nothing of the call was done */
const proofRefused = (err: unknown): err is ExecutorError => err instanceof ExecutorError && err.status === 401 && err.rule.startsWith('proof: ')
/** Who is asking could not be told: a matter of the request that asked, not of what it asked for */
const ofItsRequest = (err: unknown): boolean => err instanceof LoginDownError || (err instanceof ExecutorError && err.status === 401)

/** This start of the web, for the executor: it ends the terminals a last one left stuck */
const START = crypto.randomUUID()

export function createSocketExecutor(o: SocketExecutorOptions): Executor {
  // Without a limit: a call waits for its turn before its proof is asked for, never after, with a proof that gets old
  const agent = new http.Agent({ keepAlive: true, maxFreeSockets: AT_ONCE, timeout: UNUSED_MS })
  const users = concurrency(AT_ONCE), system = concurrency(AT_ONCE), downloads = concurrency(AT_ONCE)
  // A sandbox's Docker that does not answer keeps its question for seconds: many of them hold up no wake
  const rounds = concurrency(AT_ONCE)
  // Nor any other user's call, when it is asked for a user's open tabs; those of one caller for one list share a question
  const tabs = concurrency(AT_ONCE), tabsAsk = new Map<string, Promise<unknown>>()
  /** Each sandbox's turns among them; left: who has one or waits for one */
  const turns = new Map<string, { take: ReturnType<typeof concurrency>; left: number }>()
  /** The newest question about each sandbox's apps */
  const apps = new Map<string, { sent: boolean; answer: Promise<unknown> }>()
  const checks = concurrency(PASSWORDS_AT_ONCE)
  let passwords = 0
  const lists = new Map<string, { at: number; answer: Promise<unknown> }>()
  const detail = o.onAuditDetail ?? addAuditDetail
  const proofOf = o.proofFor ?? proofFor

  function headers(who: Record<string, string>, requestId?: string | null, more: Record<string, string> = {}): Record<string, string> {
    const id = requestId ?? o.requestId?.() ?? auditContext()?.requestId ?? null
    return { ...who, 'x-p9m-web': START, ...(id ? { 'x-p9m-request': id } : {}), ...more }
  }

  /**
   * send with what says who the caller is. A proof that is refused (the login service started again since, with another
   * key) is asked for anew, once. Refused again, or the executor has no key yet: the user may well be signed in, so that
   * is a login service that is not there just now, not a user who is not.
   */
  const as = <T>(caller: Caller, send: (who: Record<string, string>) => Promise<T>, signal?: AbortSignal, op?: OpName): Promise<T> =>
    // A follow-up is a user's long work too (a create)
    (op && TAB_LISTS.has(op) ? tabs : caller.role !== 'system' || caller.task === 'follow-up' ? users : op === 'inner.apps' ? rounds : system)(() => inTurn(caller, send), signal)

  async function inTurn<T>(caller: Caller, send: (who: Record<string, string>) => Promise<T>): Promise<T> {
    const told = async (who: Record<string, string>) => {
      try { return await send(who) } catch (err) {
        if (err instanceof ExecutorError && err.rule === NO_LOGIN_YET) throw new LoginDownError({ cause: err })
        throw err
      }
    }
    if (caller.role === 'system') return told({ 'x-p9m-principal': encodeCaller(caller) })
    const proof = await proofOf(caller)
    try { return await told({ 'x-p9m-proof': proof }) } catch (err) { if (!proofRefused(err)) throw err }
    const anew = await proofOf(caller, proof)
    try { return await told({ 'x-p9m-proof': anew }) } catch (err) {
      if (!proofRefused(err)) throw err
      console.error(`[executor] it does not take the login service's proofs (${err.rule}): docker compose logs p9m-executor p9m-login`)
      throw new LoginDownError({ cause: err })
    }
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

  async function json(path: string, who: Record<string, string>, args: unknown, opts?: { requestId?: string; signal?: AbortSignal }): Promise<unknown> {
    const res = await post(path, headers(who, opts?.requestId, { 'content-type': 'application/json' }), JSON.stringify(args ?? {}), opts?.signal)
    if (res.statusCode !== 200) throw await errorOf(res)
    auditOf(res)
    const text = (await readAll(res)).toString('utf8')
    return text ? JSON.parse(text) : null
  }

  /**
   * A sandbox's apps, for the system tasks: one question under way for each sandbox, or whoever has a slow one asked
   * about often would take every place from the round that reads the levels. Who asks while one is under way shares the
   * next, never that one: it may have been read before a level was made stricter.
   */
  function askApps(caller: Caller, args: { name: string }, requestId?: string): Promise<unknown> {
    const last = apps.get(args.name)
    if (last && !last.sent) return last.answer
    const q = { sent: false, answer: null as unknown as Promise<unknown> }
    const ask = async () => {
      await last?.answer.catch(() => {})
      return as(caller, who => {
        q.sent = true
        return json('/v1/inner.apps', who, args, { requestId, signal: AbortSignal.timeout(APPS_MS) })
      }, undefined, 'inner.apps')
    }
    q.answer = ask().finally(() => { if (apps.get(args.name) === q) apps.delete(args.name) })
    q.answer.catch(() => {}) // whoever asked may have given up
    apps.set(args.name, q)
    return q.answer
  }

  /** One list for a sandbox's tabs, with a time limit from when it is sent */
  async function askTab(caller: Caller, op: OpName, args: { name: string }, requestId?: string): Promise<unknown> {
    let turn = turns.get(args.name)
    if (!turn) turns.set(args.name, turn = { take: concurrency(TABS_EACH), left: 0 })
    turn.left++
    try {
      return await turn.take(() => as(caller, who => json(`/v1/${op}`, who, args, { requestId, signal: AbortSignal.timeout(APPS_MS) }), undefined, op))
    } finally { if (!--turn.left) turns.delete(args.name) }
  }

  async function call<K extends OpName>(caller: Caller, op: K, args: unknown, opts?: { requestId?: string; signal?: AbortSignal }): Promise<OpOut<K>> {
    opts?.signal?.throwIfAborted()
    if (op === 'registry.token' && caller.role === 'system' && (args as OpIn<'registry.token'>).password) {
      if (passwords >= PASSWORDS_AT_ONCE + PASSWORDS_IN_LINE) return { refused: 'too many' } as OpOut<K>
      passwords++
      try { return await checks(() => inTurn(caller, who => json(`/v1/${op}`, who, args, opts)), opts?.signal) as OpOut<K> } finally { passwords-- }
    }
    // What a sandbox's own Docker runs is in no list, and it is asked all the time
    const forgets = op !== 'sandboxes.list' && op !== 'inner.apps' && !TAB_LISTS.has(op)
    const ask = () => as(caller, who => {
      // As it is sent: asking for the proof may have taken a while
      if (forgets) lists.clear()
      return json(`/v1/${op}`, who, args, opts)
    }, opts?.signal, op)
    if (forgets) lists.clear()
    if (op === 'inner.apps' && caller.role === 'system') return await unless(opts?.signal, askApps(caller, args as { name: string }, opts?.requestId)) as OpOut<K>
    const key = `${encodeCaller(caller)}\n${JSON.stringify(args ?? {})}`
    if (TAB_LISTS.has(op)) {
      const tab = `${op}\n${key}`, now = tabsAsk.get(tab)
      const anew = () => askTab(caller, op, args as { name: string }, opts?.requestId)
      if (now) try { return await unless(opts?.signal, now) as OpOut<K> } catch (err) {
        // Each with its own request's proof: one that was refused says nothing of the others
        if (!ofItsRequest(err)) throw err
        opts?.signal?.throwIfAborted()
        return await unless(opts?.signal, anew()) as OpOut<K>
      }
      const mine = anew().finally(() => { tabsAsk.delete(tab) })
      mine.catch(() => {}) // whoever asked may have given up
      tabsAsk.set(tab, mine)
      return await unless(opts?.signal, mine) as OpOut<K>
    }
    if (op !== 'sandboxes.list') return await ask() as OpOut<K>
    const hit = lists.get(key)
    if (hit && Date.now() - hit.at < LIST_CACHE_MS) {
      try { return await hit.answer as OpOut<K> } catch (err) { if (!ofItsRequest(err)) throw err }
      return await ask() as OpOut<K>
    }
    const answer = ask()
    lists.set(key, { at: Date.now(), answer })
    answer.catch(() => { if (lists.get(key)?.answer === answer) lists.delete(key) })
    return await answer as OpOut<K>
  }

  function openShell(caller: Caller, op: 'sandbox.shell' | 'inner.shell', args: object): Promise<ShellHandle> {
    return as(caller, who => new Promise((resolve, reject) => {
      const req = http.request({
        socketPath: o.path, method: 'POST', path: `/v1/${op}`, agent: false,
        headers: headers(who, null, { connection: 'Upgrade', upgrade: 'p9m-shell', 'x-p9m-args': JSON.stringify(args) }),
      })
      req.on('upgrade', (res, socket: Duplex, head: Buffer) => {
        const id = res.headers['x-p9m-shell']
        if (typeof id !== 'string') { socket.destroy(); return reject(new Unreadable('executor: a terminal without its id')) }
        if (head.length) socket.unshift(head)
        // By its id alone: it may be open for longer than any proof lasts
        const by = (op: string, more: Record<string, unknown> = {}) => json(`/v1/${op}`, {}, { id, ...more })
        const size = latest(([cols, rows]: [number, number]) => by('sandbox.shellResize', { cols, rows }).catch(() => {}))
        resolve({
          stream: socket,
          resize: (cols, rows) => size([cols, rows]),
          exitCode: async () => ((await by('sandbox.shellExit')) as { code: number | null }).code,
          kill: async () => { await by('sandbox.shellKill').catch(() => {}); socket.destroy() },
        })
      })
      req.on('response', res => { void errorOf(res).then(reject) })
      req.on('error', reject)
      req.end()
    }))
  }

  const shell: Executor['shell'] = (caller, name, size) => openShell(caller, 'sandbox.shell', { name, ...size })
  const innerShell: Executor['innerShell'] = (caller, name, o) => openShell(caller, 'inner.shell', { name, ...o })

  /** Its place is taken until its bytes were read, or its reader went away */
  async function download(caller: Caller, name: string, path: string): Promise<Download> {
    lists.clear()
    const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
      downloads(async () => {
        const r = await inTurn(caller, async who => {
          const r = await post('/v1/files.download', headers(who, null, { 'content-type': 'application/json' }), JSON.stringify({ name, path }))
          if (r.statusCode !== 200) throw await errorOf(r)
          return r
        })
        resolve(r)
        await new Promise<void>(over => { finished(r, () => over()) })
      }).catch(reject)
    })
    const kind = res.headers['x-p9m-file-kind'] === 'dir' ? 'dir' : 'file'
    const size = Number(res.headers['x-p9m-file-size'])
    return { kind, size: Number.isFinite(size) && res.headers['x-p9m-file-size'] !== undefined ? size : null, body: res as AsyncIterable<Uint8Array> }
  }

  async function upload(caller: Caller, name: string, path: string, data: Buffer): Promise<void> {
    lists.clear()
    const q = new URLSearchParams({ name, path })
    await as(caller, async who => {
      const res = await post(`/v1/files.upload?${q}`, headers(who, null, { 'content-type': 'application/octet-stream', 'content-length': String(data.length) }), data)
      if (res.statusCode !== 200) throw await errorOf(res)
      res.resume()
    })
  }

  /** A place among the calls only until it begins: followed logs stay open for hours */
  async function logs(caller: Caller, name: string, what: { container?: string; tail: number; follow: boolean }, signal: AbortSignal): Promise<AsyncIterable<LogEvent>> {
    const res = await as(caller, async who => {
      const r = await post('/v1/inner.logs', headers(who, null, { 'content-type': 'application/json' }), JSON.stringify({ name, ...what }), signal)
      if (r.statusCode !== 200) throw await errorOf(r)
      return r
    }, signal)
    return jsonLines(res, signal) as AsyncIterable<LogEvent>
  }

  return { call: call as Executor['call'], shell, innerShell, download, upload, logs }
}
