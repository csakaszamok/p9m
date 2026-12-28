import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import { pipeline, Transform, type Duplex, type Readable } from 'node:stream'
import { text } from 'node:stream/consumers'
import { hasDocker } from '../capabilities'
import { InnerError } from '../inner/carry'
import { END, LINE_MAX, readLine, type FirstLine, type InnerKeys, type InnerOp } from '../inner/wire'
import { NO_DOCKER } from '../noDocker'
import { readSandboxFile } from '../sandboxFs'
import { ownerOfSandbox, sandboxParent } from '../sandboxPaths'
import type { TerminalResume } from '../terminalResume'
import { ExecutorError } from './errors'
import type { ShellHandle } from './types'

export type { InnerKeys, InnerOp } from '../inner/wire'

/**
 * The executor's way to the reader (services/inner, the p9m-inner container), which asks the sandboxes' own Docker. Who
 * may ask what is checked here, before; a sandbox's client keys go with each question. What comes back is read up to its
 * first line and then handed on: nothing a sandbox wrote is parsed in the executor.
 */

/** Longer than anything the reader waits for itself; a reader that stands still is ended after 5 s (watchdog.mjs) */
const FIRST_LINE_MS = 60_000
const LIST_MAX = 8 * 1024 * 1024, DROP_MS = 1_000

/** This start of the executor, for the reader: it ends what a last one left stuck */
const START = crypto.randomUUID()

/** About what the reader has already: no key is needed */
const BY_NAME: ReadonlySet<InnerOp> = new Set<InnerOp>(['drop', 'shellResize', 'shellExit', 'shellKill'])

/** An operation's answer that is JSON already: the server writes it out as it comes */
export class RawAnswer { constructor(readonly body: Readable) {} }

const SAID_EVERY_MS = 3_600_000
const said = new Map<string, number>()
/** For whoever runs the server, once an hour for each sandbox: a caller is only told that it cannot be reached */
function sayUnread(name: string, code: string): void {
  if (Date.now() - (said.get(name) ?? -Infinity) < SAID_EVERY_MS) return
  said.set(name, Date.now())
  console.error(`[inner] ${name}: the executor cannot read the keys to its Docker (${code})`)
}

/** Its keys as they are now. Which file is missing is not said */
export function keysOf(name: string): InnerKeys {
  const read = (f: string) => readSandboxFile(`${sandboxParent(name)}/${name}`, `certs/client/${f}`, 64 * 1024)
  try { return { ca: read('ca.pem'), cert: read('cert.pem'), key: read('key.pem') } } catch (err) {
    const code = String((err as NodeJS.ErrnoException).code ?? 'keys')
    sayUnread(name, code)
    throw Object.assign(new InnerError('refused', name), { cause: code })
  }
}

/** What the reader said went wrong, in its own words: it has logged what is a fault of its own */
export class ReaderSaid extends Error {}

function errorOf(name: string, line: Exclude<FirstLine, { ok: true }>): Error {
  if ('why' in line) return Object.assign(new InnerError(line.why, name), line.cause !== undefined ? { cause: line.cause } : {})
  return line.status ? new ExecutorError(line.status, line.error) : new ReaderSaid(line.error)
}

/** The reader makes it itself: only a socket is dialled, and nothing it could have put there in its place */
function isSocket(path: string): boolean {
  if (process.platform === 'win32') return true
  try { return fs.lstatSync(path).isSocket() } catch { return false }
}

/** args has the sandbox's name. The answer's first line was "ok"; the rest are bytes the executor hands on and never parses */
export function askInner(op: InnerOp, args: { name: string; [arg: string]: unknown }, o: { signal?: AbortSignal } = {}): Promise<Duplex> {
  const { name, ...more } = args, { signal } = o
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    const known = BY_NAME.has(op)
    if (!known && !hasDocker(name)) throw new Error(NO_DOCKER)
    const question = JSON.stringify({ op, name, owner: known ? '' : ownerOfSandbox(name) ?? '', keys: known ? null : keysOf(name), args: more, by: START })
    const path = process.env.P9M_INNER_SOCKET
    if (!path || !isSocket(path)) throw new InnerError('no reader', name)

    const s = net.connect({ path })
    let got = Buffer.alloc(0), open = false
    const over = () => { clearTimeout(timer); s.off('data', read); s.off('close', closed) }
    const failed = (err: Error) => {
      if (open) return
      over()
      s.destroy()
      reject(err)
    }
    const closed = () => failed(new InnerError('no reader', name))
    const aborted = () => { failed(signal!.reason as Error); s.destroy() }
    const timer = setTimeout(() => failed(new InnerError('too slow', name)), FIRST_LINE_MS)
    const read = (c: Buffer) => {
      got = Buffer.concat([got, c])
      const at = got.indexOf(10)
      if ((at < 0 ? got.length : at) > LINE_MAX) return failed(new Error(`the reader's answer about ${name} is not of its form`))
      if (at < 0) return
      const line = readLine(got.toString('utf8', 0, at))
      if (!line) return failed(new Error(`the reader's answer about ${name} is not of its form`))
      if (!('ok' in line)) return failed(errorOf(name, line))
      over()
      open = true
      s.pause()
      if (got.length > at + 1) s.unshift(got.subarray(at + 1))
      resolve(s)
    }
    // Stays: whoever has it next may not listen yet
    s.on('error', () => {})
    s.on('data', read)
    s.once('close', closed)
    signal?.addEventListener('abort', aborted, { once: true })
    s.once('close', () => signal?.removeEventListener('abort', aborted))
    s.write(`${question}\n`)
  })
}

/** The answer without its last byte, which says that it is whole (wire.ts). An error when that is missing, or past max */
export function wholeAnswer(name: string, from: Duplex, max = LIST_MAX): RawAnswer {
  let size = 0, ended = false
  const body = new Transform({
    transform(c: Buffer, _encoding, done) {
      if (ended) return done(new Error(`the reader's answer about ${name} is not of its form`))
      ended = c[c.length - 1] === END
      size += c.length
      if (size > max + 1) return done(new InnerError('too long', name))
      done(null, ended ? c.subarray(0, -1) : c)
    },
    flush(done) { done(ended ? null : new InnerError('no reader', name)) },
  })
  pipeline(from, body, () => {})
  return new RawAnswer(body)
}

/** A shell in one of its containers: its bytes are the reader's connection, the rest goes by the id made here */
export async function shellHandle(name: string, o: { container: string; cols: number; rows: number; resume?: TerminalResume }): Promise<ShellHandle> {
  const id = crypto.randomUUID()
  const stream = await askInner('shell', { name, id, ...o })
  const tell = async (op: InnerOp, more: object = {}) => { (await askInner(op, { name, id, ...more })).destroy() }
  return {
    stream,
    resize: (cols, rows) => tell('shellResize', { cols, rows }).catch(() => {}),
    kill: () => tell('shellKill').catch(() => {}),
    // A number the reader made sure of. A reader that is gone knows none
    exitCode: async () => {
      const code: unknown = JSON.parse(await text(wholeAnswer(name, await askInner('shellExit', { name, id }), 64).body))
      return Number.isInteger(code) ? code as number : null
    },
  }
}

/**
 * Its kept connections end, and the questions on them: its keys are new, or it stops. streams: it is gone, and what still
 * reads its logs ends too. Never an error, and not waited for long: a reader that is not there has none of them
 */
export async function dropInner(name: string, o: { streams?: boolean } = {}): Promise<void> {
  try { (await askInner('drop', { name, streams: o.streams === true }, { signal: AbortSignal.timeout(DROP_MS) })).destroy() } catch { /* see above */ }
}
