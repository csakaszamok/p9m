import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import yaml from 'js-yaml'
import { promisify } from 'node:util'

/**
 * The move of a sysbox-vm sandbox made before 0.26 into its volume (subpathMigration.ts, systemBase.ts), on a Docker that
 * is only remembered: stopped before and after every call that changes something, and written to in between.
 */

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-move-')), sandboxes = path.join(root, 'sandboxes'), data = path.join(root, 'executor')
vi.stubEnv('SANDBOXES_DIR', sandboxes); vi.stubEnv('RUNTIMES_DIR', './runtimes'); vi.stubEnv('EXECUTOR_DATA_DIR', data); vi.stubEnv('HOST_SANDBOXES_DIR', '/srv/p9m/opt/sandboxes')
vi.stubEnv('HOST_MOUNT_ROOTS', ''); vi.stubEnv('DOCKER_RULES', ''); vi.stubEnv('EGRESS_FIREWALL', '')
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))
vi.setConfig({ testTimeout: 60_000 })

type Docker = ReturnType<typeof import('../helpers/hostDocker').hostDocker>
const NAME = 'p9m-vm', SYSTEM = `${NAME}_system`, DIRS = ['etc', 'usr', 'var', 'opt']
const w = vi.hoisted(() => ({
  d: null as unknown, steps: [] as string[], copied: new Map<string, string>(), free: 1e12 as number | null, size: 40 * 1024 ** 3, during: null as null | (() => void), fail: new Map<string, string>(),
  /** Purgatorium is stopped before or after the call of that number */
  kill: null as null | { at: number; when: 'before' | 'after' }, dead: false, died: () => {},
}))
const docker = () => w.d as Docker
const dir = path.join(sandboxes, 'admin', NAME), file = path.join(dir, 'docker-compose.yml'), note = path.join(dir, 'system/etc/upper/note')

/** A call that changes something: Purgatorium may not live to see its end */
async function act<T>(what: string, work: () => T | Promise<T>): Promise<T> {
  if (w.dead) return new Promise<T>(() => {})
  w.steps.push(what)
  const stop = (when: string) => { if (w.kill?.when !== when || w.kill.at !== w.steps.length) return false; w.dead = true; w.died(); return true }
  if (stop('before')) return new Promise<T>(() => {})
  const why = w.fail.get(what)
  if (why) throw Object.assign(new Error(`Command failed: docker run … a long script\n${why}`), { stderr: why })
  const at = w.steps.length, did = (async () => work())()
  await did.catch(() => {})
  if (w.kill?.when === 'after' && w.kill.at === at) { w.dead = true; w.died(); return new Promise<T>(() => {}) }
  return did
}
const isOld = (volume: string) => docker().volumes.get(volume)?.Options?.o?.includes('/.Bases/') ?? false
const box = () => docker().boxes.get(NAME)
/** What the machine wrote last, by where it runs: in its older folder, or in its volume */
function write(what: string): void {
  if (isOld(`${SYSTEM}_etc`)) fs.writeFileSync(note, what); else w.copied.set(SYSTEM, what)
}

const READS = (a: string[]) => ['image', 'ps', 'container'].includes(a[0]) || (a[0] === 'volume' && ['ls', 'inspect'].includes(a[1])) || a.includes('p9m.helper=subid') || a.some(x => x === '/b/complete')
const word = (a: string[]) => a.includes('p9m.helper=system-move') && a[0] === 'run' ? 'copy' : a[0] === 'create' ? 'make holder' : a[0] === 'rm' ? `rm ${a.at(-1)}` : `${a[0]} ${a[1]} ${a.at(-1)}`
async function run(args: string[]): Promise<{ stdout: string }> {
  const d = docker()
  if (READS(args)) return d.run(args)
  return act(word(args), async () => {
    if (word(args) === 'copy') {
      if (box()?.state === 'running') throw new Error('copied while it runs')
      if (w.copied.has(SYSTEM) || !d.volumes.has(SYSTEM)) throw new Error('not an empty volume')
      w.copied.set(SYSTEM, fs.readFileSync(note, 'utf8')); w.during?.()
    }
    if (args[0] === 'volume' && args[1] === 'rm') w.copied.delete(args.at(-1)!)
    return d.run(args)
  })
}
vi.mock('node:child_process', async orig => {
  const execFile = Object.assign(vi.fn(), { [promisify.custom]: async (cmd: string, args: string[]) => (cmd === 'du' ? { stdout: `${w.size / 1024}\t${args[1]}\n` } : run(args)) })
  return { ...(await orig<object>()), execFile }
})
const compose = async (what: string, f: string, work: () => void) => act(`${what} ${path.basename(path.dirname(f))}`, work)
const overlaysOf = () => Object.entries((yaml.load(fs.readFileSync(file, 'utf8')) as { volumes: Record<string, { driver_opts?: Record<string, string> } | null> }).volumes).filter(([, v]) => v?.driver_opts)
async function make(state: 'running' | 'created'): Promise<void> {
  await (await import('../../services/executor/systemBase')).systemReady(NAME) // as compose.ts does first
  for (const [key, v] of overlaysOf()) if (!docker().volumes.has(`${NAME}_${key}`)) docker().volume(`${NAME}_${key}`, { 'com.docker.compose.project': NAME }, v!.driver_opts!)
  docker().boxes.set(NAME, { Image: 'x', Mounts: overlaysOf().map(([k]) => ({ Name: `${NAME}_${k}` })), labels: [`com.docker.compose.project=${NAME}`, 'com.docker.compose.service=sandbox'], state, started: ++docker().made })
}
vi.mock('../../services/compose', () => ({
  startUnderWay: () => false, composeConfig: async () => ({}), shellWithin: () => ({}), composeUpService: vi.fn(), composeUpInner: vi.fn(),
  composeUp: async (f: string) => { await compose('up', f, () => {}); await make('running') }, composeCreate: async (f: string) => { await compose('create', f, () => {}); await make('created') },
  composeStart: async (f: string) => compose('start', f, () => { Object.assign(box()!, { state: 'running', started: ++docker().made }) }),
  composeStop: async (f: string) => compose('stop', f, () => { if (box()?.state === 'running') box()!.state = 'exited' }),
  composeDown: async (f: string) => compose('down', f, () => { docker().boxes.delete(NAME) }),
}))
const listed = () => { const b = box(); return b ? ['sandbox', 'frps', 'socat'].map(service => ({ service, state: b.state, mounts: isOld(`${SYSTEM}_etc`) ? [{ Type: 'bind', Destination: '/etc/instance-name' }] : [] })) : [] }
vi.mock('../../services/docker', async orig => ({
  ...(await orig<object>()), projectContainers: async () => listed(), containersByProject: async () => new Map(box() ? [[NAME, listed()]] : []), resolveHostSandboxesDir: async () => '/srv/p9m/opt/sandboxes', containerEnv: async () => null,
  getSandboxState: async () => (box() ? { status: box()!.state, finishedAt: String(box()!.started) } : null), listManagedContainers: async () => (box() ? [{ name: NAME, owner: 'admin', status: box()!.state }] : []),
}))
vi.mock('../../services/dockerClient', () => ({ dockerSocketPath: () => '', dockerode: () => ({
  getVolume: (name: string) => ({ inspect: async () => ({ Options: { device: '/srv/p9m/opt/sandboxes' } }), remove: async () => { await run(['volume', 'rm', name]) } }),
  getImage: () => ({ inspect: async () => ({}) }), listVolumes: async () => ({ Volumes: [...docker().volumes.values()] }),
}) }))
vi.mock('../../services/executor/wouldBeRefused', () => ({ assertWouldBeMade: vi.fn(async () => {}), filterHost: () => ({}), refusedBy: () => null }))
vi.mock('../../services/executor/ownFolders', async orig => ({ ...(await orig<object>()), stackOfFiles: async () => 'p9m', ownStack: async () => 'p9m', ownFolders: async () => [] }))
vi.mock('../../services/selfContainer', () => ({ selfContainerId: () => 'self' }))
vi.mock('../../services/diskFree', () => ({ dockerDiskFree: async () => w.free }))
vi.mock('../../services/imageMigration', async orig => ({ ...(await orig<object>()), imagesThisHostRuns: async (i: unknown) => i }))
vi.mock('../../services/egress/gateways', async orig => ({ ...(await orig<object>()), egressStatus: () => 'active' }))
vi.mock('../../services/sleepPrune', async orig => ({ ...(await orig<object>()), keepLastPrune: async () => {} }))
vi.mock('../../services/executor/events', () => ({ announceStarted: vi.fn(), announceStopped: vi.fn(), announce: vi.fn() }))

const { hostDocker } = await import('../helpers/hostDocker')
const { compose025, newCompose, VM_BASE } = await import('../helpers/sandboxCompose')
const PIN = `ghcr.io/csakaszamok/foxglove@sha256:${'a'.repeat(64)}\n${VM_BASE}\n`
const BASE = `p9m_base_${VM_BASE}`

type Was = 'running' | 'exited' | 'none'
/** The host as 0.25 leaves it: the sandbox, its containers and overlays, and its base as a volume already */
function before(was: Was): void {
  fs.rmSync(sandboxes, { recursive: true, force: true }); fs.rmSync(data, { recursive: true, force: true }); fs.mkdirSync(data, { recursive: true })
  for (const d of ['ssh-host-keys', 'ports', ...DIRS.map(x => `system/${x}/upper`)]) fs.mkdirSync(path.join(dir, d), { recursive: true })
  for (const f of ['instance-name', 'authorized_keys', 'frps.toml', 'envoy.yaml']) fs.writeFileSync(path.join(dir, f), '{}')
  fs.writeFileSync(file, compose025('sysbox-vm', NAME)); fs.writeFileSync(path.join(dir, 'system-base'), PIN); fs.writeFileSync(note, 'first')
  const d = hostDocker(); w.d = d
  Object.assign(w, { free: 1e12, size: 40 * 1024 ** 3, during: null, kill: null, dead: false }); w.steps.length = 0; w.copied.clear(); w.fail.clear()
  d.volume(BASE, { 'p9m.base': 'p9m' }); d.whole.add(BASE)
  for (const [key, v] of overlaysOf()) d.volume(`${NAME}_${key}`, { 'com.docker.compose.project': NAME }, v!.driver_opts!)
  if (was !== 'none') d.boxes.set(NAME, { Image: 'x', Mounts: DIRS.map(x => ({ Name: `${SYSTEM}_${x}` })), labels: [`com.docker.compose.project=${NAME}`, 'com.docker.compose.service=sandbox'], state: was, started: ++d.made })
}
/** Purgatorium's start, in a memory of its own, as background.ts goes */
async function start(): Promise<{ failed: string[] } | null> {
  vi.resetModules(); w.dead = false
  const died = new Promise<null>(resolve => { w.died = () => resolve(null) })
  const all = async () => {
    const base = await import('../../services/executor/systemBase'), { migrateSubpaths } = await import('../../services/subpathMigration')
    await base.ensureHolders(); await base.dropOldSystems()
    const did = await migrateSubpaths()
    await base.dropOldSystems()
    return did
  }
  return Promise.race([all(), died])
}
const moving = () => { try { return fs.readFileSync(path.join(data, 'moving.json'), 'utf8') } catch { return '' } }
const errors = () => vi.mocked(console.error).mock.calls.map(c => c.join(' ')).join('\n')

const volumesOf = (text: string) => (yaml.load(text) as { volumes: unknown }).volumes

/** As it should be in the end, whatever happened on the way */
function moved(was: Was, latest: string, why: string): void {
  const d = docker(), options = d.volumes.get(`${SYSTEM}_etc`)?.Options?.o
  expect(volumesOf(fs.readFileSync(file, 'utf8')), why).toEqual(volumesOf(newCompose('sysbox-vm', NAME)))
  expect(box()?.state, why).toBe({ running: 'running', exited: 'created', none: undefined }[was])
  expect(w.copied.get(SYSTEM), why).toBe(latest)
  expect(d.boxes.get(`${NAME}-holder`)?.Mounts, why).toEqual([{ Name: SYSTEM }, { Name: BASE }])
  if (was === 'none') expect(options, why).toBeUndefined()
  else expect(options, why).toBe(`lowerdir=/var/lib/docker/volumes/${BASE}/_data/etc,upperdir=/var/lib/docker/volumes/${SYSTEM}/_data/etc/upper,workdir=/var/lib/docker/volumes/${SYSTEM}/_data/etc/work`)
  expect(moving(), why).toBe('')
  // Kept until it has started on the volumes
  expect(fs.existsSync(path.join(dir, 'system')), why).toBe(was !== 'running')
}
/** Not moved, and as it was: on its own file and folders, its volume gone again */
function untouched(was: Was): void {
  expect(fs.readFileSync(file, 'utf8')).toBe(compose025('sysbox-vm', NAME)); expect(box()?.state).toBe(was === 'none' ? undefined : was)
  expect(fs.readFileSync(note, 'utf8')).toBe('first'); expect(isOld(`${SYSTEM}_etc`)).toBe(true)
  expect(docker().volumes.has(SYSTEM)).toBe(false); expect(docker().boxes.has(`${NAME}-holder`)).toBe(false); expect(moving()).toBe('')
}

beforeEach(() => { for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {}) })

describe('a sysbox-vm sandbox made before 0.26', () => {
  it('runs until all is ready, stands still for the copy, and only then gets its new file; its older folders go last', async () => {
    before('running')
    expect(await start()).toMatchObject({ moved: [NAME], failed: [] })
    expect(w.steps).toEqual([
      `rm ${NAME}-holder`, `volume create ${SYSTEM}`, 'make holder', `stop ${NAME}`, 'copy', `down ${NAME}`, ...DIRS.map(d => `volume rm ${SYSTEM}_${d}`), `up ${NAME}`,
    ])
    moved('running', 'first', '')
    // How long it takes is up to its size: the user waits
    expect(vi.mocked(console.log).mock.calls.join('\n')).toMatch(/p9m-vm: .*40 GB.*copied/)
    w.steps.length = 0; expect(await start()).toMatchObject({ moved: [], failed: [] }); expect(w.steps).toEqual([])
  })
  it('one that sleeps, or has no containers, is moved too, and not started', async () => {
    for (const was of ['exited', 'none'] as const) { before(was); expect(await start()).toMatchObject({ moved: [NAME] }); moved(was, 'first', was); expect(w.steps).not.toContain(`up ${NAME}`) }
  })
  it.each(['running', 'exited', 'none'] as const)('%s, and Purgatorium stopped before or after any step: the next start ends the same, with what was written since', async was => {
    before(was); await start(); const total = w.steps.length
    expect(total).toBeGreaterThan(was === 'none' ? 6 : 8)
    for (const wakes of was === 'none' ? [false] : [false, true]) for (const when of ['before', 'after'] as const) for (let at = 1; at <= total; at++) {
      before(was); w.kill = { at, when }
      expect(await start()).toBeNull()
      const why = `${when} ${w.steps.at(-1)}${wakes ? ', woken since' : ''}`; w.kill = null
      let latest = 'first', now = was
      // Sablier starts what there is, and the machine goes on writing
      if (wakes && box() && box()!.state !== 'running') { Object.assign(box()!, { state: 'running', started: ++docker().made }); now = 'running' }
      if (box()?.state === 'running') write(latest = 'later')
      expect(await start(), why).toMatchObject({ failed: [] })
      // One that was woken runs on, unless it was noted as stopped before its containers went
      if (box()?.state !== 'running') now = was
      moved(now === 'running' && box()?.state === 'running' ? 'running' : was, latest, why)
      if (was === 'running') expect(box()?.state, why).toBe('running')
    }
  })
  it('the copy fails: it runs on as it was, says why, and is tried again', async () => {
    for (const was of ['running', 'exited', 'none'] as const) {
      before(was); w.fail.set('copy', 'the copy of /usr is not the same')
      expect(await start()).toMatchObject({ moved: [], failed: [NAME] })
      untouched(was); expect(errors()).toMatch(/NOT made anew.*could not be copied: the copy of \/usr is not the same/); expect(errors()).not.toContain('a long script')
      w.fail.clear(); expect(await start()).toMatchObject({ moved: [NAME] }); moved(was, 'first', was)
    }
  })
  it('started while it is copied (a visit, past Purgatorium): what it writes is not lost', async () => {
    before('running'); w.during = () => { w.during = null; Object.assign(box()!, { state: 'running', started: ++docker().made }); write('later') }
    expect(await start()).toMatchObject({ failed: [NAME] })
    expect(box()?.state).toBe('running'); expect(docker().volumes.has(SYSTEM)).toBe(false); expect(errors()).toMatch(/was started while/)
    expect(await start()).toMatchObject({ moved: [NAME] }); moved('running', 'later', '')
  })
  it('started and stopped again while it is copied: seen too', async () => {
    before('running'); w.during = () => { w.during = null; box()!.started = ++docker().made; fs.writeFileSync(note, 'later') }
    expect(await start()).toMatchObject({ failed: [NAME] }); expect(await start()).toMatchObject({ moved: [NAME] }); moved('running', 'later', '')
  })
  it('nothing of it is touched when it could not be moved: no room, no image, no pin, a folder missing', async () => {
    const cases: [() => void, RegExp][] = [
      [() => { w.free = 60 * 1024 ** 3 }, /40 GB.*twice.*60 GB/],
      [() => { docker().volumes.delete(BASE); const d = docker(), was = d.run; Object.assign(d, { run: async (a: string[]) => { if (a[0] === 'image' || a[0] === 'pull') throw Object.assign(new Error('x'), { stderr: 'manifest unknown' }); return was(a) } }) }, /the image of its system folders, .*foxglove@sha256.* cannot be had: manifest unknown/],
      [() => fs.rmSync(path.join(dir, 'system-base')), /system-base.*gone/],
      [() => fs.writeFileSync(path.join(dir, 'system-base'), PIN.replace('165536.165536', '231072.231072')), /made on sha256.*231072/],
      [() => fs.rmSync(path.join(dir, 'system/usr'), { recursive: true }), /system\/usr\/upper.*missing/],
    ]
    for (const [spoil, why] of cases) {
      before('running'); vi.mocked(console.error).mockClear(); spoil()
      expect(await start(), String(why)).toMatchObject({ moved: [], failed: [NAME] })
      untouched('running'); expect(errors()).toMatch(why); expect(w.steps.filter(s => s !== 'pull --quiet ghcr')).not.toContain(`stop ${NAME}`)
    }
    // Not known how much is free: a full disk fails the copy, which harms nothing
    before('running'); w.free = null; expect(await start()).toMatchObject({ moved: [NAME] })
  })
  it('put back by hand from an archive, its folders whole in plain volumes: only the file changes', async () => {
    before('none'); fs.rmSync(path.join(dir, 'system'), { recursive: true })
    for (const d of DIRS) docker().volume(`${SYSTEM}_${d}`, { 'com.docker.compose.project': NAME })
    expect(await start()).toMatchObject({ moved: [NAME] })
    expect(w.steps).toEqual([]); expect(overlaysOf()).toEqual([]); expect(docker().volumes.has(`${SYSTEM}_etc`)).toBe(true)
  })
})
