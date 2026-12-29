import { describe, it, expect, vi, beforeEach, afterAll, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import yaml from 'js-yaml'
import { asked } from '../../services/composeBodies'
import { checkCreate, Refused, type Host } from '../../services/dockerFilter/p9mRules'
import { configOf } from '../helpers/composeBodies'
import { fakeHost } from '../helpers/filterHost'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-subpaths-'))
const sandboxes = path.join(root, 'sandboxes'), HOST = '/srv/p9m/opt/sandboxes'
vi.stubEnv('SANDBOXES_DIR', sandboxes); vi.stubEnv('RUNTIMES_DIR', './runtimes'); vi.stubEnv('EXECUTOR_DATA_DIR', path.join(root, 'executor'))
vi.stubEnv('HOST_SANDBOXES_DIR', HOST); vi.stubEnv('HOST_MOUNT_ROOTS', '/srv/media'); vi.stubEnv('DOCKER_RULES', ''); vi.stubEnv('EGRESS_FIREWALL', '')
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

// A round is pure work, no timer: on a loaded machine the first one takes longer than vitest's 5 s. Only a hang may end a test
vi.setConfig({ testTimeout: 60_000 })

interface C { service: string; state: string; error: string; mounts: { Type: string; Name?: string; Destination: string }[] }
/** The host's Docker: each project's containers, the volume of opt/sandboxes, and what was asked, in order */
const host = vi.hoisted(() => ({ made: new Map<string, unknown[]>(), device: '' as string, devices: new Map<string, string>(), fails: [] as boolean[], silent: false, lists: 0, overlays: [] as { Name: string; Options: Record<string, string> }[], steps: [] as string[], fail: new Map<string, () => void>() }))
const made = host.made as unknown as Map<string, C[]>
const nameOf = (file: string) => path.basename(path.dirname(file))
const load = (file: string) => yaml.load(fs.readFileSync(file, 'utf8')) as { services: Record<string, { image: string; volumes?: (string | { type: string; source: string; target: string })[] }>; volumes?: Record<string, { name?: string }> }

/** What the containers of that file have mounted, as Docker lists it */
function containersOf(file: string, state: string): C[] {
  const doc = load(file)
  return Object.entries(doc.services).map(([service, s]) => ({
    service, state, error: '', mounts: (s.volumes ?? []).map(v => {
      if (typeof v !== 'string') return v.type === 'bind' ? { Type: 'bind', Destination: v.target } : { Type: 'volume', Name: doc.volumes?.[v.source]?.name ?? v.source, Destination: v.target }
      const [source, target] = v.split(':')
      return source.startsWith('/') ? { Type: 'bind', Destination: target } : { Type: 'volume', Name: source, Destination: target }
    }),
  }))
}
/** What docker-filter knows of that host, for the look before the take-down and for each create */
const filterHost = (over: Partial<Host> = {}): Host => {
  const base = fakeHost(), mine = (n: string) => ({ 'com.docker.compose.project': /^p9m-[a-z]+/.exec(n)?.[0] ?? '' })
  return fakeHost({
    isSandboxProject: async p => /^p9m-[a-z]+$/.test(p), mountRoots: (process.env.HOST_MOUNT_ROOTS ?? '').split(',').filter(Boolean), sandboxesDir: sandboxes, ownFolders: async () => [{ path: '/srv/p9m', what: "Purgatorium's own folder" }],
    volume: async n => { if (filterSays.fails.shift()) throw new Error('docker-filter cannot read a volume'); return (/^p9m-[a-z]+_/.test(n) && !host.overlays.some(v => v.Name === n) ? { labels: mine(n) } : null) },
    network: async n => (/^p9m-[a-z]+_/.test(n) ? { id: n, name: n, labels: mine(n) } : base.network(n)), ...over,
  })
}
const filterSays = vi.hoisted(() => ({ refuse: null as null | ((body: unknown) => void), fails: [] as boolean[] }))
const make = async (file: string, state: string) => {
  const name = nameOf(file), list = containersOf(file, state)
  if (process.env.DOCKER_RULES !== 'off') for (const { body } of asked(configOf(fs.readFileSync(file, 'utf8'), name), name, path.dirname(file)).containers) { await checkCreate(body, filterHost()); filterSays.refuse?.(body) }
  const holders = [...made].filter(([, l]) => l.some(c => c.mounts.some(m => m.Name === 'p9m_sandboxes')))
  if (host.device !== HOST) { if (holders.length) throw new Error('refused by docker-filter (rule: points elsewhere)'); host.device = HOST }
  made.set(name, list)
}
const step = (what: string, file: string) => { host.steps.push(`${what} ${nameOf(file)}`); host.fail.get(`${what} ${nameOf(file)}`)?.() }
vi.mock('../../services/compose', () => ({
  startUnderWay: () => false, startsNow: () => [],
  composeUp: vi.fn(async (f: string) => { step('up', f); await make(f, 'running') }),
  composeConfig: async (text: string, dir: string) => configOf(text, path.basename(dir)), shellWithin: () => ({}),
  composeCreate: vi.fn(async (f: string) => { step('create', f); await make(f, 'created') }),
  composeStart: vi.fn(async (f: string) => { step('start', f); for (const c of made.get(nameOf(f)) ?? []) c.state = 'running' }),
  composeStop: vi.fn(async (f: string) => { step('stop', f); for (const c of made.get(nameOf(f)) ?? []) c.state = 'exited' }),
  composeDown: vi.fn(async (f: string) => { step('down', f); made.delete(nameOf(f)) }),
  composeUpService: vi.fn(), composeUpInner: vi.fn(),
}))
vi.mock('../../services/docker', async orig => ({
  ...(await orig<object>()),
  projectContainers: async (name: string) => { if (host.fails.shift() || host.silent) throw new Error('Docker does not list them'); return structuredClone(made.get(name) ?? []) },
  containersByProject: async () => { host.lists++; return new Map(made) },
  resolveHostSandboxesDir: async () => HOST,
  containerEnv: async () => null, getSandboxState: async () => null,
  listManagedContainers: async () => [...made].map(([name, l]) => ({ name, owner: 'admin', status: l[0].state })),
}))
vi.mock('../../services/dockerFilter/p9mHost', async orig => ({ ...(await orig<object>()), dockerHost: () => filterHost() }))
vi.mock('../../services/dockerClient', () => ({ dockerSocketPath: () => '', dockerode: () => ({
  getVolume: (name: string) => ({ inspect: async () => {
    const device = name.includes('_host_') ? host.devices.get(name) : host.device
    if (device === undefined) throw Object.assign(new Error('no such volume'), { statusCode: 404 })
    return { Options: { device } }
  }, remove: async () => { host.steps.push(`volume rm ${name}`) } }),
  getImage: () => ({ inspect: async () => { await pull.work(); return {} } }),
  listVolumes: async () => ({ Volumes: host.overlays }),
}) }))
vi.mock('../../services/executor/ownFolders', async orig => {
  const real = await orig<typeof import('../../services/executor/ownFolders')>()
  const ownFolders = async () => { if (look.fails.shift() || look.silent) throw new Error('Docker does not answer'); return [{ path: '/srv/p9m', what: "Purgatorium's own folder" }] }
  return { ...real, stackOfFiles: async () => 'p9m', ownFolders, mountRootsNow: (folders = ownFolders) => real.mountRootsNow(folders) }
})
const pull = vi.hoisted(() => ({ work: async () => {} }))
const look = vi.hoisted(() => ({ below: [] as string[], error: '', silent: false, fails: [] as boolean[] }))
vi.mock('../../services/executor/hostFolders', async orig => {
  const real = await orig<typeof import('../../services/executor/hostFolders')>()
  const lookAtFolder = async () => { if (look.error) throw new Error(look.error); return { options: [], below: look.below } }
  return { ...real, lookAtFolder, rememberLooks: () => lookAtFolder }
})
vi.mock('../../services/imageMigration', async orig => ({ ...(await orig<object>()), imagesThisHostRuns: async (i: unknown) => i }))
vi.mock('../../services/egress/gateways', async orig => ({ ...(await orig<object>()), egressStatus: () => 'active' }))
// The gateway's image is on this host: no test asks the PC's own Docker, or the registry, for it
vi.mock('../../services/egress/gatewayImage', async orig => ({ ...(await orig<object>()), gatewayImageHere: async () => true, ensureGatewayImage: async () => {} }))
vi.mock('../../services/executor/egressFiles', async orig => ({ ...(await orig<object>()), applyMode: vi.fn(async (name: string) => { fs.writeFileSync(path.join(sandboxes, 'admin', name, 'envoy.yaml'), '{}') }) }))
vi.mock('../../services/executor/systemBase', async orig => ({ ...(await orig<object>()), assertOwnHolder: vi.fn(async () => {}), ensureHolder: vi.fn(async () => {}), removeHolder: vi.fn(async () => {}), removeSystemVolume: vi.fn(async () => {}), hasSystemVolume: vi.fn(async () => false), cleanUnusedBases: vi.fn(async () => []) }))
const dropInner = vi.hoisted(() => vi.fn(async (_name: string) => {}))
vi.mock('../../services/executor/innerLink', () => ({ dropInner }))
vi.mock('../../services/hardDisk', () => ({ setHardLimit: async () => {} }))
vi.mock('../../services/sleepPrune', async orig => ({ ...(await orig<object>()), keepLastPrune: vi.fn(async () => {}) }))
const started: string[] = []
vi.mock('../../services/executor/events', () => ({ announceStarted: vi.fn((name: string) => { started.push(name) }), announceStopped: vi.fn(), announce: vi.fn() }))
vi.mock('../../services/project', async orig => ({ ...(await orig<object>()), listProjectVolumes: async () => [], removeProjectContainers: async (n: string) => { made.delete(n) }, nudgeTraefik: async () => {} }))
/** How many may run at once */
const limit = vi.hoisted(() => ({ max: Infinity }))
vi.mock('../../services/quota', () => ({ reserveWake: async (_owner: string, name: string) =>
  [...made].filter(([n, l]) => n !== name && l.some(c => c.state === 'running')).length < limit.max ? { ok: true, release: () => {} } : { ok: false, refusal: { message: 'Running limit reached' } } }))

const { leaveOldFolder, migrateSubpaths, moveSandbox, NotMovedError } = await import('../../services/subpathMigration')
const { sandboxOps } = await import('../../services/executor/sandboxOps')
const { listSandboxes } = await import('../../services/executor/list')
const { applyLimits, setDiskLimit, setMounts, updateSleepSettings } = await import('../../services/executor/settings')
const { assertMadeAgain, notMadeAgain } = await import('../../services/executor/notMadeAgain')
const { clearProblem, forgetMove, noteMoving, readMoving, settled } = await import('../../services/executor/moveState')
const { folderOps } = await import('../../services/executor/inProcess/folder')
const { enforceLockOnce } = await import('../../services/executor/timerOps')
const { forgetRefusal } = await import('../../services/mountRefusal')
const { addPaused, isPaused, quiet } = await import('../../services/executor/pausedList')
const { pauseAll, resumePaused } = await import('../../services/executor/pause')
const { deepSleepNow } = await import('../../services/executor/takeDown')
const { forgetSandboxDir } = await import('../../services/sandboxPaths')
const { removeOnce } = await import('../../services/removing')
const { assertNotHeld } = await import('../../services/hold')
const { hostPathsIn } = await import('../../services/composeFiles')
const { mountForms, readMounts, withMounts } = await import('../../services/hostMounts')
const { migrateHostRoots } = await import('../../services/executor/hostRoots')
const { hostRootVolume } = await import('../../services/dockerFilter/volumeNames')
const { withOldMounts } = await import('../helpers/composeBodies')
const { compose025, newCompose } = await import('../helpers/sandboxCompose')

const dirOf = (name: string, owner = 'admin') => path.join(sandboxes, owner, name)
const fileOf = (name: string) => `${dirOf(name)}/docker-compose.yml`
const text = (name: string) => fs.readFileSync(fileOf(name), 'utf8')
const isNew = (name: string) => hostPathsIn(text(name)).size === 0
/** A sandbox of 0.25.0, or of the text given: running, stopped or without containers */
function sandbox(name: string, state: 'running' | 'exited' | 'none', compose = compose025('sysbox', name, { gateway: true })): void {
  const dir = dirOf(name)
  for (const d of ['certs/server', 'inner', 'ssh-host-keys', 'ports']) fs.mkdirSync(`${dir}/${d}`, { recursive: true })
  for (const f of ['instance-name', 'authorized_keys', 'daemon.json', 'frps.toml', 'Corefile', 'envoy.yaml']) fs.writeFileSync(`${dir}/${f}`, '{}')
  fs.writeFileSync(`${dir}/docker-compose.yml`, compose)
  if (state !== 'none') made.set(name, containersOf(`${dir}/docker-compose.yml`, state))
}
const media = (name: string, hosts = ['/srv/media/a']) => withOldMounts(compose025('sysbox', name), hosts.map((h, i) => ({ host: h, target: `/mnt/${i}`, readonly: true })))
const states = (name: string) => [...new Set((made.get(name) ?? []).map(c => c.state))]

beforeEach(() => {
  dropInner.mockClear()
  fs.rmSync(sandboxes, { recursive: true, force: true }); fs.rmSync(path.join(root, 'executor'), { recursive: true, force: true })
  fs.mkdirSync(path.join(root, 'executor'), { recursive: true })
  made.clear(); host.steps.length = 0; host.fail.clear(); host.device = HOST; host.overlays = []; started.length = 0; filterSays.refuse = null; filterSays.fails = []
  look.below = []; look.error = ''; look.silent = false; look.fails = []; host.fails = []; host.silent = false; host.devices.clear(); pull.work = async () => {}
  forgetSandboxDir(); for (const n of ['p9m-a', 'p9m-b', 'p9m-c', 'p9m-d']) clearProblem(n)
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {})
})
const said = (m: 'log' | 'warn' | 'error') => vi.mocked(console[m]).mock.calls.map(c => c.join(' ')).join('\n')

describe('the round at the start', () => {
  it('those that run first, then the stopped, then deep sleep; each as it was, taken down before it is made', async () => {
    sandbox('p9m-a', 'none'); sandbox('p9m-b', 'exited'); sandbox('p9m-c', 'running'); sandbox('p9m-d', 'running')
    expect(await migrateSubpaths()).toEqual({ moved: ['p9m-c', 'p9m-d', 'p9m-b', 'p9m-a'], failed: [], held: [] })
    expect(host.steps).toEqual(['down p9m-c', 'up p9m-c', 'down p9m-d', 'up p9m-d', 'down p9m-b', 'create p9m-b'])
    for (const n of ['p9m-a', 'p9m-b', 'p9m-c', 'p9m-d']) expect(isNew(n), n).toBe(true)
    expect([states('p9m-a'), states('p9m-b'), states('p9m-c')]).toEqual([[], ['created'], ['running']])
    expect(started).toEqual(['p9m-c', 'p9m-d'])
    expect(readMoving()).toEqual({})
    host.steps.length = 0
    expect(await migrateSubpaths()).toEqual({ moved: [], failed: [], held: [] })
    expect(host.steps).toEqual([])
  })
  it('a wider folder around the one it has is named in HOST_MOUNT_ROOTS: running, stopped or in deep sleep, it is made anew on the volume of the wider one', async () => {
    const narrow = (name: string) => withMounts(newCompose('sysbox', name), [{ host: '/data/media/a', target: '/mnt/0', readonly: true }], { stack: 'p9m', roots: ['/data/media'] })
    vi.stubEnv('HOST_MOUNT_ROOTS', '/data/media,/data')
    try {
      sandbox('p9m-a', 'running', narrow('p9m-a')); sandbox('p9m-b', 'exited', narrow('p9m-b')); sandbox('p9m-c', 'none', narrow('p9m-c'))
      expect((await migrateHostRoots()).sort()).toEqual(['p9m-a', 'p9m-b', 'p9m-c'])
      expect((await migrateSubpaths()).failed, said('error')).toEqual([])
      expect(host.steps).toEqual(['down p9m-a', 'up p9m-a', 'down p9m-b', 'create p9m-b'])
      const volumes = (n: string) => made.get(n)!.flatMap(c => c.mounts).map(m => m.Name ?? '').filter(v => v.includes('_host_'))
      for (const n of ['p9m-a', 'p9m-b']) expect(volumes(n), n).toEqual([hostRootVolume('p9m', '/data')])
      for (const n of ['p9m-a', 'p9m-b', 'p9m-c']) {
        expect(mountForms(text(n)), n).toEqual([{ mount: { host: '/data/media/a', target: '/mnt/0', readonly: true }, volume: hostRootVolume('p9m', '/data') }])
        expect(text(n), n).toContain('subpath: media/a')
      }
      host.steps.length = 0
      expect([await migrateHostRoots(), (await migrateSubpaths()).moved]).toEqual([[], []])
      expect(host.steps).toEqual([])
    } finally { vi.stubEnv('HOST_MOUNT_ROOTS', '/srv/media') }
  })
  it("the reader's kept connections to its Docker end once it is made anew, and only then", async () => {
    sandbox('p9m-a', 'running'); await migrateSubpaths(); expect(dropInner.mock.calls).toEqual([['p9m-a']])
    await migrateSubpaths(); expect(dropInner).toHaveBeenCalledTimes(1)
  })
  it('leaves no copy of the older file: there is no way back', async () => {
    sandbox('p9m-a', 'running')
    await migrateSubpaths()
    expect(fs.readdirSync(dirOf('p9m-a')).filter(f => f.startsWith('docker-compose.yml'))).toEqual(['docker-compose.yml'])
  })
  it('image and mounts change in one restart; the new image does not start: once more on the old', async () => {
    const old = (n: string) => compose025('sysbox', n).replace(/foxglove:[\d.]+-/, 'foxglove:0.14.0-')
    sandbox('p9m-a', 'running', old('p9m-a'))
    await migrateSubpaths()
    expect(host.steps).toEqual(['down p9m-a', 'up p9m-a'])
    expect(load(fileOf('p9m-a')).services.sandbox.image).not.toContain('0.14.0')
    sandbox('p9m-b', 'running', old('p9m-b'))
    host.fail.set('up p9m-b', () => { if (!text('p9m-b').includes('0.14.0')) throw new Error('no such image') })
    expect((await migrateSubpaths()).moved).toEqual(['p9m-b'])
    expect(text('p9m-b')).toContain('foxglove:0.14.0-')
    expect(isNew('p9m-b')).toBe(true)
  })
  it('one that is held or being started is left, and moved by its next start', async () => {
    sandbox('p9m-a', 'exited')
    fs.writeFileSync(`${dirOf('p9m-a')}/hold.json`, JSON.stringify({ reason: 'backup', since: new Date().toISOString(), wasRunning: true }))
    expect((await migrateSubpaths()).held).toEqual(['p9m-a'])
    expect(host.steps).toEqual([])
    fs.rmSync(`${dirOf('p9m-a')}/hold.json`)
    await sandboxOps.resumeSandbox('p9m-a')
    expect(host.steps).toEqual(['down p9m-a', 'up p9m-a'])
  })
})

describe('one that cannot come back is not touched', () => {
  const cases: [string, () => void, RegExp][] = [
    ['a disk below its folder', () => { look.below = ['/srv/media/a/disk1']; sandbox('p9m-b', 'running', media('p9m-b')) }, /\/srv\/media\/a\/disk1.*HOST_MOUNT_ROOTS/],
    ['a link that leads out', () => { look.error = 'path escapes the base directory'; sandbox('p9m-b', 'running', media('p9m-b')) }, /behind a link that leads out of \/srv\/media/],
    ['a root that is not taken any more', () => sandbox('p9m-b', 'running', media('p9m-b', ['/data/x'])), /\/data\/x is not at or under a folder of HOST_MOUNT_ROOTS/],
    ["a folder with Purgatorium's own files", () => sandbox('p9m-b', 'running', media('p9m-b', ['/srv/p9m/data'])), /\/srv\/p9m/],
    ['the whole host', () => sandbox('p9m-b', 'running', media('p9m-b', ['/'])), /HOST_MOUNT_ROOTS/],
    ['a bind nobody knows', () => sandbox('p9m-b', 'running', compose025('sysbox', 'p9m-b').replace('daemon.json:/etc', 'other.json:/etc')), /other\.json/],
    ['a file of its own that is gone', () => { sandbox('p9m-b', 'running'); fs.rmSync(`${dirOf('p9m-b')}/instance-name`) }, /instance-name is missing/],
  ]
  it.each(cases)('%s: it runs on as it is, named in the log and the list; the next one is moved', async (_what, given, why) => {
    given(); sandbox('p9m-c', 'running')
    const old = text('p9m-b'), before = made.get('p9m-b')
    expect(await migrateSubpaths()).toEqual({ moved: ['p9m-c'], failed: ['p9m-b'], held: [] })
    expect(host.steps.filter(s => s.endsWith('p9m-b'))).toEqual([])
    expect(text('p9m-b')).toBe(old); expect(made.get('p9m-b')).toBe(before)
    expect(said('error')).toMatch(why)
    expect(said('error')).toMatch(/NOT made anew, it keeps its old containers: /)
    const [row] = await listSandboxes('p9m-b')
    expect(row).toMatchObject({ status: 'running', not_moved: expect.stringMatching(why) })
    expect((await listSandboxes('p9m-c'))[0]).not.toHaveProperty('not_moved')
    // Nothing takes its containers away: neither deep sleep nor a change of its settings, which says why
    expect(notMadeAgain('p9m-b')).toMatch(why)
    await expect(updateSleepSettings('p9m-b', 'running', { idle_timeout: '1h' }, fileOf('p9m-b'))).rejects.toThrow(why)
    expect(text('p9m-b')).toBe(old)
  })
  it('asleep: a start starts the old containers; in deep sleep it has none, and the start says why', async () => {
    look.below = ['/srv/media/a/disk1']; sandbox('p9m-b', 'exited', media('p9m-b')); sandbox('p9m-c', 'none', media('p9m-c'))
    expect((await migrateSubpaths()).failed).toEqual(['p9m-b', 'p9m-c'])
    await sandboxOps.startSandbox('p9m-b')
    expect(states('p9m-b')).toEqual(['running'])
    await expect(sandboxOps.startSandbox('p9m-c')).rejects.toThrow(/disk1/)
    // The admin put it right: a restart makes it anew
    look.below = []
    await sandboxOps.restartSandbox('p9m-b')
    expect(isNew('p9m-b')).toBe(true)
    expect((await listSandboxes('p9m-b'))[0]).not.toHaveProperty('not_moved')
  })
  it('its mount is unmounted: that and the move in one step', async () => {
    look.below = ['/srv/media/a/disk1']; sandbox('p9m-b', 'running', media('p9m-b')); await migrateSubpaths(); look.below = []
    host.steps.length = 0
    expect(await setMounts('p9m-b', 'running', [])).toEqual([])
    expect(host.steps).toEqual(['down p9m-b', 'up p9m-b'])
    expect(isNew('p9m-b')).toBe(true); expect(readMounts(text('p9m-b'))).toEqual([])
    expect((await listSandboxes('p9m-b'))[0]).not.toHaveProperty('not_moved')
  })
  it('two are in the way: while it runs nothing changes; stopped they go one by one', async () => {
    look.below = ['/srv/media/x/disk1']; sandbox('p9m-b', 'running', media('p9m-b', ['/srv/media/a', '/srv/media/b'])); await migrateSubpaths()
    const [a, b] = readMounts(text('p9m-b')), old = text('p9m-b')
    await expect(setMounts('p9m-b', 'running', [b], { look: async () => ({ options: [], below: look.below }) })).rejects.toThrow(/nothing was changed/)
    expect(text('p9m-b')).toBe(old)
    for (const c of made.get('p9m-b')!) c.state = 'exited'
    expect(await setMounts('p9m-b', 'exited', [b])).toEqual([b])
    expect(readMounts(text('p9m-b'))).toEqual([b]); expect(made.has('p9m-b')).toBe(false)
    // It has no old containers any more to go on with
    expect((await listSandboxes('p9m-b'))[0]).toMatchObject({ status: 'deep_sleep', not_moved: expect.stringMatching(/disk1.*It cannot start until then/) })
    expect(await setMounts('p9m-b', 'deep_sleep', [])).toEqual([])
    expect(isNew('p9m-b')).toBe(true); expect(a).not.toEqual(b)
  })
  it('DOCKER_RULES=off: what docker-filter lets through stays, and the rest is moved', async () => {
    vi.stubEnv('DOCKER_RULES', 'off')
    try {
      sandbox('p9m-b', 'none', media('p9m-b', ['/data/x'])); await migrateSubpaths()
      expect([...hostPathsIn(text('p9m-b'))]).toEqual(['sandbox /mnt/0'])
      expect(() => assertMadeAgain('p9m-b')).not.toThrow()
    } finally { vi.stubEnv('DOCKER_RULES', '') }
  })
})

describe('its containers have an entry of HOST_MOUNT_ROOTS that is mounted from a wider one there now', () => {
  const NARROW = hostRootVolume('p9m', '/data/media'), WIDE = hostRootVolume('p9m', '/data')
  const names = ['p9m-a', 'p9m-b', 'p9m-c']
  const onNarrow = (name: string) => withMounts(newCompose('sysbox', name), [{ host: '/data/media/a', target: '/mnt/0', readonly: true }], { stack: 'p9m', roots: ['/data/media'] })
  const volumes = (n: string) => (made.get(n) ?? []).flatMap(c => c.mounts).map(m => m.Name ?? '').filter(v => v.includes('_host_'))
  const steps = (n: string) => host.steps.filter(s => s.endsWith(` ${n}`))
  const file = (n: string, f: string, body: object) => fs.writeFileSync(`${dirOf(n)}/${f}`, JSON.stringify(body))
  const LOCK = { by: 'a', role: 'user', at: '2026-12-26T00:00:00.000Z' }
  /** As the executor's start does, in a process that knows nothing of the one before */
  const start = async (then: () => void = () => {}) => {
    for (const n of names) { clearProblem(n); settled.delete(n); forgetRefusal(n) }
    host.steps.length = 0; vi.mocked(console.error).mockClear()
    await migrateHostRoots(); then()
    return migrateSubpaths()
  }
  beforeEach(() => { for (const n of names) forgetMove(n); vi.stubEnv('HOST_MOUNT_ROOTS', '/data/media,/data'); host.devices.set(NARROW, '/data/media').set(WIDE, '/data') })
  afterEach(() => { vi.stubEnv('HOST_MOUNT_ROOTS', '/srv/media') })

  it('held all through the round: its next start makes it anew', async () => {
    sandbox('p9m-a', 'exited', onNarrow('p9m-a')); file('p9m-a', 'hold.json', { reason: 'backup', since: new Date().toISOString(), wasRunning: true })
    expect((await start()).held).toEqual(['p9m-a'])
    fs.rmSync(`${dirOf('p9m-a')}/hold.json`)
    await sandboxOps.resumeSandbox('p9m-a')
    expect(steps('p9m-a')).toEqual(['down p9m-a', 'up p9m-a']); expect(volumes('p9m-a')).toEqual([WIDE])
  })
  it('locked and asleep in the round, then unlocked: its next start makes it anew', async () => {
    sandbox('p9m-a', 'exited', onNarrow('p9m-a')); file('p9m-a', 'lock.json', { ...LOCK, asleep: true })
    expect((await start()).held).toEqual(['p9m-a'])
    fs.rmSync(`${dirOf('p9m-a')}/lock.json`)
    await sandboxOps.startSandbox('p9m-a')
    expect(steps('p9m-a')).toEqual(['down p9m-a', 'up p9m-a']); expect(volumes('p9m-a')).toEqual([WIDE])
  })
  it('its file could not be changed either: so does its next start, both in one', async () => {
    sandbox('p9m-a', 'exited', onNarrow('p9m-a'))
    await sandboxOps.startSandbox('p9m-a')
    expect(steps('p9m-a')).toEqual(['down p9m-a', 'up p9m-a']); expect(volumes('p9m-a')).toEqual([WIDE])
  })

  describe('and it cannot be made anew', () => {
    /** a disk below the folder of p9m-b, which runs, and of p9m-c, which sleeps */
    const stuck = async () => {
      look.below = ['/data/media/a/disk1']
      sandbox('p9m-a', 'running', newCompose('sysbox', 'p9m-a')); sandbox('p9m-b', 'running', onNarrow('p9m-b')); sandbox('p9m-c', 'exited', onNarrow('p9m-c'))
      return start()
    }
    it('one that runs is stopped, and neither is started; the reason is on it and in the log; the others go on', async () => {
      expect(await stuck()).toEqual({ moved: [], failed: ['p9m-b', 'p9m-c'], held: [] })
      expect(host.steps).toEqual(['stop p9m-b'])
      expect([states('p9m-a'), states('p9m-b'), states('p9m-c')]).toEqual([['running'], ['exited'], ['exited']])
      expect(dropInner.mock.calls).toEqual([['p9m-b']])
      expect(said('error')).toMatch(/p9m-b: NOT made anew, .*disk1.*does not start/); expect(said('error')).not.toMatch(/keeps its old containers/)
      for (const n of ['p9m-b', 'p9m-c']) {
        expect((await listSandboxes(n))[0].not_moved, n).toMatch(/disk1.*does not start until then.*\/data\/media.*\/data/)
        await expect(sandboxOps.startSandbox(n), n).rejects.toThrow(/disk1.*does not start/)
        await expect(sandboxOps.restartSandbox(n), n).rejects.toThrow(/disk1/)
        // Nor again and again by the page of a visit, or by a watch
        expect(await sandboxOps.wakeSandbox(n), n).toEqual({ result: 'refused' })
        await expect(sandboxOps.startSandbox(n, { unlessUnderWay: true }), n).rejects.toThrow(/disk1/)
        expect(states(n), n).toEqual(['exited'])
      }
      // The next start of the executor finds the same, and has nothing to stop
      expect((await start()).failed).toEqual(['p9m-b', 'p9m-c']); expect(host.steps).toEqual([])
      sandbox('p9m-a', 'exited', newCompose('sysbox', 'p9m-a')); await sandboxOps.startSandbox('p9m-a'); expect(states('p9m-a')).toEqual(['running'])
    })
    it.each([['the entries are put right', () => vi.stubEnv('HOST_MOUNT_ROOTS', '/data/media'), NARROW], ['the disk is no longer in the way', () => { look.below = [] }, WIDE]])('%s: the one that ran runs again, the other sleeps on', async (_what, right, volume) => {
      await stuck(); await start(); right()
      expect((await start()).failed, said('error')).toEqual([])
      // Its containers are as its file says: they are only started, whatever would be in the way of new ones
      expect(steps('p9m-b')).toEqual(volume === NARROW ? ['start p9m-b'] : ['down p9m-b', 'up p9m-b'])
      expect([states('p9m-b'), volumes('p9m-b')]).toEqual([['running'], [volume]])
      expect(states('p9m-c')).not.toContain('running')
      expect(readMoving()).toEqual({}); expect((await listSandboxes('p9m-b'))[0]).not.toHaveProperty('not_moved')
      host.steps.length = 0; await sandboxOps.startSandbox('p9m-c')
      expect([states('p9m-c'), volumes('p9m-c')]).toEqual([['running'], [volume]])
    })
    it('put to sleep by hand since: it is left asleep', async () => {
      await stuck(); await sandboxOps.stopSandbox('p9m-b'); look.below = []
      await start(); expect(states('p9m-b')).toEqual(['created'])
    })
    it('a locked one that ran is not taken for one that fell asleep: it runs again too', async () => {
      look.below = ['/data/media/a/disk1']; sandbox('p9m-b', 'running', onNarrow('p9m-b')); file('p9m-b', 'lock.json', LOCK)
      await start(); expect(states('p9m-b')).toEqual(['exited'])
      await enforceLockOnce('p9m-b')
      expect(JSON.parse(fs.readFileSync(`${dirOf('p9m-b')}/lock.json`, 'utf8'))).not.toHaveProperty('asleep')
      look.below = []; await start(); expect(states('p9m-b')).toEqual(['running'])
    })
    it('its containers could not be taken down: the old ones are not started again', async () => {
      sandbox('p9m-b', 'running', onNarrow('p9m-b')); host.fail.set('down p9m-b', () => { throw new Error('Docker hangs') })
      expect((await start()).failed).toEqual(['p9m-b'])
      expect(steps('p9m-b')).toEqual(['down p9m-b', 'down p9m-b', 'stop p9m-b']); expect((await listSandboxes('p9m-b'))[0].not_moved).toMatch(/Docker hangs/)
      host.fail.clear(); await start(); expect([states('p9m-b'), volumes('p9m-b')]).toEqual([['running'], [WIDE]])
    })
    describe('and the whole server is stopped', () => {
      afterEach(() => { quiet(0); limit.max = Infinity })
      it('put to sleep with it: the next start does not wake it and says why, and the one after it is put right does', async () => {
        look.below = ['/data/media/a/disk1']; sandbox('p9m-b', 'exited', onNarrow('p9m-b')); addPaused(['p9m-b'])
        expect((await start()).failed).toEqual(['p9m-b'])
        expect(await resumePaused()).toEqual({ started: [], failed: ['p9m-b'] })
        expect([states('p9m-b'), isPaused('p9m-b')]).toEqual([['exited'], false])
        expect(said('error')).toMatch(/p9m-b was to run again after the stop of the server, and could not be woken: .*disk1/)
        look.below = []; await start()
        expect([states('p9m-b'), volumes('p9m-b'), readMoving()]).toEqual([['running'], [WIDE], {}])
      })
      it('while the round finds that one may be started again: it is not, and wakes with the others', async () => {
        await stuck(); vi.stubEnv('HOST_MOUNT_ROOTS', '/data/media')
        quiet(Infinity); await start()
        expect([states('p9m-b'), isPaused('p9m-b'), isPaused('p9m-c')]).toEqual([['exited'], true, false])
        expect(await resumePaused()).toEqual({ started: ['p9m-b'], failed: [] })
        expect([states('p9m-b'), volumes('p9m-b'), readMoving()]).toEqual([['running'], [NARROW], {}])
      })
      it('it begins just as the round starts that one again: the same', async () => {
        await stuck(); vi.stubEnv('HOST_MOUNT_ROOTS', '/data/media')
        const real = sandboxOps.startSandbox, begins = vi.spyOn(sandboxOps, 'startSandbox').mockImplementationOnce((...a) => { quiet(Infinity); return real.apply(sandboxOps, a) })
        try { await start(); expect(begins).toHaveBeenCalledOnce() } finally { begins.mockRestore() }
        expect([states('p9m-b'), isPaused('p9m-b')]).toEqual([['exited'], true])
        expect(await resumePaused()).toEqual({ started: ['p9m-b'], failed: [] })
      })
      it('its next start finds that one may be started again, and its owner has one place: those that ran before the stop come first', async () => {
        look.below = ['/data/media/a/disk1']; sandbox('p9m-b', 'running', onNarrow('p9m-b')); await start()
        sandbox('p9m-c', 'exited', newCompose('sysbox', 'p9m-c')); addPaused(['p9m-c'])
        vi.stubEnv('HOST_MOUNT_ROOTS', '/data/media'); limit.max = 1; await start()
        expect(await resumePaused()).toEqual({ started: ['p9m-c'], failed: ['p9m-b'] })
        expect([states('p9m-b'), states('p9m-c')]).toEqual([['exited'], ['running']])
        // It stays noted: once there is room, the next start of the server starts it
        limit.max = 2; await start(); expect([states('p9m-b'), readMoving()]).toEqual([['running'], {}])
      })
      it('locked once the round has put it on the list: it stays asleep; one that ran before the stop, locked meanwhile, is woken', async () => {
        const admin = { sub: 'root', role: 'admin' } as never
        await stuck(); sandbox('p9m-d', 'exited', newCompose('sysbox', 'p9m-d')); addPaused(['p9m-d'])
        vi.stubEnv('HOST_MOUNT_ROOTS', '/data/media'); await start(); expect(isPaused('p9m-b')).toBe(true)
        for (const name of ['p9m-b', 'p9m-d']) await folderOps['sandbox.lock'](admin, { name })
        expect(await resumePaused()).toEqual({ started: ['p9m-d'], failed: [] })
        expect([states('p9m-b'), states('p9m-d'), isPaused('p9m-b')]).toEqual([['exited'], ['running'], false])
        // Nor does the next start of the server start it
        await start(); await resumePaused(); expect(states('p9m-b')).not.toContain('running')
      })
      it('put into deep sleep by hand once the round has put it on the list, and one that ran before the stop: both stay asleep', async () => {
        await stuck(); sandbox('p9m-d', 'exited', newCompose('sysbox', 'p9m-d')); addPaused(['p9m-d'])
        vi.stubEnv('HOST_MOUNT_ROOTS', '/data/media'); await start(); expect([isPaused('p9m-b'), isPaused('p9m-d')]).toEqual([true, true])
        for (const name of ['p9m-b', 'p9m-d']) await deepSleepNow(name)
        expect(await resumePaused()).toEqual({ started: [], failed: [] })
        // Nor does the next start of the server start them
        await start(); await resumePaused()
        for (const name of ['p9m-b', 'p9m-d']) expect(states(name), name).not.toContain('running')
      })
      it('locked just as the round starts it and the stop begins: it is not put on the list', async () => {
        await stuck(); vi.stubEnv('HOST_MOUNT_ROOTS', '/data/media')
        const real = sandboxOps.startSandbox, begins = vi.spyOn(sandboxOps, 'startSandbox').mockImplementationOnce(async (...a) => {
          quiet(Infinity); const did = await real.apply(sandboxOps, a)
          await folderOps['sandbox.lock']({ sub: 'root', role: 'admin' } as never, { name: 'p9m-b' })
          return did
        })
        try { await start(); expect(begins).toHaveBeenCalledOnce() } finally { begins.mockRestore() }
        expect(isPaused('p9m-b')).toBe(false)
      })
      it('one that a backup held through the round: a stop later does not wait for it, and it is tried again', async () => {
        await stuck(); look.below = []; file('p9m-b', 'hold.json', { reason: 'backup', since: new Date().toISOString(), wasRunning: false })
        expect((await start()).held).toEqual(['p9m-b']); fs.rmSync(`${dirOf('p9m-b')}/hold.json`)
        expect((await pauseAll({ waitMs: 100, lookMs: 1 })).failed).toEqual([])
        quiet(0); await start(); await resumePaused()
        expect([states('p9m-b'), volumes('p9m-b'), readMoving()]).toEqual([['running'], [WIDE], {}])
      })
    })
    it('its stop fails once: tried again, and it is down', async () => {
      host.fail.set('stop p9m-b', () => { host.fail.delete('stop p9m-b'); throw new Error('Docker hangs') })
      expect((await stuck()).failed).toEqual(['p9m-b', 'p9m-c'])
      expect([steps('p9m-b'), states('p9m-b')]).toEqual([['stop p9m-b', 'stop p9m-b'], ['exited']]); expect(said('error')).not.toMatch(/could not be stopped/)
    })
    it('it cannot be stopped: the log says so, and the others are looked at', async () => {
      host.fail.set('stop p9m-b', () => { throw new Error('Docker hangs') })
      expect((await stuck()).failed).toEqual(['p9m-b', 'p9m-c']); expect(said('error')).toMatch(/p9m-b: .*could not be stopped.*Docker hangs/)
    })
  })

  describe('whichever way the list came to name only the wider one', () => {
    const DISK = ['/data/media/a/disk1']
    const refuses = async () => {
      expect((await start()).failed).toEqual(['p9m-b', 'p9m-c'])
      for (const n of ['p9m-b', 'p9m-c']) {
        expect((await listSandboxes(n))[0].not_moved, n).toMatch(/disk1.*does not start until then.*\/data\/media.*\/data/)
        await expect(sandboxOps.startSandbox(n), n).rejects.toThrow(/disk1.*does not start/)
        expect([states(n), volumes(n)], n).toEqual([['exited'], [NARROW]])
      }
    }
    const both = () => { look.below = DISK; sandbox('p9m-b', 'running', onNarrow('p9m-b')); sandbox('p9m-c', 'exited', onNarrow('p9m-c')) }
    it.each(['/data', '/data,/other'])('%s, the narrower entry taken out after the stop, before it, or never beside it: stopped, and not started', async roots => {
      both(); await start(); expect(states('p9m-b')).toEqual(['exited'])
      vi.stubEnv('HOST_MOUNT_ROOTS', roots); await refuses(); expect(host.steps).toEqual([])
      for (const n of names) forgetMove(n)
      both(); await refuses(); expect(host.steps).toEqual(['stop p9m-b'])
      // The folders one by one, as the reason says
      vi.stubEnv('HOST_MOUNT_ROOTS', '/data/media,/data/other')
      expect((await start()).failed).toEqual([]); expect([states('p9m-b'), volumes('p9m-b')]).toEqual([['running'], [NARROW]])
    })
    it('nothing in the way: made anew on the wider one', async () => {
      both(); look.below = []; vi.stubEnv('HOST_MOUNT_ROOTS', '/data')
      expect((await start()).failed).toEqual([])
      expect([states('p9m-b'), volumes('p9m-b'), volumes('p9m-c')]).toEqual([['running'], [WIDE], [WIDE]])
    })
    it('no wider one is left: it runs on, and is started as before', async () => {
      both(); vi.stubEnv('HOST_MOUNT_ROOTS', '/other,/else')
      await start(); expect(host.steps).toEqual([]); expect(states('p9m-b')).toEqual(['running'])
      await sandboxOps.startSandbox('p9m-c'); expect([states('p9m-c'), volumes('p9m-c')]).toEqual([['running'], [NARROW]])
    })
    it('a service that has the volume by hand in the file: stopped too', async () => {
      const doc = yaml.load(newCompose('sysbox', 'p9m-b')) as { services: Record<string, { volumes?: unknown[] }>; volumes?: Record<string, unknown> }
      doc.services.socat.volumes = [...doc.services.socat.volumes ?? [], { type: 'volume', source: 'mine', target: '/mine', volume: { subpath: 'a' } }]
      doc.volumes = { ...doc.volumes, mine: { external: true, name: NARROW } }
      sandbox('p9m-b', 'running', yaml.dump(doc, { lineWidth: -1 })); expect(volumes('p9m-b')).toEqual([NARROW])
      vi.stubEnv('HOST_MOUNT_ROOTS', '/data'); expect((await start()).failed).toEqual(['p9m-b'])
      expect(host.steps).toEqual(['stop p9m-b']); await expect(sandboxOps.startSandbox('p9m-b')).rejects.toThrow(/does not start until then/)
      expect(states('p9m-b')).toEqual(['exited'])
    })
  })

  describe('the entry has another name now, and its folder is the same', () => {
    const VM = '/run/desktop/mnt/host/c/Work'
    const on = (root: string, device: string) => {
      host.devices.set(hostRootVolume('p9m', root), device)
      const of = (n: string) => withMounts(newCompose('sysbox', n), [{ host: `${root}/a`, target: '/mnt/0', readonly: true }], { stack: 'p9m', roots: [root] })
      sandbox('p9m-b', 'running', of('p9m-b')); sandbox('p9m-c', 'exited', of('p9m-c'))
    }
    it.each([
      ['in another case', '/c/Work', VM, '/c/work'], ['in another case, on Linux', '/d/Data', '/d/Data', '/d/data'],
      ['beside it in another case', '/d/Data', '/d/Data', '/d/data,/d/Data'], ['the same, the other way round', '/d/data', '/d/data', '/d/Data,/d/data'],
      ['another name of the drive', '/c/Work', VM, '/host_mnt/c/Work'], ['the name in the VM', '/c/Work', VM, VM], ['/c/x for the name in the VM', VM, VM, '/c/Work'], ['another name, in another case', '/c/Work', VM, '/mnt/host/c/work'],
    ])('%s, and a disk is below: it runs on, and is started as before', async (_what, root, device, roots) => {
      on(root, device); look.below = [`${root}/a/disk1`]; vi.stubEnv('HOST_MOUNT_ROOTS', roots)
      await start(); expect(host.steps, said('error')).toEqual([]); expect(states('p9m-b')).toEqual(['running'])
      await sandboxOps.startSandbox('p9m-c'); expect(host.steps).toEqual(['start p9m-c'])
      for (const n of ['p9m-b', 'p9m-c']) expect(volumes(n), n).toEqual([hostRootVolume('p9m', root)])
    })
    it('another name of the drive, and nothing in the way: made anew on the volume of that one', async () => {
      on('/c/Work', VM); vi.stubEnv('HOST_MOUNT_ROOTS', '/host_mnt/c/Work')
      expect((await start()).failed).toEqual([]); expect([states('p9m-b'), volumes('p9m-b')]).toEqual([['running'], [hostRootVolume('p9m', '/host_mnt/c/Work')]])
    })
    it('a folder of a drive in a wider one: the reason names it as the list had it, and what it says helps', async () => {
      on('/c/Work/media', `${VM}/media`); look.below = ['/c/Work/media/a/disk1']; vi.stubEnv('HOST_MOUNT_ROOTS', '/c/Work')
      expect((await start()).failed).toEqual(['p9m-b', 'p9m-c']); expect(host.steps).toEqual(['stop p9m-b'])
      const says = (await listSandboxes('p9m-b'))[0].not_moved
      expect(says).toMatch(/in place of \/c\/Work, \/c\/Work\/media among them/); expect(says).not.toMatch(/run\/desktop/)
      vi.stubEnv('HOST_MOUNT_ROOTS', '/c/Work/media,/c/Work/other')
      expect((await start()).failed).toEqual([]); expect(states('p9m-b')).toEqual(['running'])
    })
  })

  describe('Docker does not answer once', () => {
    const own = (...f: boolean[]) => () => { look.fails = f }, lists = (...f: boolean[]) => () => { host.fails = f }
    it.each([['its own folders', own(true)], ['the containers', lists(false, true)]])('%s: the round tries again, and it is made anew and runs', async (_what, once) => {
      sandbox('p9m-b', 'running', onNarrow('p9m-b'))
      expect(await start(once), said('error')).toEqual({ moved: ['p9m-b'], failed: [], held: [] })
      expect(steps('p9m-b')).toEqual(['down p9m-b', 'up p9m-b']); expect([states('p9m-b'), volumes('p9m-b')]).toEqual([['running'], [WIDE]])
    })
    it.each([['its own folders', own(true, false, true), /does not answer/], ['the containers', lists(false, true, false, true), /does not list/]])('%s, and again: stopped, with the reason', async (_what, twice, why) => {
      sandbox('p9m-b', 'running', onNarrow('p9m-b'))
      expect((await start(twice)).failed).toEqual(['p9m-b'])
      expect(steps('p9m-b')).toEqual(['stop p9m-b']); expect((await listSandboxes('p9m-b'))[0].not_moved).toMatch(why)
      await start(); expect([states('p9m-b'), volumes('p9m-b')]).toEqual([['running'], [WIDE]])
    })
    it('the containers, at the first look: the round tries again, and it is made anew and runs; so too when the next answer fails', async () => {
      for (const next of [false, true]) {
        forgetMove('p9m-b'); sandbox('p9m-b', 'running', onNarrow('p9m-b'))
        expect(await start(() => { host.fails = [true]; look.fails = [next] }), said('error')).toEqual({ moved: ['p9m-b'], failed: [], held: [] })
        expect(steps('p9m-b')).toEqual(['down p9m-b', 'up p9m-b']); expect([states('p9m-b'), volumes('p9m-b')]).toEqual([['running'], [WIDE]])
      }
    })
    it('the containers, at the first look, and again: not known, so it is not stopped', async () => {
      sandbox('p9m-b', 'running', onNarrow('p9m-b'))
      expect((await start(lists(true, true))).failed).toEqual(['p9m-b']); expect([host.steps, states('p9m-b')]).toEqual([[], ['running']])
      expect((await listSandboxes('p9m-b'))[0].not_moved).toMatch(/does not list/)
    })
    it('when it is asked whether one that cannot be made anew may run on: asked again, and it is stopped', async () => {
      look.below = ['/data/media/a/disk1']; sandbox('p9m-b', 'running', onNarrow('p9m-b'))
      expect((await start(own(false, true))).failed).toEqual(['p9m-b'])
      expect([steps('p9m-b'), states('p9m-b')]).toEqual([['stop p9m-b'], ['exited']])
    })
    it.each([['its own folders', own(false, true)], ['the containers', lists(false, false, true)], ['a volume', () => { filterSays.fails = [true] }]])('%s, at a start: that start ends, and the next visit makes it anew', async (_what, once) => {
      sandbox('p9m-a', 'exited', onNarrow('p9m-a')); once()
      await expect(sandboxOps.startSandbox('p9m-a')).rejects.toThrow(/(does not answer|does not list|cannot read).*does not start until then/)
      expect(host.steps).toEqual([])
      expect((await sandboxOps.wakeSandbox('p9m-a')).result).toBe('started'); expect((await sandboxOps.wakeEnded('p9m-a')).ok, said('error')).toBe(true)
      expect([states('p9m-a'), volumes('p9m-a')]).toEqual([['running'], [WIDE]])
    })
    it('when a start asks whether there is anything to do: not started on the old containers; the next start makes it anew', async () => {
      sandbox('p9m-a', 'exited', onNarrow('p9m-a')); look.fails = [true]
      await expect(sandboxOps.startSandbox('p9m-a')).rejects.toThrow(/does not start until then/)
      expect(host.steps).toEqual([])
      await sandboxOps.startSandbox('p9m-a')
      expect(steps('p9m-a')).toEqual(['down p9m-a', 'up p9m-a']); expect(volumes('p9m-a')).toEqual([WIDE])
    })
    it('nor from its file, when it has no containers', async () => {
      sandbox('p9m-a', 'none', onNarrow('p9m-a')); look.fails = [true]
      await expect(sandboxOps.startSandbox('p9m-a')).rejects.toThrow(/\/data\/media/)
      expect(host.steps).toEqual([])
      await sandboxOps.startSandbox('p9m-a'); expect(volumes('p9m-a')).toEqual([WIDE])
    })
    it('at all, at a start: the start ends with that', async () => {
      sandbox('p9m-a', 'exited', onNarrow('p9m-a')); look.silent = true
      await expect(sandboxOps.startSandbox('p9m-a')).rejects.toThrow(/does not answer/)
      look.silent = false; host.silent = true
      await expect(sandboxOps.startSandbox('p9m-a')).rejects.toThrow(/does not list/)
      expect([host.steps, states('p9m-a')]).toEqual([[], ['exited']])
    })
    it('when it was found that it cannot be made anew: neither by a start nor by a restart', async () => {
      for (const [fails, why] of [[[false, true], /disk1.*does not start until then/], [[false, true, true], /does not answer/]] as const) for (const act of ['startSandbox', 'restartSandbox'] as const) {
        forgetMove('p9m-a'); sandbox('p9m-a', 'exited', onNarrow('p9m-a')); await migrateHostRoots()
        look.below = ['/data/media/a/disk1']; look.fails = [...fails]
        await expect(sandboxOps[act]('p9m-a'), act).rejects.toThrow(why)
        expect([host.steps, states('p9m-a')], act).toEqual([[], ['exited']])
      }
    })
    it('one without a host folder is started all the same', async () => {
      sandbox('p9m-a', 'exited', newCompose('sysbox', 'p9m-a')); look.silent = true
      await sandboxOps.startSandbox('p9m-a'); expect(states('p9m-a')).toEqual(['running'])
    })
    it('when the take-down failed: what it stopped is not started again, and the next round goes on', async () => {
      sandbox('p9m-b', 'running', onNarrow('p9m-b'))
      host.fail.set('down p9m-b', () => { for (const c of made.get('p9m-b')!) c.state = 'exited'; look.silent = true; throw new Error('Docker hangs') })
      expect((await start()).failed).toEqual(['p9m-b']); expect([steps('p9m-b'), states('p9m-b')]).toEqual([['down p9m-b'], ['exited']])
      look.silent = false; host.fail.clear(); await start(); expect([states('p9m-b'), volumes('p9m-b')]).toEqual([['running'], [WIDE]])
    })
  })

  it('one that could not be stopped: a start of its other containers does not start any', async () => {
    look.below = ['/data/media/a/disk1']; sandbox('p9m-b', 'running', onNarrow('p9m-b')); host.fail.set('stop p9m-b', () => { throw new Error('Docker hangs') })
    await start(); expect(states('p9m-b')).toEqual(['running']); host.steps.length = 0
    await expect(sandboxOps.startSandbox('p9m-b')).rejects.toThrow(/does not start until then/); expect(host.steps).toEqual([])
  })
  it('held through the round, and refused when its backup lets it go: it runs again once that is put right', async () => {
    const hold = { reason: 'backup', since: new Date().toISOString(), wasRunning: true }
    sandbox('p9m-a', 'exited', onNarrow('p9m-a')); file('p9m-a', 'hold.json', hold)
    expect((await start()).held).toEqual(['p9m-a'])
    look.below = ['/data/media/a/disk1']; file('p9m-a', 'hold.json', { ...hold, resuming: true })
    await expect(sandboxOps.resumeSandbox('p9m-a')).rejects.toThrow(/disk1/)
    fs.rmSync(`${dirOf('p9m-a')}/hold.json`); look.below = []
    await start(); expect([states('p9m-a'), volumes('p9m-a')]).toEqual([['running'], [WIDE]])
  })
  describe('locked', () => {
    const lock = (role: 'admin' | 'user') => folderOps['sandbox.lock']({ sub: role, role, via: 'session' }, { name: 'p9m-b' })
    const stopped = async () => { look.below = ['/data/media/a/disk1']; sandbox('p9m-b', 'running', onNarrow('p9m-b')) }
    it('while it is stopped for this: the round leaves it stopped, and it counts as asleep', async () => {
      await stopped(); await start(); await lock('admin')
      await enforceLockOnce('p9m-b'); expect(JSON.parse(fs.readFileSync(`${dirOf('p9m-b')}/lock.json`, 'utf8'))).toMatchObject({ asleep: true })
      look.below = []; await start(); expect(states('p9m-b')).not.toContain('running')
    })
    it("the admin's lock in the place of its owner's: so too, also before the watch has seen it", async () => {
      await stopped(); file('p9m-b', 'lock.json', LOCK); await start(); await lock('admin')
      look.below = []; await start(); expect(states('p9m-b')).not.toContain('running')
    })
    it('before the stop, and asked for once more: it runs again', async () => {
      await stopped(); file('p9m-b', 'lock.json', LOCK); await start(); await lock('user')
      look.below = []; await start(); expect(states('p9m-b')).toEqual(['running'])
    })
  })

  it('Docker or the file cannot be read: nothing is stopped', async () => {
    sandbox('p9m-a', 'running', onNarrow('p9m-a')); await migrateHostRoots(); look.silent = true
    expect((await start()).failed).toEqual(['p9m-a']); expect([host.steps, states('p9m-a')]).toEqual([[], ['running']])
    look.silent = false; sandbox('p9m-b', 'running', onNarrow('p9m-b')); fs.writeFileSync(fileOf('p9m-b'), 'services: [')
    expect(await start()).toMatchObject({ moved: ['p9m-a'], failed: ['p9m-b'] }); expect([steps('p9m-b'), states('p9m-b')]).toEqual([[], ['running']])
  })
  it('the wider entry is not taken: the sandbox has nothing to do with it, runs on and is started as ever', async () => {
    vi.stubEnv('HOST_MOUNT_ROOTS', '/srv/media,/srv'); look.below = ['/srv/media/a/disk1']
    const own = (n: string) => withMounts(newCompose('sysbox', n), [{ host: '/srv/media/a', target: '/mnt/0', readonly: true }], { stack: 'p9m', roots: ['/srv/media'] })
    sandbox('p9m-a', 'running', own('p9m-a')); sandbox('p9m-b', 'exited', own('p9m-b'))
    expect(await start()).toEqual({ moved: [], failed: [], held: [] })
    await sandboxOps.startSandbox('p9m-b')
    expect(host.steps).toEqual(['start p9m-b']); expect([states('p9m-a'), states('p9m-b')]).toEqual([['running'], ['running']])
  })
})

describe('a sysbox-vm sandbox made under another compose project', () => {
  it('neither moved nor started on its old containers: the start says the way out', async () => {
    const { ensureHolder, RenamedError } = await import('../../services/executor/systemBase')
    vi.mocked(ensureHolder).mockImplementation(async n => { if (n === 'p9m-a') throw new RenamedError(n, 'old') })
    try {
      sandbox('p9m-a', 'exited'); sandbox('p9m-b', 'running'); const old = text('p9m-a')
      expect(await migrateSubpaths()).toMatchObject({ moved: ['p9m-b'], failed: ['p9m-a'] })
      expect(said('error')).toBe('') // systemBase.ts says it once, for all of them
      await expect(sandboxOps.startSandbox('p9m-a')).rejects.toThrow(/COMPOSE_PROJECT_NAME=old/)
      expect(host.steps.filter(s => s.endsWith('p9m-a'))).toEqual([]); expect(text('p9m-a')).toBe(old); expect(states('p9m-a')).toEqual(['exited'])
      expect((await listSandboxes('p9m-a'))[0].not_moved).toMatch(/COMPOSE_PROJECT_NAME=old/)
    } finally { vi.mocked(ensureHolder).mockReset().mockResolvedValue(undefined) }
  })
  it('a running one is not stopped by Restart, whatever else docker-filter has against it', async () => {
    const { assertOwnHolder, RenamedError } = await import('../../services/executor/systemBase')
    vi.mocked(assertOwnHolder).mockImplementation(async n => { throw new RenamedError(n, 'old') }); vi.stubEnv('DOCKER_RULES', 'enforce')
    try {
      sandbox('p9m-a', 'running'); fs.writeFileSync(fileOf('p9m-a'), text('p9m-a').replace('services:', 'services:\n  extra: { image: "evil/x:1", privileged: true }'))
      await expect(sandboxOps.restartSandbox('p9m-a')).rejects.toThrow(/COMPOSE_PROJECT_NAME=old/)
      expect(host.steps.filter(s => /^(stop|down|up|start) /.test(s))).toEqual([]); expect(states('p9m-a')).toEqual(['running'])
    } finally { vi.mocked(assertOwnHolder).mockReset().mockResolvedValue(undefined); vi.stubEnv('DOCKER_RULES', '') }
  })
})

describe('Purgatorium stopped half way, or Docker fails', () => {
  it('after the write, before the containers: the next start makes them anew', async () => {
    sandbox('p9m-a', 'running'); fs.writeFileSync(fileOf('p9m-a'), newCompose('sysbox', 'p9m-a', { gateway: true })); noteMoving('p9m-a', 'running')
    expect((await migrateSubpaths()).moved).toEqual(['p9m-a'])
    expect(host.steps).toEqual(['down p9m-a', 'up p9m-a'])
    // Without the note as well: its containers say it
    sandbox('p9m-b', 'exited'); fs.writeFileSync(fileOf('p9m-b'), newCompose('sysbox', 'p9m-b')); host.steps.length = 0
    await migrateSubpaths()
    expect(host.steps).toEqual(['down p9m-b', 'create p9m-b'])
  })
  it('after the containers were gone: one that ran runs again, a stopped one is made stopped', async () => {
    for (const [n, was] of [['p9m-a', 'running'], ['p9m-b', 'stopped']] as const) { sandbox(n, 'none', newCompose('sysbox', n)); noteMoving(n, was) }
    noteMoving('p9m-gone', 'running')
    await migrateSubpaths()
    expect(host.steps).toEqual(['up p9m-a', 'create p9m-b'])
    expect(readMoving()).toEqual({})
  })
  it('only some of its containers were made: a start makes them all', async () => {
    sandbox('p9m-a', 'exited', newCompose('sysbox', 'p9m-a')); made.set('p9m-a', made.get('p9m-a')!.slice(0, 1)); noteMoving('p9m-a', 'running')
    await sandboxOps.startSandbox('p9m-a')
    expect(host.steps).toEqual(['down p9m-a', 'up p9m-a']); expect(made.get('p9m-a')!.length).toBeGreaterThan(1)
  })
  it('the take-down fails with nothing gone: the old file is back and the old containers run', async () => {
    sandbox('p9m-a', 'running'); const old = text('p9m-a')
    host.fail.set('down p9m-a', () => { throw new Error('Docker hangs') })
    expect((await migrateSubpaths()).failed).toEqual(['p9m-a'])
    expect(text('p9m-a')).toBe(old); expect(host.steps).toEqual(['down p9m-a', 'start p9m-a']); expect(states('p9m-a')).toEqual(['running'])
    expect(readMoving()).toEqual({})
  })
  it('up fails: it stays down with its error in the list, and its next start, or the next round, brings it up', async () => {
    for (const again of [() => sandboxOps.startSandbox('p9m-a'), () => migrateSubpaths()]) {
      made.clear(); sandbox('p9m-a', 'running')
      host.fail.set('up p9m-a', () => { throw new Error('no space left on device') })
      expect((await migrateSubpaths()).failed).toEqual(['p9m-a'])
      expect((await listSandboxes('p9m-a'))[0]).toMatchObject({ status: 'deep_sleep', not_moved: expect.stringContaining('no space left') })
      host.fail.clear(); await again()
      expect(states('p9m-a')).toEqual(['running']); expect(readMoving()).toEqual({})
      expect((await listSandboxes('p9m-a'))[0]).not.toHaveProperty('not_moved')
    }
  })
})

describe('one docker-filter would not let be made again', () => {
  const changed = (rt: string, change: (services: Record<string, Record<string, unknown>>) => void) => (name: string) => {
    const doc = yaml.load(compose025(rt, name)) as { services: Record<string, Record<string, unknown>> }
    change(doc.services); return yaml.dump(doc, { lineWidth: -1 })
  }
  const cases: [string, (name: string) => string, RegExp][] = [
    ['a service added by hand', changed('sysbox', s => { s.db = { image: 'postgres:16' } }), /container db.*image/],
    ['a service added by hand, on an image it may have', changed('sysbox', s => { s.more = { image: s.socat.image, restart: 'no' } }), /container more.*has only the containers/],
    ['a host name', changed('sysbox', s => { s.sandbox.hostname = 'mine' }), /container sandbox.*Hostname/],
    ['a command', changed('sysbox', s => { s.sandbox.command = ['/bin/sh', '-c', 'true'] }), /container sandbox.*run only the command/],
    ['privileged', changed('sysbox', s => { s.sandbox.privileged = true }), /container sandbox.*Privileged/],
    ['a custom runtime', changed('sysbox', s => { s.sandbox.image = 'registry.example.com/mine:1'; (s.sandbox.labels as Record<string, string>)['p9m.runtime'] = 'mine' }), /container sandbox.*image/],
    ['a port', changed('sysbox', s => { s.frps.ports = [{ target: 80, published: '8080', protocol: 'tcp' }] }), /container frps.*PortBindings/],
    ['a setting nobody knows', changed('sysbox', s => { s.sandbox.gpus = 'all' }), /sandbox\.gpus/],
    ['a network of its own choosing', name => changed('sysbox', s => { s.sandbox.networks = { default: null, nextcloud_default: null } })(name).replace('\nnetworks:\n', '\nnetworks:\n  nextcloud_default:\n    external: true\n'), /container sandbox.*network/],
    ['another project name', name => `name: other\n${changed('sysbox', () => {})(name)}`, /names another project/],
  ]
  it.each(cases)('%s: it runs on, named with the rule; nothing is taken down', async (_what, compose, why) => {
    for (const state of ['running', 'exited', 'none'] as const) {
      sandbox('p9m-b', state, compose('p9m-b')); sandbox('p9m-c', 'none'); const old = text('p9m-b'); host.steps.length = 0
      expect(await migrateSubpaths(), state).toMatchObject({ moved: ['p9m-c'], failed: ['p9m-b'] })
      expect(host.steps).toEqual([]); expect(text('p9m-b')).toBe(old); expect(readMoving()).toEqual({})
      expect(states('p9m-b')).toEqual(state === 'none' ? [] : [state])
      expect(said('error')).toMatch(why)
      if (state !== 'none') expect((await listSandboxes('p9m-b'))[0]).toMatchObject({ not_moved: expect.stringMatching(why) })
      expect(() => assertMadeAgain('p9m-b')).toThrow(why)
      made.delete('p9m-b')
    }
    // It sleeps and wakes on the containers it has
    sandbox('p9m-b', 'exited', compose('p9m-b')); await sandboxOps.startSandbox('p9m-b')
    expect(host.steps).toEqual(['start p9m-b'])
  })
  it('one of the removed dind runtime is not even looked at: left on its containers, no failure', async () => {
    sandbox('p9m-b', 'running', changed('sysbox', s => { s.sandbox.privileged = true; (s.sandbox.labels as Record<string, string>)['p9m.runtime'] = 'dind' })('p9m-b')); const old = text('p9m-b')
    expect(await migrateSubpaths()).toEqual({ moved: [], failed: [], held: [] })
    expect(host.steps).toEqual([]); expect(text('p9m-b')).toBe(old)
    expect(() => assertMadeAgain('p9m-b')).toThrow(/removed dind runtime/)
    await sandboxOps.restartSandbox('p9m-b'); expect(host.steps).toEqual(['stop p9m-b', 'start p9m-b'])
  })
  it('it sleeps, and one of its two faults is a mount: unmounting that takes no container away', async () => {
    sandbox('p9m-b', 'exited', withOldMounts(changed('sysbox', s => { s.sandbox.hostname = 'mine' })('p9m-b'), [{ host: '/data/x', target: '/mnt/0', readonly: true }]))
    await migrateSubpaths()
    await expect(setMounts('p9m-b', 'exited', [])).rejects.toThrow(/nothing was changed.*Hostname/)
    expect(host.steps).toEqual([]); expect(states('p9m-b')).toEqual(['exited'])
  })
  it('DOCKER_RULES=report: docker-filter lets it through, so it is moved', async () => {
    vi.stubEnv('DOCKER_RULES', 'off')
    try { sandbox('p9m-b', 'running', cases[2][1]('p9m-b')); expect((await migrateSubpaths()).moved).toEqual(['p9m-b']) } finally { vi.stubEnv('DOCKER_RULES', '') }
  })
  it('it refuses after the take-down all the same: the log says whose fault it is, and which rule', async () => {
    sandbox('p9m-b', 'running'); filterSays.refuse = () => { throw new Refused('some rule', 'HostConfig.New') }
    expect((await migrateSubpaths()).failed).toEqual(['p9m-b'])
    expect(said('error')).toMatch(/p9m-b: a fault of Purgatorium's own.*HostConfig\.New \(rule: some rule\)/)
    filterSays.refuse = null; await sandboxOps.startSandbox('p9m-b'); expect(states('p9m-b')).toEqual(['running'])
  })
})

describe('changed while it is looked at', () => {
  /** What is done during its pull, once */
  const during = (work: () => Promise<unknown>) => { let done = false; pull.work = async () => { if (!done) { done = true; await work() } } }
  it('a Stop during the pull: it stays stopped', async () => {
    sandbox('p9m-a', 'running'); during(() => sandboxOps.stopSandbox('p9m-a'))
    await migrateSubpaths()
    expect(host.steps).toEqual(['stop p9m-a', 'down p9m-a', 'create p9m-a']); expect(states('p9m-a')).toEqual(['created'])
  })
  it('new limits during the pull are in the new file', async () => {
    sandbox('p9m-a', 'running')
    const file = fileOf('p9m-a')
    during(() => applyLimits('p9m-a', 'running', { cpus: 1.5 }, { composePath: () => file, update: async () => {}, freshUsage: async () => 0, runtime: () => 'sysbox' }).then(() => setDiskLimit('p9m-a', 123 * 1024 ** 2, file)))
    expect((await migrateSubpaths()).moved).toEqual(['p9m-a'])
    expect(load(file).services.sandbox).toMatchObject({ cpus: 1.5 }); expect(text('p9m-a')).toContain(String(123)); expect(isNew('p9m-a')).toBe(true)
  })
  it('a Stop and new limits while its containers go and come wait for the end, and hold', async () => {
    sandbox('p9m-a', 'running'); const file = fileOf('p9m-a'); let later: Promise<unknown> = Promise.resolve()
    host.fail.set('down p9m-a', () => { later = Promise.all([sandboxOps.stopSandbox('p9m-a'), setDiskLimit('p9m-a', 123 * 1024 ** 2, file)]) })
    await migrateSubpaths(); await later
    expect(host.steps).toEqual(['down p9m-a', 'up p9m-a', 'stop p9m-a']); expect(states('p9m-a')).toEqual(['exited'])
    expect(text('p9m-a')).toContain('123'); expect(isNew('p9m-a')).toBe(true)
  })
  it('deleted during the pull, or while its containers go: nothing is brought back, and a start says so', async () => {
    for (const start of [false, true]) {
      sandbox('p9m-a', 'exited'); host.steps.length = 0
      during(async () => { void removeOnce('p9m-a', () => new Promise(r => setTimeout(() => r(''), 200))) })
      if (start) await expect(sandboxOps.startSandbox('p9m-a')).rejects.toThrow(/being deleted/)
      else expect((await migrateSubpaths()).held).toEqual(['p9m-a'])
      expect(host.steps).toEqual([])
      await removeOnce('p9m-a', async () => '')
    }
    sandbox('p9m-a', 'exited'); host.fail.set('down p9m-a', () => { void removeOnce('p9m-a', () => new Promise(r => setTimeout(() => r(''), 200))) })
    await expect(sandboxOps.startSandbox('p9m-a')).rejects.toThrow(/being deleted/)
    expect(host.steps).toEqual(['down p9m-a']); expect(readMoving()).toEqual({})
    await removeOnce('p9m-a', async () => '')
  })
  it('deleted, and one of its name made: nothing of the old one is said of it', async () => {
    sandbox('p9m-a', 'running', media('p9m-a', ['/data/x'])); await migrateSubpaths(); noteMoving('p9m-a', 'running')
    expect((await listSandboxes('p9m-a'))[0].not_moved).toBeDefined()
    await sandboxOps.discardSandbox('p9m-a')
    expect(readMoving()).toEqual({}); sandbox('p9m-a', 'running', newCompose('sysbox', 'p9m-a'))
    expect((await listSandboxes('p9m-a'))[0]).not.toHaveProperty('not_moved'); expect(notMadeAgain('p9m-a')).toBeNull()
  })
})

describe('after the round', () => {
  it('what kept it back is put right: a restart makes it anew', async () => {
    look.below = ['/srv/media/a/disk1']; sandbox('p9m-b', 'running', media('p9m-b')); await migrateSubpaths(); expect(host.steps).toEqual([])
    look.below = []; await sandboxOps.restartSandbox('p9m-b')
    expect(host.steps).toEqual(['down p9m-b', 'up p9m-b']); expect((await listSandboxes('p9m-b'))[0]).not.toHaveProperty('not_moved')
  })
  it("the file of another stack (a 0.26 archive put back): its start gives it this one's volumes", async () => {
    await migrateSubpaths()
    const other = newCompose('sysbox', 'p9m-b').replaceAll('p9m_sandboxes', 'old_sandboxes'); expect(other).toContain('old_sandboxes')
    sandbox('p9m-b', 'none', other); await sandboxOps.startSandbox('p9m-b')
    expect(text('p9m-b')).not.toContain('old_sandboxes'); expect(states('p9m-b')).toEqual(['running'])
  })
  it('one Sablier started, asleep again, is not woken by the note of its failed start', async () => {
    sandbox('p9m-a', 'exited', newCompose('sysbox', 'p9m-a')); noteMoving('p9m-a', 'running')
    await migrateSubpaths(); expect(host.steps).toEqual([]); expect(readMoving()).toEqual({})
    // Made, never started: it still is to be
    made.set('p9m-a', containersOf(fileOf('p9m-a'), 'created')); noteMoving('p9m-a', 'running')
    await migrateSubpaths(); expect(host.steps).toEqual(['down p9m-a', 'up p9m-a'])
  })
  it('held during the round: come back to at its end; held for a backup while it ran, it counts as running', async () => {
    sandbox('p9m-a', 'exited'); sandbox('p9m-b', 'running')
    fs.writeFileSync(`${dirOf('p9m-a')}/hold.json`, JSON.stringify({ reason: 'backup', since: 'x', wasRunning: true }))
    host.fail.set('up p9m-b', () => { fs.writeFileSync(`${dirOf('p9m-a')}/hold.json`, JSON.stringify({ reason: 'backup', since: 'x', wasRunning: true, resuming: true })) })
    let begun = 0
    expect(await migrateSubpaths(() => { begun++ })).toEqual({ moved: ['p9m-b', 'p9m-a'], failed: [], held: [] })
    expect(states('p9m-a')).toEqual(['running']); expect(begun).toBe(1)
  })
  it.each(['exited', 'running'] as const)('held between its take-down and its new containers (%s): not a failure, the end of the round takes it', async state => {
    sandbox('p9m-a', state); sandbox('p9m-b', 'none')
    const hold = `${dirOf('p9m-a')}/hold.json`, make = state === 'running' ? 'up' : 'create'
    host.fail.set(`${make} p9m-a`, () => {
      host.fail.delete(`${make} p9m-a`)
      fs.writeFileSync(hold, JSON.stringify({ reason: 'backup', since: 'x', wasRunning: state === 'running' }))
      assertNotHeld(fileOf('p9m-a'))
    })
    vi.mocked(console.log).mockImplementation((...a: unknown[]) => { if (/p9m-a: .*held/.test(a.join(' '))) fs.rmSync(hold, { force: true }) })
    expect(await migrateSubpaths()).toEqual({ moved: ['p9m-b', 'p9m-a'], failed: [], held: [] })
    expect(states('p9m-a')).toEqual([state === 'running' ? 'running' : 'created']); expect(readMoving()).toEqual({})
    expect(said('error')).toBe(''); expect((await listSandboxes('p9m-a'))[0]).not.toHaveProperty('not_moved')
  })
  it('so held to the end of the round: its next start makes it, and nothing says it failed', async () => {
    sandbox('p9m-a', 'exited'); const hold = `${dirOf('p9m-a')}/hold.json`
    host.fail.set('create p9m-a', () => { fs.writeFileSync(hold, JSON.stringify({ reason: 'backup', since: 'x', wasRunning: false })); assertNotHeld(fileOf('p9m-a')) })
    expect(await migrateSubpaths()).toEqual({ moved: [], failed: [], held: ['p9m-a'] })
    expect(readMoving()).toEqual({ 'p9m-a': 'stopped' })
    fs.rmSync(hold); host.fail.clear(); await sandboxOps.startSandbox('p9m-a')
    expect(states('p9m-a')).toEqual(['running']); expect(readMoving()).toEqual({})
  })
  it('a hand-written ./inner:/inner is its own folder', async () => {
    sandbox('p9m-a', 'running', compose025('sysbox', 'p9m-a').replace(/\S*\/inner:\/inner/, './inner:/inner')); expect(text('p9m-a')).toContain('./inner:/inner')
    expect((await migrateSubpaths()).moved).toEqual(['p9m-a']); expect(text('p9m-a')).toContain('subpath: admin/p9m-a/inner')
  })
})

describe('a start before its turn', () => {
  it('a wake from deep sleep moves that one first, and the round finds nothing to do', async () => {
    sandbox('p9m-a', 'none')
    await sandboxOps.startSandbox('p9m-a')
    expect(host.steps).toEqual(['up p9m-a']); expect(isNew('p9m-a')).toBe(true)
    expect(await migrateSubpaths()).toEqual({ moved: [], failed: [], held: [] })
  })
  it('its containers are those of another Purgatorium that runs here: a start leaves them as they are', async () => {
    sandbox('p9m-a', 'exited')
    const old = text('p9m-a'), folder = '/srv/original/opt/sandboxes'
    made.get('p9m-a')![0].mounts.push({ Type: 'bind', Source: `${folder}/admin/p9m-a/inner`, Destination: '/inner' } as never)
    made.set('original', [{ service: 'p9m-executor', state: 'running', error: '', mounts: [{ Type: 'bind', Source: folder, Destination: '/opt/sandboxes' } as never] }])
    await sandboxOps.startSandbox('p9m-a')
    expect(host.steps).toEqual(['start p9m-a']); expect(text('p9m-a')).toBe(old)
    expect((await listSandboxes('p9m-a'))[0].not_moved).toMatch(/another Purgatorium/)
  })
  it('every container of the host is listed a fixed number of times, however many sandboxes a round makes anew', async () => {
    const asked = async (names: string[]) => { for (const n of names) sandbox(n, 'running'); host.lists = 0; await migrateSubpaths(); return host.lists }
    const one = await asked(['p9m-a'])
    expect(await asked(['p9m-b', 'p9m-c', 'p9m-d'])).toBe(one)
  })
  it('two at once make it anew once', async () => {
    sandbox('p9m-a', 'running')
    const did = await Promise.all([moveSandbox('p9m-a', { start: true }), moveSandbox('p9m-a', { start: true })])
    expect(did.sort()).toEqual(['moved', 'nothing']); expect(host.steps).toEqual(['down p9m-a', 'up p9m-a'])
  })
  it('a change of its settings before its turn: refused, with when to try again', async () => {
    sandbox('p9m-a', 'running')
    await expect(updateSleepSettings('p9m-a', 'running', { idle_timeout: '1h' }, fileOf('p9m-a'))).rejects.toThrow(/still to be made anew.*try again/)
    await expect(sandboxOps.restartSandbox('p9m-a')).resolves.toEqual({ result: 'running' })
    expect(isNew('p9m-a')).toBe(true)
  })
})

describe('a moved install folder, another owner', () => {
  it('all that hold the volume of the old place go down before any is made: each is as it was', async () => {
    host.device = '/old/opt/sandboxes'
    sandbox('p9m-a', 'running', newCompose('sysbox', 'p9m-a')); sandbox('p9m-b', 'exited', newCompose('sysbox', 'p9m-b')); sandbox('p9m-c', 'none', newCompose('sysbox', 'p9m-c'))
    expect((await leaveOldFolder()).sort()).toEqual(['p9m-a', 'p9m-b'])
    await migrateSubpaths()
    expect(host.steps).toEqual(['down p9m-a', 'down p9m-b', 'up p9m-a', 'create p9m-b'])
    expect([states('p9m-a'), states('p9m-b'), states('p9m-c')]).toEqual([['running'], ['created'], []])
    expect(await leaveOldFolder()).toEqual([])
  })
  it('one does not go down: tried twice, the rest goes, and the log names it; the list names no other sandbox', async () => {
    host.device = '/old/opt/sandboxes'
    for (const n of ['p9m-a', 'p9m-b', 'p9m-c']) sandbox(n, 'running', newCompose('sysbox', n))
    host.fail.set('down p9m-b', () => { throw new Error('Docker hangs') })
    await expect(leaveOldFolder()).rejects.toThrow(/containers of p9m-b could not/)
    expect(host.steps).toEqual(['down p9m-a', 'down p9m-b', 'down p9m-b', 'down p9m-c'])
    expect((await migrateSubpaths()).failed).toEqual(expect.arrayContaining(['p9m-a', 'p9m-c']))
    expect(said('error')).toMatch(/p9m-a: NOT made anew.*containers of p9m-b use it/)
    expect(notMadeAgain('p9m-a')).toMatch(/other sandboxes/); expect(notMadeAgain('p9m-a')).not.toContain('p9m-b')
    host.fail.clear(); await leaveOldFolder(); await migrateSubpaths()
    for (const n of ['p9m-a', 'p9m-b', 'p9m-c']) expect(states(n), n).toEqual(['running'])
  })
  it('locked and asleep: it goes to deep sleep, with no complaint', async () => {
    host.device = '/old/opt/sandboxes'; sandbox('p9m-a', 'exited', newCompose('sysbox', 'p9m-a'))
    fs.writeFileSync(`${dirOf('p9m-a')}/lock.json`, JSON.stringify({ by: 'admin', at: new Date().toISOString(), asleep: true }))
    await leaveOldFolder()
    expect((await migrateSubpaths()).failed).toEqual([]); expect(host.steps).toEqual(['down p9m-a']); expect(readMoving()).toEqual({})
  })
  it('held by a container that is no sandbox: nobody is taken down', async () => {
    host.device = '/old/opt/sandboxes'; sandbox('p9m-a', 'running', newCompose('sysbox', 'p9m-a')); made.set('other', made.get('p9m-a')!)
    await expect(leaveOldFolder()).rejects.toThrow(/other/)
    expect(host.steps).toEqual([])
  })
  it('put back from an archive under another owner: its files are mounted from where they are', async () => {
    sandbox('p9m-a', 'none', newCompose('sysbox', 'p9m-a'))
    fs.mkdirSync(path.join(sandboxes, 'bob')); fs.renameSync(dirOf('p9m-a'), dirOf('p9m-a', 'bob')); forgetSandboxDir()
    await sandboxOps.startSandbox('p9m-a')
    expect(fs.readFileSync(`${dirOf('p9m-a', 'bob')}/docker-compose.yml`, 'utf8')).toContain('subpath: bob/p9m-a/instance-name')
    expect(NotMovedError).toBeDefined()
  })
})
