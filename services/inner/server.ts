import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import type { Duplex } from 'node:stream'
import { InnerError, type Carry } from './carry'
import { dropPool } from './docker'
import { Held } from './ledger'
import type { ShellArgs } from './shell'
import { END, lineOf, type FirstLine, type InnerOp, type Question } from './wire'

/**
 * The reader's two sockets. On one the executor asks, one connection for each question: a line, then the answer's line
 * and its bytes. It has checked who asks and what: nobody else reaches that socket. The other is the web's, which opens
 * two upgrades there, inner.dial and inner.carry, and nothing else: it brings the connections to the sandboxes (carry.ts).
 */

/** A question: three key files at most, and what is asked */
const QUESTION_MAX = 512 * 1024, QUESTION_MS = 10_000

export interface ReaderOptions {
  /** The two sockets' paths */
  ops: string
  web: string
  carry: Carry
  /** Whether this sandbox is not to be asked now (watchdog.mjs) */
  blamed?: (name: string) => boolean
  /** It is gone: another one may have its name next */
  forgive?: (name: string) => void
}

const isPipe = (p: string) => process.platform === 'win32' && p.startsWith('\\\\')
async function listen(server: net.Server, at: string, mode: number): Promise<void> {
  if (!isPipe(at)) fs.rmSync(at, { force: true })
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(at, () => { server.off('error', reject); resolve() }) })
  if (!isPipe(at)) fs.chmodSync(at, mode)
}

/** The first line, and nothing of what may come after it */
function questionOf(s: net.Socket): Promise<Question> {
  return new Promise((resolve, reject) => {
    const got: Buffer[] = []
    let size = 0
    const timer = setTimeout(() => settle(new Error('no question')), QUESTION_MS)
    const settle = (err: Error | null, q?: Question) => {
      clearTimeout(timer)
      s.off('data', more)
      s.off('close', gone)
      if (err) reject(err); else resolve(q!)
    }
    const gone = () => settle(new Error('gone'))
    const more = (c: Buffer) => {
      got.push(c)
      size += c.length
      const at = c.indexOf(10)
      if (at < 0) { if (size > QUESTION_MAX) settle(new Error('too long a question')); return }
      try { settle(null, JSON.parse(Buffer.concat(got).toString('utf8', 0, size - c.length + at)) as Question) } catch { settle(new Error('no question')) }
    }
    s.on('data', more)
    s.once('close', gone)
  })
}

/** Written, and entered until it has gone. False: nobody is there any more. It waits while the other end is behind */
async function write(s: net.Socket, held: Held, b: Buffer): Promise<boolean> {
  if (s.destroyed) return false
  held.count(b.length)
  if (s.write(b, () => held.count(-b.length))) return true
  await new Promise<void>(go => {
    const on = () => { s.off('drain', on); s.off('close', on); go() }
    s.on('drain', on); s.on('close', on)
  })
  return !s.destroyed
}

export async function startReaderServer(o: ReaderOptions): Promise<{ close(): Promise<void> }> {
  const sockets = new Set<Duplex>()
  /** What goes on for a sandbox until its viewer leaves */
  const streams = new Map<string, Set<AbortController>>()
  /** For what is written to it. apart: an answer about the apps (ledger.ts) */
  const holds = (q: Question, s: net.Socket, apart = false): Held => {
    const held = new Held(q, () => { s.destroy() }, apart)
    s.once('close', () => held.close())
    if (s.destroyed) held.close()
    return held
  }
  const keep = (s: Duplex) => { sockets.add(s); s.on('error', () => {}); s.once('close', () => sockets.delete(s)) }

  async function answer(q: Question, s: net.Socket, gone: AbortController, line: (l: FirstLine) => void): Promise<void> {
    const list = async (rows: Promise<unknown>) => {
      const json = Buffer.from(`${JSON.stringify(await rows)}${String.fromCharCode(END)}`)
      line({ ok: true })
      // What is asked for by name alone has no owner here, and is a number
      if (q.keys) holds(q, s, q.op === 'apps').count(json.length)
      s.end(json)
    }
    if (q.op === 'drop') {
      dropPool(q.name)
      if (q.args.streams === true) {
        for (const c of streams.get(q.name) ?? []) c.abort()
        o.forgive?.(q.name)
      }
      line({ ok: true })
      return void s.end()
    }
    // About a shell that is open, or was: nothing here waits for the sandbox's Docker
    if (q.op === 'shellResize' || q.op === 'shellExit' || q.op === 'shellKill') {
      const { exitOfShell, killShell, resizeShell } = await import('./shell'), { id, cols, rows } = q.args as { id: string; cols: number; rows: number }
      if (q.op === 'shellExit') return list(exitOfShell(q.name, id))
      if (q.op === 'shellKill') killShell(q.name, id); else resizeShell(q.name, id, cols, rows)
      line({ ok: true })
      return void s.end()
    }
    if (o.blamed?.(q.name)) throw new InnerError('too slow', q.name)
    /** It goes on until its viewer leaves, or the sandbox is gone */
    const stream = () => {
      const open = streams.get(q.name) ?? new Set()
      streams.set(q.name, open.add(gone))
      s.once('close', () => { open.delete(gone); if (!open.size && streams.get(q.name) === open) streams.delete(q.name) })
    }
    const ops: Partial<Record<InnerOp, () => Promise<void>>> = {
      apps: async () => list((await import('./apps')).appsOf(q)),
      containers: async () => list((await import('./lists')).containersOf(q)),
      volumes: async () => list((await import('./lists')).volumesOf(q)),
      logs: async () => {
        stream()
        const events = await (await import('./logs')).logsOf(q, q.args as never, gone.signal)
        line({ ok: true })
        const held = holds(q, s)
        for await (const e of events) if (!await write(s, held, Buffer.from(`${JSON.stringify(e)}\n`))) return
        s.end(Buffer.of(END))
      },
      shell: async () => {
        stream()
        gone.signal.addEventListener('abort', () => s.destroy(), { once: true })
        await (await import('./shell')).openShell(q, q.args as unknown as ShellArgs, s, () => line({ ok: true }))
      },
    }
    const op = Object.hasOwn(ops, q.op) ? ops[q.op] : undefined
    if (!op) throw new Error(`no such operation: ${String(q.op).slice(0, 40)}`)
    await op()
  }

  let asker: string | undefined
  const ops = net.createServer(s => {
    keep(s)
    const gone = new AbortController()
    s.once('close', () => gone.abort())
    let answered = false
    const line = (l: FirstLine) => { answered = true; s.write(`${JSON.stringify(l)}\n`) }
    void questionOf(s).then(q => {
      // Read on, or its end would not be seen
      s.resume()
      if (q.by !== asker) {
        if (asker !== undefined) void import('./shell').then(m => m.endStuck())
        asker = q.by
      }
      return answer(q, s, gone, line)
    }).catch(err => {
      // After its first line the missing end says it
      if (answered || s.destroyed) return void s.destroy()
      line(lineOf(err))
      s.end()
    })
  })

  // Bytes that come one by one each have a buffer of their own while they wait in a socket: so nothing waits there, but in one buffer (gate.ts)
  const web = http.createServer({ highWaterMark: 1 }, (req, res) => { req.resume(); res.writeHead(404, { 'content-length': '0' }).end() })
  web.on('connection', keep)
  web.on('clientError', (_err, s) => { s.destroy() })
  web.on('upgrade', (req, s, head) => {
    s.on('error', () => {})
    const refuse = (status: number) => { s.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n`, () => s.destroy()) }
    const taken = () => { s.write('HTTP/1.1 101 Switching Protocols\r\nconnection: Upgrade\r\nupgrade: p9m-inner\r\n\r\n') }
    const at = `${req.method} ${req.url}`
    if (String(req.headers.upgrade).toLowerCase() !== 'p9m-inner' || (at !== 'POST /v1/inner.dial' && at !== 'POST /v1/inner.carry')) return refuse(404)
    if (head.length) s.unshift(head)
    if (at === 'POST /v1/inner.dial') { taken(); return o.carry.control(s) }
    // error: why the web could not connect (an error's code)
    let args: { id?: unknown; error?: unknown } | null
    try { args = JSON.parse(String(req.headers['x-p9m-args'])) as typeof args } catch { return refuse(400) }
    const { id, error, ...more } = args ?? {}
    if (Object.keys(more).length || typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id) || (error !== undefined && (typeof error !== 'string' || !/^[A-Z0-9_]{1,40}$/.test(error)))) return refuse(400)
    if (error !== undefined) return refuse(o.carry.carried(id, { error: error as string }) ? 200 : 404)
    if (!o.carry.carried(id, s)) return refuse(404)
    // Whoever waits for it goes on only after this function: the answer comes before their first byte
    taken()
  })

  // The executor is root; the web is in the group this process has
  await listen(ops, o.ops, 0o600)
  await listen(web, o.web, 0o660)

  return {
    async close() {
      const closed = [ops, web].map(s => new Promise<void>(r => { s.close(() => r()) }))
      for (const s of sockets) s.destroy()
      await Promise.all(closed)
    },
  }
}
