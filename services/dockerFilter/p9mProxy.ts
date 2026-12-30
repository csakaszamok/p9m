/**
 * Purgatorium's own socket of the Docker filter. Each request is read as one of the calls p9mRules.ts lists; what it
 * names (a container, a volume, a network, an exec) is looked up in Docker by the filter itself, and the request goes
 * on under the id Docker gave, so a name cannot come to mean something else between the check and the call. A body the
 * rules read is sent on as the filter's own writing of what it read; one they do not read stays here, but an exec
 * start's. No call may have a form as its body: Docker reads a form's values before the query's.
 *
 * DOCKER_RULES: enforce (a refused call gets 403), report (it passes, and the log says it would have been refused),
 * off (everything passes).
 *
 * Only Node's standard library: this runs in the docker-filter container, beside the Docker socket.
 */
import http from 'node:http'
import net from 'node:net'
import type { Duplex } from 'node:stream'
import {
  Refused, routeOf, checkCreate, checkPull, checkExec, checkVmExec, runsOnHost, VM_EXEC, VM_EXEC_RULE, checkRegistryExec, checkGatewayExec, sameWords, gatewayCommand, checkUpdate, checkVolumeCreate, checkNetworkCreate, checkNetworkJoin, checkStart,
  containerIsOurs, inOwnStack, volumeIsOurs, networkIsOurs, isEgressNet, takesGatewayCommands, mayExec, mayAttach, mayRename, mayCreateAs, mayConnect, checkTraefikJoin, RESTIC_CACHE, TRAEFIK_NET, REGISTRY_GC,
  folderOf, REPLACING, type Host, type Labels, type Places, type Route,
} from './p9mRules'
import { PROJECT, refuseTwins } from './refused'
import { IMAGE_REF, isImageId, madeOn } from './imageRef'
import { HOLDER, HOLDER_RULE, holderIsOf } from './systemVolumes'
import { isOwnVolume } from './volumeNames'
import { DISK_LIMIT, NoLimit, runs, type DiskLimits, type Limited } from './diskLimits'
import { dockerCall, dockerGet, type DockerAnswer } from './p9mHost'

export type Mode = 'enforce' | 'report' | 'off'
/** limits: the sandboxes' disk limits; none where they cannot hold (Docker Desktop) */
export interface P9mOptions { upstream: string; host: Host; mode: Mode; log: (line: string) => void; limits?: DiskLimits }

export const modeOf = (raw: string | undefined): Mode => (raw === 'off' || raw === 'report' ? raw : 'enforce')

// A body the rules read. Compose's largest (a sandbox with every label) is a few kilobytes
const MAX_BODY = 4 * 1024 * 1024
// What an exec start or an attach carries before the stream: a few flags
const MAX_UPGRADE_BODY = 64 * 1024
// From the client to Docker: what describes the request, never the connection
const REQUEST_HEADERS = ['accept', 'user-agent', 'x-registry-auth', 'x-registry-config']
const HOP_HEADERS = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-connection'])
const VERSION_PREFIX = /^\/v\d+\.\d+(?=\/)/
// A check that took longer than this is logged: where a create's time goes (the lookups it asks of Docker)
const SLOW_MS = 500

const NO_BODY = Buffer.alloc(0)

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const labelsOf = (v: unknown): Labels => (isObj(v) ? Object.fromEntries(Object.entries(v).filter(([, x]) => typeof x === 'string')) as Labels : {})

/**
 * What goes to Docker, or the answer Docker already gave for a target it does not know (its own 404). starts: what a
 * start needs first; volume: the sandbox's volume that is made, for its disk limit; makes: the labels of the container that
 * is made, for the same, but not of one that takes another's place; removes: the sandbox whose volume goes.
 */
type Decision = { url: string; body: Buffer | 'as it came'; name: string; starts?: (res: http.ServerResponse) => Promise<void>; volume?: { sandbox: string; name: string }; makes?: Labels; removes?: string } | { answer: DockerAnswer }

function logPath(url: string): string {
  const q = url.indexOf('?')
  return (q < 0 ? url : url.slice(0, q)).replace(/[^\x21-\x7e]/g, '?').slice(0, 200)
}

function parse(raw: Buffer): unknown {
  let body: unknown
  try { body = JSON.parse(raw.toString('utf8')) } catch { throw new Refused('shape', 'body') }
  refuseTwins(body)
  return body
}

/** A container by name or id: Docker's own answer when it is not there; its full id, labels and image's name when it is. */
export async function container(o: { upstream: string }, idOrName: string): Promise<{ answer: DockerAnswer } | { id: string; labels: Labels; image: unknown; onHost: boolean; volumes: unknown[]; running: boolean }> {
  const answer = await dockerGet(o.upstream, `/containers/${idOrName}/json`)
  if (answer.status === 404) return { answer }
  if (answer.status !== 200 || !isObj(answer.body) || typeof answer.body.Id !== 'string') throw new Error('unexpected answer from docker')
  const config = isObj(answer.body.Config) ? answer.body.Config : {}, labels = labelsOf(config.Labels)
  return { id: answer.body.Id, running: runs(answer.body), labels, image: madeOn(labels, config.Image), onHost: runsOnHost(answer.body.HostConfig),
    volumes: Array.isArray(answer.body.Mounts) ? answer.body.Mounts.map(m => (isObj(m) && m.Type === 'volume' ? m.Name : null)) : [] }
}

/**
 * A sandbox's container that passed the rules under its image's name, as Docker is to make it: by the image's id
 * (imageRef.ts). An image Docker does not have goes on by its name, for Docker's own answer. One asked for by an id, a
 * helper's too, has that id in the label: Docker would else take a label of that name from the image itself.
 */
async function byImageId(o: P9mOptions, kept: Obj): Promise<Obj> {
  const labels = labelsOf(kept.Labels), image = String(kept.Image)
  const made = (id: string): Obj => ({ ...kept, Image: id, Labels: { ...labels, [IMAGE_REF]: image } })
  if (isImageId(image)) return made(image)
  if (labels[PROJECT] === undefined) return kept
  const answer = await dockerGet(o.upstream, `/images/${encodeURIComponent(image)}/json`)
  const id = answer.status === 200 && isObj(answer.body) ? answer.body.Id : null
  return isImageId(id) ? made(id) : kept
}

/** A container as the disk limits know it; null: it is not a sandbox's own */
async function limitedOf({ id, labels }: { id: string; labels: Labels }, host: Places): Promise<Limited | null> {
  if (!mayExec(labels)) return null
  const sandbox = labels[PROJECT], folder = await folderOf(labels, host)
  return sandbox && folder ? { id, sandbox, folder, limit: labels[DISK_LIMIT] } : null
}

/** Before a container starts: a sandbox's own has its files under the sandbox's disk limit. res: the start's answer. Throws NoLimit */
export async function limitFirst(o: { limits?: DiskLimits }, found: { id: string; labels: Labels; running: boolean }, host: Places, res: http.ServerResponse): Promise<void> {
  const limited = o.limits && await limitedOf(found, host)
  if (!limited) return
  await o.limits!.start({ ...limited, running: found.running,
    // Its client may be gone already
    over: res.closed ? Promise.resolve() : new Promise(resolve => res.once('close', resolve)) })
}

/** The same work, begun once Docker has made the container: other containers start before it, and its start finds it done */
async function limitEarly(o: P9mOptions, labels: Labels, { status, body }: DockerAnswer): Promise<void> {
  if (!o.limits || status !== 201 || !isObj(body) || typeof body.Id !== 'string') return
  const limited = await limitedOf({ id: body.Id, labels }, o.host)
  if (limited) await o.limits.made(limited)
}

/** Purgatorium's own container, or (for the calls that allow it) one of its own stack. Returns whether it is the latter. */
async function allowedContainer(o: P9mOptions, labels: Labels, route: Route): Promise<boolean> {
  if (await containerIsOurs(labels, o.host)) return false
  if (route.ownStack && await inOwnStack(labels, o.host)) {
    if (route.ownStack === 'read' || labels['com.docker.compose.service'] === 'registry') return true
  }
  throw new Refused('whose', 'container')
}

/** Reads the request as a call, looks its target up, checks its body. Throws Refused. */
export async function decide(o: P9mOptions, method: string, url: string, rawBody: Buffer | null): Promise<Decision> {
  const { route, query } = routeOf(method, url)
  const version = VERSION_PREFIX.exec(url)?.[0] ?? ''
  const q = query.toString()
  const to = (path: string) => `${version}${path}${q ? `?${q}` : ''}`
  let path = (url.indexOf('?') < 0 ? url : url.slice(0, url.indexOf('?'))).replace(VERSION_PREFIX, '')
  let ownStack = false
  let gateway = false
  let vm = false
  let sandbox = false
  let network: { name: string; labels: Labels } | null = null
  let starts: Extract<Decision, { url: string }>['starts']
  let removes: string | undefined

  if (route.target === 'container') {
    const found = await container(o, route.id!)
    if ('answer' in found) return found
    ownStack = await allowedContainer(o, found.labels, route)
    // It is only made, looked at and removed; and only the own ones: without its holder a sandbox's changes are lost to
    // the next `docker volume prune -a`
    if (found.labels['p9m.helper'] === HOLDER) {
      if (!['/containers/{id}/json', '/containers/{id}'].includes(route.name)) throw new Refused(HOLDER_RULE, 'container')
      if (!holderIsOf(await o.host.ownProject(), found.volumes)) throw new Refused('whose', 'container')
    }
    // A command in the gateway would run with its capabilities: only Purgatorium's own (checkGatewayExec)
    gateway = takesGatewayCommands(found.labels, found.image)
    if (route.body === 'exec' && !ownStack && !gateway && !mayExec(found.labels)) throw new Refused('exec', 'container')
    vm = found.onHost
    sandbox = mayExec(found.labels)
    // Attach is the container call that turns into a stream
    if (route.upgrade && !mayAttach(found.labels)) throw new Refused('attach', 'container')
    if (route.name === '/containers/{id}/kill' && !mayAttach(found.labels)) throw new Refused('kill', 'container')
    if (['/containers/{id}/start', '/containers/{id}/restart'].includes(route.name)) {
      await checkStart(found.volumes, o.host)
      starts = res => limitFirst(o, found, o.host, res)
    }
    if (route.name === '/containers/{id}/rename') {
      // Docker reads the first of two
      const names = query.getAll('name')
      if (names.length !== 1 || !mayRename(found.labels, names[0])) throw new Refused('name', 'name')
    }
    path = `/containers/${found.id}${route.rest}`
  } else if (route.target === 'exec') {
    const answer = await dockerGet(o.upstream, `/exec/${route.id!}/json`)
    if (answer.status === 404) return { answer }
    if (answer.status !== 200 || !isObj(answer.body) || typeof answer.body.ID !== 'string' || typeof answer.body.ContainerID !== 'string') throw new Error('unexpected answer from docker')
    const found = await container(o, answer.body.ContainerID)
    if ('answer' in found) return found
    const process = isObj(answer.body.ProcessConfig) ? answer.body.ProcessConfig : {}
    const words = [process.entrypoint, ...(Array.isArray(process.arguments) ? process.arguments : [])]
    // In the own stack: only the exec the registry rule let be made; in a gateway, only the one its rule let be made;
    // else only one in a sandbox itself
    if (await allowedContainer(o, found.labels, route)) {
      if (!sameWords(words, REGISTRY_GC)) throw new Refused('own stack', 'exec')
    } else if (takesGatewayCommands(found.labels, found.image)) {
      if (!gatewayCommand(words)) throw new Refused('gateway', 'exec')
    } else if (!mayExec(found.labels)) throw new Refused('exec', 'container')
    else if (found.onHost && process.entrypoint !== VM_EXEC) throw new Refused(VM_EXEC_RULE, 'exec')
    path = `/exec/${answer.body.ID}${route.rest}`
  } else if (route.target === 'volume') {
    const filters = !route.removes && isOwnVolume(route.id!, await o.host.ownProject())
    let answer = await dockerGet(o.upstream, `/volumes/${route.id!}`)
    // The filter's own, gone (docker volume prune -a): compose stops at the 404, so the create that would make it anew
    // never comes
    if (answer.status === 404 && filters && method === 'GET') {
      const problem = await o.host.ownVolumeProblem(route.id!)
      if (problem) o.log(`WARNING: ${problem}`)
      else answer = await dockerGet(o.upstream, `/volumes/${route.id!}`)
    }
    if (answer.status === 404) return { answer }
    if (answer.status !== 200 || !isObj(answer.body)) throw new Error('unexpected answer from docker')
    // The filter's own are read (compose looks an external volume up), never removed
    if (!filters && !await volumeIsOurs(route.id!, labelsOf(answer.body.Labels), o.host)) throw new Refused('whose', 'volume')
    // The backups' cache is used, never removed
    if (route.removes && route.id === RESTIC_CACHE) throw new Refused('whose', 'volume')
    if (route.removes) removes = labelsOf(answer.body.Labels)['com.docker.compose.project']
  } else if (route.target === 'network') {
    const found = await o.host.network(route.id!)
    if (!found) return { answer: await dockerGet(o.upstream, `/networks/${route.id!}`) }
    const traefik = found.name === TRAEFIK_NET && !route.removes
    // Read (compose looks an external network up), never removed
    const egress = !route.removes && await isEgressNet(found, o.host)
    if (!traefik && !egress && !await networkIsOurs(found.labels, o.host)) throw new Refused('whose', 'network')
    network = found
    path = `/networks/${found.id}${route.rest}`
  }

  if (route.name === '/images/create') checkPull(query, o.host)
  if (route.body === 'none') return { url: to(path), body: route.rawBody ? 'as it came' : NO_BODY, name: route.name, starts, removes }
  if (!rawBody) throw new Refused('shape', 'body')
  const given = parse(rawBody)
  let kept: Obj
  if (route.body === 'create') {
    kept = await checkCreate(given, o.host)
    if (!mayCreateAs(kept.Labels as Labels, query.getAll('name'))) throw new Refused('name', 'name')
    kept = await byImageId(o, kept)
  }
  else if (route.body === 'exec') kept = ownStack ? await checkRegistryExec(given) : gateway ? await checkGatewayExec(given) : vm ? await checkVmExec(given) : await checkExec(given)
  else if (route.body === 'update') kept = await checkUpdate(given, sandbox)
  else if (route.body === 'volume') kept = await checkVolumeCreate(given, o.host)
  else if (route.body === 'network') kept = await checkNetworkCreate(given, o.host)
  else {
    kept = await checkNetworkJoin(given)
    if (typeof kept.Container !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(kept.Container)) throw new Refused('shape', 'Container')
    const joining = await container(o, kept.Container)
    if ('answer' in joining) return joining
    if (!await containerIsOurs(joining.labels, o.host)) throw new Refused('whose', 'Container')
    if (!network || !mayConnect(joining.labels, joining.image, network)) throw new Refused('network', 'Container')
    if (network.name === TRAEFIK_NET) kept = await checkTraefikJoin(kept, joining.labels, o.host)
    kept.Container = joining.id
  }
  const project = route.body === 'volume' ? labelsOf(kept.Labels)['com.docker.compose.project'] : undefined
  return { url: to(path), body: Buffer.from(JSON.stringify(kept)), name: route.name, volume: project ? { sandbox: project, name: String(kept.Name) } : undefined,
    // Compose renames one that takes another's place, and may not start it: Docker writes the container's folder then,
    // which fails in the moment it gets its number. Its start sees to that one
    makes: route.body === 'create' && !REPLACING.test(query.get('name') ?? '') ? labelsOf(kept.Labels) : undefined }
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) })
  res.end(text)
}

export const refusedBody = (err: Refused) => ({ message: `docker-filter: ${err.message}` })

/** The type as Go reads it: what is before the ";", in lower case */
function refuseForm(req: http.IncomingMessage): void {
  const type = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase()
  if (type === 'application/x-www-form-urlencoded' || type.startsWith('multipart/')) throw new Refused('form', 'Content-Type')
}

function requestHeaders(req: http.IncomingMessage): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = { host: 'docker' }
  for (const name of REQUEST_HEADERS) if (req.headers[name] !== undefined) out[name] = req.headers[name]
  return out
}

/**
 * The request to Docker and Docker's answer back, as they are. `body`: what to send instead of the request's own (JSON
 * the filter wrote, or nothing); null: its own. told: is given Docker's answer too, a short one, once it is all there.
 */
function pass(o: P9mOptions, req: http.IncomingMessage, res: http.ServerResponse, url: string, body: Buffer | null, told?: (answer: DockerAnswer) => void): void {
  const headers = requestHeaders(req)
  if (body?.length) headers['content-type'] = 'application/json'
  else if (!body && req.headers['content-type'] !== undefined) headers['content-type'] = req.headers['content-type']
  if (body) { if (body.length || req.method === 'POST') headers['content-length'] = body.length }
  else if (req.headers['content-length'] !== undefined) headers['content-length'] = req.headers['content-length']
  else if (req.headers['transfer-encoding'] !== undefined) headers['transfer-encoding'] = 'chunked'
  const up = http.request({ socketPath: o.upstream, method: req.method, path: url, headers, agent: false }, answer => {
    const out: http.OutgoingHttpHeaders = {}
    for (const [name, value] of Object.entries(answer.headers)) if (value !== undefined && !HOP_HEADERS.has(name)) out[name] = value
    res.writeHead(answer.statusCode ?? 502, out)
    // A wait or a pull answers long before it ends
    res.flushHeaders()
    answer.pipe(res)
    answer.on('error', () => res.destroy())
    if (!told) return
    const chunks: Buffer[] = []
    answer.on('data', (c: Buffer) => chunks.push(c))
    answer.on('end', () => {
      let said: unknown = null
      try { said = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { /* not JSON: an error page */ }
      told({ status: answer.statusCode ?? 502, body: said })
    })
  })
  up.on('error', (err: NodeJS.ErrnoException) => {
    if (res.headersSent) { res.destroy(); return }
    o.log(`docker unreachable: ${String(err.code ?? 'error').replace(/\W/g, '_')}`)
    sendJson(res, 502, { message: 'docker-filter: docker unreachable' })
  })
  res.on('close', () => up.destroy())
  if (body) { req.resume(); up.end(body) }
  else req.pipe(up)
}

function readBody(req: http.IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > limit) { reject(new Refused('size', 'body')); req.resume(); return }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

/** Not Docker's: the sandboxes' disk limits. GET: what each uses; POST with { limit } (bytes, null: the default): another one for this one */
const DISKS = /^\/p9m\/disks(?:\/([a-z0-9][a-z0-9_-]{0,70}))?$/

async function disks(o: P9mOptions, sandbox: string | undefined, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  try {
    if (req.method !== (sandbox ? 'POST' : 'GET')) { req.resume(); sendJson(res, 405, { message: 'docker-filter: not allowed' }); return }
    if (!sandbox) { sendJson(res, 200, await o.limits?.uses() ?? { hard: false, why: null, sandboxes: {} }); return }
    const given = parse(await readBody(req, MAX_UPGRADE_BODY)), limit = isObj(given) ? given.limit : undefined
    if (limit !== null && typeof limit !== 'number') throw new Refused('shape', 'limit')
    sendJson(res, 200, { limited: await o.limits?.change(sandbox, limit) ?? false })
  } catch (err) {
    const said = (err instanceof Error ? err.message : 'error').replace(/[^\x20-\x7e]/g, '?').slice(0, 500)
    o.log(`error p9m ${req.method} ${logPath(req.url ?? '')}: ${said}`)
    if (!res.headersSent) sendJson(res, err instanceof Refused ? 403 : 500, { message: `docker-filter: ${said}` })
  }
}

export function p9mHandler(o: P9mOptions, first: Set<string> = new Set()) {
  return (req: http.IncomingMessage, res: http.ServerResponse): void => {
    const method = req.method ?? ''
    const url = req.url ?? '', own = DISKS.exec(url)
    if (own) { void disks(o, own[1], req, res); return }
    if (o.mode === 'off') { pass(o, req, res, url, null); return }
    void (async () => {
      let raw: Buffer | null = null
      try {
        refuseForm(req)
        // Known before the target is looked up: whether the rules read this call's body
        const reads = routeOf(method, url).route.body !== 'none'
        if (reads) raw = await readBody(req, MAX_BODY)
        const started = performance.now()
        const decision = await decide(o, method, url, raw)
        const took = Math.round(performance.now() - started)
        if (took >= SLOW_MS) o.log(`slow check p9m ${method} ${logPath(url)}: ${took} ms`)
        if ('answer' in decision) { req.resume(); sendJson(res, decision.answer.status, decision.answer.body ?? { message: 'not found' }); return }
        if (!first.has(decision.name)) { first.add(decision.name); o.log(`first p9m ${method} ${decision.name}`) }
        await decision.starts?.(res)
        // A client that went away meanwhile wants nothing done any more
        if (res.closed) return
        const { volume, makes, removes } = decision
        // Its number is free once the last one is gone: not something its remover waits for
        if (removes && o.limits) res.once('finish', () => { if (res.statusCode < 300) void o.limits!.removed(removes).catch((err: unknown) => o.log(`error ${logPath(url)}: ${err instanceof Error ? err.message : 'error'}`)) })
        if (volume && o.limits && await o.limits.limited(volume.sandbox)) {
          const made = await dockerCall(o.upstream)('POST', decision.url, JSON.parse(String(decision.body)))
          if (made.status < 300) await o.limits.numbered(volume.sandbox, volume.name, made)
          sendJson(res, made.status, made.body)
          return
        }
        pass(o, req, res, decision.url, decision.body === 'as it came' ? null : decision.body, makes && o.limits
          ? answer => { limitEarly(o, makes, answer).catch((err: unknown) => o.log(`error ${logPath(url)}: ${err instanceof Error ? err.message : 'error'}`)) }
          : undefined)
      } catch (err) {
        if (err instanceof NoLimit) {
          o.log(`stopped p9m ${method} ${logPath(url)}: ${err.message}`)
          req.resume()
          sendJson(res, 500, { message: `docker-filter: ${err.message}` })
          return
        }
        if (!(err instanceof Refused)) {
          o.log(`error p9m ${method} ${logPath(url)}: ${err instanceof Error ? err.message.replace(/[^\x20-\x7e]/g, '?').slice(0, 200) : 'error'}`)
          req.resume()
          if (!res.headersSent) sendJson(res, 502, { message: 'docker-filter: could not check the call' })
          return
        }
        if (o.mode === 'report') {
          o.log(`would refuse p9m ${method} ${logPath(url)}: ${err.rule}: ${err.field}`)
          pass(o, req, res, url, raw)
          return
        }
        o.log(`refused p9m ${method} ${logPath(url)}: ${err.rule}: ${err.field}`)
        req.resume()
        sendJson(res, 403, refusedBody(err))
      }
    })()
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// attach and exec start: a request that turns into a raw stream
// ---------------------------------------------------------------------------------------------------------------------

function answerRaw(socket: Duplex, status: number, reason: string, body: unknown): void {
  const text = JSON.stringify(body)
  socket.on('error', () => {})
  socket.end(`HTTP/1.1 ${status} ${reason}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(text)}\r\nConnection: close\r\n\r\n${text}`)
}

/**
 * The request goes to Docker on a connection of its own, with exactly the body its Content-Length names (or, with
 * dropBody, without it). Only when Docker answers that the connection is now a stream (101, or its raw-stream 200) do
 * bytes flow both ways; on any other answer the client gets that answer and the connection ends, so nothing it sends
 * after can reach Docker as a second, unread request.
 */
function tunnel(o: P9mOptions, req: http.IncomingMessage, socket: Duplex, head: Buffer, url: string, dropBody = false): void {
  const length = Number(req.headers['content-length'] ?? 0)
  if (!Number.isInteger(length) || length < 0 || length > MAX_UPGRADE_BODY || req.headers['transfer-encoding'] !== undefined) {
    answerRaw(socket, 403, 'Forbidden', refusedBody(new Refused('size', 'body')))
    return
  }
  const up = net.connect({ path: o.upstream, allowHalfOpen: true })
  const close = () => { up.destroy(); socket.destroy() }
  up.on('error', close)
  socket.on('error', close)

  let body: Buffer = Buffer.alloc(0)
  let after: Buffer = Buffer.alloc(0)
  let sent = false
  const take = (chunk: Buffer) => {
    if (sent) { after = Buffer.concat([after, chunk]); return }
    body = Buffer.concat([body, chunk])
    if (body.length < length) return
    after = body.subarray(length)
    body = body.subarray(0, length)
    sent = true
    const lines = [`${req.method ?? 'POST'} ${url} HTTP/1.1`, 'Host: docker', 'Connection: Upgrade', 'Upgrade: tcp', `Content-Length: ${dropBody ? 0 : length}`]
    if (!dropBody && typeof req.headers['content-type'] === 'string') lines.push(`Content-Type: ${req.headers['content-type'].replace(/[\r\n]/g, '')}`)
    up.write(`${lines.join('\r\n')}\r\n\r\n`)
    if (!dropBody) up.write(body)
  }
  socket.on('data', take)
  take(head)

  let answer: Buffer = Buffer.alloc(0)
  const onAnswer = (chunk: Buffer) => {
    answer = Buffer.concat([answer, chunk])
    const end = answer.indexOf('\r\n\r\n')
    if (end < 0) { if (answer.length > 64 * 1024) close(); return }
    up.off('data', onAnswer)
    const headText = answer.subarray(0, end).toString('latin1')
    const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(headText)?.[1] ?? 0)
    const stream = status === 101 || (status === 200 && /^content-type:\s*application\/vnd\.docker\.(raw|multiplexed)-stream/im.test(headText))
    socket.write(answer)
    if (!stream) {
      // Docker's answer and nothing more: the client's further bytes never reach Docker
      socket.off('data', take)
      up.on('data', (c: Buffer) => socket.write(c))
      const done = setTimeout(close, 2000)
      up.on('end', () => { clearTimeout(done); socket.end(); up.destroy() })
      return
    }
    socket.off('data', take)
    if (after.length) up.write(after)
    socket.pipe(up)
    up.pipe(socket)
  }
  up.on('data', onAnswer)
  up.on('end', () => { if (!socket.destroyed) socket.end() })
}

export function p9mUpgrade(o: P9mOptions, first: Set<string> = new Set()) {
  return (req: http.IncomingMessage, socket: Duplex, head: Buffer): void => {
    const method = req.method ?? ''
    const url = req.url ?? ''
    if (o.mode === 'off') { tunnel(o, req, socket, head, url); return }
    // Read from here on, while the target is looked up
    socket.pause()
    void (async () => {
      try {
        refuseForm(req)
        const { route } = routeOf(method, url)
        if (!route.upgrade || String(req.headers.upgrade).toLowerCase() !== 'tcp') throw new Refused('upgrade', route.name)
        const decision = await decide(o, method, url, null)
        if ('answer' in decision) { answerRaw(socket, decision.answer.status, 'Not Found', decision.answer.body ?? { message: 'not found' }); socket.resume(); return }
        if (!first.has(decision.name)) { first.add(decision.name); o.log(`first p9m ${method} ${decision.name}`) }
        tunnel(o, req, socket, head, decision.url, decision.body !== 'as it came')
        socket.resume()
      } catch (err) {
        socket.resume()
        if (!(err instanceof Refused)) {
          o.log(`error p9m ${method} ${logPath(url)}: ${err instanceof Error ? err.message.replace(/[^\x20-\x7e]/g, '?').slice(0, 200) : 'error'}`)
          answerRaw(socket, 502, 'Bad Gateway', { message: 'docker-filter: could not check the call' })
          return
        }
        if (o.mode === 'report') {
          o.log(`would refuse p9m ${method} ${logPath(url)}: ${err.rule}: ${err.field}`)
          tunnel(o, req, socket, head, url)
          return
        }
        o.log(`refused p9m ${method} ${logPath(url)}: ${err.rule}: ${err.field}`)
        answerRaw(socket, 403, 'Forbidden', refusedBody(err))
      }
    })()
  }
}
