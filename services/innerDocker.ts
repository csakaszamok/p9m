import type { IncomingMessage } from 'node:http'
import { createRequire } from 'node:module'
import type { Duplex } from 'node:stream'
import Dockerode from 'dockerode'
import { sandboxParent } from './sandboxPaths'
import { readSandboxFile } from './sandboxFs'

// Node's own http in place of docker-modem's layer over it, in the copy dockerode uses: that layer does more than Docker
// needs, the host's Docker too
const ofDockerode = createRequire(createRequire(`${process.cwd()}/`).resolve('dockerode'))
Object.assign(ofDockerode('docker-modem/lib/http') as object, { http: ofDockerode('http') as unknown, https: ofDockerode('https') as unknown })

/** The largest answer read (a list of some thousand containers), and how much of an error's text. */
const ANSWER_MAX = 8 * 1024 * 1024
export const ERROR_MAX = 64 * 1024
const DEADLINE_MS = 30_000

/** Reads an answer of at most `max` bytes; a longer one is cut there (`cut`) or refused. Its time is limitAnswers' */
function readAnswer(res: IncomingMessage, max: number, cut: boolean): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    const end = (err?: Error): void => {
      if (err || size > max) res.destroy()
      if (err) reject(err); else resolve(Buffer.concat(chunks).subarray(0, max))
    }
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
interface Context { isStream?: boolean; hijack?: boolean; openStdin?: boolean; statusCodes: Record<string, unknown> }
interface Modem {
  buildRequest(options: { signal?: AbortSignal }, context: Context, data: unknown, cb: Callback): void
  buildPayload(err: Error | null, isStream: boolean, codes: Record<string, unknown>, openStdin: boolean | undefined, req: unknown, res: unknown, json: unknown, cb: Callback): void
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const text = (v: unknown): string => typeof v === 'string' ? v : ''
const texts = (v: unknown): string[] => Array.isArray(v) ? v.filter(x => typeof x === 'string') : []
const objects = (v: unknown): Array<Record<string, unknown>> => Array.isArray(v) ? v.filter(isObject) : []
const isPort = (v: unknown): v is number => Number.isInteger(v) && (v as number) > 0 && (v as number) < 65536
const labels = (v: unknown): Record<string, string> => Object.fromEntries(Object.entries(isObject(v) ? v : {}).filter((e): e is [string, string] => typeof e[1] === 'string'))

/** A list as its readers may take it: only what they read, each field of the type Docker gives it, the rest left out */
function containersOf(list: unknown): object[] {
  if (!Array.isArray(list)) throw new Error("the sandbox's Docker gave no list")
  return objects(list).filter(c => text(c.Id)).map(c => ({
    Id: c.Id, Names: texts(c.Names), Image: text(c.Image), State: text(c.State), Status: text(c.Status), Labels: labels(c.Labels),
    Ports: objects(c.Ports).filter(p => isPort(p.PrivatePort) && (p.PublicPort === undefined || isPort(p.PublicPort)))
      .map(p => ({ ...(typeof p.IP === 'string' ? { IP: p.IP } : {}), PrivatePort: p.PrivatePort, ...(p.PublicPort ? { PublicPort: p.PublicPort } : {}), Type: text(p.Type) })),
    Mounts: objects(c.Mounts).map(m => ({ Type: text(m.Type), Name: text(m.Name), Destination: text(m.Destination) })),
  }))
}
function volumesOf(answer: unknown): object {
  const list = isObject(answer) && 'Volumes' in answer ? answer.Volumes ?? [] : null
  if (!Array.isArray(list)) throw new Error("the sandbox's Docker gave no list")
  return { Volumes: objects(list).filter(v => text(v.Name)).map(v => ({ Name: v.Name, Driver: text(v.Driver), Labels: labels(v.Labels) })) }
}

/** An error's text, for docker-modem to put in its own: only a text may go there */
function errorText(json: unknown, body: Buffer): object {
  const { message, error } = isObject(json) ? json : {}
  return { message: text(message) || text(error) || (text(json) || (isObject(json) ? '' : body.toString())).trim() || 'it gave no reason' }
}

/**
 * docker-modem reads every answer, and every error's text, into memory to its end. A sandbox's Docker belongs to the
 * sandbox: root there can answer without end, in size or in time. So every request is made as a stream, and its answer read here, with a
 * limit; one that is asked for as a stream (a followed log, a terminal) is handed on as it is, only its error is read.
 */
export function limitAnswers(docker: Dockerode, o: { maxBytes?: number; deadlineMs?: number } = {}): Dockerode {
  const modem = docker.modem as unknown as Modem
  const { buildRequest, buildPayload } = modem
  const ms = o.deadlineMs ?? DEADLINE_MS
  modem.buildRequest = function (options, context, data, cb) {
    const asked = { isStream: context.isStream === true, hijack: context.hijack === true, codes: context.statusCodes }
    // One clock from the start: for a question to its answer's end, for a stream until it begins (or its error's end)
    const stop = new AbortController()
    const clock = setTimeout(() => { done(new Error("the sandbox's Docker took too long to answer")); stop.abort() }, ms)
    let over = false
    const done: Callback = (err, out) => {
      if (over) return
      over = true
      clearTimeout(clock)
      // A terminal's connection can break before who asked for it listens
      if (asked.hijack) (out as Duplex | undefined)?.on('error', () => {})
      cb(err, out)
    }
    const signal = options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal
    buildRequest.call(this, { ...options, signal }, { ...context, isStream: true, statusCodes: asked }, data, done)
  }
  modem.buildPayload = function (err, _isStream, asked, openStdin, req, res, _json, cb) {
    if (err) return cb(err)
    const { isStream, hijack, codes } = asked as { isStream: boolean; hijack: boolean; codes: Record<string, unknown> }
    const answer = res as IncomingMessage
    const ok = codes[String(answer.statusCode)] === true
    // Docker opens a terminal by an upgrade, never by an answer
    if (ok && hijack) { answer.destroy(); return cb(new Error("the sandbox's Docker did not open the terminal")) }
    if (ok && isStream) return buildPayload.call(this, null, true, codes, openStdin, req, res, null, cb)
    readAnswer(answer, ok ? o.maxBytes ?? ANSWER_MAX : ERROR_MAX, !ok).then(body => {
      let json: unknown = body
      try { json = JSON.parse(body.toString()) || body } catch { /* as docker-modem: what is no JSON stays a buffer */ }
      buildPayload.call(this, null, false, codes, false, req, res, ok ? json : errorText(json, body), cb)
    }).catch(cb)
  }
  const { listContainers, listVolumes } = docker
  docker.listContainers = (async (o?: Dockerode.ContainerListOptions) => containersOf(await listContainers.call(docker, o))) as typeof listContainers
  docker.listVolumes = (async (o?: Dockerode.VolumeListOptions) => volumesOf(await listVolumes.call(docker, o))) as typeof listVolumes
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
