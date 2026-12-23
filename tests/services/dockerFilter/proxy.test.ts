import { describe, it, expect, afterEach } from 'vitest'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import { startFilter } from '../../../services/dockerFilter/proxy'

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

async function filter(upstream: string) {
  const lines: string[] = []
  const traefik = sock('traefik'), sablier = sock('sablier')
  const f = await startFilter({
    upstream, log: l => lines.push(l),
    listeners: [{ client: 'traefik', path: traefik }, { client: 'sablier', path: sablier }],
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
    const f = await startFilter({ upstream: docker.path, log: l => lines.push(l), listeners: [{ client: 'sablier', path: missing, optional: true }, { client: 'traefik', path: traefik }] })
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

describe('docker filter: its code', () => {
  it('imports only Node\'s standard library and its own files (it runs beside the Docker socket)', () => {
    const dir = path.join(__dirname, '..', '..', '..', 'services', 'dockerFilter')
    const files = fs.readdirSync(dir)
    expect(files.sort()).toEqual(['check.cjs', 'images.ts', 'listeners.ts', 'main.ts', 'ownFolders.ts', 'p9mHost.ts', 'p9mProxy.ts', 'p9mRules.ts', 'proxy.ts', 'refused.ts', 'rules.ts', 'sandboxLabels.ts', 'sandboxShape.ts'])
    for (const file of files) {
      const imports = [...fs.readFileSync(path.join(dir, file), 'utf8').matchAll(/from '([^']+)'|import\('([^']+)'\)|require\('([^']+)'\)/g)].map(m => m[1] ?? m[2] ?? m[3])
      for (const from of imports) expect(from, `${file} imports ${from}`).toMatch(/^(node:[a-z/_]+|\.\/(rules|proxy|p9mRules|p9mProxy|p9mHost|listeners|images|ownFolders|refused|sandboxLabels|sandboxShape)|\.\.\/egress\/image|\.\.\/helperImage|\.\.\/uiHost|\.\.\/otherPrefix|\.\.\/helperCommands)$/)
    }
    // Which sandboxes there are: by the file system only
    for (const file of ['otherPrefix.ts', 'sandboxPaths.ts']) for (const m of fs.readFileSync(path.join(dir, '..', file), 'utf8').matchAll(/from '([^']+)'/g)) expect(m[1], file).toMatch(/^(node:)?(fs|path)$|^\.\/sandboxPaths$/)
    // The gateway's image name, read by the rules: it imports nothing
    const image = fs.readFileSync(path.join(dir, '..', 'egress', 'image.ts'), 'utf8')
    expect(image).not.toMatch(/\bimport\b|\brequire\(/)
    // The helpers' image name, read by the rules (the one helper given the host's id ranges): it imports nothing either
    expect(fs.readFileSync(path.join(dir, '..', 'helperImage.ts'), 'utf8')).not.toMatch(/\bimport\b|\brequire\(/)
    // Their commands: nor does it
    expect(fs.readFileSync(path.join(dir, '..', 'helperCommands.ts'), 'utf8')).not.toMatch(/\bimport\b|\brequire\(/)
  })
})
