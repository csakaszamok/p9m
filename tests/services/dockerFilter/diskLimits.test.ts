import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { diskLimits, tarOfEmpty } from '../../../services/dockerFilter/diskLimits'
import { dockerHost } from '../../../services/dockerFilter/p9mHost'
import { startFilter } from '../../../services/dockerFilter/proxy'

const sock = (name: string) => {
  const id = `p9m-test-${name}-${crypto.randomBytes(6).toString('hex')}`
  return process.platform === 'win32' ? `\\\\.\\pipe\\${id}` : path.join(os.tmpdir(), `${id}.sock`)
}
const ID = (c: string) => c.repeat(64)
const GB = 1024 ** 3
const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c() })

type Answer = { status: number; body: unknown }
/** null: it goes away without an answer */
async function serve(at: string, answer: (method: string, url: string, body: string) => Answer | null | Promise<Answer | null>) {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', c => chunks.push(c))
    req.on('end', async () => {
      const said = await answer(req.method ?? '', req.url ?? '', Buffer.concat(chunks).toString('latin1'))
      if (!said) { res.destroy(); return }
      const { status, body } = said
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(status === 204 ? undefined : JSON.stringify(body))
    })
  })
  await new Promise<void>(resolve => server.listen(at, resolve))
  cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()) }))
}

const labels = (service: string, more: object = {}) => ({ 'com.docker.compose.project': 'p9m-abc', 'com.docker.compose.service': service, 'com.docker.compose.project.working_dir': '/opt/sandboxes/someone/p9m-abc', ...more })
const mounts = ['p9m-abc_docker_data', 'p9m-abc_sandbox_root', 'p9m_p9m_files'].map(Name => ({ Type: 'volume', Name }))

/** Everything that Docker and p9m-quota were asked, in order; their look-ups left out */
let seen: string[]
let bodies: Record<string, unknown>[]
let volumes: Record<string, Record<string, string>>
let file: string
let quotaAnswer: ((what: string) => Answer | null | Promise<Answer | null>) | null
let sandboxLabels: object
let running: boolean
let startMs: number
/** Whether Docker makes a container that is asked for */
let makes: boolean
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

beforeEach(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-limits-'))
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }))
  file = path.join(dir, 'numbers.json')
  seen = []; bodies = []; volumes = {}; quotaAnswer = null; sandboxLabels = {}; running = false; startMs = 0; makes = true
})
const listed = (sandboxes: object = {}, hard = true) => fs.writeFileSync(file, JSON.stringify({ hard, why: null, sandboxes }))
const has = (...containers: string[]) => listed({ 'p9m-abc': { id: 1000000, limit: null, containers } })

/** The filter between Purgatorium, Sablier, a Docker with one sandbox, and p9m-quota. quota: false: it does not run */
async function filter({ quota = true, waitMs = 300 } = {}) {
  const docker = sock('docker'), socket = sock('quota'), executor = sock('executor'), sablier = sock('sablier'), lines: string[] = []
  await serve(docker, async (method, url, body) => {
    const [, id, act] = /^\/containers\/([^/?]+)\/(\w+)/.exec(url) ?? []
    if (act === 'json') {
      const service = id === ID('a') || id === 'p9m-abc' ? 'sandbox' : id === ID('b') || id === 'p9m-abc-frps' ? 'frps' : null
      if (id === 'self') return { status: 200, body: { Id: 'self', Config: { Labels: { 'com.docker.compose.project': 'p9m' } }, Mounts: [] } }
      if (!service) return { status: 404, body: { message: 'No such container' } }
      return { status: 200, body: { Id: ID(service === 'sandbox' ? 'a' : 'b'), Config: { Labels: labels(service, service === 'sandbox' ? sandboxLabels : {}) }, State: { Running: running }, HostConfig: { Runtime: 'gvisor' }, Mounts: service === 'sandbox' ? mounts : [] } }
    }
    if (method === 'GET' && url.startsWith('/volumes?')) return { status: 200, body: { Volumes: Object.keys(volumes).length ? Object.keys(volumes).map(Name => ({ Name })) : null } }
    const known = /^\/(?:v1\.54\/)?volumes\/([^/?]+)$/.exec(url)?.[1] ?? ''
    if (method === 'GET' && volumes[known]) return { status: 200, body: { Name: known, Labels: volumes[known] } }
    if (method === 'GET') return { status: 404, body: { message: 'not there' } }
    if (method === 'DELETE') delete volumes[known]
    seen.push(`docker ${method} ${url.replace(/[0-9a-f]{64}/, 'ID')}`)
    if (url.endsWith('/volumes/create')) {
      const { Name, Labels } = JSON.parse(body) as { Name: string; Labels: Record<string, string> }
      return { status: 201, body: { Name, Labels: volumes[Name] ??= Labels } }
    }
    if (url.includes('/containers/create')) return makes ? { status: 201, body: { Id: ID((JSON.parse(body) as { Labels: Record<string, string> }).Labels['com.docker.compose.service'] === 'sandbox' ? 'a' : 'b'), Warnings: [] } } : { status: 409, body: { message: 'Conflict' } }
    if (act === 'start' && startMs) { await wait(startMs); running = true }
    return { status: act === 'archive' ? 200 : 204, body: {} }
  })
  if (quota) await serve(socket, (_method, url, body) => {
    const what = url.slice(1), a = JSON.parse(body) as { sandbox: string; fresh?: boolean }
    seen.push(`quota ${what}`); bodies.push(a)
    if (quotaAnswer) return quotaAnswer(what)
    if (what === 'sandbox' && a.fresh) has()
    return { status: 200, body: { limited: what !== 'sandbox' || a.fresh === true } }
  })
  const host = { ...dockerHost({ upstream: docker, env: {}, self: () => 'self' }), ownProject: async () => 'p9m', isSandboxProject: async (p: string) => p === 'p9m-abc', projectImages: async () => [], runtimeImages: ['ghcr.io/csakaszamok/foxglove:0.17.0-gvisor', 'ghcr.io/fatedier/frps:v0.62.1'], sandboxesDir: '/opt/sandboxes', hostSandboxesDir: async () => '/srv/p9m/opt/sandboxes' }
  const log = (l: string) => lines.push(l)
  const limits = diskLimits({ upstream: docker, socket, file, log, waitMs })
  const f = await startFilter({ upstream: docker, log, limits, listeners: [{ client: 'executor', path: executor, host, mode: 'enforce' }, { client: 'sablier', path: sablier, host, mode: 'enforce' }] })
  cleanups.push(() => f.close())
  const call = (at: string) => (method: string, url: string, body?: object) => new Promise<{ status: number; body: string }>((resolve, reject) => {
    const text = body ? JSON.stringify(body) : undefined
    const req = http.request({ socketPath: at, method, path: url, headers: text ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) } : {}, agent: false }, res => {
      let t = ''; res.on('data', d => { t += d }); res.on('end', () => resolve({ status: res.statusCode ?? 0, body: t }))
    })
    req.on('error', reject); req.end(text)
  })
  return { p9m: call(executor), sablier: call(sablier), executor, lines }
}
const volume = (key: string) => ({ Name: `p9m-abc_${key}`, Labels: { 'com.docker.compose.project': 'p9m-abc', 'com.docker.compose.volume': key } })

describe("a new sandbox's volumes", () => {
  it('the number and the limit before the first, each volume under it before Docker\'s answer goes back', async () => {
    const f = await filter()
    const made = await f.p9m('POST', '/v1.54/volumes/create', volume('docker_data'))
    expect([made.status, JSON.parse(made.body)]).toEqual([201, volume('docker_data')])
    expect((await f.p9m('POST', '/v1.54/volumes/create', volume('sandbox_opt'))).status).toBe(201)
    expect(seen).toEqual(['quota sandbox', 'docker POST /v1.54/volumes/create', 'quota volume', 'docker POST /v1.54/volumes/create', 'quota volume'])
    expect(bodies).toEqual([{ sandbox: 'p9m-abc', fresh: true }, { sandbox: 'p9m-abc', volume: 'p9m-abc_docker_data' }, { sandbox: 'p9m-abc', volume: 'p9m-abc_sandbox_opt' }])
  })
  it('one that has volumes from before gets no limit from a new one', async () => {
    listed()
    volumes['p9m-abc_docker_data'] = volume('docker_data').Labels
    const f = await filter()
    expect((await f.p9m('POST', '/volumes/create', volume('sandbox_opt'))).status).toBe(201)
    expect([seen, bodies]).toEqual([['quota sandbox', 'docker POST /volumes/create'], [{ sandbox: 'p9m-abc', fresh: false }]])
  })
  it('a volume of that name that is another project\'s gets no number', async () => {
    volumes['p9m-abc_docker_data'] = { 'com.docker.compose.project': 'other' }
    has()
    const f = await filter()
    expect((await f.p9m('POST', '/volumes/create', volume('docker_data'))).status).toBe(201)
    expect(seen).toEqual(['docker POST /volumes/create'])
  })
  it('without the limit there is no volume, and who asked is told why', async () => {
    quotaAnswer = () => ({ status: 500, body: { error: 'a limit: Input/output error' } })
    const f = await filter(), a = await f.p9m('POST', '/volumes/create', volume('docker_data'))
    expect([a.status, JSON.parse(a.body)]).toEqual([500, { message: "docker-filter: the sandbox's disk limit could not be set: a limit: Input/output error" }])
    expect(seen).toEqual(['quota sandbox'])
    expect(f.lines.at(-1)).toBe("stopped p9m POST /volumes/create: the sandbox's disk limit could not be set: a limit: Input/output error")
  })
})

describe('while p9m-quota does not run', () => {
  it('where limits hold, or it never said, a new sandbox is not made', async () => {
    const f = await filter({ quota: false })
    for (const known of [false, true]) {
      if (known) listed()
      const a = await f.p9m('POST', '/volumes/create', volume('docker_data'))
      expect([a.status, a.body.includes('p9m-quota is not running')], String(known)).toEqual([500, true])
    }
    expect(seen).toEqual([])
  })
  it('where the disk had no limits it goes on, with a line in the log', async () => {
    listed({}, false)
    const f = await filter({ quota: false, waitMs: 60_000 })
    expect((await f.p9m('POST', '/volumes/create', volume('docker_data'))).status).toBe(201)
    expect(f.lines).toContain('p9m-quota is not running: sandbox p9m-abc goes on, its disk had no limits')
  })
  it('one that comes up a moment later is waited for', async () => {
    const f = await filter({ quota: false, waitMs: 1000 }), asked = f.p9m('POST', '/volumes/create', volume('docker_data'))
    setTimeout(() => listed({}, false), 300)
    expect((await asked).status).toBe(201)
  })
  it('a sandbox whose container has its number starts', async () => {
    has(ID('a'))
    const f = await filter({ quota: false })
    expect((await f.p9m('POST', '/containers/p9m-abc/start')).status).toBe(204)
    expect(seen).toEqual(['docker POST /containers/ID/start'])
  })
  it('one whose container has none does not', async () => {
    has()
    const f = await filter({ quota: false })
    expect((await f.p9m('POST', '/containers/p9m-abc/start')).status).toBe(500)
    expect((await f.sablier('POST', '/containers/p9m-abc/start')).status).toBe(500)
    expect(seen.filter(s => s.includes('start'))).toEqual([])
  })
})

describe("a sandbox's container", () => {
  it.each(['p9m', 'sablier'] as const)('is numbered before its first start, by whoever starts it: %s', async who => {
    has(ID('c'))
    sandboxLabels = { 'p9m.disk_limit': '51200m' }
    for (const key of ['docker_data', 'sandbox_root']) volumes[`p9m-abc_${key}`] = volume(key).Labels
    const f = await filter()
    expect((await f[who]('POST', '/containers/p9m-abc/start')).status).toBe(204)
    expect(seen).toEqual(['docker PUT /containers/ID/archive?path=%2F', 'quota container', 'docker POST /containers/ID/start'])
    expect(bodies).toEqual([{ sandbox: 'p9m-abc', container: ID('a'), folder: 'someone/p9m-abc', mark: expect.stringMatching(/^\.p9m-quota-[0-9a-f]{32}$/), limit: 50 * GB, volumes: ['p9m-abc_docker_data', 'p9m-abc_sandbox_root'], stopped: true }])
  })
  it('one that was numbered already gets room if it is full, and starts whatever the answer', async () => {
    has(ID('a'))
    const f = await filter()
    expect((await f.p9m('POST', '/containers/p9m-abc/start')).status).toBe(204)
    expect([seen, bodies]).toEqual([['quota start', 'docker POST /containers/ID/start'], [{ sandbox: 'p9m-abc' }]])
    quotaAnswer = () => ({ status: 500, body: { error: 'use: Input/output error' } })
    expect((await f.sablier('POST', '/containers/p9m-abc/start')).status).toBe(204)
  })
  it('one from before the limits gets its number too, while it is stopped', async () => {
    listed()
    const f = await filter()
    expect((await f.sablier('POST', '/containers/p9m-abc/start')).status).toBe(204)
    expect(seen).toEqual(['quota start', 'docker PUT /containers/ID/archive?path=%2F', 'quota container', 'docker POST /containers/ID/start'])
    expect(bodies[1]).toMatchObject({ sandbox: 'p9m-abc', stopped: true, limit: null })
    // One that is restarted while it runs stays as it is: its files are in use
    running = true; seen = []
    for (const list of [() => listed(), () => listed({ 'p9m-abc': { id: 1000000, limit: null, held: null, containers: [], unfinished: true } })]) {
      list()
      expect((await f.p9m('POST', '/containers/p9m-abc/restart')).status).toBe(204)
    }
    expect(seen).toEqual(Array(2).fill('docker POST /containers/ID/restart'))
  })
  it('one from before the limits starts without one, as before, when that does not work or p9m-quota is not there', async () => {
    listed()
    const down = await filter({ quota: false })
    expect((await down.p9m('POST', '/containers/p9m-abc/start')).status).toBe(204)
    expect([seen, down.lines.at(-1)]).toEqual([['docker POST /containers/ID/start'], expect.stringMatching(/^WARNING: p9m-abc, made before there were disk limits, starts without one, until its next start: .*p9m-quota is not running/)])
    quotaAnswer = what => (what === 'start' ? { status: 200, body: { limited: false } } : { status: 500, body: { error: 'taken: Input/output error' } })
    const f = await filter()
    expect((await f.p9m('POST', '/containers/p9m-abc/start')).status).toBe(204)
    expect(f.lines.at(-1)).toMatch(/starts without one, until its next start: .*taken: Input\/output error$/)
  })
  const half = (held: object | null) => listed({ 'p9m-abc': { id: 1000000, limit: null, held, containers: held ? [ID('a')] : [], unfinished: true } })
  it('one from before the limits is started once at a time: the next start finds it running, and leaves its files alone', async () => {
    listed(); startMs = 50
    quotaAnswer = async what => { await wait(20); return what === 'start' ? { status: 200, body: { limited: false } } : { status: 500, body: { error: 'anew: Input/output error' } } }
    const f = await filter()
    const both = await Promise.all([f.sablier('POST', '/containers/p9m-abc/start'), f.p9m('POST', '/containers/p9m-abc/start')])
    expect(both.map(a => a.status)).toEqual([204, 204])
    expect(seen).toEqual(['quota start', 'docker PUT /containers/ID/archive?path=%2F', 'quota container', 'docker POST /containers/ID/start', 'docker POST /containers/ID/start'])
  })
  it('... and does not start while p9m-quota may still be at its files, or once that ended halfway', async () => {
    listed()
    quotaAnswer = what => (what === 'start' ? { status: 200, body: { limited: false } } : null)
    const f = await filter()
    for (const who of ['p9m', 'sablier'] as const) expect((await f[who]('POST', '/containers/p9m-abc/start')).status).toBe(500)
    const down = await filter({ quota: false })
    half(null)
    const a = await down.p9m('POST', '/containers/p9m-abc/start')
    expect([a.status, a.body]).toEqual([500, expect.stringContaining('p9m-quota is not running')])
    expect(seen.filter(s => s.startsWith('docker POST'))).toEqual([])
    // The next start goes on with them, and says so when that fails too
    quotaAnswer = what => (what === 'start' ? { status: 200, body: { limited: false } } : { status: 500, body: { error: 'anew: ended by SIGKILL' } })
    for (const who of ['p9m', 'sablier'] as const) {
      const b = await f[who]('POST', '/containers/p9m-abc/start')
      expect([b.status, b.body]).toEqual([500, expect.stringMatching(/only halfway, and it does not start .*docker compose logs p9m-quota .*anew: ended by SIGKILL/)])
    }
    expect(seen.filter(s => s.startsWith('docker POST'))).toEqual([])
    // It was gone through to the end, but for a few files
    half({ bytes: 20 * GB, files: 1 })
    expect((await down.p9m('POST', '/containers/p9m-abc/start')).status).toBe(204)
    expect(down.lines.at(-1)).toContain('starts with some of its files outside its limit')
  })
  it('... and is gone through again when some of its files could not get the number', async () => {
    half({ bytes: 20 * GB, files: 1 })
    const f = await filter()
    expect((await f.p9m('POST', '/containers/p9m-abc/start')).status).toBe(204)
    expect(seen).toEqual(['quota start', 'docker PUT /containers/ID/archive?path=%2F', 'quota container', 'docker POST /containers/ID/start'])
  })
  it('nor when who asked for the start is gone by then', async () => {
    listed()
    quotaAnswer = async what => { if (what === 'container') await wait(100); return { status: 200, body: { limited: true } } }
    const f = await filter()
    const gone = http.request({ socketPath: f.executor, method: 'POST', path: '/containers/p9m-abc/start', agent: false })
    gone.on('error', () => {}); gone.end()
    await wait(60); gone.destroy()
    // The next one waits for the first to be over
    has(ID('c'))
    expect((await f.p9m('POST', '/containers/p9m-abc/start')).status).toBe(204)
    expect(seen.filter(s => s.startsWith('docker POST'))).toEqual(['docker POST /containers/ID/start'])
  })
  it('not where nothing holds, or for the containers beside it', async () => {
    const f = await filter()
    for (const list of [() => listed({ 'p9m-abc': { id: 1000000, limit: null, containers: [] } }, false), () => fs.rmSync(file)]) {
      list()
      expect((await f.p9m('POST', '/containers/p9m-abc/start')).status).toBe(204)
    }
    has()
    expect((await f.p9m('POST', '/containers/p9m-abc-frps/start')).status).toBe(204)
    expect(seen).toEqual(Array(3).fill('docker POST /containers/ID/start'))
  })
  it('does not start when it could not be numbered', async () => {
    has()
    quotaAnswer = () => ({ status: 400, body: { error: "a container's files were not found" } })
    const f = await filter()
    for (const who of ['p9m', 'sablier'] as const) {
      const a = await f[who]('POST', '/containers/p9m-abc/restart')
      if (who === 'p9m') expect([a.status, a.body]).toEqual([500, expect.stringContaining('files were not found')])
    }
    expect(seen.filter(s => s.includes('start'))).toEqual([])
  })
})

describe("a sandbox's new container", () => {
  const body = (service = 'sandbox') => (service === 'sandbox'
    ? { Image: 'ghcr.io/csakaszamok/foxglove:0.17.0-gvisor', Labels: labels(service, { 'p9m.disk_limit': '51200m' }), HostConfig: { Runtime: 'gvisor' } }
    : { Image: 'ghcr.io/fatedier/frps:v0.62.1', Labels: labels(service), User: '10004:10001', Cmd: ['-c', '/etc/frp/frps.toml'], HostConfig: { CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges:true'] } })
  const make = async (f: Awaited<ReturnType<typeof filter>>, service?: string, before = '') => (await f.p9m('POST', `/containers/create?name=${before}p9m-abc${service ? `-${service}` : ''}`, body(service))).status
  const until = async (is: () => boolean) => { for (let i = 0; i < 200 && !is(); i++) await wait(10); expect(is()).toBe(true) }

  it('is numbered as soon as Docker made it: who asked for it does not wait, but its start does', async () => {
    has()
    volumes['p9m-abc_docker_data'] = volume('docker_data').Labels
    let done = false
    quotaAnswer = async what => { if (what === 'container') { await wait(100); has(ID('a')); done = true } return { status: 200, body: { limited: true } } }
    const f = await filter()
    expect([await make(f), done]).toEqual([201, false])
    await until(() => seen.includes('quota container'))
    expect((await f.p9m('POST', '/containers/p9m-abc/start')).status).toBe(204)
    expect([done, seen]).toEqual([true, ['docker POST /containers/create?name=p9m-abc', 'docker PUT /containers/ID/archive?path=%2F', 'quota container', 'quota start', 'docker POST /containers/ID/start']])
    expect(bodies[0]).toEqual({ sandbox: 'p9m-abc', container: ID('a'), folder: 'someone/p9m-abc', mark: expect.stringMatching(/^\.p9m-quota-[0-9a-f]{32}$/), limit: 50 * GB, volumes: ['p9m-abc_docker_data'], stopped: true })
  })
  it('that did not work: its start does it again, and does not go on without it', async () => {
    has()
    quotaAnswer = () => ({ status: 500, body: { error: 'number: Input/output error' } })
    const f = await filter()
    expect(await make(f)).toBe(201)
    await until(() => f.lines.includes("p9m-abc's new container has no disk limit yet, its start sets it: number: Input/output error"))
    expect((await f.p9m('POST', '/containers/p9m-abc/start')).status).toBe(500)
    expect(seen.filter(s => s === 'quota container')).toHaveLength(2)
    quotaAnswer = null
    expect((await f.p9m('POST', '/containers/p9m-abc/start')).status).toBe(204)
    expect(seen.slice(-2)).toEqual(['quota container', 'docker POST /containers/ID/start'])
  })
  it('without p9m-quota it is not waited for: only a start waits until that is there', async () => {
    has()
    const f = await filter({ quota: false, waitMs: 60_000 })
    expect(await make(f)).toBe(201)
    await until(() => f.lines.some(l => l.startsWith("p9m-abc's new container has no disk limit yet, its start sets it: p9m-quota is not running")))
    // Nothing would take the mark out of the container again
    expect(seen.filter(s => s.includes('PUT'))).toEqual([])
  })
  it('not one from before the limits, one in the place of another, one beside it, one Docker did not make, or where nothing holds', async () => {
    const f = await filter()
    listed()
    expect(await make(f)).toBe(201)
    has()
    // Compose renames it then, and may not start it
    expect(await make(f, undefined, '0123456789ab_')).toBe(201)
    expect([await make(f, 'frps'), f.lines.filter(l => l.startsWith('refused'))]).toEqual([201, []])
    makes = false
    expect(await make(f)).toBe(409)
    makes = true
    listed({ 'p9m-abc': { id: 1000000, limit: null, containers: [] } }, false)
    expect(await make(f)).toBe(201)
    await wait(50)
    expect(seen.filter(s => !s.includes('/containers/create'))).toEqual([])
    expect(f.lines.filter(l => l.includes('disk limit'))).toEqual([])
  })
})

describe('what Purgatorium asks and changes', () => {
  const held = { bytes: 20 * GB, files: 5 }
  const numbered = () => listed({ 'p9m-abc': { id: 1000000, limit: null, held, containers: [] } })
  it("each sandbox's use comes from p9m-quota; Docker is not asked", async () => {
    numbered()
    const said = { hard: true, why: null, sandboxes: { 'p9m-abc': { used: { bytes: 7, files: 1 }, limit: null, held } } }
    quotaAnswer = () => ({ status: 200, body: said })
    const f = await filter(), a = await f.p9m('GET', '/p9m/disks')
    expect([a.status, JSON.parse(a.body), seen]).toEqual([200, said, ['quota uses']])
  })
  it('where nothing holds it says so, and why, without p9m-quota', async () => {
    const f = await filter({ quota: false }), ask = async () => JSON.parse((await f.p9m('GET', '/p9m/disks')).body) as object
    expect(await ask()).toMatchObject({ hard: false, sandboxes: {} })
    fs.writeFileSync(file, JSON.stringify({ hard: false, why: 'no project quotas', sandboxes: {} }))
    expect(await ask()).toEqual({ hard: false, why: 'no project quotas', sandboxes: {} })
  })
  it('it is an error, at once, while p9m-quota does not run', async () => {
    numbered()
    const f = await filter({ quota: false, waitMs: 20_000 })
    expect((await f.p9m('GET', '/p9m/disks')).status).toBe(500)
  })
  it('another limit goes to p9m-quota; one without a number yet has none to change', async () => {
    numbered()
    quotaAnswer = () => ({ status: 200, body: { limited: true } })
    const f = await filter(), change = async (name: string, body: object) => { const a = await f.p9m('POST', `/p9m/disks/${name}`, body); return [a.status, JSON.parse(a.body)] }
    expect(await change('p9m-abc', { limit: 30 * GB })).toEqual([200, { limited: true }])
    expect(await change('p9m-abc', { limit: null })).toEqual([200, { limited: true }])
    expect(await change('p9m-old', { limit: 30 * GB })).toEqual([200, { limited: false }])
    expect(bodies).toEqual([{ sandbox: 'p9m-abc', limit: 30 * GB }, { sandbox: 'p9m-abc', limit: null }])
    expect((await change('p9m-abc', { limit: '30g' }))[0]).toBe(403)
    quotaAnswer = () => ({ status: 500, body: { error: 'limit: Input/output error' } })
    expect(await change('p9m-abc', { limit: 1 })).toEqual([500, { message: "docker-filter: the sandbox's disk limit could not be set: limit: Input/output error" }])
  })
  it('only so, and only for Purgatorium', async () => {
    numbered()
    const f = await filter()
    expect((await f.p9m('POST', '/p9m/disks', {})).status).toBe(405)
    expect((await f.p9m('GET', '/p9m/disks/p9m-abc')).status).toBe(405)
    for (const url of ['/p9m/disks/../x', '/p9m/disks?x=1', '/v1.54/p9m/disks']) expect((await f.p9m('GET', url)).status).toBe(403)
    expect([(await f.sablier('GET', '/p9m/disks')).status, (await f.sablier('POST', '/p9m/disks/p9m-abc', { limit: 1 })).status, seen]).toEqual([403, 403, []])
  })
})

describe('a removed sandbox', () => {
  it('has its number until its last volume is gone', async () => {
    has(ID('a'))
    for (const key of ['docker_data', 'sandbox_root']) volumes[`p9m-abc_${key}`] = volume(key).Labels
    const f = await filter()
    expect((await f.p9m('DELETE', '/volumes/p9m-abc_docker_data')).status).toBe(204)
    expect((await f.p9m('DELETE', '/volumes/p9m-abc_sandbox_root')).status).toBe(204)
    await expect.poll(() => seen).toEqual(['docker DELETE /volumes/p9m-abc_docker_data', 'docker DELETE /volumes/p9m-abc_sandbox_root', 'quota gone'])
    expect(bodies).toEqual([{ sandbox: 'p9m-abc' }])
  })
})

describe('the file that marks a container', () => {
  it('is a tar with one empty file', () => {
    const tar = tarOfEmpty('.p9m-quota-0123'), field = (at: number, n: number) => tar.subarray(at, at + n).toString('latin1').replace(/[\0 ]+$/, '')
    expect(tar.length).toBe(1536)
    expect([field(0, 100), field(100, 8), field(124, 12), field(156, 1), field(257, 6), field(263, 2)]).toEqual(['.p9m-quota-0123', '0000600', '00000000000', '0', 'ustar', '00'])
    const sum = tar.subarray(0, 512).reduce((n, b, i) => n + (i >= 148 && i < 156 ? 32 : b), 0)
    expect(parseInt(field(148, 8), 8)).toBe(sum)
    expect(tar.subarray(512).every(b => b === 0)).toBe(true)
  })
})
