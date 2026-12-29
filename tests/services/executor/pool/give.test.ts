import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { clean, d, fakeTime, mocks, POOL, root, run, text } from '../../../helpers/poolDocker'

vi.mock('../../../../services/dockerClient', () => mocks.dockerClient())
vi.mock('../../../../services/docker', orig => mocks.docker(orig))
vi.mock('../../../../services/compose', orig => mocks.compose(orig))
vi.mock('../../../../services/project', orig => mocks.project(orig))
vi.mock('../../../../services/executor/ownFolders', () => mocks.ownFolders())
vi.mock('../../../../services/executor/systemBase', orig => mocks.systemBase(orig))
vi.mock('../../../../services/egress/gateways', orig => mocks.gateways(orig))
vi.mock('../../../../services/sysboxVersion', orig => mocks.sysboxVersion(orig))
vi.mock('../../../../services/kataVersion', orig => mocks.kataVersion(orig))
vi.mock('../../../../services/gvisorVersion', async orig => ({ ...(await orig<object>()), gvisorVersion: async () => null }))
vi.mock('../../../../services/qemuHost', orig => mocks.qemuHost(orig))
vi.mock('../../../../services/wake', async orig => ({ ...(await orig<object>()), primeSablierSession: async () => true }))
// Real certificates, beside all the other suites
vi.setConfig({ testTimeout: 60_000 })
const quota = vi.hoisted(() => ({ full: false }))
vi.mock('../../../../services/quota', async orig => ({ ...(await orig<object>()), reserveSandboxSlot: async () => quota.full ? { ok: false, scope: 'user', limit: 1 } : { ok: true, release: () => {} } }))

const { dropPoolSandbox, makeReady, readMarker } = await import('../../../../services/executor/pool/marker')
const give = await import('../../../../services/executor/pool/give')
const { poolSpec } = await import('../../../../services/executor/pool/spec')
const { sandboxOps } = await import('../../../../services/executor/sandboxOps')
const { inProcessOps } = await import('../../../../services/executor/inProcess')
const names = await import('../../../../services/executor/nameOwners')
const { poolKey } = await import('../../../../services/executor/pool/key')
const { _resetDefaultRuntime } = await import('../../../../services/defaultRuntime')
const { announcedForTests } = await import('../../../../services/executor/events')
const { identityOf } = await import('../../../../services/sandboxIdentity')
const { allSandboxDirs, forgetSandboxDir, isNobodys, ownerOfSandbox } = await import('../../../../services/sandboxPaths')
const { ownerKeysOf } = await import('../../../../services/sandboxKeys')

const OWNERS = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIIMj0mJtT4bkI4VbHy8k2nQxT5b1Y3n9oXbq7Yw0abc ann'
const EXTRA = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILQbLq+klAOn7bvdZ+bf7t83dWYc3AfKM/YVFsjF6tLa extra'
const ANN = 'a$b@x.test'
const ARGS = { owner: ANN, innerStack: false, template: 'empty', runtime: 'sysbox', ownerKeys: [OWNERS] }
const create = (more: object = {}) => run(sandboxOps.createSandbox({ ...ARGS, ...more }))
const dirOf = (name: string) => `${POOL}/${name}`
/** Ready ones, oldest first, as the pool's round makes them */
const ready = async (n: number) => {
  const all: string[] = []
  for (let i = 0; i < n; i++) { const name = await run(makeReady('k')); give.addReady(name); all.push(name) }
  return all
}
/** What is dropped in the background has gone */
const settled = async (left: string[] = []) => { for (let i = 0; i < 200 && fs.readdirSync(POOL).join() !== left.join(); i++) await run(new Promise(r => setTimeout(r, 1))) }
/** Everything of it is one owner's */
const whole = (dir: string, owner = ANN) => {
  expect(identityOf(text(dir)).owner).toBe(owner)
  expect(text(dir, 'authorized_keys').split('\n')).toEqual([OWNERS, text(dir, 'ssh-key.pub').trim(), ''])
  expect(text(dir, 'ssh-key')).toMatch(/^-----BEGIN OPENSSH PRIVATE KEY-----[\s\S]+-----END OPENSSH PRIVATE KEY-----\n$/)
  expect(text(dir, 'incarnation')).toMatch(/^[0-9a-f-]{36}\n$/)
  expect(text(dir, 'registry.hash')).toMatch(/^[0-9a-f]+:[0-9a-f]+$/)
}
let log = vi.spyOn(console, 'log')

beforeEach(() => {
  fakeTime(); clean(); forgetSandboxDir(); quota.full = false
  for (const n of give.readyNow()) give.takeOut(n)
  give.connectPool({ key: async () => 'k' })
  log = vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })
afterAll(() => { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }) })

describe('a create without a name', () => {
  it('gives a ready one: owner, creation time, keys, a new incarnation; the marker is gone; the same answer fields as an ordinary create', async () => {
    const [name] = await ready(1), dir = dirOf(name), before = text(dir)
    // Its Docker runs already: that is the one thing its answer does not say
    const { docker_starting, ...made } = await create({ rawName: 'other' })
    expect(docker_starting).toBe(true)
    vi.setSystemTime(Date.now() + 3_600_000)
    const at = Date.now(), got = await create()
    expect(got.name).toBe(name)
    expect(Object.keys(got).sort()).toEqual(Object.keys(made).sort())
    expect({ ...got, name: 0, run: 0, ca_cert: 0, client_cert: 0, client_key: 0, registry_username: 0, registry_password: 0, ssh_private_key: 0 })
      .toEqual({ ...made, name: 0, run: 0, ca_cert: 0, client_cert: 0, client_key: 0, registry_username: 0, registry_password: 0, ssh_private_key: 0 })
    whole(dir)
    expect([got.ssh_private_key, got.ca_cert, got.client_cert, got.client_key, `${got.run.incarnation}\n`, `p9m-${got.registry_username}`])
      .toEqual([text(dir, 'ssh-key'), text(dir, 'certs/client/ca.pem'), text(dir, 'certs/client/cert.pem'), text(dir, 'certs/client/key.pem'), text(dir, 'incarnation'), name])
    const { verifyPassword } = await import('../../../../services/passwordHash')
    expect(await verifyPassword(got.registry_password, text(dir, 'registry.hash'))).toBe(true)
    // The compose file has the block more, and nothing else changed: its containers are not made anew
    expect(text(dir).replace(/^x-p9m:\n( .*\n)+/, '')).toBe(before)
    expect(Date.parse(identityOf(text(dir)).createdAt)).toBeGreaterThanOrEqual(at)
    expect([fs.existsSync(`${dir}/pool.json`), isNobodys(name), ownerOfSandbox(name), text(dir, 'extras.json')]).toEqual([false, false, ANN, '{}'])
    // What an ordinary one has, no more and no less
    expect(fs.readdirSync(dir).sort()).toEqual(fs.readdirSync(`${root}/sb/a_b@x.test/${made.name}`).sort())
    expect((await announcedForTests(null)).filter(e => e.name === name)).toEqual([expect.objectContaining({ kind: 'sandbox.started', ...got.run })])
    expect(give.readyNow()).toEqual([])
    expect(log.mock.calls.map(c => String(c[0])).filter(l => l.includes(name))).toContainEqual(expect.stringMatching(/^\[create\] \S+ given in [\d.]+ s: /))
    // The name is its owner's, also once it is removed
    expect(() => names.refuseOthersName(got.registry_username, 'bob@x.test')).toThrow()
  })
  it('two creates at once, two ready: two different names; one ready: one given, one made', async () => {
    const two = await ready(2)
    const both = await run(Promise.all([sandboxOps.createSandbox(ARGS), sandboxOps.createSandbox({ ...ARGS, owner: 'bob@x.test' })]))
    expect(both.map(b => b.name)).toEqual(two)
    expect(two.map(n => ownerOfSandbox(n))).toEqual([ANN, 'bob@x.test'])
    const [one] = await ready(1)
    const more = await run(Promise.all([sandboxOps.createSandbox(ARGS), sandboxOps.createSandbox({ ...ARGS, owner: 'bob@x.test' })]))
    expect(more[0].name).toBe(one)
    expect([more[1].name === one, ownerOfSandbox(more[1].name), fs.existsSync(dirOf(more[1].name))]).toEqual([false, 'bob@x.test', false])
  })
  it('the inspect is held; addReady and a removal come, then a second create: it gets another one, and the first\'s files have one owner', async () => {
    const [one, two] = await ready(2)
    let go!: () => void
    const held = new Promise<void>(r => { go = r })
    d.onList = async n => { if (n === one) await held }
    const first = sandboxOps.createSandbox(ARGS)
    await new Promise(r => setImmediate(r))
    expect(readMarker(dirOf(one))!.state).toBe('claimed')
    give.addReady(one)
    expect(give.readyNow()).toEqual([two])
    // The round may not take it apart either
    await expect(dropPoolSandbox(one)).rejects.toThrow(/being given/)
    const second = await create({ owner: 'bob@x.test' })
    go()
    expect([(await run(first)).name, second.name]).toEqual([one, two])
    whole(dirOf(one))
    whole(dirOf(two), 'bob@x.test')
    // Given once, never again
    give.addReady(one)
    expect(give.readyNow()).toEqual([])
  })
  it.each([
    ['a name', { rawName: 'mine' }, /a name/], ['another runtime', { runtime: 'kata' }, /runtime/], ['the starter template', { template: 'starter' }, /template/],
    ['other cpus', { limits: { cpus: 0.5, memory: 4 * 1024 ** 3 } }, /cpus/], ['other memory', { limits: { cpus: 1, memory: 2 ** 30 } }, /memory/],
    ['another idle_timeout', { idleTimeout: '15m' }, /idle_timeout/], ['another deep_sleep_after', { deepSleepAfter: 'off' }, /deep_sleep_after/], ['a starter stack', { innerStack: true }, /starter stack/],
    ['a host folder', { mounts: [{ host: '/srv/a', target: '/mnt/a', readonly: true }] }, /a host folder/],
    ['a disk limit', { disk: 50 * 1024 ** 3 }, /a disk limit of its own/],
  ])('%s: an ordinary create, and the log says why', async (_w, more, why) => {
    const [name] = await ready(1)
    if ('innerStack' in more || 'mounts' in more) expect(give.whyNotReady({ ...ARGS, ...more } as never, await poolSpec())).toMatch(why)
    else {
      const got = await create(more)
      expect(got.name).not.toBe(name)
      expect(log.mock.calls.map(c => String(c[0])).find(l => l.startsWith(`[create] ${got.name} made in`))).toMatch(new RegExp(`, not from the pool: .*${why.source}`))
    }
    expect([readMarker(dirOf(name))!.state, give.readyNow()]).toEqual(['ready', [name]])
  })
  it('a restore job: never a ready one; its defaults named in the request, and an owner whose times are not cut: as they are written', async () => {
    const spec = await poolSpec(), a = { owner: ANN, innerStack: false, template: 'empty', runtime: 'sysbox' }
    expect(give.whyNotReady({ ...a, restoreJob: 'j' }, spec)).toMatch(/restore/)
    // None named: the server's, not the pool's
    vi.stubEnv('DEFAULT_TEMPLATE', 'starter')
    expect(give.whyNotReady({ ...a, template: undefined }, spec)).toMatch(/template/)
    vi.stubEnv('DEFAULT_TEMPLATE', '')
    expect(give.whyNotReady({ ...a, limits: spec.limits, idleTimeout: '30m', deepSleepAfter: '7d' }, spec)).toBeNull()
    vi.stubEnv('SANDBOX_MAX_IDLE_TIMEOUT', '10m')
    const cut = await poolSpec()
    expect(cut.idleTimeout).toBe('10m')
    expect([give.whyNotReady(a, cut), give.whyNotReady({ ...a, owner: 'admin' }, cut)]).toEqual([null, expect.stringMatching(/idle_timeout/)])
    vi.stubEnv('SANDBOX_MAX_IDLE_TIMEOUT', '')
  })
  it("ssh_keys given: they and the owner's keys are in authorized_keys, and nothing else but the generated one", async () => {
    const [name] = await ready(1)
    await create({ sshKeys: [EXTRA] })
    expect(text(dirOf(name), 'authorized_keys')).toBe(`${OWNERS}\n${EXTRA}\n${text(dirOf(name), 'ssh-key.pub')}`)
    expect(text(dirOf(name), 'ssh-extra-keys')).toBe(`${EXTRA}\n`)
  })
  it('authorized_keys keeps its inode', async () => {
    const [name] = await ready(1), was = fs.statSync(`${dirOf(name)}/authorized_keys`).ino
    expect((await create()).name).toBe(name)
    expect(fs.statSync(`${dirOf(name)}/authorized_keys`).ino).toBe(was)
  })
  it('a container of it does not run, or is gone, or its key is an old one: it is dropped, the next one is given; none: an ordinary create', async () => {
    const [stopped, lacks, old, good] = await ready(4)
    d.containers.get(stopped)![1].state = 'exited'
    d.containers.set(lacks, d.containers.get(lacks)!.slice(0, 3))
    fs.writeFileSync(`${dirOf(old)}/pool.json`, JSON.stringify({ ...readMarker(dirOf(old)), key: 'older' }))
    expect((await create()).name).toBe(good)
    await settled([good])
    expect(fs.readdirSync(POOL)).toEqual([good])
    const [last] = await ready(1)
    d.containers.get(last)![0].state = 'paused'
    expect(fs.existsSync(`${root}/sb/a_b@x.test/${(await create()).name}`)).toBe(true)
    await settled([good])
    expect(d.containers.has(last)).toBe(false)
  })
  it('the pool is off: nothing is looked at, and the log is as before', async () => {
    give.connectPool(null)
    const got = await create()
    expect(d.asked).toBe(0)
    expect(log.mock.calls.map(c => String(c[0])).find(l => l.includes(got.name))).not.toMatch(/pool/)
  })
})

describe('gVisor was installed: it is the default now', () => {
  afterEach(() => { vi.stubEnv('DEFAULT_RUNTIME', 'sysbox'); d.runtimes = ['runc', 'sysbox-runc', 'kata']; _resetDefaultRuntime() })
  it('a ready one of the default before is not given out: an ordinary create follows', async () => {
    vi.stubEnv('DEFAULT_RUNTIME', 'auto'); _resetDefaultRuntime()
    give.connectPool({ key: poolKey })
    const ready = async () => { const name = await run(makeReady(await run(poolKey()))); give.addReady(name); return name }
    const same = await ready()
    expect((await create({ runtime: undefined })).name).toBe(same)
    const old = await ready()
    d.runtimes = ['runc', 'sysbox-runc', 'kata', 'gvisor']; _resetDefaultRuntime()
    const got = await create({ runtime: undefined })
    expect(got.name).not.toBe(old)
    expect(identityOf(text(`${root}/sb/a_b@x.test/${got.name}`)).owner).toBe(ANN)
    expect(text(`${root}/sb/a_b@x.test/${got.name}`)).toContain('runtime: gvisor')
  })
})

describe('a VM shows the keys it has just read as they were for a while', () => {
  const inVm = (runtime: string) => { vi.stubEnv('DEFAULT_RUNTIME', runtime); vi.stubEnv('ALLOWED_RUNTIMES', 'kata,qemu') }
  afterEach(() => { vi.stubEnv('DEFAULT_RUNTIME', 'sysbox'); vi.stubEnv('ALLOWED_RUNTIMES', undefined) })
  /** The old keys until this long after they were changed */
  const late = (ms: number) => {
    let changed = 0
    d.guest = (_n, dir) => { const now = text(dir, 'authorized_keys'); if (now && !changed) changed = Date.now(); return Date.now() - changed >= ms ? now : '' }
  }
  it.each(['kata', 'qemu'])('%s: 0.8 s late: the answer comes once it shows the new ones', async runtime => {
    inVm(runtime)
    const [name] = await ready(1)
    late(800)
    const at = Date.now(), got = await create({ runtime })
    expect(got.name).toBe(name)
    expect(Date.now() - at).toBeGreaterThanOrEqual(800)
    expect(new Set(d.execs)).toEqual(new Set([`${name} cat /etc/instance/authorized_keys`]))
    expect(d.execs.length).toBeGreaterThan(2)
    whole(dirOf(name))
  })
  it.each(['kata', 'qemu'])('%s: not within 3 s, or it cannot be asked: that one is dropped, and the create answers with another name', async runtime => {
    inVm(runtime)
    for (const broken of [() => late(4000), () => { d.guest = () => { throw new Error('no such process') } }]) {
      const [name] = await ready(1)
      broken()
      const got = await create({ runtime })
      expect(got.name).not.toBe(name)
      expect(fs.existsSync(`${root}/sb/a_b@x.test/${got.name}`)).toBe(true)
      await settled()
      expect([fs.readdirSync(POOL), d.containers.has(name)]).toEqual([[], false])
    }
  })
  it('its marker says claimed as long as that takes', async () => {
    inVm('kata')
    const [name] = await ready(1), states = new Set<string | undefined>()
    late(800)
    const shows = d.guest!
    d.guest = (n, dir) => { states.add(readMarker(dir)?.state); return shows(n, dir) }
    expect((await create({ runtime: 'kata' })).name).toBe(name)
    expect([...states]).toEqual(['claimed'])
  })
  it('gvisor has a kernel of its own too: its keys are looked for in it', async () => {
    d.guest = () => 'keys'
    const seen = give.keysSeen('p9m-a', 'gvisor', 'keys')
    expect(seen).not.toBeNull()
    await seen
    expect(d.execs).toEqual(['p9m-a cat /etc/instance/authorized_keys'])
  })
  it('keys that do not come: the error is the sandbox\'s, whatever its kernel is', async () => {
    vi.useRealTimers() // no create goes on here that would move the clock
    d.guest = () => 'old keys'
    await expect(give.keysSeen('p9m-a', 'gvisor', 'keys')).rejects.toThrow(/^the sandbox does not have the owner's keys after 3 s/)
  })
  it('the pool is made for gvisor', async () => {
    expect((await import('../../../../services/executor/pool/runtimes')).POOL_RUNTIMES).toContain('gvisor')
  })
  it.each(['sysbox', 'sysbox-vm'])('%s is no VM of its own: nothing is asked in it', runtime => {
    expect(give.keysSeen('p9m-x', runtime, 'keys')).toBeNull()
    expect(d.execs).toEqual([])
  })
})

describe('an error on the way', () => {
  const failing = (op: 'renameSync' | 'fsyncSync' | 'unlinkSync' | 'writeFileSync', when: (...a: unknown[]) => boolean) => {
    const as = fs[op] as (...a: unknown[]) => unknown
    let once = false
    vi.spyOn(fs, op).mockImplementation(((...a: unknown[]) => { if (!once && when(...a)) { once = true; throw new Error('ENOSPC') } return as(...a) }) as never)
  }
  it.each([
    ['1, the marker', (n: string) => failing('renameSync', (_a, b) => b === `${dirOf(n)}/pool.json`)],
    ['2, the look at Docker', (n: string) => { d.onList = async w => { if (w === n && !fs.readFileSync(`${dirOf(n)}/pool.json`, 'utf8').includes('dropping')) throw new Error('Docker is away') } }],
    ['3, its owner', (n: string) => failing('renameSync', (_a, b) => b === `${dirOf(n)}/docker-compose.yml`)],
    ['3, its keys', (n: string) => failing('writeFileSync', a => a === `${dirOf(n)}/registry.hash`)],
    ['5, on the disk', (n: string) => { const ino = fs.statSync(`${dirOf(n)}/authorized_keys`).ino; failing('fsyncSync', fd => fs.fstatSync(fd as number).ino === ino) }],
    ['6, the commit', (n: string) => failing('unlinkSync', a => a === `${dirOf(n)}/pool.json`)],
  ])('in step %s: the create still answers with another name, and that one is dropped', async (_w, set) => {
    const [name] = await ready(1)
    set(name)
    const got = await create()
    expect(got.name).not.toBe(name)
    expect(fs.existsSync(`${root}/sb/a_b@x.test/${got.name}`)).toBe(true)
    await settled()
    expect([fs.readdirSync(POOL), d.containers.has(name)]).toEqual([[], false])
    // Not its name's owner: nobody had it
    expect(() => names.refuseOthersName(name.replace('p9m-', ''), 'bob@x.test')).not.toThrow()
    expect((await announcedForTests(null)).some(e => e.name === name)).toBe(false)
  })
  it('the key cannot be worked out: every ready one stays, and an ordinary create follows', async () => {
    const two = await ready(2)
    const said = vi.spyOn(console, 'log')
    give.connectPool({ key: async () => { throw new Error('the template cannot be read') } })
    expect(two).not.toContain((await create()).name)
    expect([give.readyNow(), two.map(n => readMarker(dirOf(n))!.state)]).toEqual([two, ['ready', 'ready']])
    expect(said.mock.calls.join('\n')).toContain('the template cannot be read')
    give.connectPool({ key: async () => 'k' })
    expect((await create()).name).toBe(two[0])
  })
  it('its name cannot be claimed: the ready one stays, and an ordinary create follows', async () => {
    const [name] = await ready(1)
    failing('renameSync', (_a, b) => String(b).endsWith('/data/sandbox-names.json') || /names?[^/]*\.json$/.test(String(b)))
    expect((await create()).name).not.toBe(name)
    expect([readMarker(dirOf(name))!.state, give.readyNow()]).toEqual(['ready', [name]])
    vi.restoreAllMocks()
    expect((await create()).name).toBe(name)
  })
  it("its name is somebody's (a hand-out was cut short right after it): it goes, and an ordinary create follows", async () => {
    const [name] = await ready(1)
    names.claimName(name.slice(4), 'bob@x.test')
    const got = await create()
    expect(got.name).not.toBe(name)
    expect(give.readyNow()).toEqual([])
    for (let i = 0; i < 200 && fs.existsSync(dirOf(name)); i++) await run(new Promise(r => setTimeout(r, 1)))
    expect([fs.existsSync(dirOf(name)), d.containers.has(name)]).toEqual([false, false])
  })
  /** The marker is gone, but its folder's sync fails: after a power cut it could be back */
  const commitNotOnDisk = (dir: string) => { const ino = fs.statSync(dir).ino; failing('fsyncSync', fd => fs.fstatSync(fd as number).ino === ino && !fs.existsSync(`${dir}/pool.json`)) }
  it("the commit is not on the disk for sure: it is not given, its marker is back before anything else is done, and it is dropped", async () => {
    const [name] = await ready(1), dir = dirOf(name), seen: unknown[] = []
    commitNotOnDisk(dir)
    d.onList = async n => { if (n === name) seen.push(readMarker(dir)?.state) }
    const got = await create()
    expect(got.name).not.toBe(name)
    expect(isNobodys(name) || !fs.existsSync(dir)).toBe(true)
    await settled()
    expect([seen.includes(undefined), fs.existsSync(dir), d.containers.has(name)]).toEqual([false, false, false])
    expect(() => names.refuseOthersName(name.slice(4), 'bob@x.test')).not.toThrow()
    expect((await announcedForTests(null)).some(e => e.name === name)).toBe(false)
  })
  it('... and the marker cannot be put back either: nobody is told of it, but it stays whole, and the name its owner\'s', async () => {
    const [name] = await ready(1), dir = dirOf(name), rename = fs.renameSync
    const said = vi.spyOn(console, 'error').mockImplementation(() => {})
    commitNotOnDisk(dir)
    vi.spyOn(fs, 'renameSync').mockImplementation((a, b) => { if (b === `${dir}/pool.json` && !fs.existsSync(b)) throw new Error('ENOSPC'); rename(a, b) })
    expect((await create()).name).not.toBe(name)
    await run(new Promise(r => setTimeout(r, 50)))
    whole(dir)
    expect([ownerOfSandbox(name), d.containers.has(name)]).toEqual([ANN, true])
    expect(() => names.refuseOthersName(name.slice(4), 'bob@x.test')).toThrow()
    expect(said.mock.calls.map(c => String(c[0]))).toContainEqual(expect.stringMatching(new RegExp(`${name} .*its owner's`)))
  })
  it('the answer is lost after the commit: it is in its owner\'s list, whole, and the next create gives another one', async () => {
    const [one, two] = await ready(2)
    void sandboxOps.createSandbox(ARGS).catch(() => {})
    await run((async () => { while (fs.existsSync(`${dirOf(one)}/pool.json`)) await new Promise(r => setTimeout(r, 1)) })())
    forgetSandboxDir()
    whole(dirOf(one))
    expect(ownerOfSandbox(one)).toBe(ANN)
    expect((await create()).name).toBe(two)
  })
})

describe('power lost', () => {
  /** What is on the disk for sure: a file's content since its fsync, a folder's names since its own */
  function disk(dir: string, at: (cut: string, forms: Array<Map<string, string>>) => void) {
    const synced = new Map<number, string>(), own = fs.statSync(dir).ino
    const now = () => new Map(fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isFile()).map(e => [e.name, fs.statSync(`${dir}/${e.name}`).ino]))
    for (const [f, ino] of now()) synced.set(ino, text(dir, f))
    let entries = now()
    const cut = (what: string) => {
      const live = now()
      const with_ = (names: Map<string, number>, content: (f: string, ino: number) => string) => new Map([...names].map(([f, ino]) => [f, content(f, ino)]))
      at(what, [
        with_(entries, (_f, ino) => synced.get(ino) ?? ''), // nothing but what was synced
        with_(live, (_f, ino) => synced.get(ino) ?? ''), // the names went ahead of the contents
        with_(live, f => text(dir, f)), // all of it
      ])
    }
    const real = { open: fs.openSync, sync: fs.fsyncSync, rename: fs.renameSync, unlink: fs.unlinkSync, write: fs.writeFileSync }
    const around = (what: string, work: () => unknown) => { cut(`before ${what}`); const r = work(); cut(`after ${what}`); return r }
    vi.spyOn(fs, 'openSync').mockImplementation(((p: string, ...a: []) => {
      const fresh = path.dirname(String(p)) === dir && !fs.existsSync(p), fd = (real.open as (...x: unknown[]) => number)(p, ...a)
      if (fresh) synced.delete(fs.fstatSync(fd).ino) // a number used again is another file
      return fd
    }) as never)
    vi.spyOn(fs, 'writeFileSync').mockImplementation(((p: string | number, ...a: [string]) => {
      const fresh = typeof p === 'string' && path.dirname(p) === dir && !fs.existsSync(p)
      real.write(p, ...a)
      if (fresh) synced.delete(fs.statSync(p).ino)
      if (typeof p === 'string' && path.dirname(p) === dir) cut(`write of ${path.basename(p)}`)
    }) as never)
    vi.spyOn(fs, 'fsyncSync').mockImplementation(fd => { around(`fsync ${fs.fstatSync(fd).ino}`, () => {
      real.sync(fd)
      const st = fs.fstatSync(fd)
      if (st.ino === own) entries = now()
      else if (st.isFile()) synced.set(st.ino, fs.readFileSync(`/proc/self/fd/${fd}`, 'utf8'))
    }) })
    vi.spyOn(fs, 'renameSync').mockImplementation(((a: string, b: string) => around(`rename to ${path.basename(b)}`, () => real.rename(a, b))) as never)
    vi.spyOn(fs, 'unlinkSync').mockImplementation(((a: string) => around(`unlink ${path.basename(a)}`, () => real.unlink(a))) as never)
  }
  it('before and after every write, fsync, rename and unlink, then a start: gone, or an ordinary sandbox with owner, keys and incarnation whole', async () => {
    const [name] = await ready(1), dir = dirOf(name)
    const cuts: Array<[string, Map<string, string>]> = []
    disk(dir, (what, forms) => { forms.forEach((f, i) => cuts.push([`${what}, form ${i}`, f])) })
    expect((await create()).name).toBe(name)
    vi.restoreAllMocks()
    // Once its user is told, no power cut brings the marker back: the last one, with nothing but what was synced
    expect(cuts.slice(-3).map(([, files]) => files.has('pool.json'))).toEqual([false, false, false])
    expect(cuts.length).toBeGreaterThan(60)
    const ends = new Set<string>()
    for (const [what, files] of cuts) {
      for (const f of fs.readdirSync(dir, { withFileTypes: true })) if (f.isFile()) fs.rmSync(`${dir}/${f.name}`)
      for (const [f, t] of files) fs.writeFileSync(`${dir}/${f}`, t)
      forgetSandboxDir()
      if (!isNobodys(name)) { ends.add('given'); try { whole(dir) } catch (err) { throw new Error(`${what}: ${String(err)}`) } continue }
      // The start keeps one that says ready (Task 5): then nothing of an owner is in it
      if (readMarker(dir)?.state === 'ready') { ends.add('ready'); expect([text(dir, 'authorized_keys'), text(dir).includes('x-p9m'), files.has('ssh-key'), files.has('incarnation')], what).toEqual(['', false, false, false]) }
      else ends.add('dropped')
    }
    expect(ends).toEqual(new Set(['ready', 'dropped', 'given']))
  })
  it('all of a ready one is on the disk before its marker says so', async () => {
    const seen = new Set<number>(), real = fs.fsyncSync
    vi.spyOn(fs, 'fsyncSync').mockImplementation(fd => { seen.add(fs.fstatSync(fd).ino); real(fd) })
    const dir = dirOf(await run(makeReady('k')))
    const files = (fs.readdirSync(dir, { recursive: true, withFileTypes: true })).map(e => path.join(e.parentPath, e.name))
    expect(files.filter(f => !seen.has(fs.statSync(f).ino))).toEqual([])
  })
})

describe('who asks', () => {
  it("no statement of the owner's keys, or another owner's: 403, and the ready one is untouched", async () => {
    const [name] = await ready(1), before = text(dirOf(name), 'pool.json')
    const ask = (ownerKeys: string) => inProcessOps['sandbox.create']({ sub: ANN } as never, { ...ARGS, ownerKeys } as never)
    await expect(ask((await ownerKeysOf('mallet@x.test')).signed)).rejects.toMatchObject({ status: 403 })
    await expect(ask('x')).rejects.toMatchObject({ status: 403 })
    expect([text(dirOf(name), 'pool.json'), give.readyNow()]).toEqual([before, [name]])
    expect((await run(ask((await ownerKeysOf(ANN)).signed) as Promise<{ name: string }>)).name).toBe(name)
  })
  it('a creator token gets one, on its list; over the quota: refused, and nothing is taken', async () => {
    const { createCreatorToken } = await import('../../../helpers/creatorToken')
    const { listTokens } = await import('../../../../services/tokens')
    const { default: post } = await import('../../../../routes/sandboxes/POST')
    vi.stubEnv('ALLOWED_RUNTIMES', 'all')
    const [name] = await ready(1), { token, info } = createCreatorToken('ann@x.test')
    const ask = () => run(post(new Request('http://localhost/sandboxes', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '{}' })))
    quota.full = true
    expect((await ask()).status).toBe(409)
    expect([readMarker(dirOf(name))!.state, give.readyNow()]).toEqual(['ready', [name]])
    quota.full = false
    // What the web refuses takes none either, though a ready one of that very runtime waits
    const asks = (b: object) => run(post(new Request('http://localhost/sandboxes', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(b) })))
    vi.stubEnv('ALLOWED_RUNTIMES', 'kata')
    expect((await asks({ runtime: 'sysbox' })).status).toBe(400)
    vi.stubEnv('ALLOWED_RUNTIMES', 'all')
    expect((await asks({ template: 'no-such' })).status).toBe(400)
    expect([readMarker(dirOf(name))!.state, give.readyNow()]).toEqual(['ready', [name]])
    const { createAuditWriter } = await import('../../../../services/audit/writer')
    const { setAuditWriterForTests } = await import('../../../../services/audit/index')
    const auditDir = fs.mkdtempSync(`${root}/audit-`)
    vi.stubEnv('AUDIT_DIR', auditDir)
    const writer = createAuditWriter({ dir: auditDir })
    setAuditWriterForTests(writer)
    const res = await ask()
    await run(writer.idle())
    setAuditWriterForTests(null)
    const lines = fs.readdirSync(auditDir).filter(f => f.endsWith('.jsonl')).flatMap(f => text(auditDir, f).trim().split('\n').map(l => JSON.parse(l)))
    expect(lines).toEqual([expect.objectContaining({ action: 'sandbox.create', target: expect.objectContaining({ kind: 'sandbox', name, owner: 'ann@x.test' }) })])
    expect([res.status, (await res.json() as { name: string }).name]).toEqual([201, name])
    expect(JSON.stringify(listTokens('ann@x.test').find(t => t.id === info.id))).toContain(name)
    expect(allSandboxDirs().find(s => s.name === name)!.nobodys).toBe(false)
  })
})
