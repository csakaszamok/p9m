import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseAllow } from '../../../services/appAccess/allow'
import { accessOfLabel } from '../../../services/appAccess/level'
import { traefikAccessConfig, refreshRunningLinks } from '../../../services/appAccess/traefik'
import { appLinksForView, forgetAppLinks, rememberedAccess } from '../../../services/appLinks'
import * as capabilities from '../../../services/capabilities'
import { checked, SYSTEM_OPS } from '../../../services/executor/checks'
import { createSocketExecutor } from '../../../services/executor/client'
import { setExecutorForTests, systemCaller } from '../../../services/executor/index'
import { createInProcessExecutor } from '../../../services/executor/inProcess'
import { ALLOW_MAX, CONTAINERS_MAX, LABELS_MAX, PORTS_MAX, trimmed, VALUE_MAX } from '../../../services/inner/apps'
import { createCarry, InnerError } from '../../../services/inner/carry'
import { dropPool, setDial } from '../../../services/inner/docker'
import type { Executor, OpName } from '../../../services/executor/ops'
import { startExecutorServer, type CallRecord } from '../../../services/executor/server'
import type { Caller, SystemTask } from '../../../services/executor/types'
import { forgetHubList, hubEntries } from '../../../services/hub/list'
import { _resetLastSeen } from '../../../services/lastSeen'
import { NO_DOCKER } from '../../../services/noDocker'
import { forgetSandboxDir } from '../../../services/sandboxPaths'
import { publicTcpPorts, type InnerContainer } from '../../../services/tcpNames'
import { generateCertBundle, type CertBundle } from '../../../services/tls'
import { fakeCarrier, fakeDocker, type FakeDocker } from '../../helpers/fakeInnerDocker'
import { testProofs } from '../../helpers/proofs'
import { startTestReader } from '../../helpers/reader'
import { testSocket } from '../../helpers/testSocket'

vi.mock('../../../services/capabilities', async orig => ({ ...(await orig<typeof import('../../../services/capabilities')>()) }))

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'inner-apps-'))
const ANN: Caller = { sub: 'ann@x.test', role: 'user', via: 'session' }
const BOB: Caller = { sub: 'bob@x.test', role: 'user', via: 'session' }
const { proofs, proofFor } = testProofs()

let keys: CertBundle
const at = new Map<string, number>()
const names = new Set<string>()
const closers: Array<() => unknown> = []

function sandbox(name: string, docker = true): void {
  const dir = path.join(root, 'ann@x.test', name)
  fs.mkdirSync(path.join(dir, 'certs/client'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'instance-name'), name.replace(/^p9m-/, ''))
  fs.writeFileSync(path.join(dir, 'docker-compose.yml'), `services:\n  sandbox:\n    labels:\n      p9m.owner: "ann@x.test"\n      p9m.docker: "${docker}"\n      p9m.apps: "${docker ? 'labels' : 'declared'}"\n`)
  for (const [f, v] of [['ca.pem', keys.caCert], ['cert.pem', keys.clientCert], ['key.pem', keys.clientKey]]) fs.writeFileSync(path.join(dir, 'certs/client', f), v)
  names.add(name)
}

/** The whole way: the web's client, the socket, the checks, the handler, a carried connection, a sandbox's Docker */
async function theWay(answer: () => { status?: number; body: unknown }): Promise<{ exec: Executor; docker: FakeDocker; calls: CallRecord[] }> {
  const docker = await fakeDocker(keys, (_req, res) => { const a = answer(); res.statusCode = a.status ?? 200; res.end(JSON.stringify(a.body)) })
  closers.push(() => docker.close())
  sandbox('p9m-shop')
  at.set('p9m-shop', docker.port)
  const socket = testSocket(), calls: CallRecord[] = []
  const server = await startExecutorServer({ path: socket, exec: checked(createInProcessExecutor()), proofs, maxUpload: 1000, onCall: c => calls.push(c) })
  closers.push(() => server.close())
  return { exec: createSocketExecutor({ path: socket, proofFor }), docker, calls }
}

const published = (port: number) => ({ IP: '0.0.0.0', PrivatePort: port, PublicPort: port, Type: 'tcp' })
const FULL = {
  Id: 'abc', Names: ['/shop-web-1'], Image: 'secret-registry/web', ImageID: 'sha256:1', Command: 'run --password hunter2', Created: 1, State: 'running', Status: 'Up',
  Ports: [published(8080)], Mounts: [{ Source: '/root/secret' }], Env: ['TOKEN=hunter2'], HostConfig: { NetworkMode: 'x' }, NetworkSettings: { Networks: {} },
  Labels: { 'p9m.access': 'public', 'p9m.subdomain': 'web', 'com.docker.compose.project': 'shop', 'com.docker.compose.service': 'web', 'com.docker.compose.project.working_dir': '/root/hunter2', secret: 'hunter2', p9mx: 'hunter2' },
}
const TRIMMED = {
  Names: ['/shop-web-1'], State: 'running', Ports: [published(8080)],
  Labels: { 'p9m.access': 'public', 'p9m.subdomain': 'web', 'com.docker.compose.project': 'shop', 'com.docker.compose.service': 'web' },
}
const ask = (exec: Executor, caller: Caller, name = 'p9m-shop') => exec.call(caller, 'inner.apps', { name })

beforeAll(() => { keys = generateCertBundle('127.0.0.1', 'p9m-shop') }, 60_000)
beforeEach(async () => {
  vi.stubEnv('SANDBOXES_DIR', root)
  vi.stubEnv('HOST_DOMAIN', 'lvh.me')
  const reader = await startTestReader()
  const { carry } = reader
  closers.push(() => reader.close())
  fakeCarrier(carry, at)
})
afterEach(async () => {
  while (closers.length) await closers.pop()!()
  for (const n of names) { dropPool(n); forgetSandboxDir(n) }
  names.clear(); at.clear()
  setExecutorForTests(null); forgetAppLinks(); forgetHubList(); _resetLastSeen()
  vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks()
  fs.rmSync(path.join(root, 'ann@x.test'), { recursive: true, force: true })
})
afterAll(() => { fs.rmSync(root, { recursive: true, force: true }) })

describe('inner.apps', { timeout: 20_000 }, () => {
  it('reads an answer of up to 2 MiB', async () => {
    let body: unknown = [{ ...FULL, Image: 'x'.repeat(2 * 1024 * 1024 - 2000) }]
    const { exec } = await theWay(() => ({ body }))
    expect(await ask(exec, ANN)).toEqual([TRIMMED])
    body = [{ ...FULL, Image: 'x'.repeat(2 * 1024 * 1024) }]
    await expect(ask(exec, ANN)).rejects.toMatchObject({ why: 'too long' })
  })

  it('gives names, state, ports and p9m\'s labels; no Env, Command, Mounts, Image or foreign label', async () => {
    const { exec, docker } = await theWay(() => ({ body: [FULL] }))
    const got = await ask(exec, ANN)
    expect(got).toEqual([TRIMMED])
    expect(JSON.stringify(got)).not.toMatch(/hunter2|secret/)
    expect(docker.requests).toEqual(['GET /containers/json'])
  })

  it('may be asked by access, tcp and hub, and by nobody else without a proof', async () => {
    const { exec, calls } = await theWay(() => ({ body: [FULL] }))
    const may: string[] = []
    for (const task of Object.keys(SYSTEM_OPS) as SystemTask[]) {
      const got = await ask(exec, systemCaller(task)).then(() => 'ok', (e: { status?: number }) => e.status)
      if (got === 'ok') may.push(task); else expect([task, got]).toEqual([task, 403])
    }
    expect(may.sort()).toEqual(['access', 'hub', 'tcp'])
    expect(calls.filter(c => c.status === 200)).toHaveLength(3)
  })

  it('a user gets their own sandbox\'s, not another\'s', async () => {
    const { exec, docker } = await theWay(() => ({ body: [FULL] }))
    expect(await ask(exec, ANN)).toHaveLength(1)
    await expect(ask(exec, BOB)).rejects.toThrow('Sandbox not found: p9m-shop')
    expect(docker.requests).toHaveLength(1)
  })

  it('2000 containers: the first 1000 come, and it is logged', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { exec } = await theWay(() => ({ body: Array.from({ length: 2000 }, (_, i) => ({ ...FULL, Names: [`/c${i}`] })) }))
    const got = await ask(exec, systemCaller('access'))
    expect(got.map(c => c.Names[0])).toEqual(Array.from({ length: 1000 }, (_, i) => `/c${i}`))
    await ask(exec, systemCaller('access'))
    // Once an hour, not with every round
    expect(warn.mock.calls.filter(c => String(c[0]).includes('p9m-shop'))).toEqual([[expect.stringContaining('2000 containers')]])
  })

  it('a sandbox without Docker: 409, with the words the routes have, and no connection is asked for', async () => {
    const { exec, calls } = await theWay(() => ({ body: [] }))
    sandbox('p9m-vm', false)
    await expect(ask(exec, ANN, 'p9m-vm')).rejects.toThrow(NO_DOCKER)
    expect(calls.at(-1)).toMatchObject({ op: 'inner.apps', status: 409, target: 'p9m-vm' })
  })

  it("the executor's own error is logged, once an hour; a sandbox's fault is not", async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { exec } = await theWay(() => ({ body: 'no list' }))
    await expect(ask(exec, ANN)).rejects.toThrow('no list of containers')
    dropPool('p9m-shop'); setDial(async () => { throw new InnerError('timeout', 'p9m-shop') })
    await expect(ask(exec, ANN)).rejects.toThrow('did not answer')
    expect(error).not.toHaveBeenCalled()
    vi.spyOn(capabilities, 'hasDocker').mockImplementation(() => { throw new TypeError('x is not a function') })
    for (let i = 0; i < 2; i++) await expect(ask(exec, ANN)).rejects.toThrow('x is not a function')
    expect(error.mock.calls).toEqual([[expect.stringContaining('[apps] %s: '), 'p9m-shop', expect.any(TypeError)]])
  })

  it('a refusal of its Docker: only the status, not the words, which are the sandbox\'s own; no list: an error', async () => {
    let answer: { status?: number; body: unknown } = { status: 500, body: { message: 'hunter2'.repeat(1000) } }
    const { exec } = await theWay(() => answer)
    const err = await ask(exec, ANN).catch((e: unknown) => e as Error)
    expect(err).toMatchObject({ message: 'Docker in p9m-shop answered 500' })
    expect(JSON.stringify({ ...(err as object) })).not.toContain('hunter2')
    answer = { body: { not: 'a list' } }
    await expect(ask(exec, ANN)).rejects.toThrow('no list of containers')
  })
})

describe('what is too much is left out, never so that an app opens by it', () => {
  const cutOf = (list: unknown[]) => { const cut = new Set<string>(); return { out: trimmed(list, w => cut.add(w)), cut: [...cut] } }

  it('containers: one that is not public is kept before any that is', () => {
    const list = [...Array.from({ length: CONTAINERS_MAX + 5 }, () => FULL), { Names: ['/idle'], Labels: {}, Ports: [] }, { ...FULL, Names: ['/closed'], Labels: {} }]
    const { out, cut } = cutOf(list)
    expect([out.length, out[0].Names, cut]).toEqual([CONTAINERS_MAX, ['/closed'], ['containers']])
    expect(out.some(c => c.Names[0] === '/idle')).toBe(false)
  })
  it('labels and ports: its level and its address come before the others', () => {
    const many = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`p9m.x${i}`, 'v']))
    const { out: [c], cut } = cutOf([{ ...FULL, Labels: { ...many, 'p9m.access': 'owner' }, Ports: [...Array.from({ length: 300 }, (_, i) => ({ PrivatePort: i + 1, Type: 'udp' })), published(8080)] }])
    expect([Object.keys(c.Labels).length, c.Labels['p9m.access'], c.Ports.length, c.Ports[0]]).toEqual([LABELS_MAX, 'owner', PORTS_MAX, published(8080)])
    expect(cut.sort()).toEqual(['labels', 'ports'])
  })
  it('a published range of ports, 10000-20000, on IPv4 and IPv6: read, and the web port beside it is there', () => {
    const range = Array.from({ length: 10_001 }, (_, i) => ['0.0.0.0', '::'].map(IP => ({ IP, PrivatePort: 10_000 + i, PublicPort: 10_000 + i, Type: 'udp' }))).flat()
    const { out: [c], cut } = cutOf([{ ...FULL, Ports: [...range, published(8080)] }])
    expect([range.length, c.Ports.length, c.Ports[0], cut]).toEqual([20_002, PORTS_MAX, published(8080), ['ports']])
  })
  it('a long value: cut, and it does not read as another one', () => {
    const { out: [c], cut } = cutOf([{ ...FULL, Labels: { 'p9m.access': `public${' '.repeat(5000)}x`, 'p9m.description': 'é'.repeat(5000) } }])
    for (const v of Object.values(c.Labels)) { expect(Buffer.byteLength(v)).toBeLessThanOrEqual(VALUE_MAX); expect(v.endsWith('…')).toBe(true) }
    expect(c.Labels['p9m.description']).not.toContain('\ufffd')
    expect(cut).toEqual(['long labels'])
  })
  it('a value made to be slow to cut is not: every other sandbox waits meanwhile', () => {
    const slow = { ...FULL, Labels: { 'p9m.allow': `${'\ufffd'.repeat(21_000)}x${'y'.repeat(5000)}` } }
    const from = performance.now()
    const { out } = cutOf(Array.from({ length: 100 }, () => slow))
    expect(performance.now() - from).toBeLessThan(1000)
    expect(out.every(c => c.Labels['p9m.allow'].endsWith('…'))).toBe(true)
  })
  it('p9m.allow: a list over 4 KiB still lets its people in; over 64 KiB it is closed, not a shorter list', () => {
    const people = (n: number, pad: number) => Array.from({ length: n }, (_, i) => `${'a'.repeat(pad)}${i}@partner.example.org`)
    const read = (list: string[]) => { const { out: [c], cut } = cutOf([{ ...FULL, Labels: { 'p9m.access': 'invited', 'p9m.allow': list.join(',') } }]); return { label: c.Labels['p9m.allow'], cut } }
    const long = people(190, 20), got = read(long)
    expect(long.join(',').length).toBeGreaterThan(VALUE_MAX)
    expect([parseAllow(got.label), got.cut]).toEqual([{ allow: long, invalid: false }, []])
    // Few enough entries that only the size closes it
    const over = people(190, 400), closed = read(over)
    expect(over.join(',').length).toBeGreaterThan(ALLOW_MAX)
    expect(parseAllow(over.join(',')).invalid).toBe(false)
    expect([parseAllow(closed.label), closed.cut]).toEqual([{ allow: [], invalid: true }, ['long labels']])
  })
  it('what is not of its shape does not read as "nothing there": an error, so the last levels stay', () => {
    const port = published(80)
    for (const [what, c] of Object.entries({
      'a container': null, 'another container': 7, 'labels as a text': { ...FULL, Labels: 'p9m.access=owner' }, 'labels as a list': { ...FULL, Labels: ['p9m.access=owner'] },
      'ports as a text': { ...FULL, Ports: '80' }, 'ports as a record': { ...FULL, Ports: { 80: port } }, 'no port': { ...FULL, Ports: [port, null] },
      'a port as a text': { ...FULL, Ports: [{ ...port, PublicPort: '80' }] }, 'an address of no text': { ...FULL, Ports: [{ ...port, IP: 5 }] }, 'names as a text': { ...FULL, Names: '/web' },
    })) expect(() => trimmed([FULL, c]), what).toThrow('no list of containers')
    // As Docker gives a container that has none
    expect(trimmed([{ Names: ['/a'], Labels: null, Ports: null }])).toEqual([{ Names: ['/a'], Labels: {}, Ports: [] }])
  })
  it('a level that is no text is no level at all: the owner only, not the default', () => {
    for (const v of [1, null, ['public'], { a: 1 }]) expect(accessOfLabel(trimmed([{ ...FULL, Labels: { 'p9m.access': v } }])[0].Labels['p9m.access'], { APPS_ACCESS_DEFAULT: 'public' } as unknown as NodeJS.ProcessEnv)).toEqual({ access: 'owner', invalid: true })
  })
  it('a list made to be slow is refused before any work on it', () => {
    const lists: Record<string, unknown[]> = {
      containers: Array(1_000_000).fill(FULL),
      ports: [{ ...FULL, Ports: Array(1_000_000).fill(published(80)) }],
      labels: [{ ...FULL, Labels: Object.fromEntries(Array.from({ length: 300_000 }, (_, i) => [`p9m.x${i}`, ''])) }],
    }
    for (const [what, list] of Object.entries(lists)) {
      const from = performance.now()
      expect(() => trimmed(list), what).toThrow('too many')
      // The names of that many labels take their own time to list
      expect(performance.now() - from, what).toBeLessThan(what === 'labels' ? 2_000 : 200)
    }
  }, 60_000) // making them takes the most of it, on a busy machine seconds
})

describe('the web\'s rounds', () => {
  const ALL = Array.from({ length: 40 }, (_, i) => `p9m-s${i}`)
  const app = (access: string): InnerContainer => ({ Names: ['/web'], State: 'running', Labels: { 'p9m.access': access, 'p9m.subdomain': 'web', 'p9m.publish': 'true' }, Ports: [published(80)] })
  /** 40 running sandboxes behind an executor of the test's; down: whose Docker does not answer, or that nothing does */
  function server() {
    const s = { down: new Set<string>(), away: false, gone: false, asked: [] as string[], kept: 0, atOnce: 0, most: 0 }
    for (const n of ALL) sandbox(n)
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const raw = /^http:\/\/p9m-(.*)-socat:/.exec(url)![1]
      return Response.json({ proxies: [{ conf: { customDomains: [`${raw}-web.lvh.me`] } }] })
    }))
    setExecutorForTests({
      call: async (_c: Caller, op: OpName, a: { name?: string }) => {
        if (s.gone) throw Object.assign(new Error('connect ECONNREFUSED executor.sock'), { code: 'ECONNREFUSED' })
        if (op === 'sandboxes.list') return ALL.map(name => ({ name, owner: 'ann@x.test', status: 'running' }))
        if (op === 'sandbox.remember') s.kept++
        if (op !== 'inner.apps') return null
        s.asked.push(a.name!)
        s.most = Math.max(s.most, ++s.atOnce)
        await new Promise(r => setImmediate(r))
        s.atOnce--
        if (s.away) throw new InnerError('no web', a.name!)
        if (s.down.has(a.name!)) throw new InnerError('timeout', a.name!)
        return [app(Number(a.name!.slice(5)) % 2 ? 'domain' : 'public')]
      },
    } as unknown as Executor)
    return s
  }
  const guards = () => Object.fromEntries(Object.entries(traefikAccessConfig({ running: () => new Map(), grants: () => [], problem: () => null, certificates: () => false }).http.middlewares!).map(([k, v]) => [k, 'forwardAuth' in v ? 'asks' : 'open']))

  it('the round over 40 sandboxes goes on when one does not answer, and keeps that one\'s last apps', async () => {
    const s = server()
    const first = await refreshRunningLinks()
    expect(first.size).toBe(40)
    // One owner's, four at a time: one that drips its answer keeps neither theirs waiting nor another's
    expect([s.asked, s.most]).toEqual([ALL, 4])
    const before = guards()
    expect([before['access-p9m-s7'], before['access-p9m-s8']]).toEqual(['asks', 'open'])

    s.down.add('p9m-s7'); s.asked.length = 0
    const live = await refreshRunningLinks({}, first)
    expect(s.asked).toEqual(ALL)
    expect([...live].map(([n, l]) => [n, l.length])).toEqual(expect.arrayContaining(ALL.map(n => [n, 1])))
    // Never read since it runs: it is in no list, as one without apps would be
    expect((await refreshRunningLinks()).has('p9m-s7')).toBe(false)
    expect(rememberedAccess('p9m-s7')).toEqual({ 's7-web': 'domain' })
    expect(await appLinksForView('p9m-s7')).toMatchObject({ stale: true, links: [{ url: 's7-web.lvh.me', access: 'domain' }] })
    expect(guards()).toEqual(before)
  })

  it("the web's own connection for it is away: the round ends with the first ones, which waited 5 s, and every level stays", async () => {
    const s = server()
    await refreshRunningLinks()
    const before = guards()
    s.away = true; s.asked.length = 0
    await refreshRunningLinks()
    expect(s.asked).toEqual(ALL.slice(0, 4))
    expect(guards()).toEqual(before)
    s.away = false; s.asked.length = 0
    await refreshRunningLinks()
    expect(s.asked).toEqual(ALL)
  })

  it('a granted name keeps its router while its sandbox runs and cannot be read, whatever is away; not when it stopped, or has no app any more', async () => {
    const s = server(), names = (live: Map<string, never>) => Object.keys(traefikAccessConfig({ running: () => live, grants: n => n === 'p9m-s7' ? ['web'] : [], problem: () => null }).http.routers ?? {})
    let live = await refreshRunningLinks() as Map<string, never>
    const next = async () => names(live = await refreshRunningLinks({}, live) as Map<string, never>)
    expect(names(live)).toEqual(['appname_p9m-s7_web'])
    s.down.add('p9m-s7')
    expect(await next()).toEqual(['appname_p9m-s7_web'])
    s.away = true
    expect(await next()).toEqual(['appname_p9m-s7_web'])
    s.gone = true
    expect(await next()).toEqual(['appname_p9m-s7_web'])
    s.gone = s.away = false; s.down.clear()
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ proxies: [] })))
    expect(await next()).toEqual([])
    expect(names(await refreshRunningLinks({ running: async () => ALL.filter(n => n !== 'p9m-s7') }, new Map([['p9m-s7', [{ url: 's7-web.lvh.me', subdomain: 'web' }] as never]])) as Map<string, never>)).toEqual([])
  })

  it('the executor itself does not answer: every app keeps its level, its link and its place on the Hub; none opens', async () => {
    const s = server()
    await refreshRunningLinks()
    const states = async () => ALL.map(name => ({ name, owner: 'ann@x.test', status: 'running' })) as never
    const before = guards(), hub = (await hubEntries({ states })).map(e => e.id)
    expect(hub).toHaveLength(40)
    // Apps, levels, invited people and the Hub's list of each: what is on its way to the executor as it goes is lost, as before
    await vi.waitFor(() => expect(s.kept).toBe(4 * ALL.length))
    s.gone = true
    expect((await refreshRunningLinks()).size).toBe(0)
    forgetAppLinks(); forgetHubList()
    expect(await appLinksForView('p9m-s7')).toMatchObject({ stale: true, links: [{ url: 's7-web.lvh.me', access: 'domain' }] })
    expect((await hubEntries({ states })).map(e => e.id).sort()).toEqual(hub.sort())
    await expect(publicTcpPorts('p9m-s8')).rejects.toThrow('ECONNREFUSED')
    expect(guards()).toEqual(before)
  })
})
