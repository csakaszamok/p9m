import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { clean, d, fakeTime, mocks, POOL, root, run, text } from '../../../helpers/poolDocker'

vi.mock('../../../../services/dockerClient', () => mocks.dockerClient())
const host = vi.hoisted(() => ({ users: 0, memory: 64 * 1024 ** 3 as number | null, disk: 500 * 1024 ** 3 as number | null, job: false }))
vi.mock('../../../../services/docker', async orig => ({ ...(await mocks.docker(orig)),
  listManagedContainers: async (o: { nobodys?: boolean } = {}) => [
    ...Array.from({ length: host.users }, (_, i) => ({ name: `p9m-u${i}`, owner: 'ann@x.test', status: 'running' })),
    ...(o.nobodys ? [...d.containers.keys()].filter(n => fs.existsSync(`${POOL}/${n}/pool.json`)).map(name => ({ name, owner: 'p9m-pool', status: 'running' })) : [])] }))
vi.mock('../../../../services/compose', orig => mocks.compose(orig))
vi.mock('../../../../services/project', orig => mocks.project(orig))
vi.mock('../../../../services/executor/ownFolders', () => mocks.ownFolders())
vi.mock('../../../../services/executor/systemBase', orig => mocks.systemBase(orig))
vi.mock('../../../../services/egress/gateways', orig => mocks.gateways(orig))
vi.mock('../../../../services/sysboxVersion', orig => mocks.sysboxVersion(orig))
vi.mock('../../../../services/kataVersion', orig => mocks.kataVersion(orig))
vi.mock('../../../../services/qemuHost', orig => mocks.qemuHost(orig))
vi.mock('../../../../services/hostLoad', async orig => ({ ...(await orig<object>()), memoryAvailable: () => host.memory }))
vi.mock('../../../../services/diskFree', () => ({ dockerDiskFree: async () => host.disk }))
vi.mock('../../../../services/backup/run', async orig => ({ ...(await orig<object>()), anyJob: () => host.job }))
const version = vi.hoisted(() => ({ now: '0.26.0' }))
vi.mock('../../../../services/version', async orig => ({ ...(await orig<object>()), p9mVersion: () => version.now }))
vi.setConfig({ testTimeout: 60_000 })

const keep = await import('../../../../services/executor/pool/keep')
const { dropPoolSandbox, makeReady, readMarker } = await import('../../../../services/executor/pool/marker')
const { readyNow } = await import('../../../../services/executor/pool/give')
const { sandboxOps } = await import('../../../../services/executor/sandboxOps')
const names = await import('../../../../services/executor/nameOwners')
const { claimStart } = await import('../../../../services/startClaim')
const { quiet } = await import('../../../../services/executor/pausedList')
const { rangesStore, useRangesStore } = await import('../../../../services/egress/ranges')
const { allSandboxDirs, forgetSandboxDir, ownerOfSandbox } = await import('../../../../services/sandboxPaths')
const { noFolders } = await import('../../../../services/executor/refusedStarts')

const OWNERS = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIIMj0mJtT4bkI4VbHy8k2nQxT5b1Y3n9oXbq7Yw0abc ann'
const ARGS = { owner: 'ann@x.test', innerStack: false, template: 'empty', runtime: 'sysbox', ownerKeys: [OWNERS] }
const inPool = () => { try { return fs.readdirSync(POOL).sort() } catch { return [] } }
/** The files a key is made from, where one can be changed */
const TEMPLATES = `${root}/templates`, RUNTIMES = `${root}/runtimes`
/** One minute later, its round over */
const minute = async () => { await vi.advanceTimersByTimeAsync(60_000); await run(keep.poolRound()) }
const after = async (ms: number) => { await run(new Promise(r => setTimeout(r, ms))); await run(keep.poolRound()) }
/** The executor starts again: what its process knew is gone */
const restart = async () => { keep.resetPool(); forgetSandboxDir(); await run(keep.startPool()) }
const ready = async (key?: string) => run(makeReady(key ?? await keep.poolKey()))
let log = vi.spyOn(console, 'log')

beforeEach(() => {
  fakeTime(); keep.resetPool(); clean(); forgetSandboxDir()
  for (const [from, to] of [['templates', TEMPLATES], ['runtimes', RUNTIMES]]) { fs.rmSync(to, { recursive: true, force: true }); fs.cpSync(from, to, { recursive: true }) }
  Object.assign(host, { users: 0, memory: 64 * 1024 ** 3, disk: 500 * 1024 ** 3, job: false }); version.now = '0.26.0'
  for (const [k, v] of Object.entries({ SANDBOX_POOL: '1', SANDBOX_MAX_TOTAL: '', TEMPLATES_DIR: TEMPLATES, RUNTIMES_DIR: RUNTIMES })) vi.stubEnv(k, v)
  for (const how of ['warn', 'error'] as const) vi.spyOn(console, how).mockImplementation(() => {})
  log = vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(() => { quiet(0); keep.resetPool(); useRangesStore(null); vi.restoreAllMocks(); vi.useRealTimers() })
afterAll(() => { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }) })

it.each([['', 0], ['0', 0], ['1', 1], ['3', 3], ['4', 0], ['-1', 0], ['x', 0], ['1.5', 0]])('SANDBOX_POOL=%s is %i', async (raw, size) => {
  expect(keep.poolSize({ SANDBOX_POOL: raw })).toBe(size)
  const { poolSetting } = await import('../../../../services/poolSetting')
  expect(poolSetting({ SANDBOX_POOL: raw }).warning !== null).toBe(!/^[013]?$/.test(raw))
})

it.each(['sysbox', 'sysbox-vm', 'kata', 'qemu'])('%s: one is made ready, and given to a create that asks for nothing of its own', async runtime => {
  vi.stubEnv('DEFAULT_RUNTIME', runtime); vi.stubEnv('ALLOWED_RUNTIMES', runtime)
  try {
    await restart()
    const [name] = inPool()
    const made = await run(sandboxOps.createSandbox({ ...ARGS, runtime }))
    expect(made.name).toBe(name)
    expect(text(`${POOL}/${name}`)).toContain(`p9m.runtime: ${runtime}`)
  } finally { vi.stubEnv('DEFAULT_RUNTIME', 'sysbox'); vi.stubEnv('ALLOWED_RUNTIMES', undefined) }
})

describe('the key', () => {
  const change = (f: string) => fs.appendFileSync(f, '\n# x')
  const KEY_INPUTS: Array<[string, () => void]> = [
    ['the runtime file', () => change(`${RUNTIMES}/sysbox.yaml`)],
    ["the template's compose.yaml", () => change(`${TEMPLATES}/empty/compose.yaml`)],
    ["the template's template.yaml", () => change(`${TEMPLATES}/empty/template.yaml`)],
    ["another file of the template", () => fs.writeFileSync(`${TEMPLATES}/empty/more`, 'x')],
    ['HOST_ADDRESS', () => vi.stubEnv('HOST_ADDRESS', '127.0.0.2')],
    ['daemon.json', () => vi.stubEnv('REGISTRY_CACHE_HOST', 'other:5000')],
    ["PoolSpec's limits", () => vi.stubEnv('SANDBOX_MEMORY', '3g')],
    ["PoolSpec's cpus", () => vi.stubEnv('SANDBOX_CPUS', '0.5')],
    ["PoolSpec's idle timeout", () => vi.stubEnv('SANDBOX_MAX_IDLE_TIMEOUT', '7m')],
    ["PoolSpec's deep sleep", () => vi.stubEnv('SANDBOX_MAX_DEEP_SLEEP_AFTER', '1d')],
    ['the egress firewall', () => { d.egress = 'off' }],
    ['the version', () => { version.now = '0.26.1' }],
    ["the egress mode of new sandboxes", () => { const r = rangesStore.get(); useRangesStore({ get: () => ({ ...r, newMode: r.newMode === 'block' ? 'monitor' : 'block' }), set: () => {} }) }],
  ]
  it.each(KEY_INPUTS)('%s changed: another key', async (_w, set) => {
    const was = await keep.poolKey()
    expect(was).toMatch(/^[0-9a-f]{16}$/)
    set()
    const now = await keep.poolKey()
    for (const k of ['SANDBOX_MEMORY', 'SANDBOX_CPUS', 'SANDBOX_MAX_IDLE_TIMEOUT', 'SANDBOX_MAX_DEEP_SLEEP_AFTER', 'REGISTRY_CACHE_HOST']) vi.stubEnv(k, undefined)
    vi.stubEnv('HOST_ADDRESS', '127.0.0.1')
    expect(now).not.toBe(was)
  })
  it("SANDBOX_DISK is in qemu's file, the size of its Docker's disk: another key", async () => {
    vi.stubEnv('DEFAULT_RUNTIME', 'qemu')
    try {
      const was = await keep.poolKey()
      vi.stubEnv('SANDBOX_DISK', '7g')
      expect(await keep.poolKey()).not.toBe(was)
    } finally { vi.stubEnv('SANDBOX_DISK', undefined); vi.stubEnv('DEFAULT_RUNTIME', 'sysbox') }
  })
  it('each image of the compose file, the gateway\'s too', async () => {
    const { images } = await (await import('../../../../services/executor/pool/key')).keyParts()
    const name = await ready()
    const named = [...new Set([...text(`${POOL}/${name}`).matchAll(/^ {4}image: (\S+)$/gm)].map(m => m[1]))].sort()
    expect(Object.keys(images).sort()).toEqual(named)
    const keys = new Set([await keep.poolKey()])
    for (const ref of named) { d.images = { [ref]: 'sha256:pulled' }; keys.add(await keep.poolKey()) }
    expect(keys.size).toBe(named.length + 1)
  })
  it('other names, tokens, addresses and dates: the same key', async () => {
    const was = await keep.poolKey()
    await ready()
    vi.setSystemTime(Date.now() + 90 * 86_400_000)
    expect(await keep.poolKey()).toBe(was)
  })
  it('it is made from what a create writes: every file of a made one but its certificates and what is its own', async () => {
    const files = (fs.readdirSync(`${POOL}/${await ready()}`, { recursive: true, withFileTypes: true })).filter(e => e.isFile()).map(e => e.name)
    expect(files.filter(f => !f.endsWith('.pem')).sort()).toEqual([
      'authorized_keys', // empty until it is given
      'daemon.json', 'docker-compose.yml', 'egress.json', 'envoy.yaml', 'frps.toml', // in the key
      'instance-name', 'pool.json', // its name, its marker
    ].sort())
  })
  // Read by the create's modules, and no part of what a sandbox is made of
  const NOT_IN_IT: Record<string, string> = {
    SANDBOX_DISK: "only in qemu's file: the test above has it",
    HOST_SANDBOXES_DIR: "where opt/sandboxes is on the host: its volume has the stack's name", SANDBOXES_DIR: 'where the folders are', ARCHIVE_DIR: 'for deletes',
    P9M_INNER_SOCKET: 'how a running one is reached', DISK_USAGE_FILE: 'what was measured', BACKUPS_DELETED_FILE: 'for deletes', DEFAULT_TEMPLATE: "of a create without one; the pool's is always empty",
    EGRESS_GATEWAY: "a sandbox's own variable, not one of Purgatorium's", BACKUP_REPOSITORY: 'which host folders may be mounted', DOCKER_RULES: 'what docker-filter refuses',
    TEMPLATES_DIR: 'where the files are, which are in it', RUNTIMES_DIR: 'where the files are, which are in it', USER_CONSOLE: "shown on the users' address",
    EGRESS_FIREWALL: 'the test above has it', COMPOSE_PROJECT_NAME: 'who works out the order of the start',
    DEFAULT_RUNTIME: 'the runtime is in PoolSpec, and its file in the key', PUBLIC_URL: "the users' address, of which USER_HOST is the name",
    SANDBOX_QUOTA: 'how many', SANDBOX_QUOTA_MAX: 'how many', SANDBOX_MAX_TOTAL: 'how many',
  }
  it("each environment variable that the create's modules read changes the key, or is on a short list with its reason", async () => {
    const seeds = ['services/executor/sandboxOps.ts', 'services/executor/egressFiles.ts', 'services/executor/pool/spec.ts']
    const near = seeds.flatMap(s => [s, ...[...fs.readFileSync(s, 'utf8').matchAll(/from '(\.[^']+)'|import\('(\.[^']+)'\)/g)].map(m => `${path.posix.join(path.posix.dirname(s), m[1] ?? m[2])}.ts`)])
    const vars = new Set(near.filter(f => fs.existsSync(f)).flatMap(f => [...fs.readFileSync(f, 'utf8').matchAll(/env\??\.([A-Z][A-Z0-9_]+)/g)].map(m => m[1])))
    expect(vars.size).toBeGreaterThan(20)
    const VALUES: Record<string, string> = { SLEEP_PRUNE: 'off', SANDBOX_PREFIX: 'zz-', HOST_ADDRESS: '127.0.0.9', SANDBOX_MEMORY: '3g', SANDBOX_CPUS: '0.5', SANDBOX_MAX_IDLE_TIMEOUT: '7m', SANDBOX_MAX_DEEP_SLEEP_AFTER: '1d' }
    const same: string[] = []
    const was = await keep.poolKey()
    for (const v of vars) {
      if (NOT_IN_IT[v]) continue
      const before = process.env[v]
      vi.stubEnv(v, VALUES[v] ?? 'other.test')
      if (await keep.poolKey() === was) same.push(v)
      vi.stubEnv(v, before)
    }
    expect(same).toEqual([])
    expect(Object.keys(NOT_IN_IT).filter(v => !vars.has(v))).toEqual([])
  })
})

describe('whyNoRefill', () => {
  const G = 1024 ** 3
  const FINE = { now: 1e9, busy: 0, waits: false, jobs: false, running: 3, ready: 0, limit: 10, memoryFree: 20 * G, oneMemory: 4 * G, diskFree: 100 * G, oneDisk: 20 * G, failed: [] as number[], foldersMissing: false }
  it('nothing speaks against it', () => {
    expect(keep.whyNoRefill(FINE)).toBeNull()
    expect(keep.whyNoRefill({ ...FINE, limit: null, running: 999 })).toBeNull()
    expect(keep.whyNoRefill({ ...FINE, running: 8, ready: 1 })).toBeNull()
    expect(keep.whyNoRefill({ ...FINE, memoryFree: 6 * G, diskFree: 20 * G })).toBeNull()
    expect(keep.whyNoRefill({ ...FINE, failed: [1e9 - 2, 1e9 - 1] })).toBeNull()
    expect(keep.whyNoRefill({ ...FINE, failed: [1, 2, 1e9 - 600_000] })).toBeNull()
  })
  it.each([
    ['a create, a start or a wake is under way', { busy: 1 }, /made or started/], ['SANDBOX_MAX_TOTAL', { running: 8, ready: 2 }, /SANDBOX_MAX_TOTAL \(10\)/],
    ['the memory', { memoryFree: 6 * G - 1 }, /memory/], ['the memory is not known', { memoryFree: null }, /memory/], ['the disk', { diskFree: 20 * G - 1 }, /disk/], ['the disk is not known', { diskFree: null }, /disk/],
    ['one was made just now', { waits: true }, /just now/], ['a backup, an archive, a restore', { jobs: true }, /backed up/], ['three in a row failed', { failed: [1, 2, 1e9 - 599_999] }, /last three/], ['the disk of the sandboxes is not there', { foldersMissing: true }, /empty/],
  ])('%s: no refill, and why', (_w, more, why) => { expect(keep.whyNoRefill({ ...FINE, ...more })).toMatch(why) })
})

describe('at the start', () => {
  it('a filling, a claimed, a dropping, an old-key and a good one: only the good one is left; .new- and .gone- folders go', async () => {
    const [filling, claimed, dropping, old, good] = [await ready(), await ready(), await ready(), await ready('older'), await ready()]
    for (const [n, state] of [[filling, 'filling'], [claimed, 'claimed'], [dropping, 'dropping']]) fs.writeFileSync(`${POOL}/${n}/pool.json`, JSON.stringify({ ...readMarker(`${POOL}/${n}`), state }))
    const noMarker = await ready()
    fs.rmSync(`${POOL}/${noMarker}/pool.json`)
    for (const n of ['.new-p9m-x', '.gone-p9m-y']) fs.mkdirSync(`${POOL}/${n}`)
    await restart()
    expect(inPool()).toEqual([good])
    expect([[...d.containers.keys()], readyNow(), old === good]).toEqual([[good], [good], false])
    expect(keep.poolState()).toEqual({ wanted: 1, ready: 1, filling: false, stuck: [] })
  })
  it('none is there: one is made at once; a smaller SANDBOX_POOL: the oldest stay', async () => {
    vi.stubEnv('SANDBOX_POOL', '3')
    await restart()
    expect(inPool()).toHaveLength(3)
    const [first] = readyNow()
    vi.stubEnv('SANDBOX_POOL', '1')
    await restart()
    expect([inPool(), readyNow()]).toEqual([[first], [first]])
  })
  it('SANDBOX_POOL=0: none is left; sandboxes once given from the pool are untouched, and nothing runs each minute', async () => {
    vi.stubEnv('SANDBOX_POOL', '2')
    await restart()
    const { name } = await run(sandboxOps.createSandbox(ARGS)), dir = `${POOL}/${name}`
    expect(ownerOfSandbox(name)).toBe('ann@x.test')
    const before = [text(dir), text(dir, 'authorized_keys')]
    keep.resetPool()
    vi.stubEnv('SANDBOX_POOL', '0')
    await restart()
    expect([inPool(), [...d.containers.keys()], [text(dir), text(dir, 'authorized_keys')]]).toEqual([[name], [name], before])
    const asked = d.asked
    await minute(); await minute()
    expect(d.asked).toBe(asked)
    // A create is as without the pool
    log.mockClear()
    const made = await run(sandboxOps.createSandbox(ARGS))
    expect(log.mock.calls.map(c => String(c[0])).find(l => l.includes(made.name))).not.toMatch(/pool/)
  })
  it('the default runtime is not one the pool is for, or not allowed: none is made, and the log says so', async () => {
    for (const [k, v] of [['DEFAULT_RUNTIME', 'mine'], ['ALLOWED_RUNTIMES', 'kata']]) {
      vi.stubEnv(k, v)
      await restart()
      expect([inPool(), keep.poolState().wanted]).toEqual([[], 0])
      expect(console.warn).toHaveBeenCalledWith(expect.stringMatching(/^\[pool\] SANDBOX_POOL=1, but no sandbox is kept ready: .*(mine|ALLOWED_RUNTIMES)/))
      vi.mocked(console.warn).mockClear()
      vi.stubEnv('DEFAULT_RUNTIME', 'sysbox')
    }
    vi.stubEnv('ALLOWED_RUNTIMES', undefined)
  })
  it("the sandboxes' folder is empty while Docker has sandboxes: nothing is removed, nothing is made", async () => {
    const name = await ready('older')
    fs.renameSync(`${root}/sb`, `${root}/away`)
    fs.mkdirSync(`${root}/sb`)
    const docker = await import('../../../../services/docker')
    vi.spyOn(docker, 'containersByProject').mockResolvedValue(new Map([[name, [{ service: 'sandbox', state: 'running' }]]]) as never)
    expect(await noFolders()).toMatch(/empty/)
    await restart()
    await minute()
    expect([d.containers.has(name), fs.readdirSync(`${root}/sb`), keep.poolState().ready]).toEqual([true, [], 0])
    fs.rmSync(`${root}/sb`, { recursive: true })
    fs.renameSync(`${root}/away`, `${root}/sb`)
    expect(await noFolders()).toBeNull()
  })
})

describe('no marker, and its file names nobody', () => {
  const unreadable = async () => {
    await restart()
    const { name } = await run(sandboxOps.createSandbox(ARGS)), dir = `${POOL}/${name}`
    // As an admin's editor may leave it: the block in one line is not read
    fs.writeFileSync(`${dir}/docker-compose.yml`, text(dir).replace(/^x-p9m:\n(  .*\n)+/, 'x-p9m: {owner: ann@x.test}\n'))
    forgetSandboxDir()
    expect(ownerOfSandbox(name)).toBeNull()
    return { name, dir }
  }
  it.each([
    ['it was given', () => {}],
    ['it was given, and only its incarnation says so', () => { fs.rmSync(`${root}/data/name-owners.json`); names.startNameOwners() }],
    ["it was given, and only its name's record says so", (dir: string) => fs.rmSync(`${dir}/incarnation`)],
  ])('%s: it stays with all it has, and the log says so, with SANDBOX_POOL=0 too', async (_w, change) => {
    const { name, dir } = await unreadable()
    change(dir)
    await minute()
    vi.stubEnv('SANDBOX_POOL', '0')
    await restart()
    await minute()
    expect([fs.existsSync(`${dir}/docker-compose.yml`), d.containers.has(name), d.volumes.has(`${name}_docker_data`)]).toEqual([true, true, true])
    expect(console.warn).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`${name}.*x-p9m`)))
  })
})

describe('its marker cannot be read', () => {
  it.each(['', '{"state":', '{"state":"none we know"}'])('%j, and its file names an owner: it stays, is not given, and the log says so once', async broken => {
    await restart()
    const { name } = await run(sandboxOps.createSandbox(ARGS)), dir = `${POOL}/${name}`
    fs.writeFileSync(`${dir}/pool.json`, broken)
    await restart()
    await minute(); await minute()
    expect([text(dir, 'pool.json'), d.containers.has(name), d.volumes.has(`${name}_docker_data`), readyNow().includes(name), ownerOfSandbox(name)]).toEqual([broken, true, true, false, null])
    await expect(dropPoolSandbox(name)).rejects.toThrow(/somebody's/)
    expect(vi.mocked(console.warn).mock.calls.filter(c => new RegExp(`${name}.*pool\\.json`).test(String(c[0])))).toHaveLength(1)
    // Another one is made ready meanwhile
    expect(readyNow()).toHaveLength(1)
  })
  it('and its file names nobody: it goes, as one that is not whole', async () => {
    await restart()
    const [name] = readyNow()
    fs.writeFileSync(`${POOL}/${name}/pool.json`, '{"state":')
    await restart()
    expect([fs.existsSync(`${POOL}/${name}`), d.containers.has(name)]).toEqual([false, false])
  })
})

it("instant: for whom a ready one can be: not the admin where users' sleep times are cut, as theirs are not", async () => {
  const { inProcessOps } = await import('../../../../services/executor/inProcess')
  const instant = async (sub: string, role: string) => (await inProcessOps['host.info']({ sub, role, via: 'session' } as never, { want: ['instant'] } as never) as { instant: boolean }).instant
  const both = async () => [await instant('admin', 'admin'), await instant('ann@x.test', 'user')]
  expect(await both()).toEqual([false, false]) // no pool yet
  await restart()
  expect(await both()).toEqual([true, true])
  for (const [k, low, high] of [['SANDBOX_MAX_IDLE_TIMEOUT', '10m', '2h'], ['SANDBOX_MAX_DEEP_SLEEP_AFTER', '1d', '30d']]) {
    vi.stubEnv(k, low)
    expect(await both(), k).toEqual([false, true])
    vi.stubEnv(k, high)
    expect(await both(), k).toEqual([true, true])
    vi.stubEnv(k, '')
  }
})

describe('the round', () => {
  it('a volume cannot be removed: tried again after 1, 2 and 4 minutes, in stuck meanwhile; then it is gone, also with SANDBOX_POOL=0', async () => {
    const name = await ready('older')
    d.stuck = 'a volume'
    vi.stubEnv('SANDBOX_POOL', '0')
    await restart()
    const failures = () => readMarker(`${POOL}/${name}`)?.failures
    expect(keep.poolState().stuck).toEqual([{ name, failures: 1, error: 'Docker says no to a volume' }])
    const seen: Array<number | undefined> = []
    for (let m = 0; m < 8; m++) { await minute(); seen.push(failures()) }
    // At 1, 3 and 7 minutes
    expect(seen).toEqual([2, 2, 3, 3, 3, 3, 4, 4])
    d.stuck = ''
    await restart()
    expect([inPool(), keep.poolState().stuck, d.volumes.size]).toEqual([[], [], 0])
  })
  it('the disk is full, so no marker can be written: it is taken away all the same, and the log says so', async () => {
    const name = await ready('older'), rename = fs.renameSync
    vi.stubEnv('SANDBOX_POOL', '0')
    vi.spyOn(fs, 'renameSync').mockImplementation((a, b) => { if (String(b).endsWith('/pool.json')) throw new Error('ENOSPC'); rename(a, b) })
    await restart()
    expect([inPool(), d.containers.has(name), d.volumes.size]).toEqual([[], false, 0])
    expect(vi.mocked(console.error).mock.calls.map(c => c.join(' '))).toContainEqual(expect.stringMatching(new RegExp(`${name}.*ENOSPC`)))
  })
  it('a stuck one counts as a ready one, and stops no create', async () => {
    const name = await ready('older')
    d.stuck = 'a volume'
    await restart()
    expect([inPool(), readyNow()]).toEqual([[name], []])
    d.stuck = ''
    expect((await run(sandboxOps.createSandbox(ARGS))).name).not.toBe(name)
  })
  it('2 wanted, 1 given: one refill, not two, and not before the create that took it has answered', async () => {
    vi.stubEnv('SANDBOX_POOL', '2')
    await restart()
    const had = readyNow()
    let answered = false, early = false
    d.onUp = async () => { if (!answered) early = true }
    const made = await run(sandboxOps.createSandbox(ARGS).then(r => { answered = true; return r }))
    expect(had).toContain(made.name)
    await after(20_000)
    expect([early, inPool().length, readyNow().length]).toEqual([false, 3, 2])
    expect(readyNow().filter(n => had.includes(n))).toHaveLength(1)
  })
  describe('the wait after a create', () => {
    const made = () => run(sandboxOps.createSandbox(ARGS))
    const pass = (ms: number) => run(new Promise(r => setTimeout(r, ms)))
    /** When the containers of the next ready ones were made. The clock goes in steps of a quarter of a second */
    const refilled = () => { const at: number[] = []; d.onUp = async name => { if (fs.existsSync(`${POOL}/${name}/pool.json`)) at.push(Date.now()) }; return at }
    it('the refill begins 10 s after a hand-out, also when the minute\'s round comes sooner', async () => {
      await restart()
      const at = refilled()
      await made()
      const end = Date.now()
      await pass(5000); await run(keep.poolRound())
      expect([at, keep.poolState().why]).toEqual([[], 'a sandbox was made just now'])
      await pass(30_000); await run(keep.poolRound())
      expect(at).toHaveLength(1)
      expect(at[0] - end).toBeGreaterThan(9000)
      expect(at[0] - end).toBeLessThan(13_000)
      expect(readyNow()).toHaveLength(1)
    })
    it('each create starts the wait again, but never past 60 s after the first', () => {
      const untils: number[] = []
      let q: Parameters<typeof keep.quietAfter>[0] = null
      for (const at of [0, 4, 8, 48, 52, 58, 61, 70]) { q = keep.quietAfter(q, 1e6 + at * 1000); untils.push((q.until - 1e6) / 1000) }
      expect(untils).toEqual([10, 14, 18, 58, 60, 60, 60, 60])
      // Nothing was made for over a minute: those were another group
      expect(keep.quietAfter(q, 1e6 + 131_000).until).toBe(1e6 + 141_000)
    })
    it('the next wait is a whole one again', async () => {
      await restart()
      await made()
      await pass(60_000); await run(keep.poolRound())
      expect(readyNow()).toHaveLength(1)
      const at = refilled()
      await made()
      const end = Date.now()
      await pass(30_000); await run(keep.poolRound())
      expect(at[0] - end).toBeGreaterThan(9000)
    })
  })
  it('a create or a start is under way: the refill waits', async () => {
    const claim = claimStart('p9m-anns')!
    await restart()
    expect([inPool(), keep.poolState().why]).toEqual([[], 'a sandbox is being made or started'])
    claim.release()
    await minute()
    expect(readyNow()).toHaveLength(1)
  })
  describe('the whole server is stopped (pause.ts)', () => {
    /** Their containers' states */
    const states = () => [...d.containers.values()].flat().map(c => c.state)
    it('the ready ones are stopped, none is given, started or made meanwhile; the next start of the server starts them', async () => {
      vi.stubEnv('SANDBOX_POOL', '2')
      await restart(); await minute()
      const two = [...readyNow()].sort()
      expect(two).toHaveLength(2)
      quiet(Infinity)
      await run(keep.stopReady())
      expect([[...d.stopped].sort(), readyNow(), new Set(states())]).toEqual([two, [], new Set(['exited'])])
      await minute(); await minute()
      expect([d.started, inPool()]).toEqual([[], two])
      // A create gets one of its own, not a stopped one
      const { name } = await run(sandboxOps.createSandbox(ARGS))
      expect(two).not.toContain(name)
      quiet(0)
      await restart()
      expect([[...d.started].sort(), [...readyNow()].sort(), new Set(states())]).toEqual([two, two, new Set(['running'])])
    })
    it('nobody stops the server after it: the upkeep starts them again by itself', async () => {
      await restart()
      const [name] = readyNow()
      quiet(Infinity); await run(keep.stopReady()); quiet(2 * 60_000)
      await minute()
      expect(d.started).toEqual([])
      await minute(); await minute()
      expect([d.started, readyNow()]).toEqual([[name], [name]])
    })
    it('one that is being made is let be, and one that does not stop is only said', async () => {
      await restart()
      const [name] = readyNow()
      d.stuck = 'a stop'; quiet(Infinity)
      await run(keep.stopReady())
      expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(name), expect.stringMatching(/a stop/))
      d.stuck = ''; d.stopped.length = 0
      vi.stubEnv('SANDBOX_POOL', '2'); quiet(0)
      let open!: () => void, making = ''
      d.onUp = async n => { making = n; await new Promise<void>(r => { open = r }) }
      const round = keep.poolRound()
      while (!making) { await new Promise(r => setImmediate(r)); await vi.advanceTimersByTimeAsync(250) }
      quiet(Infinity)
      await run(keep.stopReady(1000))
      expect(d.stopped).toEqual([name])
      open(); await run(round)
      // Made whole meanwhile: the next start finds it ready, or removes it
      expect(d.stopped).not.toContain(making)
    })
  })
  it('Sablier stopped them: the next round starts them; twice in vain: dropped, and another one is made', async () => {
    await restart()
    const [name] = readyNow(), stop = () => { for (const c of d.containers.get(name)!) c.state = 'exited' }
    stop()
    await minute()
    expect([d.started, readyNow()]).toEqual([[name], [name]])
    stop(); d.stuck = 'a start'
    await minute()
    expect([readyNow(), inPool()]).toEqual([[], [name]])
    await minute()
    expect(inPool()).not.toContain(name)
    expect(readyNow()).toHaveLength(1)
  })
  it('memory runs low: a ready one goes each round, and none is made until there is room for a whole one', async () => {
    vi.stubEnv('SANDBOX_POOL', '2')
    await restart()
    const [first] = readyNow()
    host.memory = 2 * 1024 ** 3
    await minute()
    expect(readyNow()).toHaveLength(2)
    host.memory--
    await minute()
    expect([readyNow(), keep.poolState().why]).toEqual([[first], expect.stringMatching(/memory/)])
    await minute()
    expect(inPool()).toEqual([])
    host.memory = 3 * 1024 ** 3
    await minute()
    expect(inPool()).toEqual([])
    host.memory = null
    await minute()
    expect(inPool()).toEqual([])
    host.memory = 64 * 1024 ** 3
    await minute()
    expect(readyNow().length).toBeGreaterThan(0)
  })
  it('it is not known how much memory is free: those there stay', async () => {
    await restart()
    host.memory = null
    await minute()
    expect(readyNow()).toHaveLength(1)
  })
  it('users fill the server: a ready one goes each round, and none is made', async () => {
    vi.stubEnv('SANDBOX_POOL', '3'); vi.stubEnv('SANDBOX_MAX_TOTAL', '5')
    await restart()
    expect(readyNow()).toHaveLength(3)
    host.users = 4
    const left: number[] = []
    for (let m = 0; m < 4; m++) { await minute(); left.push(readyNow().length) }
    expect(left.at(-1)).toBe(1)
    expect(left).toEqual([...left].sort((a, b) => b - a))
    host.users = 5
    await minute()
    expect([inPool(), keep.poolState().why]).toEqual([[], 'SANDBOX_MAX_TOTAL (5) leaves no room'])
  })
  it('an image pulled or a template edited: the old ones go, new ones are made', async () => {
    await restart()
    const [old] = readyNow()
    fs.appendFileSync(`${TEMPLATES}/empty/compose.yaml`, '\n# edited')
    await minute()
    expect([readyNow().length, readyNow().includes(old), d.containers.has(old)]).toEqual([1, false, false])
  })
  it('its images were not there yet, and came with the first one: that one stays', async () => {
    const [ref] = Object.keys((await (await import('../../../../services/executor/pool/key')).keyParts()).images)
    d.images = { [ref]: '' }
    d.onUp = async () => { d.images = {} }
    await restart()
    const had = readyNow()
    expect(had).toHaveLength(1)
    await minute()
    expect(readyNow()).toEqual(had)
  })
  it('Docker does not tell the key: nothing is dropped, nothing is made', async () => {
    await restart()
    const had = readyNow()
    const own = await import('../../../../services/executor/ownFolders')
    vi.spyOn(own, 'stackOfFiles').mockRejectedValue(new Error('Docker is away'))
    await minute()
    expect([readyNow(), keep.poolState().why]).toEqual([had, 'Docker is away'])
  })
  it('three could not be made: the fourth is tried 10 minutes later', async () => {
    let ups = 0
    d.onUp = async () => { ups++; throw new Error('no') }
    await restart()
    for (let m = 0; m < 8; m++) await minute()
    expect(ups).toBe(3)
    expect(keep.poolState().why).toMatch(/last three/)
    for (let m = 0; m < 5; m++) await minute()
    expect(ups).toBe(4)
    expect(inPool()).toEqual([])
  })
  it('a runtime that is not there, or too little memory for it: none is made', async () => {
    const { _resetDefaultRuntime } = await import('../../../../services/defaultRuntime')
    const sysbox = await import('../../../../services/sysboxVersion')
    _resetDefaultRuntime()
    vi.spyOn(sysbox, 'sysboxVersion').mockResolvedValue([0, 1, 0] as never)
    await restart()
    expect([inPool(), keep.poolState().why]).toEqual([[], expect.stringMatching(/too old/)])
  })
  describe('the folder of a ready one was removed by hand', () => {
    const without = async (name: string) => { fs.rmSync(`${POOL}/${name}`, { recursive: true }); forgetSandboxDir(name); await minute() }
    it('its containers go, its volumes stay and are named in the log, and another one is made', async () => {
      await restart()
      const [name] = readyNow()
      await without(name)
      expect([d.containers.has(name), d.volumes.has(`${name}_docker_data`)]).toEqual([false, true])
      expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(`${name}_docker_data`))
      expect([inPool().length, readyNow().length, readyNow().includes(name)]).toEqual([1, 1, false])
    })
    it('they could not be removed: the next round tries again', async () => {
      await restart()
      const [name] = readyNow()
      d.stuck = 'a container'
      await without(name)
      expect(d.containers.has(name)).toBe(true)
      d.stuck = ''
      await minute()
      expect(d.containers.has(name)).toBe(false)
    })
    it('SANDBOX_POOL=0: at the start', async () => {
      await restart()
      const [name] = readyNow()
      fs.rmSync(`${POOL}/${name}`, { recursive: true })
      vi.stubEnv('SANDBOX_POOL', '0')
      await restart()
      expect([d.containers.has(name), inPool()]).toEqual([false, []])
    })
    it("one that was given keeps everything: its data is its owner's, whatever its label says", async () => {
      await restart()
      const { name } = await run(sandboxOps.createSandbox(ARGS))
      expect(d.poolMade.has(name)).toBe(true)
      await without(name)
      expect([d.containers.has(name), d.volumes.has(`${name}_docker_data`)]).toEqual([true, true])
      expect(console.warn).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`${name}.*folder`)))
    })
    it("another Purgatorium's on this Docker, and all while opt/sandboxes is empty: nothing is touched", async () => {
      await restart()
      const [name] = readyNow()
      d.mounts = 'other_sandboxes'
      await without(name)
      expect(d.containers.has(name)).toBe(true)
      d.mounts = 'p9m_sandboxes'
      fs.renameSync(`${root}/sb`, `${root}/away`); fs.mkdirSync(`${root}/sb`); forgetSandboxDir()
      await minute()
      expect(d.containers.has(name)).toBe(true)
      fs.rmSync(`${root}/sb`, { recursive: true }); fs.renameSync(`${root}/away`, `${root}/sb`); forgetSandboxDir()
    })
  })
  it('two calls at once are one round, and one more after it', async () => {
    await restart()
    const asked = d.asked
    const one = keep.poolRound(), two = keep.poolRound()
    expect(two).toBe(one)
    await run(one)
    expect(d.asked - asked).toBe(2)
    expect(allSandboxDirs().filter(s => s.nobodys)).toHaveLength(1)
  })
})
