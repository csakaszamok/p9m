import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { IncomingMessage, ServerResponse } from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { checked, SYSTEM_OPS } from '../../../services/executor/checks'
import { createSocketExecutor } from '../../../services/executor/client'
import { setExecutorForTests, systemCaller } from '../../../services/executor/index'
import { createInProcessExecutor } from '../../../services/executor/inProcess'
import { createCarry } from '../../../services/inner/carry'
import { dropPool, setDial } from '../../../services/inner/docker'
import { containerRows, containersOf, CONTAINERS_MAX, ENTRIES_MAX, NAME_MAX, USERS_MAX, volumeRows, VOLUMES_MAX } from '../../../services/inner/lists'
import type { Executor } from '../../../services/executor/ops'
import { startExecutorServer, type CallRecord } from '../../../services/executor/server'
import type { Caller, SystemTask } from '../../../services/executor/types'
import { NO_DOCKER } from '../../../services/noDocker'
import { forgetSandboxDir } from '../../../services/sandboxPaths'
import { generateCertBundle, type CertBundle } from '../../../services/tls'
import { fakeCarrier, fakeDocker, type FakeDocker } from '../../helpers/fakeInnerDocker'
import { testProofs } from '../../helpers/proofs'
import { askedOf, startTestReader } from '../../helpers/reader'
import { testSocket } from '../../helpers/testSocket'

vi.stubEnv('ADMIN_TOKEN', 'admin-secret')
/** When the host's Docker says the sandbox started; null: it does not run */
let startedAt: number | null = null
vi.mock('../../../services/docker', async orig => ({ ...(await orig<object>()), containerRunState: vi.fn(async () => startedAt === null ? null : { running: true, startedAt: new Date(startedAt).toISOString(), finishedAt: '' }) }))
vi.mock('../../../services/access', () => ({ getOwnedSandbox: vi.fn(async (_p: unknown, name: string) => ({ name, owner: 'ann@x.test', status: 'running' })) }))
const containersTab = (await import('../../../routes/sandboxes/[name]/containers/GET')).default
const volumesTab = (await import('../../../routes/sandboxes/[name]/volumes/GET')).default

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'inner-lists-'))
const ANN: Caller = { sub: 'ann@x.test', role: 'user', via: 'session' }
const BOB: Caller = { sub: 'bob@x.test', role: 'user', via: 'session' }
const LISTS = ['inner.containers', 'inner.volumes'] as const
const { proofs, proofFor } = testProofs()

let keys: CertBundle
let asked: string[]
const at = new Map<string, number>()
const names = new Set<string>()
const closers: Array<() => unknown> = []

function sandbox(name: string, docker = true): string {
  const dir = path.join(root, 'ann@x.test', name)
  fs.mkdirSync(path.join(dir, 'certs/client'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'docker-compose.yml'), `services:\n  sandbox:\n    labels:\n      p9m.owner: "ann@x.test"\n      p9m.docker: "${docker}"\n      p9m.apps: "${docker ? 'labels' : 'declared'}"\n`)
  for (const [f, v] of [['ca.pem', keys.caCert], ['cert.pem', keys.clientCert], ['key.pem', keys.clientKey]]) fs.writeFileSync(path.join(dir, 'certs/client', f), v)
  names.add(name)
  return dir
}

type Answer = (req: IncomingMessage, res: ServerResponse) => void
/** What its Docker says: a body for each of the two lists */
const says = (containers: unknown, volumes: unknown, status = 200): Answer => (req, res) => {
  res.statusCode = status
  res.end(JSON.stringify(req.url!.startsWith('/volumes') ? volumes : containers))
}

/** The whole way: the web's client, the socket, the checks, the handler, a carried connection, a sandbox's Docker */
async function theWay(answer: Answer): Promise<{ exec: Executor; docker: FakeDocker; calls: CallRecord[]; dir: string }> {
  const docker = await fakeDocker(keys, answer)
  closers.push(() => docker.close())
  const dir = sandbox('p9m-shop')
  at.set('p9m-shop', docker.port)
  const socket = testSocket(), calls: CallRecord[] = []
  const server = await startExecutorServer({ path: socket, exec: checked(createInProcessExecutor()), proofs, maxUpload: 1000, onCall: c => calls.push(c) })
  closers.push(() => server.close())
  const exec = createSocketExecutor({ path: socket, proofFor })
  setExecutorForTests(exec)
  return { exec, docker, calls, dir }
}

const tab = async (which: 'containers' | 'volumes', name = 'p9m-shop'): Promise<{ status: number; body: any }> => {
  const res = await (which === 'containers' ? containersTab : volumesTab)(new Request(`http://localhost/sandboxes/${name}/${which}`, { headers: { Authorization: 'Bearer admin-secret' } }))
  return { status: res.status, body: await res.json() }
}

const CONTAINERS = [
  {
    Id: 'a'.repeat(64), Names: ['/shop-web-1'], Image: 'nginx', ImageID: 'sha256:1', Command: 'run --password hunter2', State: 'exited', Status: 'Exited (0) 1 hour ago', Env: ['TOKEN=hunter2'],
    Labels: { 'com.docker.compose.project': 'shop', 'com.docker.compose.service': 'web', 'com.docker.compose.project.working_dir': '/root/hunter2', secret: 'hunter2' },
    Mounts: [{ Type: 'volume', Name: 'shop_uploads', Source: '/hunter2/_data', Destination: '/app/uploads' }, { Type: 'bind', Source: '/root/hunter2', Destination: '/hunter2' }],
  },
  {
    Id: 'b'.repeat(64), Names: ['/shop-db-1'], Image: 'postgres:17', State: 'running', Status: 'Up 2 hours', Labels: { 'com.docker.compose.project': 'shop', 'com.docker.compose.service': 'db' },
    Mounts: [{ Type: 'volume', Name: 'shop_db', Destination: '/var/lib/postgresql/data' }],
  },
  { Id: 'c'.repeat(64), Names: [], Image: 'alpine', State: 'running', Status: 'Up 1 minute', Labels: null, Mounts: [] },
]
const VOLUMES = {
  Volumes: [
    { Name: 'shop_uploads', Driver: 'local', Mountpoint: '/hunter2', Options: { o: 'password=hunter2' }, Labels: { 'com.docker.compose.project': 'shop', secret: 'hunter2' } },
    { Name: 'shop_db', Driver: 'local', Labels: { 'com.docker.compose.project': 'shop' } },
    { Name: '3f9a0c', Driver: 'local', Labels: null },
    { Name: 'nfs_share', Driver: 'nfs', Labels: {} },
  ],
  Warnings: null,
}
const CONTAINER_ROWS = [
  { name: 'cccccccccccc', project: null, service: null, image: 'alpine', state: 'running', status: 'Up 1 minute' },
  { name: 'shop-db-1', project: 'shop', service: 'db', image: 'postgres:17', state: 'running', status: 'Up 2 hours' },
  { name: 'shop-web-1', project: 'shop', service: 'web', image: 'nginx', state: 'exited', status: 'Exited (0) 1 hour ago' },
]
const VOLUME_ROWS = [
  { name: '3f9a0c', path: '/var/lib/docker/volumes/3f9a0c/_data', project: null, containers: [] },
  { name: 'shop_db', path: '/var/lib/docker/volumes/shop_db/_data', project: 'shop', containers: [{ name: 'shop-db-1', service: 'db', running: true, mount: '/var/lib/postgresql/data' }] },
  { name: 'shop_uploads', path: '/var/lib/docker/volumes/shop_uploads/_data', project: 'shop', containers: [{ name: 'shop-web-1', service: 'web', running: false, mount: '/app/uploads' }] },
]

beforeAll(() => { keys = generateCertBundle('127.0.0.1', 'p9m-shop') }, 60_000)
beforeEach(async () => {
  vi.stubEnv('ADMIN_TOKEN', 'admin-secret')
  vi.stubEnv('SANDBOXES_DIR', root)
  startedAt = Date.now() - 10_000
  const reader = await startTestReader()
  const { carry } = reader
  closers.push(() => reader.close())
  asked = fakeCarrier(carry, at).asked
})
afterEach(async () => {
  setExecutorForTests(null)
  while (closers.length) await closers.pop()!()
  for (const n of names) { dropPool(n); forgetSandboxDir(n) }
  names.clear(); at.clear()
  vi.unstubAllEnvs(); vi.restoreAllMocks()
  fs.rmSync(path.join(root, 'ann@x.test'), { recursive: true, force: true })
})
afterAll(() => { fs.rmSync(root, { recursive: true, force: true }) })

describe('inner.containers and inner.volumes', { timeout: 20_000 }, () => {
  it('the routes, which are the MCP tools too, answer as before; nothing else of its Docker reaches the web', async () => {
    const { exec, docker } = await theWay(says(CONTAINERS, VOLUMES))
    expect(await tab('containers')).toEqual({ status: 200, body: { containers: CONTAINER_ROWS } })
    expect(await tab('volumes')).toEqual({ status: 200, body: { volumes: VOLUME_ROWS } })
    expect(docker.requests.sort()).toEqual(['GET /containers/json?all=true', 'GET /containers/json?all=true', 'GET /volumes'])
    const rows = [await exec.call(ANN, 'inner.containers', { name: 'p9m-shop' }), await exec.call(ANN, 'inner.volumes', { name: 'p9m-shop' })]
    expect(rows).toEqual([{ rows: CONTAINER_ROWS }, { rows: VOLUME_ROWS }])
    expect(JSON.stringify(rows)).not.toContain('hunter2')
  })

  it('only with a proof, and only one\'s own: no system task, no other user', async () => {
    const { exec, calls } = await theWay(says(CONTAINERS, VOLUMES))
    for (const op of LISTS) {
      for (const task of Object.keys(SYSTEM_OPS) as SystemTask[]) await expect(exec.call(systemCaller(task), op, { name: 'p9m-shop' }), `${task} ${op}`).rejects.toMatchObject({ status: 403 })
      await expect(exec.call(BOB, op, { name: 'p9m-shop' })).rejects.toThrow('Sandbox not found: p9m-shop')
    }
    expect(calls.some(c => c.status === 200)).toBe(false)
    expect(asked).toEqual([])
  })

  it('a sandbox without Docker: 409 with the words the routes have, and nothing is dialled', async () => {
    const { exec, calls } = await theWay(says([], {}))
    sandbox('p9m-vm', false)
    for (const op of LISTS) {
      await expect(exec.call(ANN, op, { name: 'p9m-vm' })).rejects.toThrow(NO_DOCKER)
      expect(calls.at(-1)).toMatchObject({ op, status: 409 })
    }
    for (const which of ['containers', 'volumes'] as const) expect(await tab(which, 'p9m-vm')).toEqual({ status: 409, body: { error: NO_DOCKER } })
    expect(asked).toEqual([])
  })

  it('just woken: docker_starting, whether its Docker is not there, breaks off or says nothing; then the rows', async () => {
    let answer: Answer = (req) => { req.socket.destroy() }
    const { docker } = await theWay((req, res) => answer(req, res))
    const starting = { status: 409, body: { error: "The sandbox's Docker is still starting: try again in a few seconds", reason: 'docker_starting' } }
    const both = () => Promise.all([tab('containers'), tab('volumes')])
    expect(await both()).toEqual([starting, starting])
    at.set('p9m-shop', 1) // nobody listens there
    dropPool('p9m-shop')
    expect(await both()).toEqual([starting, starting])
    at.set('p9m-shop', docker.port)
    answer = () => {}
    expect(await both()).toEqual([starting, starting])
    answer = says(CONTAINERS, VOLUMES)
    expect((await both()).map(a => a.status)).toEqual([200, 200])
  })

  it('no answer in 5 s from one that runs for long, or not at all, is no start: it says so', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await theWay(() => {})
    const silent = { status: 500, body: { error: 'Docker in p9m-shop did not answer in 5 s' } }
    startedAt = Date.now() - 100_000
    expect(await tab('containers')).toEqual(silent)
    startedAt = null
    expect(await tab('volumes')).toEqual(silent)
  })

  it('the web\'s carrying connection is away: 503, try again', async () => {
    await theWay(says([], {}))
    setDial(createCarry().dial)
    expect(await tab('containers')).toEqual({ status: 503, body: { error: 'Docker in p9m-shop cannot be reached just now: try again' } })
  })

  it('more than is shown: the answer says so', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await theWay(says(Array.from({ length: CONTAINERS_MAX + 1 }, (_, i) => ({ Id: `c${i}` })), { Volumes: Array.from({ length: VOLUMES_MAX + 1 }, (_, i) => ({ Name: `v${i}`, Driver: 'local' })) }))
    const c = (await tab('containers')).body, v = (await tab('volumes')).body
    expect([c.containers.length, c.more, v.volumes.length, v.more]).toEqual([CONTAINERS_MAX, true, VOLUMES_MAX, true])
  })

  it('no more is read than such a list needs: 2 MiB of either', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const mib = (n: number) => 'x'.repeat(n * 1024 * 1024)
    let answer = says([{ Id: 'a', Env: mib(1) }], { Volumes: [], Warnings: mib(1) })
    await theWay((req, res) => answer(req, res))
    expect([(await tab('containers')).status, (await tab('volumes')).status]).toEqual([200, 200])
    answer = says([{ Id: 'a', Env: mib(2) }], { Volumes: [] })
    for (const which of ['containers', 'volumes'] as const) expect((await tab(which)).body.error).toContain('too large')
    answer = says([], { Volumes: [], Warnings: mib(2) })
    expect([(await tab('containers')).status, (await tab('volumes')).body.error]).toEqual([200, expect.stringContaining('too large')])
  })

  it('what no waiting mends is not taken for a start: keys that are not there, another one\'s certificate, a refusal', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    let answer = says({ message: 'No such hunter2' }, { message: 'not found: hunter2' }, 500)
    const { docker, dir } = await theWay((req, res) => answer(req, res))
    // Its own words are the sandbox's: they reach neither the log nor the page, nor choose the status
    for (const which of ['containers', 'volumes'] as const) expect(await tab(which)).toEqual({ status: 500, body: { error: 'Docker in p9m-shop answered 500' } })
    answer = says(CONTAINERS, VOLUMES)
    docker.rekey(generateCertBundle('127.0.0.1', 'p9m-shop'))
    dropPool('p9m-shop')
    expect(await tab('containers')).toMatchObject({ status: 500, body: { error: expect.stringContaining('certificate') } })
    fs.rmSync(path.join(dir, 'certs/client/key.pem'))
    dropPool('p9m-shop')
    const gone = await tab('volumes')
    expect([gone.status, gone.body.reason]).toEqual([500, undefined])
  }, 60_000)

  it('many tabs on a Docker that does not come to an end: one question of each kind, and all have its answer', async () => {
    let end!: () => void
    const until = new Promise<void>(r => { end = r })
    const { exec, docker, calls } = await theWay((req, res) => { void until.then(() => says(CONTAINERS, VOLUMES)(req, res)) })
    const ADMIN: Caller = { sub: 'admin', role: 'admin', via: 'admin-token' }
    // Two callers: one question of each kind for each, and those of the second after the first's (two at a time for a sandbox)
    const all = [ANN, ADMIN].flatMap(who => Array.from({ length: 100 }, () => LISTS.map(op => exec.call(who, op, { name: 'p9m-shop' })))).flat()
    await vi.waitFor(() => expect(docker.requests).toHaveLength(3))
    await new Promise(r => setTimeout(r, 200))
    end()
    const got = await Promise.all(all)
    expect([got[0], got[1], got.length]).toEqual([{ rows: CONTAINER_ROWS }, { rows: VOLUME_ROWS }, 400])
    expect([docker.requests.length, calls.length]).toEqual([6, 4])
    // Not kept: the next one is asked anew
    await exec.call(ANN, 'inner.containers', { name: 'p9m-shop' })
    expect(docker.requests).toHaveLength(7)
  })

  it('two who ask the reader itself for the same list meanwhile share one question', async () => {
    let end!: () => void
    const until = new Promise<void>(r => { end = r })
    const { docker } = await theWay((req, res) => { void until.then(() => says(CONTAINERS, VOLUMES)(req, res)) })
    const both = [containersOf(askedOf('p9m-shop', keys)), containersOf(askedOf('p9m-shop', keys))]
    await vi.waitFor(() => expect(docker.requests).toHaveLength(1))
    end()
    expect(await Promise.all(both)).toEqual([{ rows: CONTAINER_ROWS }, { rows: CONTAINER_ROWS }])
    expect(docker.requests).toHaveLength(1)
  })

  it('odd answers: a list that is none is an error, and the executor goes on', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    let answer = says(null, null)
    const { exec } = await theWay((req, res) => answer(req, res))
    for (const odd of [null, 7, 'x', true, {}, { length: 3 }]) {
      answer = says(odd, { Volumes: [] })
      await expect(exec.call(ANN, 'inner.containers', { name: 'p9m-shop' }), JSON.stringify(odd)).rejects.toThrow('no list of containers')
      await expect(exec.call(ANN, 'inner.volumes', { name: 'p9m-shop' }), JSON.stringify(odd)).rejects.toThrow('no list of containers')
    }
    for (const odd of [null, 7, 'x', [], { Volumes: 7 }, { Volumes: 'x' }, { Volumes: { length: 3 } }]) {
      answer = says([], odd)
      await expect(exec.call(ANN, 'inner.volumes', { name: 'p9m-shop' }), JSON.stringify(odd)).rejects.toThrow('no list of volumes')
    }
    // Docker's own ways to say none
    for (const none of [{}, { Volumes: null }]) {
      answer = says([], none)
      expect(await exec.call(ANN, 'inner.volumes', { name: 'p9m-shop' })).toEqual({ rows: [] })
    }
    answer = says([null, ...CONTAINERS, 5], { Volumes: [null, ...VOLUMES.Volumes, 5] })
    expect(await exec.call(ANN, 'inner.volumes', { name: 'p9m-shop' })).toEqual({ rows: VOLUME_ROWS })
  })
})

/** Every kind of value JSON has, for a field that should be another */
const ODD: unknown[] = [undefined, null, 0, 7, -1.5, true, '', 'x', [], [null], [7], [[]], [{}], {}, { x: 1 }, { length: 2 }, { replace: 1, localeCompare: 1 }]

describe('rows from what a sandbox says', () => {
  it('any field of any type: rows of their shape, no error', () => {
    const c = CONTAINERS[0], v = VOLUMES.Volumes[0]
    const labels = ODD.map(o => ({ 'com.docker.compose.project': o, 'com.docker.compose.service': o }))
    const mounts = ODD.flatMap(o => ['Type', 'Name', 'Destination'].map(f => [{ ...c.Mounts[0], [f]: o }]))
    const containers = [...ODD, ...['Id', 'Names', 'Image', 'State', 'Status', 'Labels', 'Mounts'].flatMap(f => ODD.map(o => ({ ...c, [f]: o }))), ...labels.map(Labels => ({ ...c, Labels })), ...mounts.map(Mounts => ({ ...c, Mounts }))]
    const volumes = [...ODD, ...['Name', 'Driver', 'Labels'].flatMap(f => ODD.map(o => ({ ...v, [f]: o }))), ...labels.map((Labels, i) => ({ ...v, Name: `v${i}`, Labels }))]
    const text = expect.any(String), orNull = (x: unknown) => x === null || typeof x === 'string'
    const rows = containerRows(containers)
    expect(rows.length).toBeGreaterThan(100)
    for (const r of rows) {
      expect(r).toEqual({ name: text, project: r.project, service: r.service, image: text, state: text, status: text })
      expect([r.name !== '', orNull(r.project), orNull(r.service)]).toEqual([true, true, true])
    }
    const vols = volumeRows(volumes, containers)
    expect(vols.map(r => r.name)).toEqual(expect.arrayContaining(['shop_uploads', 'v0', 'x']))
    for (const r of vols) {
      expect(r).toEqual({ name: text, path: `/var/lib/docker/volumes/${r.name}/_data`, project: r.project, containers: r.containers })
      expect(orNull(r.project)).toBe(true)
      for (const u of r.containers) { expect(u).toEqual({ name: text, service: u.service, running: expect.any(Boolean), mount: text }); expect(orNull(u.service)).toBe(true) }
    }
  })

  it('a volume\'s name is one folder\'s: none that leads elsewhere, none that is too long', () => {
    const named = (Name: string) => ({ Name, Driver: 'local' })
    expect(volumeRows(['ok', 'a/_data/../../../../etc', 'a/_data', '../x', '-odd', '', 'a'.repeat(NAME_MAX + 1)].map(named), []).map(v => v.name)).toEqual(['ok'])
  })

  it('too many: those that run, and the volumes of a project or in use, come before the others', () => {
    const cut = new Set<string>(), over = (w: string) => { cut.add(w) }
    const many = Array.from({ length: CONTAINERS_MAX + 5 }, (_, i) => ({ ...CONTAINERS[0], Names: [`/old${i}`] }))
    const rows = containerRows([...many, CONTAINERS[1]], over)
    expect([rows.length, rows[0].name]).toEqual([CONTAINERS_MAX, 'shop-db-1'])
    const loose = Array.from({ length: VOLUMES_MAX + 5 }, (_, i) => ({ Name: `v${i}`, Driver: 'local' }))
    const vols = volumeRows([...loose, { Name: 'used', Driver: 'local' }, VOLUMES.Volumes[1]], [{ ...CONTAINERS[0], Mounts: [{ Type: 'volume', Name: 'used', Destination: '/d' }] }], over)
    expect(vols).toHaveLength(VOLUMES_MAX)
    expect(vols.map(v => v.name)).toEqual(expect.arrayContaining(['used', 'shop_db']))
    expect([...cut].sort()).toEqual(['containers', 'volumes'])
  })

  it('one volume named many times is one, and its containers have a limit: a short answer makes no huge one', () => {
    const cut: string[] = []
    const mounts = Array.from({ length: USERS_MAX + 5 }, () => ({ Type: 'volume', Name: 'a', Destination: '/d' }))
    const vols = volumeRows(Array.from({ length: 500 }, () => ({ Name: 'a', Driver: 'local' })), [{ ...CONTAINERS[0], Mounts: mounts }], w => cut.push(w))
    expect(vols.map(v => v.containers.length)).toEqual([USERS_MAX])
    expect(cut).toContain('mounts')
  })

  it('a list over the limit is refused, before its entries are looked at', () => {
    const looked = vi.fn()
    const list = (n: number) => Array.from({ length: n }, () => new Proxy({}, { get: looked }))
    expect(() => containerRows(list(ENTRIES_MAX + 1))).toThrow('more than 20000 containers')
    expect(() => volumeRows(list(ENTRIES_MAX + 1), [])).toThrow('more than 20000 volumes')
    expect(() => volumeRows([], list(ENTRIES_MAX + 1))).toThrow('more than 20000 containers')
    expect(looked).not.toHaveBeenCalled()
  })

  // Each is about as long as an answer may be (limits.ts), and more; parsing it is not counted
  const MIB8 = 8 * 1024 * 1024
  const HOSTILE: Record<string, () => { c: unknown[]; v: unknown[] }> = {
    'one name of slashes': () => ({ c: [{ Names: ['/'.repeat(MIB8)] }], v: [{ Name: '/'.repeat(MIB8), Driver: 'local' }] }),
    'one text of broken characters': () => { const s = '\ufffd'.repeat(MIB8 / 3) + 'x'; return { c: [{ Names: [s], Image: s, Status: s, Labels: { 'com.docker.compose.project': s } }], v: [] } },
    'one container with millions of mounts': () => ({ c: [{ Names: ['/a'], Mounts: Array.from({ length: MIB8 / 2 }, () => 0) }], v: [{ Name: 'a', Driver: 'local' }] }),
    'as many mounts of one volume, listed as often as may be': () => ({ c: Array.from({ length: 4000 }, () => ({ Names: ['/a'], Mounts: Array.from({ length: 40 }, () => ({ Type: 'volume', Name: 'a', Destination: '/' })) })), v: Array.from({ length: ENTRIES_MAX }, () => ({ Name: 'a', Driver: 'local' })) }),
    'names that differ at their very end': () => {
      const n = (i: number) => 'a'.repeat(190) + String(i * 7919 % ENTRIES_MAX).padStart(5, '0')
      return { c: Array.from({ length: ENTRIES_MAX }, (_, i) => ({ Names: [n(i)], Labels: { 'com.docker.compose.project': 'é'.repeat(100) } })), v: Array.from({ length: ENTRIES_MAX }, (_, i) => ({ Name: n(i), Driver: 'local', Labels: { 'com.docker.compose.project': 'é'.repeat(100) } })) }
    },
  }
  it.each(Object.keys(HOSTILE))('8 MiB of %s: under 200 ms of our own work', what => {
    const { c, v } = HOSTILE[what]()
    // Each is a question of its own. The best of five, and the processor's time where that is less: the machine has other work too
    const best = (work: () => unknown) => Math.min(...Array.from({ length: 5 }, () => {
      const from = performance.now(), cpu = process.cpuUsage()
      work()
      const used = process.cpuUsage(cpu)
      return Math.min(performance.now() - from, (used.user + used.system) / 1000)
    }))
    expect(best(() => containerRows(c))).toBeLessThan(200)
    expect(best(() => volumeRows(v, c))).toBeLessThan(200)
  }, 30_000)

  it('long texts are cut, and a cut one says so', () => {
    const long = 'é'.repeat(100_000), l = { 'com.docker.compose.project': long, 'com.docker.compose.service': long }
    const c = { Id: long, Names: [`/${long}`], Image: long, State: long, Status: long, Labels: l, Mounts: [{ Type: 'volume', Name: 'a', Destination: long }] }
    const [row] = containerRows([c]), [vol] = volumeRows([{ Name: 'a', Driver: 'local', Labels: l }], [c])
    for (const t of [...Object.values(row), vol.project, vol.containers[0].name, vol.containers[0].service, vol.containers[0].mount]) {
      expect(String(t).length).toBeLessThanOrEqual(1024)
      expect(String(t).endsWith('…')).toBe(true)
    }
  })
})
