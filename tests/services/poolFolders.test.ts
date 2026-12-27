import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

import { SAMPLE } from '../helpers/opSamples'

// What Docker says: each test sets it
const docker = vi.hoisted(() => ({ list: [] as unknown[] }))
vi.mock('../../services/dockerClient', () => ({ dockerode: () => ({
  listContainers: async () => docker.list,
  listNetworks: async () => [],
  getContainer: () => ({ inspect: async () => { throw Object.assign(new Error('no such container'), { statusCode: 404 }) } }),
}) }))
const compose = vi.hoisted(() => ({ up: vi.fn(async () => {}), start: vi.fn(async () => {}) }))
vi.mock('../../services/compose', async orig => ({ ...(await orig<object>()), composeUp: compose.up, composeStart: compose.start }))
vi.mock('../../services/appLinks', async orig => ({ ...(await orig<object>()), rememberedAccess: () => ({ 'x-web': 'public' }), rememberedAllow: () => null, freshAccess: async () => ({}) }))

import { traefikAccessConfig } from '../../services/appAccess/traefik'
import { decide } from '../../services/appAccess/decide'
import { forgetHosts } from '../../services/appAccess/hosts'
import { appCookieValue, APP_COOKIE } from '../../services/appAccess/sign'
import { startDevice } from '../../services/deviceAuth'
import { noteConnection, noteRefused, destinationsOf, waitingOf } from '../../services/egress/seen'
import { createSession } from '../../services/session'
import { sandboxFor, sandboxesFor } from '../../services/backup/access'
import { forgetContainerList } from '../../services/containerList'
import { deepSleepMeta } from '../../services/deepSleeping'
import { listManagedContainers } from '../../services/docker'
import { forgetGateways, freeEgressIp, gatewayAddresses, sandboxAt } from '../../services/egress/gateways'
import { ACCESS, checked, SYSTEM_OPS } from '../../services/executor/checks'
import { applyAll } from '../../services/executor/egress'
import { setExecutorForTests } from '../../services/executor/index'
import { listSandboxes } from '../../services/executor/list'
import { clearName } from '../../services/executor/nameOwners'
import type { Executor, OpName } from '../../services/executor/ops'
import { createRegistryToken } from '../../services/executor/registryToken'
import { noFolders } from '../../services/executor/refusedStarts'
import { sandboxOps } from '../../services/executor/sandboxOps'
import { basesInUse } from '../../services/executor/systemBase'
import type { Caller, SystemTask } from '../../services/executor/types'
import { validateGrants, grantContextOf } from '../../services/appNames'
import { hashPassword } from '../../services/passwordHash'
import { conflictingRawName, existingRawNames } from '../../services/sandboxNames'
import { allSandboxDirs, forgetSandboxDir, isNobodys, listSandboxDirs, ownerOfSandbox, POOL_DIR, POOL_MARKER, sandboxDir } from '../../services/sandboxPaths'
import { freeSubnet } from '../../services/sandboxSubnet'
import { resolveDockerHost, resolveTcpHost, sshSandboxOf } from '../../services/tcpRoutes'
import { findSandboxDirByHost, wakeByHost } from '../../services/wake'
import { otherPrefix } from '../../services/otherPrefix'

/** Ready, nobody's; given to bob; made for the pool and never given, its marker lost; alice's own */
const READY = 'p9m-a1b2c3', GIVEN = 'p9m-d4e5f6', LOST = 'p9m-g7h8i9', HERS = 'p9m-k3x9q2'
const KEY = `sha256.${'c'.repeat(64)}.165536.165536`
const AT = '2026-12-23T10:00:00.000Z'
let root = ''

function put(folder: string, name: string, owner: string, o: { given?: string; marker?: boolean; subnet?: string; egress?: string; base?: string } = {}): string {
  const dir = path.join(root, folder, name)
  fs.mkdirSync(dir, { recursive: true })
  const given = o.given ? `x-p9m:\n  owner: ${JSON.stringify(o.given)}\n  created_at: "${AT}"\n` : ''
  const net = o.subnet ? `networks:\n  default:\n    ipam:\n      config:\n        - subnet: ${o.subnet}\n` : ''
  const gate = o.egress ? `  egress:\n    networks:\n      egress-net:\n        ipv4_address: ${o.egress}\n` : ''
  fs.writeFileSync(path.join(dir, 'docker-compose.yml'), `${given}services:\n  sandbox:\n    labels:\n      p9m.owner: ${owner}\n      p9m.created_at: ${AT}\n      p9m.ssh: "true"\n${gate}${net}`)
  fs.writeFileSync(path.join(dir, 'instance-name'), name.slice(4))
  if (o.base) fs.writeFileSync(path.join(dir, 'base'), o.base)
  if (o.marker) fs.writeFileSync(path.join(dir, POOL_MARKER), JSON.stringify({ state: 'ready', key: 'k', madeAt: AT, failures: 0, error: '' }))
  return dir
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-pool-')).replace(/\\/g, '/')
  vi.stubEnv('SANDBOXES_DIR', root)
  vi.stubEnv('HOST_DOMAIN', 'lvh.me')
  vi.stubEnv('SANDBOX_SUBNET_POOL', '10.99.0.0/24')
  put('alice@x.test', HERS, 'alice@x.test')
  put(POOL_DIR, READY, 'p9m-pool', { marker: true, subnet: '10.99.0.0/28', egress: `${freeEgressIp()}` })
  put(POOL_DIR, GIVEN, 'p9m-pool', { given: 'bob@x.test' })
  put(POOL_DIR, LOST, 'p9m-pool')
  forgetSandboxDir(); forgetGateways(); forgetHosts(); forgetContainerList()
  compose.up.mockClear(); compose.start.mockClear()
})
afterEach(() => { setExecutorForTests(null); vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }) })

const names = (list: Array<{ name: string }>) => list.map(e => e.name).sort()

describe('whose a folder is', () => {
  it("listSandboxDirs gives alice's and bob's, not those that are nobody's; allSandboxDirs has all", () => {
    expect(listSandboxDirs().map(e => [e.name, e.owner]).sort()).toEqual([[GIVEN, 'bob@x.test'], [HERS, 'alice@x.test']])
    expect(allSandboxDirs().filter(e => e.nobodys).map(e => e.name).sort()).toEqual([READY, LOST])
    expect(names(allSandboxDirs())).toEqual([READY, GIVEN, LOST, HERS])
    expect(sandboxDir(READY)).toBe(`${root}/${POOL_DIR}/${READY}`)
  })
  it('ownerOfSandbox: null for a ready one, and its owner as soon as the marker is gone (nothing cached)', () => {
    const dir = sandboxDir(READY)!
    expect(ownerOfSandbox(READY)).toBeNull()
    expect(ownerOfSandbox(LOST)).toBeNull()
    expect(ownerOfSandbox('p9m-none')).toBeNull()
    expect([isNobodys(READY), isNobodys(GIVEN), isNobodys('p9m-none')]).toEqual([true, false, false])
    // As the hand-out does it: first the owner, then the marker goes
    fs.writeFileSync(`${dir}/docker-compose.yml`, `x-p9m:\n  owner: "eve@x.test"\n  created_at: "${AT}"\n${fs.readFileSync(`${dir}/docker-compose.yml`, 'utf8')}`)
    expect(ownerOfSandbox(READY)).toBeNull()
    expect(names(listSandboxDirs())).toEqual([GIVEN, HERS])
    fs.rmSync(`${dir}/${POOL_MARKER}`)
    expect(ownerOfSandbox(READY)).toBe('eve@x.test')
    expect(names(listSandboxDirs())).toEqual([READY, GIVEN, HERS])
  })
  it('a marker anywhere else means nothing: only Purgatorium writes into the folder Pool', () => {
    fs.writeFileSync(path.join(root, 'alice@x.test', HERS, POOL_MARKER), '{}')
    expect(ownerOfSandbox(HERS)).toBe('alice@x.test')
  })
})

describe('what a ready one has is taken', () => {
  it('its name, also as the start of another, and for an app name', () => {
    const raws = existingRawNames([])
    expect(raws.has('a1b2c3')).toBe(true)
    expect(conflictingRawName('a1b2c3-x', raws)).toBe('a1b2c3')
    expect(validateGrants(['a1b2c3-*'], grantContextOf(HERS))).toMatchObject({ error: expect.stringContaining('overlaps') })
  })
  it('its /28 and its egress address, which is known for its gateway', async () => {
    expect((await freeSubnet()).subnet).toBe('10.99.0.16/28')
    const [mine] = gatewayAddresses()
    expect(mine.name).toBe(READY)
    expect(freeEgressIp()).not.toBe(mine.ip)
    expect(sandboxAt(mine.ip)).toBe(READY)
  })
  it('a new never list goes to its gateway too', async () => {
    expect(await applyAll()).toEqual([])
    expect(fs.existsSync(path.join(root, POOL_DIR, READY, 'envoy.yaml'))).toBe(true)
  })
  it('its base', () => {
    fs.writeFileSync(path.join(root, POOL_DIR, READY, 'docker-compose.yml'), `o: lowerdir=/var/lib/docker/volumes/x_base_${KEY}/_data/etc\n`)
    expect(basesInUse().has(KEY)).toBe(true)
  })
  it('its prefix, and opt/sandboxes is not empty with it alone', async () => {
    expect(otherPrefix('other')).toContain(READY)
    fs.rmSync(path.join(root, 'alice@x.test'), { recursive: true })
    fs.rmSync(path.join(root, POOL_DIR, GIVEN), { recursive: true })
    forgetSandboxDir()
    docker.list = [{ Id: '1', State: 'running', Labels: { 'com.docker.compose.project': READY, 'com.docker.compose.service': 'sandbox' }, Mounts: [] }]
    expect(await noFolders(0)).toBeNull()
  })
})

describe("a ready one's addresses", () => {
  it('Traefik gets its access middleware with forwardAuth, also when its remembered access is public', () => {
    const { middlewares } = traefikAccessConfig({ certificates: () => false }).http
    expect(middlewares![`access-${READY}`]).toHaveProperty('forwardAuth')
    expect(middlewares![`access-${LOST}`]).toHaveProperty('forwardAuth')
    expect(middlewares![`access-${HERS}`]).toHaveProperty('headers')
  })
  it('what its gateway refuses is noted nowhere: it would pass to its later owner', () => {
    vi.stubEnv('EGRESS_SEEN_DIR', `${root}/egress`)
    for (const n of [READY, GIVEN]) { noteRefused(n, { host: 'evil.example' }, 'not-allowed'); noteConnection(n, { host: 'a.example', port: 443, sent: 1, received: 1 }) }
    expect([waitingOf(READY).length, destinationsOf(READY).length]).toEqual([0, 0])
    expect([waitingOf(GIVEN).length, destinationsOf(GIVEN).length]).toEqual([1, 1])
  })
  it('/activate for it: as for a name that is not there, the admin too', async () => {
    vi.stubEnv('SESSION_SECRET', 'test-secret')
    vi.stubEnv('PUBLIC_URL', 'https://p9m.lvh.me')
    const [get, post] = [(await import('../../routes/activate/GET')).default, (await import('../../routes/activate/POST')).default]
    const cookie = `__Host-p9m_session=${createSession('boss@x.test', 'admin')}`
    const ask = async (sandbox: string) => {
      const code = startDevice({ sandbox }).user_code
      const page = await get(new Request(`https://p9m.lvh.me/activate?code=${code}`, { headers: { cookie } }))
      const sent = await post(new Request('https://p9m.lvh.me/activate', { method: 'POST', body: new URLSearchParams({ code, decision: 'approve' }), headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://p9m.lvh.me', cookie } }))
      return [page.status, (await page.text()).replaceAll(sandbox, 'NAME'), sent.status, await sent.text()]
    }
    const got = await ask('a1b2c3')
    expect(got[1]).toContain('You have no sandbox named NAME')
    expect([got[0], got[2]]).toEqual([403, 403])
    expect(got).toEqual(await ask('nosuch'))
  })
  it('an app host of it: 404 for no cookie, a user and the admin', async () => {
    const host = 'a1b2c3-web.lvh.me'
    const cookie = (sub: string, role: 'user' | 'admin') => `${APP_COOKIE}=${appCookieValue(host, { sub, role }, Date.now(), 3600, Date.now())}`
    for (const c of ['', cookie('bob@x.test', 'user'), cookie('admin', 'admin')]) {
      expect(await decide({ host, proto: 'https', uri: '/', cookie: c })).toEqual({ status: 404, headers: {} })
    }
  })
  it('a visit, the TCP gateway, SSH and Docker: not found, and nothing starts', async () => {
    const call = vi.fn(async () => null)
    setExecutorForTests({ call } as unknown as Executor)
    expect(findSandboxDirByHost('a1b2c3-web.lvh.me')).toBeNull()
    expect(findSandboxDirByHost('d4e5f6-web.lvh.me')).toBe(GIVEN)
    expect(await wakeByHost('a1b2c3-web.lvh.me')).toEqual({ result: 'not_found' })
    expect(await resolveTcpHost('a1b2c3-shell-tcp.lvh.me')).toBeNull()
    expect(sshSandboxOf('a1b2c3-shell-tcp.lvh.me')).toBeNull()
    expect(await resolveDockerHost('a1b2c3-docker.lvh.me')).toBeNull()
    expect(call).not.toHaveBeenCalled()
  })
})

describe('the executor', () => {
  const ADMIN: Caller = { sub: 'boss@x.test', role: 'admin', via: 'session' }
  const inner = () => {
    const did = vi.fn(async () => null)
    return { did, exec: checked({ call: did, shell: did, innerShell: did, download: did, upload: did, logs: did } as unknown as Executor, {
      allowedRuntimes: () => ['sysbox'], templates: () => ['empty'], hostLimits: async () => ({ cpus: 8, memory: 2 ** 34 }),
      userMax: () => ({ cpus: 8, memory: 2 ** 34 }), defaultLimits: () => ({ cpus: 2, memory: 2 ** 32 }), mountRoots: () => ['/srv'], mountsNow: () => [],
    }) }
  }
  const about = (op: OpName) => JSON.parse(JSON.stringify(SAMPLE[op]).replaceAll('p9m-a"', `${READY}"`)) as Record<string, unknown>
  const named = (Object.keys(ACCESS) as OpName[]).filter(op => ['named', 'names'].includes(ACCESS[op]) || (ACCESS[op] === 'admin' && 'name' in about(op)))
  const byTask = (Object.keys(SYSTEM_OPS) as SystemTask[]).filter(t => t !== 'follow-up')
    .flatMap(t => SYSTEM_OPS[t].filter(op => 'name' in about(op) || 'names' in about(op)).map(op => [t, op] as const))

  it.each(named)('%s on a ready one as the admin: not found, the operation is not called', async op => {
    const { exec, did } = inner()
    await expect(exec.call(ADMIN, op, about(op) as never)).rejects.toThrow(`Sandbox not found: ${READY}`)
    expect(did).not.toHaveBeenCalled()
  })
  it.each(byTask)('nor may the system task %s: %s', async (task, op) => {
    const { exec, did } = inner()
    await expect(exec.call({ sub: 'system', role: 'system', via: 'system', task }, op, about(op) as never)).rejects.toThrow(`Sandbox not found: ${READY}`)
    expect(did).not.toHaveBeenCalled()
  })
  it('no shell, files or logs of it either', async () => {
    const { exec, did } = inner()
    await expect(exec.shell(ADMIN, READY, { cols: 80, rows: 24 })).rejects.toThrow('not found')
    await expect(exec.innerShell(ADMIN, READY, { container: 'c', cols: 80, rows: 24 })).rejects.toThrow('not found')
    await expect(exec.download(ADMIN, READY, '/root/a')).rejects.toThrow('not found')
    await expect(exec.upload(ADMIN, READY, '/root/a', null as never)).rejects.toThrow('not found')
    await expect(exec.logs(ADMIN, READY, {} as never, new AbortController().signal)).rejects.toThrow('not found')
    expect(did).not.toHaveBeenCalled()
  })
  it('its name is none the admin could free, and is not said to be a sandbox', async () => {
    await expect(clearName('a1b2c3')).rejects.toMatchObject({ status: 404 })
    await expect(clearName('d4e5f6')).rejects.toMatchObject({ status: 409 })
  })
  it('its backups: no such sandbox', () => {
    const admin = { kind: 'principal', p: ADMIN } as never
    expect(names(sandboxesFor(admin))).toEqual([GIVEN, HERS])
    expect(() => sandboxFor(admin, READY, 'see')).toThrow('no such sandbox')
  })
  it('Back up now: the route answers 404 to the admin, as for a name that is not there', async () => {
    vi.stubEnv('ADMIN_TOKEN', 'admin-secret')
    vi.stubEnv('BACKUP_REPOSITORY', 's3:https://s3.example.test/bucket')
    vi.stubEnv('BACKUP_PASSWORD', 'a-long-enough-password')
    const { default: post } = await import('../../routes/sandboxes/[name]/backups/POST')
    const ask = async (name: string) => {
      const res = await post(new Request(`http://localhost/sandboxes/${name}/backups`, { method: 'POST', headers: { authorization: 'Bearer admin-secret' } }))
      return [res.status, JSON.stringify(await res.json()).replaceAll(name, 'NAME')]
    }
    const none = await ask('p9m-nosuch')
    expect(none[0]).toBe(404)
    expect(none[1]).not.toContain('Not found"') // that would be: backups are off
    expect(await ask(READY)).toEqual(none)
  })
  it('its registry password opens nothing, also were there one', async () => {
    fs.writeFileSync(path.join(root, POOL_DIR, READY, 'registry.hash'), await hashPassword('secret'))
    fs.writeFileSync(path.join(root, POOL_DIR, GIVEN, 'registry.hash'), await hashPassword('secret'))
    const token = createRegistryToken({ key: () => ({ privateKey: (globalThis as { __k?: never }).__k!, kid: 'k' }) as never })
    const ask = (user: string) => token({ sub: 'system', role: 'system', via: 'system', task: 'registry' }, { want: [], password: { user, password: 'secret' } })
    expect(await ask('a1b2c3')).toEqual({ refused: 'password' })
    // The given one's is right: it gets as far as the signature, which this test has no key for
    await expect(ask('d4e5f6')).rejects.toThrow()
  })
  it('a visit and a start by the executor itself start nothing', async () => {
    docker.list = []
    expect(await sandboxOps.wakeSandbox(READY)).toEqual({ result: 'not_found' })
    await expect(sandboxOps.startSandbox(READY)).rejects.toThrow(`Sandbox not found: ${READY}`)
    expect(compose.up).not.toHaveBeenCalled()
    expect(compose.start).not.toHaveBeenCalled()
  })
})

describe("Docker's list", () => {
  const container = (name: string, owner: string) => ({ Id: name, Names: [`/${name}`], State: 'running', Status: 'Up 1 minute', Labels: { 'p9m.managed': 'true', 'p9m.name': name, 'p9m.owner': owner, 'p9m.created_at': AT } })
  beforeEach(() => { docker.list = [container(HERS, 'alice@x.test'), container(READY, 'p9m-pool'), container(GIVEN, 'p9m-pool'), container(LOST, 'p9m-pool'), container('p9m-left00', 'p9m-pool')] })

  it("is without those that are nobody's, one without a folder too; with { nobodys: true } all are there", async () => {
    expect(names(await listManagedContainers())).toEqual([GIVEN, HERS])
    expect(names(await listManagedContainers({ nobodys: true }))).toEqual([READY, GIVEN, LOST, HERS, 'p9m-left00'])
  })
  it('a ready one asked for by its name is not there, neither as one in deep sleep', async () => {
    expect(await listSandboxes(READY)).toEqual([])
    expect(deepSleepMeta(READY)).toBeNull()
    docker.list = []
    forgetContainerList()
    expect(await listSandboxes(READY)).toEqual([])
    expect(names(await listSandboxes())).toEqual([GIVEN, HERS])
  })
})

it("only what must know that a name, an address or a base is taken asks for those that are nobody's", () => {
  const services = path.join(__dirname, '../../services'), top = path.join(services, '..')
  const files = ['services', 'routes'].flatMap(d => fs.readdirSync(path.join(top, d), { recursive: true }).map(f => `${d}/${String(f).replace(/\\/g, '/')}`)).filter(f => f.endsWith('.ts'))
  expect([...files, 'server.ts'].filter(f => fs.readFileSync(path.join(top, f), 'utf8').includes('allSandboxDirs')).sort()).toEqual([
    'services/appAccess/traefik.ts', 'services/appNames.ts', 'services/egress/gateways.ts', 'services/executor/egress.ts', 'services/executor/holders.ts', 'services/executor/otherInstall.ts', 'services/executor/pool/keep.ts', 'services/executor/pool/marker.ts', 'services/executor/refusedStarts.ts',
    'services/executor/systemBase.ts', 'services/otherPrefix.ts', 'services/sandboxNames.ts', 'services/sandboxPaths.ts', 'services/sandboxSubnet.ts',
  ])
})
