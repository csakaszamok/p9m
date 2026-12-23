import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import yaml from 'js-yaml'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-subpaths-'))
const sandboxes = path.join(root, 'sandboxes'), HOST = '/srv/p9m/opt/sandboxes'
vi.stubEnv('SANDBOXES_DIR', sandboxes); vi.stubEnv('RUNTIMES_DIR', './runtimes'); vi.stubEnv('EXECUTOR_DATA_DIR', path.join(root, 'executor'))
vi.stubEnv('HOST_SANDBOXES_DIR', HOST); vi.stubEnv('HOST_MOUNT_ROOTS', '/srv/media'); vi.stubEnv('DOCKER_RULES', ''); vi.stubEnv('EGRESS_FIREWALL', '')
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

// A round is pure work, no timer: on a loaded machine the first one takes longer than vitest's 5 s. Only a hang may end a test
vi.setConfig({ testTimeout: 60_000 })

interface C { service: string; state: string; error: string; mounts: { Type: string; Name?: string; Destination: string }[] }
/** The host's Docker: each project's containers, the volume of opt/sandboxes, and what was asked, in order */
const host = vi.hoisted(() => ({ made: new Map<string, unknown[]>(), device: '' as string, overlays: [] as { Name: string; Options: Record<string, string> }[], steps: [] as string[], fail: new Map<string, () => void>() }))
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
const make = (file: string, state: string) => {
  const name = nameOf(file), list = containersOf(file, state)
  if (list.some(c => c.mounts.some(m => m.Type === 'bind'))) throw new Error('refused by docker-filter (rule: a path of the host)')
  const holders = [...made].filter(([, l]) => l.some(c => c.mounts.some(m => m.Name === 'p9m_sandboxes')))
  if (host.device !== HOST) { if (holders.length) throw new Error('refused by docker-filter (rule: points elsewhere)'); host.device = HOST }
  made.set(name, list)
}
const step = (what: string, file: string) => { host.steps.push(`${what} ${nameOf(file)}`); host.fail.get(`${what} ${nameOf(file)}`)?.() }
vi.mock('../../services/compose', () => ({
  startUnderWay: () => false,
  composeUp: vi.fn(async (f: string) => { step('up', f); make(f, 'running') }),
  composeCreate: vi.fn(async (f: string) => { step('create', f); make(f, 'created') }),
  composeStart: vi.fn(async (f: string) => { step('start', f); for (const c of made.get(nameOf(f)) ?? []) c.state = 'running' }),
  composeStop: vi.fn(async (f: string) => { step('stop', f); for (const c of made.get(nameOf(f)) ?? []) c.state = 'exited' }),
  composeDown: vi.fn(async (f: string) => { step('down', f); made.delete(nameOf(f)) }),
  composeUpService: vi.fn(), composeUpInner: vi.fn(),
}))
vi.mock('../../services/docker', async orig => ({
  ...(await orig<object>()),
  projectContainers: async (name: string) => made.get(name) ?? [],
  containersByProject: async () => new Map(made),
  resolveHostSandboxesDir: async () => HOST,
  containerEnv: async () => null, getSandboxState: async () => null,
  listManagedContainers: async () => [...made].map(([name, l]) => ({ name, owner: 'admin', status: l[0].state })),
}))
vi.mock('../../services/dockerClient', () => ({ dockerode: () => ({
  getVolume: (name: string) => ({ inspect: async () => ({ Options: { device: host.device } }), remove: async () => { host.steps.push(`volume rm ${name}`) } }),
  getImage: () => ({ inspect: async () => ({}) }),
  listVolumes: async () => ({ Volumes: host.overlays }),
}) }))
vi.mock('../../services/executor/ownFolders', async orig => {
  const real = await orig<typeof import('../../services/executor/ownFolders')>()
  return { ...real, stackOfFiles: async () => 'p9m', ownFolders: async () => [{ path: '/srv/p9m', what: "Purgatorium's own folder" }] }
})
const look = vi.hoisted(() => ({ below: [] as string[], error: '' }))
vi.mock('../../services/executor/hostFolders', async orig => {
  const real = await orig<typeof import('../../services/executor/hostFolders')>()
  const lookAtFolder = async () => { if (look.error) throw new Error(look.error); return { options: [], below: look.below } }
  return { ...real, lookAtFolder, rememberLooks: () => lookAtFolder }
})
vi.mock('../../services/imageMigration', async orig => ({ ...(await orig<object>()), imagesThisHostRuns: async (i: unknown) => i }))
vi.mock('../../services/egress/gateways', async orig => ({ ...(await orig<object>()), egressStatus: () => 'active' }))
vi.mock('../../services/executor/egressFiles', async orig => ({ ...(await orig<object>()), applyMode: vi.fn(async (name: string) => { fs.writeFileSync(path.join(sandboxes, 'admin', name, 'envoy.yaml'), '{}') }) }))
vi.mock('../../services/executor/systemBase', async orig => ({ ...(await orig<object>()), ensurePinnedBase: vi.fn(async () => {}) }))
vi.mock('../../services/sleepPrune', async orig => ({ ...(await orig<object>()), keepLastPrune: vi.fn(async () => {}) }))
const started: string[] = []
vi.mock('../../services/executor/events', () => ({ announceStarted: vi.fn((name: string) => { started.push(name) }), announceStopped: vi.fn() }))
vi.mock('../../services/quota', () => ({ reserveWake: async () => ({ ok: true, release: () => {} }) }))

const { BEFORE_FILE, leaveOldFolder, migrateSubpaths, moveSandbox, NotMovedError } = await import('../../services/subpathMigration')
const { sandboxOps } = await import('../../services/executor/sandboxOps')
const { listSandboxes } = await import('../../services/executor/list')
const { setMounts, updateSleepSettings } = await import('../../services/executor/settings')
const { assertMadeAgain, notMadeAgain } = await import('../../services/executor/notMadeAgain')
const { clearProblem, noteMoving, readMoving } = await import('../../services/executor/moveState')
const { forgetSandboxDir } = await import('../../services/sandboxPaths')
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
  fs.rmSync(sandboxes, { recursive: true, force: true }); fs.rmSync(path.join(root, 'executor'), { recursive: true, force: true })
  fs.mkdirSync(path.join(root, 'executor'), { recursive: true })
  made.clear(); host.steps.length = 0; host.fail.clear(); host.device = HOST; host.overlays = []; started.length = 0
  look.below = []; look.error = ''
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
  it('the file as 0.25 had it is kept beside it, for the way back', async () => {
    sandbox('p9m-a', 'running'); const old = text('p9m-a')
    await migrateSubpaths()
    expect(fs.readFileSync(`${dirOf('p9m-a')}/${BEFORE_FILE}`, 'utf8')).toBe(old)
    // Back on 0.25 its settings changed: the next upgrade keeps that one
    const later = old.replace('30m', '45m'); sandbox('p9m-a', 'running', later)
    await migrateSubpaths()
    expect(fs.readFileSync(`${dirOf('p9m-a')}/${BEFORE_FILE}`, 'utf8')).toBe(later)
  })
  it('image and mounts change in one restart; the new image does not start: once more on the old', async () => {
    const old = compose025('sysbox', 'p9m-a').replace(/foxglove:[\d.]+-/, 'foxglove:0.14.0-')
    sandbox('p9m-a', 'running', old)
    await migrateSubpaths()
    expect(host.steps).toEqual(['down p9m-a', 'up p9m-a'])
    expect(load(fileOf('p9m-a')).services.sandbox.image).not.toContain('0.14.0')
    sandbox('p9m-b', 'running', old.replaceAll('p9m-a', 'p9m-b'))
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

describe('a start before its turn', () => {
  it('a wake from deep sleep moves that one first, and the round finds nothing to do', async () => {
    sandbox('p9m-a', 'none')
    await sandboxOps.startSandbox('p9m-a')
    expect(host.steps).toEqual(['up p9m-a']); expect(isNew('p9m-a')).toBe(true)
    expect(await migrateSubpaths()).toEqual({ moved: [], failed: [], held: [] })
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
  it('held by a container that is no sandbox: nobody is taken down', async () => {
    host.device = '/old/opt/sandboxes'; sandbox('p9m-a', 'running', newCompose('sysbox', 'p9m-a')); made.set('other', made.get('p9m-a')!)
    await expect(leaveOldFolder()).rejects.toThrow(/other/)
    expect(host.steps).toEqual([])
  })
  it('a sysbox-vm sandbox: its overlays are made anew where its folder is now', async () => {
    sandbox('p9m-a', 'exited', newCompose('sysbox-vm', 'p9m-a').replaceAll(HOST, '/old/sb'))
    host.overlays = [{ Name: 'p9m-a_system_etc', Options: { type: 'overlay', o: 'lowerdir=/old/sb/x' } }, { Name: 'p9m-a_sandbox_root', Options: {} }]
    await migrateSubpaths()
    expect(host.steps).toEqual(['down p9m-a', 'volume rm p9m-a_system_etc', 'create p9m-a']); expect(text('p9m-a')).not.toContain('/old/sb')
  })
  it('put back from an archive under another owner: its files are mounted from where they are', async () => {
    sandbox('p9m-a', 'none', newCompose('sysbox', 'p9m-a'))
    fs.mkdirSync(path.join(sandboxes, 'bob')); fs.renameSync(dirOf('p9m-a'), dirOf('p9m-a', 'bob')); forgetSandboxDir()
    await sandboxOps.startSandbox('p9m-a')
    expect(fs.readFileSync(`${dirOf('p9m-a', 'bob')}/docker-compose.yml`, 'utf8')).toContain('subpath: bob/p9m-a/instance-name')
    expect(NotMovedError).toBeDefined()
  })
})
