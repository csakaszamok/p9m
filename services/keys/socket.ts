import fs from 'node:fs'
import http from 'node:http'
import type { Check } from '../executor/schema'
import { readBody } from '../http'
import type { Api } from './wire'

// A certificate and its key, or a long password, and the sandboxes it is for
const BODY_MAX = 128 * 1024
const CONNECTIONS = 256
const ANSWER_MS = 5_000

/** One side of a socket of wire.ts: its calls and nothing else. log: never given what came or went, a token may be in it */
export async function serveOps<Ops>(o: { path: string; schemas: Record<string, Check<unknown>>; ops: { [K in keyof Ops]: (args: never) => unknown }; log?: (line: string) => void }): Promise<http.Server> {
  const log = o.log ?? (line => console.error(`[keys] ${line}`))
  const answer = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const say = (status: number, body?: unknown) => { if (!res.destroyed) res.writeHead(status, { 'content-type': 'application/json' }).end(body === undefined ? '' : JSON.stringify(body)) }
    const op = req.method === 'POST' ? /^\/v1\/([a-z.]+)$/.exec(req.url ?? '')?.[1] : undefined
    if (!op || !Object.hasOwn(o.schemas, op)) { req.resume(); return say(404) }
    let args: unknown
    try { args = JSON.parse((await readBody(req, BODY_MAX)).toString('utf8')) } catch { return say(400) }
    const checked = o.schemas[op](args, 'args')
    if (!checked.ok) return say(400)
    try { say(200, await (o.ops as Record<string, (a: unknown) => unknown>)[op](checked.value)) } catch (err) {
      log(`${op} failed: ${err instanceof Error ? err.name : 'error'}`)
      say(500)
    }
  }
  const server = http.createServer((req, res) => { void answer(req, res) })
  server.maxConnections = CONNECTIONS
  const pipe = process.platform === 'win32' && o.path.startsWith('\\\\')
  // An earlier run's
  if (!pipe) fs.rmSync(o.path, { force: true })
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(o.path, () => { server.off('error', reject); resolve() }) })
  server.on('error', err => log(`${o.path}: ${err.message}`))
  // Its folder is open to the two of them alone (services/webData.ts)
  if (!pipe) fs.chmodSync(o.path, 0o666)
  return server
}

/** The other side. Rejects when nobody answers in time, or not with 200 */
export function askOps<Ops>(o: { path: string; timeoutMs?: number }): Api<Ops> {
  return {
    call: (op, args) => new Promise((resolve, reject) => {
      const body = JSON.stringify(args)
      const req = http.request({ socketPath: o.path, method: 'POST', path: `/v1/${op}`, agent: false, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } })
      const fail = (err: Error) => { clearTimeout(late); req.destroy(); reject(err) }
      const late = setTimeout(() => fail(new Error('no answer in time')), o.timeoutMs ?? ANSWER_MS)
      req.on('error', fail)
      req.on('response', res => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('error', fail)
        res.on('end', () => {
          clearTimeout(late)
          if (res.statusCode !== 200) return reject(new Error(`${op}: answered ${res.statusCode}`))
          try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch { reject(new Error(`${op}: an answer not of its form`)) }
        })
      })
      req.end(body)
    }),
  }
}
