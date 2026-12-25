import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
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
const host = vi.hoisted(() => ({ made: new Map<string, unknown[]>(), device: '' as string, lists: 0, overlays: [] as { Name: string; Options: Record<string, string> }[], steps: [] as string[], fail: new Map<string, () => void>() }))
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
    volume: async n => (/^p9m-[a-z]+_/.test(n) && !host.overlays.some(v => v.Name === n) ? { labels: mine(n) } : null),
    network: async n => (/^p9m-[a-z]+_/.test(n) ? { id: n, name: n, labels: mine(n) } : base.network(n)), ...over,
  })
}
const filterSays = vi.hoisted(() => ({ refuse: null as null | ((body: unknown) => void) }))
const make = async (file: string, state: string) => {
  const name = nameOf(file), list = containersOf(file, state)
  if (process.env.DOCKER_RULES !== 'off') for (const { body } of asked(configOf(fs.readFileSync(file, 'utf8'), name), name, path.dirname(file)).containers) { await checkCreate(body, filterHost()); filterSays.refuse?.(body) }
  const holders = [...made].filter(([, l]) => l.some(c => c.mounts.some(m => m.Name === 'p9m_sandboxes')))
  if (host.device !== HOST) { if (holders.length) throw new Error('refused by docker-filter (rule: points elsewhere)'); host.device = HOST }
  made.set(name, list)
}
const step = (what: string, file: string) => { host.steps.push(`${what} ${nameOf(file)}`); host.fail.get(`${what} ${nameOf(file)}`)?.() }
vi.mock('../../services/compose', () => ({
  startUnderWay: () => false,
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
  projectContainers: async (name: string) => structuredClone(made.get(name) ?? []),
  containersByProject: async () => { host.lists++; return new Map(made) },
  resolveHostSandboxesDir: async () => HOST,
  containerEnv: async () => null, getSandboxState: async () => null,
  listManagedContainers: async () => [...made].map(([name, l]) => ({ name, owner: 'admin', status: l[0].state })),
}))
vi.mock('../../services/dockerFilter/p9mHost', async orig => ({ ...(await orig<object>()), dockerHost: () => filterHost() }))
vi.mock('../../services/dockerClient', () => ({ dockerSocketPath: () => '', dockerode: () => ({
  getVolume: (name: string) => ({ inspect: async () => ({ Options: { device: host.device } }), remove: async () => { host.steps.push(`volume rm ${name}`) } }),
  getImage: () => ({ inspect: async () => { await pull.work(); return {} } }),
  listVolumes: async () => ({ Volumes: host.overlays }),
}) }))
vi.mock('../../services/executor/ownFolders', async orig => {
  const real = await orig<typeof import('../../services/executor/ownFolders')>()
  return { ...real, stackOfFiles: async () => 'p9m', ownFolders: async () => [{ path: '/srv/p9m', what: "Purgatorium's own folder" }] }
})
const pull = vi.hoisted(() => ({ work: async () => {} }))
const look = vi.hoisted(() => ({ below: [] as string[], error: '' }))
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
vi.mock('../../services/sleepPrune', async orig => ({ ...(await orig<object>()), keepLastPrune: vi.fn(async () => {}) }))
const started: string[] = []
vi.mock('../../services/executor/events', () => ({ announceStarted: vi.fn((name: string) => { started.push(name) }), announceStopped: vi.fn(), announce: vi.fn() }))
vi.mock('../../services/project', async orig => ({ ...(await orig<object>()), listProjectVolumes: async () => [], removeProjectContainers: async (n: string) => { made.delete(n) } }))
vi.mock('../../services/quota', () => ({ reserveWake: async () => ({ ok: true, release: () => {} }) }))

const { leaveOldFolder, migrateSubpaths, moveSandbox, NotMovedError } = await import('../../services/subpathMigration')
const { sandboxOps } = await import('../../services/executor/sandboxOps')
const { listSandboxes } = await import('../../services/executor/list')
const { applyLimits, setDiskLimit, setMounts, updateSleepSettings } = await import('../../services/executor/settings')
const { assertMadeAgain, notMadeAgain } = await import('../../services/executor/notMadeAgain')
const { clearProblem, noteMoving, readMoving } = await import('../../services/executor/moveState')
const { forgetSandboxDir } = await import('../../services/sandboxPaths')
const { removeOnce } = await import('../../services/removing')
const { assertNotHeld } = await import('../../services/hold')
const { hostPathsIn } = await import('../../services/composeFiles')
const { readMounts } = await import('../../services/hostMounts')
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
  made.clear(); host.steps.length = 0; host.fail.clear(); host.device = HOST; host.overlays = []; started.length = 0; filterSays.refuse = null
  look.below = []; look.error = ''; pull.work = async () => {}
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
