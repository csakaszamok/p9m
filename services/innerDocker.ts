import { IncomingMessage } from 'node:http'
import Dockerode from 'dockerode'
import { sandboxParent } from './sandboxPaths'
import { readSandboxFile } from './sandboxFs'

/** The largest answer read (a list of some thousand containers), and how much of an error's text. */
const ANSWER_MAX = 8 * 1024 * 1024
export const ERROR_MAX = 64 * 1024
const DEADLINE_MS = 30_000

/** Reads an answer of at most `max` bytes, in at most `ms`; a longer one is cut there (`cut`) or refused. */
function readAnswer(res: IncomingMessage, max: number, ms: number, cut: boolean): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    const end = (err?: Error): void => {
      clearTimeout(timer)
      if (err || size > max) res.destroy()
      if (err) reject(err); else resolve(Buffer.concat(chunks).subarray(0, max))
    }
    const timer = setTimeout(() => end(new Error("the sandbox's Docker took too long to answer")), ms)
    res.on('data', (c: Buffer) => {
      chunks.push(c)
      size += c.length
      if (size > max) end(cut ? undefined : new Error("the answer of the sandbox's Docker is too large"))
    })
    res.on('end', () => end())
    res.on('error', end)
    res.on('close', () => end(new Error("the sandbox's Docker broke off its answer"))) // after 'end': settled already
  })
}

type Callback = (err: Error | null, data?: unknown) => void
interface Context { isStream?: boolean; openStdin?: boolean; statusCodes: Record<string, unknown> }
interface Modem {
  buildRequest(options: object, context: Context, data: unknown, cb: Callback): void
  buildPayload(err: Error | null, isStream: boolean, codes: Record<string, unknown>, openStdin: boolean | undefined, req: unknown, res: unknown, json: unknown, cb: Callback): void
}

/**
 * docker-modem reads every answer, and every error's text, into memory to its end. A sandbox's Docker belongs to the
 * sandbox: root there can answer without end. So every request is made as a stream, and its answer read here, with a
 * limit; one that is asked for as a stream (a followed log, a terminal) is handed on as it is, only its error is read.
 */
export function limitAnswers(docker: Dockerode, o: { maxBytes?: number; deadlineMs?: number } = {}): Dockerode {
  const modem = docker.modem as unknown as Modem
  const { buildRequest, buildPayload } = modem
  const ms = o.deadlineMs ?? DEADLINE_MS
  modem.buildRequest = function (options, context, data, cb) {
    const asked = { isStream: context.isStream === true, codes: context.statusCodes }
    buildRequest.call(this, options, { ...context, isStream: true, statusCodes: asked }, data, cb)
  }
  modem.buildPayload = function (err, _isStream, asked, openStdin, req, res, _json, cb) {
    if (err) return cb(err)
    const { isStream, codes } = asked as { isStream: boolean; codes: Record<string, unknown> }
    const answer = res as IncomingMessage
    const ok = codes[String(answer.statusCode)] === true
    if (ok && isStream) return buildPayload.call(this, null, true, codes, openStdin, req, res, null, cb)
    readAnswer(answer, ok ? o.maxBytes ?? ANSWER_MAX : ERROR_MAX, ms, !ok).then(body => {
      let json: unknown = body
      try { json = JSON.parse(body.toString()) || body } catch { /* as docker-modem: what is no JSON stays a buffer */ }
      buildPayload.call(this, null, false, codes, false, req, res, json, cb)
    }, cb)
  }
  return docker
}

/** The Docker daemon inside a sandbox: TLS on <name>:2376 with the sandbox's client certificate.
 * timeout 0 = none (a followed log stream may stay quiet for hours). */
export function innerDocker(name: string, usersDir = sandboxParent(name), timeout = 5000): Dockerode {
  const read = (f: string) => readSandboxFile(`${usersDir}/${name}`, `certs/client/${f}`, 64 * 1024)
  return limitAnswers(new Dockerode({
    host: name, port: 2376, protocol: 'https',
    ca: read('ca.pem'),
    cert: read('cert.pem'),
    key: read('key.pem'),
    ...(timeout ? { timeout } : {}),
  }))
}
