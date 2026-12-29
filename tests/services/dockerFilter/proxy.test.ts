import { describe, it, expect, afterEach } from 'vitest'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import { startFilter } from '../../../services/dockerFilter/proxy'
import { dockerHost } from '../../../services/dockerFilter/p9mHost'
import { INSIDE_ROOT_RULE } from '../../../services/dockerFilter/p9mRules'
import { hostRootVolume } from '../../../services/dockerFilter/volumeNames'
import type { Mode } from '../../../services/dockerFilter/p9mProxy'

const WIN = process.platform === 'win32'
/** A socket path of this test: a named pipe on Windows (Node has no Unix sockets there), a file elsewhere. */
const sock = (name: string) => {
  const id = `p9m-test-${name}-${crypto.randomBytes(6).toString('hex')}`
  return WIN ? `\\\\.\\pipe\\${id}` : path.join(os.tmpdir(), `${id}.sock`)
}

type Seen = { method: string; url: string; body: string; headers: http.IncomingHttpHeaders }
type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c() })

/** A fake Docker on its own socket: records each request, then answers with the handler. */
async function fakeDocker(handler: Handler, at = sock('docker')) {
  const seen: Seen[] = []
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', body: Buffer.concat(chunks).toString(), headers: req.headers })
      handler(req, res)
    })
  })
  await new Promise<void>(resolve => server.listen(at, resolve))
  const close = () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()) })
  cleanups.push(close)
  return { path: at, seen, close }
}

const json = (body: unknown, status = 200): Handler => (_req, res) => {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), 'api-version': '1.44' })
  res.end(text)
}

/** mode: of the rule whose container Sablier starts and stops; off here, but in that rule's own tests */
async function filter(upstream: string, mode: Mode = 'off', sandboxesMount = path.join(os.tmpdir(), 'p9m-no-sandboxes'), env: Record<string, string> = {}) {
  const lines: string[] = []
  const traefik = sock('traefik'), sablier = sock('sablier')
  const f = await startFilter({
    upstream, log: l => lines.push(l),
    listeners: [{ client: 'traefik', path: traefik }, { client: 'sablier', path: sablier, mode, host: dockerHost({ upstream, env, sandboxesMount, self: () => 'self' }) }],
  })
  cleanups.push(() => f.close())
  return { traefik, sablier, lines }
}

type Answer = { status: number; headers: http.IncomingHttpHeaders; body: string }
function call(socketPath: string, method: string, url: string, opts: { body?: string; headers?: Record<string, string> } = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, method, path: url, headers: opts.headers }, res => {
      const chunks: Buffer[] = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString() }))
    })
    req.on('error', reject)
    req.end(opts.body)
  })
}

const until = async (ok: () => boolean, ms = 2000) => {
  const end = Date.now() + ms
  while (!ok()) { if (Date.now() > end) throw new Error('not within ' + ms + ' ms'); await new Promise(r => setTimeout(r, 10)) }
}

describe('docker filter: calls', () => {
  it('passes an allowed call on as it came, and its answer back', async () => {
    const docker = await fakeDocker(json({ Version: '29.0.0' }))
    const f = await filter(docker.path)
    const a = await call(f.traefik, 'GET', '/v1.44/version?x=1')
    expect(a.status).toBe(200)
    expect(a.headers['content-type']).toBe('application/json')
    expect(a.headers['api-version']).toBe('1.44')
    expect(JSON.parse(a.body)).toEqual({ Version: '29.0.0' })
    expect(docker.seen).toMatchObject([{ method: 'GET', url: '/v1.44/version?x=1' }])
  })

  it('asks Docker for the running containers with a router only, when Traefik wants the list; Sablier gets what it asks for', async () => {
    const docker = await fakeDocker(json([]))
    const f = await filter(docker.path)
    expect((await call(f.traefik, 'GET', '/v1.51/containers/json?all=1')).status).toBe(200)
    expect((await call(f.sablier, 'GET', '/v1.51/containers/json?all=1')).status).toBe(200)
    const [traefik, sablier] = docker.seen.map(s => new URL(s.url, 'http://docker'))
    expect(traefik.pathname).toBe('/v1.51/containers/json')
    expect([...traefik.searchParams.keys()]).toEqual(['filters'])
    expect(JSON.parse(traefik.searchParams.get('filters')!)).toEqual({ label: ['traefik.enable'], status: ['running'] })
    expect(sablier.search).toBe('?all=1')
  })

  it('refuses everything else with 403, without asking Docker, and logs the method and the path only', async () => {
    const docker = await fakeDocker(json({}))
    const f = await filter(docker.path)
    const a = await call(f.traefik, 'POST', '/v1.44/containers/create?name=secret-name', { body: '{"Image":"x"}' })
    expect(a.status).toBe(403)
    expect(JSON.parse(a.body)).toEqual({ message: 'docker-filter: not allowed' })
    expect(docker.seen).toEqual([])
    expect(f.lines).toEqual(['refused traefik POST /v1.44/containers/create'])
  })

  it('a refused path cannot write its own log lines, and is cut at 200 characters', async () => {
    const docker = await fakeDocker(json({}))
    const f = await filter(docker.path)
    await call(f.traefik, 'GET', '/x%0Arefused-fake/' + 'a'.repeat(500))
    expect(f.lines).toHaveLength(1)
    expect(f.lines[0]).not.toMatch(/[\r\n]/)
    expect(f.lines[0].length).toBeLessThanOrEqual('refused traefik GET '.length + 200)
  })

  it('never passes a request body on', async () => {
    const docker = await fakeDocker((_req, res) => { res.writeHead(204); res.end() })
    const f = await filter(docker.path)
    const a = await call(f.sablier, 'POST', '/containers/abc/stop?t=10', { body: '{"HostConfig":{"Privileged":true}}', headers: { 'content-type': 'application/json' } })
    expect(a.status).toBe(204)
    expect(docker.seen).toHaveLength(1)
    expect(docker.seen[0]).toMatchObject({ method: 'POST', url: '/containers/abc/stop?t=10', body: '' })
    expect(docker.seen[0].headers['content-type']).toBeUndefined()
  })

  it('each socket has its own client: start is refused on Traefik\'s, passed on Sablier\'s', async () => {
    const docker = await fakeDocker((_req, res) => { res.writeHead(204); res.end() })
    const f = await filter(docker.path)
    expect((await call(f.traefik, 'POST', '/containers/abc/start')).status).toBe(403)
    expect((await call(f.sablier, 'POST', '/containers/abc/start')).status).toBe(204)
    expect(docker.seen).toHaveLength(1)
    expect(f.lines).toEqual(['refused traefik POST /containers/abc/start', 'first sablier POST /containers/{id}/start'])
  })

  it('logs a rule\'s first use once for each client', async () => {
    const docker = await fakeDocker(json({ Version: 'x' }))
    const f = await filter(docker.path)
    await call(f.traefik, 'GET', '/version')
    await call(f.traefik, 'GET', '/v1.44/version')
    await call(f.sablier, 'GET', '/version')
    expect(f.lines).toEqual(['first traefik GET /version', 'first sablier GET /version'])
  })

  it('refuses a connection upgrade, on an allowed path too', async () => {
    const docker = await fakeDocker(json({}))
    const f = await filter(docker.path)
    const a = await call(f.traefik, 'GET', '/events', { headers: { connection: 'Upgrade', upgrade: 'tcp' } })
    expect(a.status).toBe(403)
    expect(docker.seen).toEqual([])
    expect(f.lines).toEqual(['refused traefik GET /events'])
  })
})

describe('docker filter: answers', () => {
  it('a container\'s details come back without its environment, with the right length', async () => {
    const docker = await fakeDocker(json({ Id: 'abc', Config: { Env: ['ADMIN_TOKEN=s3cret'], Labels: { a: 'b' } }, Args: ['s3cret'] }))
    const f = await filter(docker.path)
    const a = await call(f.traefik, 'GET', '/v1.44/containers/abc/json')
    expect(a.status).toBe(200)
    expect(a.body).not.toContain('s3cret')
    expect(JSON.parse(a.body)).toEqual({ Id: 'abc', Config: { Labels: { a: 'b' } } })
    expect(a.headers['content-length']).toBe(String(Buffer.byteLength(a.body)))
    expect(a.headers['content-type']).toBe('application/json')
  })

  it('the list comes back without commands and mounts', async () => {
    const docker = await fakeDocker(json([{ Id: 'abc', Labels: { a: 'b' }, Command: 'run s3cret', Mounts: [{ Source: '/s3cret' }] }]))
    const f = await filter(docker.path)
    const a = await call(f.sablier, 'GET', '/containers/json?all=1')
    expect(JSON.parse(a.body)).toEqual([{ Id: 'abc', Labels: { a: 'b' } }])
  })

  it('an error answer from Docker passes unchanged', async () => {
    const docker = await fakeDocker(json({ message: 'No such container: abc' }, 404))
    const f = await filter(docker.path)
    const a = await call(f.traefik, 'GET', '/containers/abc/json')
    expect(a.status).toBe(404)
    expect(JSON.parse(a.body)).toEqual({ message: 'No such container: abc' })
  })

  it('a 200 that is not JSON where container data is due does not pass: 502', async () => {
    const docker = await fakeDocker((_req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ADMIN_TOKEN=s3cret') })
    const f = await filter(docker.path)
    const a = await call(f.traefik, 'GET', '/containers/abc/json')
    expect(a.status).toBe(502)
    expect(a.body).not.toContain('s3cret')
  })

  it('Docker gone: 502 and a log line; back again: the next call passes, the filter not restarted', async () => {
    const at = sock('docker')
    const f = await filter(at)
    const a = await call(f.traefik, 'GET', '/version')
    expect(a.status).toBe(502)
    expect(JSON.parse(a.body)).toEqual({ message: 'docker-filter: docker unreachable' })
    expect(f.lines.some(l => /^docker unreachable: \w+$/.test(l))).toBe(true)
    await fakeDocker(json({ Version: 'x' }), at)
    expect((await call(f.traefik, 'GET', '/version')).status).toBe(200)
  })
})

describe('docker filter: the event stream', () => {
  const start = JSON.stringify({ Type: 'container', Action: 'start', id: 'abc', Actor: { ID: 'abc', Attributes: { name: 'x' } } })
  const exec = JSON.stringify({ Type: 'container', Action: 'exec_start: sh -c s3cret', id: 'abc', Actor: { ID: 'abc', Attributes: {} } })
  const die = JSON.stringify({ Type: 'container', Action: 'die', id: 'abc', Actor: { ID: 'abc', Attributes: { name: 'é'.repeat(3) } } })

  /** An event stream the test writes to; the answer's chunks as they arrive. */
  async function stream() {
    let out!: http.ServerResponse
    let closed = false
    const docker = await fakeDocker((req, res) => {
      out = res
      res.writeHead(200, { 'content-type': 'application/json' })
      res.flushHeaders()
      res.on('close', () => { closed = true })
    })
    const f = await filter(docker.path)
    let got = ''
    let status = 0
    const req = http.request({ socketPath: f.traefik, method: 'GET', path: '/v1.44/events?filters=%7B%22type%22%3A%5B%22container%22%5D%7D' }, res => {
      status = res.statusCode ?? 0
      res.on('data', c => { got += c })
      res.on('error', () => {})
    })
    req.on('error', () => {})
    req.end()
    cleanups.push(() => { req.destroy() })
    await until(() => status === 200)
    return { write: (s: string | Buffer) => out.write(s), got: () => got, lines: () => got.split('\n').filter(Boolean).map(l => JSON.parse(l)), req, upstreamClosed: () => closed, docker, f }
  }

  it('streams each event as it comes', async () => {
    const s = await stream()
    s.write(start + '\n')
    await until(() => s.lines().length === 1)
    expect(s.lines()[0]).toMatchObject({ Action: 'start', id: 'abc' })
    s.write(die + '\n')
    await until(() => s.lines().length === 2)
    expect(s.lines()[1]).toMatchObject({ Action: 'die', Actor: { Attributes: { name: 'ééé' } } })
  })

  it('an exec event and a line that is not JSON never arrive', async () => {
    const s = await stream()
    s.write(exec + '\n' + 'not json s3cret\n' + JSON.stringify({ Type: 'network', Action: 'connect' }) + '\n' + start + '\n')
    await until(() => s.lines().length === 1)
    expect(s.got()).not.toContain('s3cret')
    expect(s.lines()).toHaveLength(1)
  })

  it('a line split over chunks (inside a character too) arrives whole; two lines in a chunk arrive as two', async () => {
    const s = await stream()
    const bytes = Buffer.from(die + '\n')
    const cut = bytes.indexOf(Buffer.from('é')) + 1 // inside the first two-byte character
    s.write(bytes.subarray(0, cut))
    await new Promise(r => setTimeout(r, 50))
    expect(s.got()).toBe('')
    s.write(Buffer.concat([bytes.subarray(cut), Buffer.from(exec + '\n' + start + '\n' + start.slice(0, 10))]))
    await until(() => s.lines().length === 2)
    expect(s.lines().map(l => l.Action)).toEqual(['die', 'start'])
    expect(s.got()).not.toContain('s3cret')
  })

  it('the client goes away: the connection to Docker is closed too', async () => {
    const s = await stream()
    s.write(start + '\n')
    await until(() => s.lines().length === 1)
    s.req.destroy()
    await until(() => s.upstreamClosed(), 1000)
  })
})

describe('docker filter: its sockets', () => {
  it('check.cjs (the health check, plain node): 0 when every socket takes a connection, without a call to Docker', async () => {
    const docker = await fakeDocker(json({}))
    const f = await filter(docker.path)
    const check = (...paths: string[]) => new Promise<number>(resolve => {
      execFile(process.execPath, [path.join(__dirname, '..', '..', '..', 'services', 'dockerFilter', 'check.cjs'), ...paths], err => resolve(err ? Number(err.code) : 0))
    })
    expect(await check(f.traefik, f.sablier)).toBe(0)
    expect(await check(f.traefik, sock('nobody'))).toBe(1)
    expect(await check()).toBe(1)
    // The web's socket, which an old docker-compose.yml still asks about: this filter has none, and without its health
    // Traefik, Sablier and the web (which says what to do) would not be started
    const webs = '/run/docker-filter/p9m/docker.sock'
    expect(await check(f.traefik, f.sablier, webs)).toBe(0)
    expect(await check(sock('nobody'), webs)).toBe(1)
    expect(await check(webs)).toBe(1)
    expect(docker.seen).toEqual([])
    expect(f.lines).toEqual([])
  })

  it.skipIf(WIN)('replaces a file left at its socket path, and gives the socket its mode', async () => {
    const docker = await fakeDocker(json({ Version: 'x' }))
    const left = sock('left')
    fs.writeFileSync(left, 'stale')
    const f = await startFilter({ upstream: docker.path, log: () => {}, socketMode: 0o660, listeners: [{ client: 'traefik', path: left }] })
    cleanups.push(() => f.close())
    expect((await call(left, 'GET', '/version')).status).toBe(200)
    expect(fs.statSync(left).mode & 0o777).toBe(0o660)
  })

  // A docker-compose.yml from before Purgatorium's own socket has no volume for it, and the filter's root is read-only:
  // Traefik and Sablier must keep their sockets
  it('a listener marked optional whose folder is not there is left out, and said in the log; the others listen', async () => {
    const docker = await fakeDocker(json({ Version: 'x' }))
    const traefik = sock('traefik')
    const missing = path.join(os.tmpdir(), `p9m-test-missing-${crypto.randomBytes(6).toString('hex')}`, 'docker.sock')
    const lines: string[] = []
    const f = await startFilter({ upstream: docker.path, log: l => lines.push(l), listeners: [{ client: 'sablier', path: missing, optional: true, mode: 'enforce', host: dockerHost({ upstream: docker.path, env: {} }) }, { client: 'traefik', path: traefik }] })
    cleanups.push(() => f.close())
    expect((await call(traefik, 'GET', '/version')).status).toBe(200)
    expect(lines[0]).toBe(`no socket for sablier: ${path.dirname(missing)} is not there (a docker-compose.yml from before this release?)`)
    expect(f.clients).toEqual(['traefik'])
  })

  it('a listener not marked so fails the start when its folder is not there', async () => {
    const docker = await fakeDocker(json({ Version: 'x' }))
    const missing = path.join(os.tmpdir(), `p9m-test-missing-${crypto.randomBytes(6).toString('hex')}`, 'docker.sock')
    await expect(startFilter({ upstream: docker.path, log: () => {}, listeners: [{ client: 'traefik', path: missing }] })).rejects.toThrow()
  })
})

describe("docker filter: whose container Sablier starts, stops and waits for", () => {
  const sandboxOf = (name: string, service = 'socat') => ({ 'com.docker.compose.project': name, 'com.docker.compose.service': service, 'com.docker.compose.project.working_dir': `/opt/sandboxes/admin/${name}` })
  const CONTAINERS: Record<string, { Id: string; labels: Record<string, string> }> = {
    self: { Id: 'self', labels: { 'com.docker.compose.project': 'p9m', 'com.docker.compose.project.working_dir': '/srv/p9m' } },
    'p9m-shop-socat': { Id: 'a'.repeat(64), labels: sandboxOf('p9m-shop') },
    'p9m-traefik-1': { Id: 'b'.repeat(64), labels: { 'com.docker.compose.project': 'p9m', 'com.docker.compose.service': 'traefik', 'com.docker.compose.project.working_dir': '/srv/p9m' } },
    'p9m-hand-socat': { Id: '2'.repeat(64), labels: { ...sandboxOf('p9m-hand'), 'com.docker.compose.project.working_dir': '/srv/p9m/opt/sandboxes/admin/p9m-hand' } },
    // The owner's own, which may have Sablier's labels and even a sandbox's name
    nextcloud: { Id: 'c'.repeat(64), labels: { 'sablier.enable': 'true', 'sablier.group': 'nextcloud' } },
    'p9m-fake': { Id: 'd'.repeat(64), labels: { 'com.docker.compose.project': 'p9m-fake', 'com.docker.compose.project.working_dir': '/home/me/p9m-fake' } },
    'other-shop': { Id: 'e'.repeat(64), labels: sandboxOf('other-shop') },
    'p9m-named': { Id: 'f'.repeat(64), labels: {} },
    helper: { Id: '1'.repeat(64), labels: { 'p9m.helper': 'restic' } },
  }
  /** Where the filter has its mount of the sandboxes folder */
  let mounted = ''
  const docker = () => fakeDocker((req, res) => {
    const [, id, act] = /^(?:\/v[\d.]+)?\/containers\/([^/?]+)\/(\w+)/.exec(req.url ?? '') ?? []
    const found = CONTAINERS[id] ?? Object.values(CONTAINERS).find(c => c.Id === id)
    if (!found) return json({ message: `No such container: ${id}` }, 404)(req, res)
    if (act === 'json') return json({ Id: found.Id, Config: { Labels: found.labels }, Mounts: id === 'self' ? [{ Destination: mounted, Source: '/srv/p9m/opt/sandboxes' }] : [] })(req, res)
    if (act === 'wait') return json({ StatusCode: 0 })(req, res)
    res.writeHead(204); res.end()
  })
  const posts = (d: { seen: Seen[] }) => d.seen.filter(s => s.method === 'POST').map(s => s.url)
  const ACTS = ['start', 'stop?t=10', 'wait?condition=not-running']

  it("a sandbox's: passed on, under the id Docker gave, with its query", async () => {
    const d = await docker(), f = await filter(d.path, 'enforce')
    for (const act of ACTS) expect((await call(f.sablier, 'POST', `/v1.51/containers/p9m-shop-socat/${act}`)).status, act).toBeLessThan(300)
    expect(posts(d)).toEqual(ACTS.map(act => `/v1.51/containers/${'a'.repeat(64)}/${act}`))
  })

  it("one brought up by hand on the host, whose label has the host's folder: passed on too, and its lock holds", async () => {
    const mount = mounted = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-filter-hand-'))
    cleanups.push(() => fs.rmSync(mount, { recursive: true, force: true }))
    const d = await docker(), f = await filter(d.path, 'enforce', mount)
    for (const act of ACTS) expect((await call(f.sablier, 'POST', `/containers/p9m-hand-socat/${act}`)).status, act).toBeLessThan(300)
    fs.mkdirSync(path.join(mount, 'admin', 'p9m-hand'), { recursive: true })
    fs.writeFileSync(path.join(mount, 'admin', 'p9m-hand', 'lock.json'), JSON.stringify({ by: 'a', role: 'user', at: 'x', asleep: true }))
    expect((await call(f.sablier, 'POST', '/containers/p9m-hand-socat/start')).status).toBe(403)
  })

  it('any other is refused: of the stack, of the owner, one only named like a sandbox, a helper', async () => {
    const d = await docker(), f = await filter(d.path, 'enforce')
    const others = Object.entries(CONTAINERS).filter(([name]) => !['p9m-shop-socat', 'p9m-hand-socat'].includes(name))
    for (const [name, { Id }] of others) for (const id of [name, Id]) for (const act of ACTS) {
      const a = await call(f.sablier, 'POST', `/containers/${id}/${act}`)
      expect(a.status, `${id} ${act}`).toBe(403)
      expect(JSON.parse(a.body).message).toMatch(/^docker-filter: refused: /)
    }
    expect(posts(d)).toEqual([])
    expect(f.lines).toContain('refused sablier POST /containers/nextcloud/stop: whose: container')
  })

  it("Docker's own answer when there is no such container; 502 when it cannot be checked, and nothing passed", async () => {
    const d = await docker(), f = await filter(d.path, 'enforce')
    expect(await call(f.sablier, 'POST', '/containers/gone/stop')).toMatchObject({ status: 404, body: '{"message":"No such container: gone"}' })
    const broken = await fakeDocker(json({ message: 'no' }, 500)), g = await filter(broken.path, 'enforce')
    expect((await call(g.sablier, 'POST', '/containers/p9m-shop-socat/stop')).status).toBe(502)
    expect(posts(broken)).toEqual([])
  })

  it('DOCKER_RULES=report: passed, and logged; off: passed without a question. What Sablier never may stays refused', async () => {
    const d = await docker(), f = await filter(d.path, 'report')
    expect((await call(f.sablier, 'POST', '/containers/nextcloud/start')).status).toBe(204)
    expect(f.lines).toContain('would refuse sablier POST /containers/nextcloud/start: whose: container')
    const e = await docker(), g = await filter(e.path, 'off')
    expect((await call(g.sablier, 'POST', '/containers/nextcloud/start')).status).toBe(204)
    expect(e.seen).toHaveLength(1)
    for (const s of [f.sablier, g.sablier]) expect((await call(s, 'POST', '/containers/create')).status).toBe(403)
  })

  it("one that has the volume of a folder of HOST_MOUNT_ROOTS inside another one there is not started, only stopped", async () => {
    let silent = false
    const has = (root: string) => [{ Type: 'volume', Name: hostRootVolume('p9m', root) }]
    const made: Record<string, unknown[]> = { 'p9m-in': has('/data/media'), 'p9m-wide': has('/data'), 'p9m-none': [] }
    const docker = () => fakeDocker((req, res) => {
      const [, id, act] = /^\/containers\/([^/?]+)\/(\w+)/.exec(req.url ?? '') ?? []
      if (req.url === '/info') return json({ DockerRootDir: silent ? null : '/var/lib/docker' })(req, res)
      if (req.url?.startsWith('/containers/json')) return json([])(req, res)
      const volume = /^\/volumes\/([^/?]+)$/.exec(req.url ?? '')?.[1], device = volume && ['/data/media', '/data', '/srv/media'].find(r => hostRootVolume('p9m', r) === volume)
      if (volume) return silent ? json([])(req, res) : json({ Name: volume, Driver: 'local', Labels: null, Mountpoint: '/v', Options: { type: 'none', o: 'rbind,rslave', device } })(req, res)
      if (act === 'json') return json({ Id: id, Config: { Labels: id === 'self' ? CONTAINERS.self.labels : sandboxOf(id, 'sandbox') }, Mounts: made[id] ?? [{ Destination: '/opt/sandboxes', Source: '/srv/p9m/opt/sandboxes' }] })(req, res)
      res.writeHead(204); res.end()
    })
    const at = async (HOST_MOUNT_ROOTS: string, mode: Mode = 'enforce') => {
      const f = await filter((await docker()).path, mode, undefined, { HOST_MOUNT_ROOTS, HOST_SANDBOXES_DIR: '/srv/p9m/opt/sandboxes' })
      return { f, status: async (name: string, act = 'start') => (await call(f.sablier, 'POST', `/containers/${name}/${act}`)).status }
    }
    const both = await at('/data/media,/data')
    expect([await both.status('p9m-in'), await both.status('p9m-in', 'stop'), await both.status('p9m-wide'), await both.status('p9m-none')]).toEqual([403, 204, 204, 204])
    expect(both.f.lines).toContain(`refused sablier POST /containers/p9m-in/start: ${INSIDE_ROOT_RULE}: container`)
    // Taken out of the list, with the wider one there
    for (const roots of ['/data', '/data,/other']) { const one = await at(roots); expect([await one.status('p9m-in'), await one.status('p9m-in', 'stop'), await one.status('p9m-wide')], roots).toEqual([403, 204, 204]) }
    // By itself in the list, or beside a wider one that is not taken
    for (const roots of ['/data/media', '/data/media,/other', '']) expect(await (await at(roots)).status('p9m-in'), roots).toBe(204)
    made['p9m-in'] = has('/srv/media'); expect(await (await at('/srv/media,/srv')).status('p9m-in')).toBe(204)
    made['p9m-in'] = has('/data/media'); expect(await (await at('/data/media,/data', 'report')).status('p9m-in')).toBe(204)
    // It cannot be told: as any look at Docker that fails, and only for one that has such a volume
    silent = true; const deaf = await at('/data/media,/data')
    expect([await deaf.status('p9m-in'), await deaf.status('p9m-none')]).toEqual([502, 204])
  })

  it('a locked sandbox that sleeps is not started; one that still runs may be, and either is stopped', async () => {
    const mount = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-filter-lock-'))
    cleanups.push(() => fs.rmSync(mount, { recursive: true, force: true }))
    const dir = path.join(mount, 'admin', 'p9m-shop')
    fs.mkdirSync(dir, { recursive: true })
    const lock = (more: object) => fs.writeFileSync(path.join(dir, 'lock.json'), JSON.stringify({ by: 'a@example.com', role: 'user', at: '2026-12-23T00:00:00.000Z', ...more }))
    const d = await docker(), f = await filter(d.path, 'enforce', mount)
    const status = async (act: string) => (await call(f.sablier, 'POST', `/containers/p9m-shop-socat/${act}`)).status
    lock({})
    expect(await status('start')).toBe(204)
    lock({ asleep: true })
    expect(await status('start')).toBe(403)
    expect(f.lines).toContain('refused sablier POST /containers/p9m-shop-socat/start: locked: container')
    expect(await status('stop')).toBe(204)
    // Damaged: still a lock
    fs.writeFileSync(path.join(dir, 'lock.json'), '{')
    expect(await status('start')).toBe(403)
    fs.rmSync(path.join(dir, 'lock.json'))
    expect(await status('start')).toBe(204)
  })
})

describe('docker filter: its code', () => {
  it('imports only Node\'s standard library and its own files (it runs beside the Docker socket)', () => {
    const dir = path.join(__dirname, '..', '..', '..', 'services', 'dockerFilter')
    const files = fs.readdirSync(dir)
    expect(files.sort()).toEqual(['check.cjs', 'diskLimits.ts', 'imageRef.ts', 'images.ts', 'listeners.ts', 'main.ts', 'ownFolders.ts', 'ownVolumes.ts', 'p9mHost.ts', 'p9mProxy.ts', 'p9mRules.ts', 'proxy.ts', 'refused.ts', 'rules.ts', 'sandboxLabels.ts', 'sandboxShape.ts', 'subpaths.ts', 'systemVolumes.ts', 'volumeNames.ts'])
    for (const file of files) {
      const imports = [...fs.readFileSync(path.join(dir, file), 'utf8').matchAll(/from '([^']+)'|import\('([^']+)'\)|require\('([^']+)'\)/g)].map(m => m[1] ?? m[2] ?? m[3])
      for (const from of imports) expect(from, `${file} imports ${from}`).toMatch(/^(node:[a-z/_]+|\.\/(rules|proxy|p9mRules|p9mProxy|p9mHost|listeners|imageRef|images|ownFolders|ownVolumes|volumeNames|systemVolumes|refused|sandboxLabels|sandboxShape|subpaths|diskLimits)|\.\.\/diskQuota\/quota|\.\.\/memorySize|\.\.\/egress\/image|\.\.\/helperImage|\.\.\/uiHost|\.\.\/otherPrefix|\.\.\/helperCommands|\.\.\/besideUsers|\.\.\/lock)$/)
    }
    // Which sandboxes there are: by the file system only
    for (const file of ['otherPrefix.ts', 'sandboxPaths.ts', 'sandboxIdentity.ts']) for (const m of fs.readFileSync(path.join(dir, '..', file), 'utf8').matchAll(/from '([^']+)'/g)) expect(m[1], file).toMatch(/^(node:)?(fs|path)$|^\.\/(sandboxPaths|sandboxIdentity)$/)
    // Whether a sandbox is locked: the same
    for (const file of ['lock.ts', 'sandboxFs.ts', 'atomicWrite.ts', 'webUser.ts']) for (const m of fs.readFileSync(path.join(dir, '..', file), 'utf8').matchAll(/from '([^']+)'/g)) expect(m[1], file).toMatch(/^(node:)?(fs|path)$|^\.\/(sandboxPaths|sandboxFs|atomicWrite|webUser)$/)
    // What p9m-quota's list looks like, and a disk limit's size
    for (const m of fs.readFileSync(path.join(dir, '..', 'diskQuota', 'quota.ts'), 'utf8').matchAll(/from '([^']+)'/g)) expect(m[1]).toMatch(/^(node:)?fs$|^\.\.\/atomicWrite$/)
    expect(fs.readFileSync(path.join(dir, '..', 'memorySize.ts'), 'utf8')).not.toMatch(/\bimport\b|\brequire\(/)
    // The gateway's image name, read by the rules: it imports nothing
    const image = fs.readFileSync(path.join(dir, '..', 'egress', 'image.ts'), 'utf8')
    expect(image).not.toMatch(/\bimport\b|\brequire\(/)
    // The helpers' image name, read by the rules (the one helper given the host's id ranges): it imports nothing either
    expect(fs.readFileSync(path.join(dir, '..', 'helperImage.ts'), 'utf8')).not.toMatch(/\bimport\b|\brequire\(/)
    // Their commands, and whom frps and socat run as: nor do these
    for (const file of ['helperCommands.ts', 'besideUsers.ts']) expect(fs.readFileSync(path.join(dir, '..', file), 'utf8'), file).not.toMatch(/\bimport\b|\brequire\(/)
  })
})
