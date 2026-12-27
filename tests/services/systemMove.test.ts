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
vi.stubEnv('ARCHIVE_DIR', path.join(root, 'archive')); vi.stubEnv('HOST_MOUNT_ROOTS', ''); vi.stubEnv('DOCKER_RULES', ''); vi.stubEnv('EGRESS_FIREWALL', '')
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))
vi.setConfig({ testTimeout: 60_000 })

type Docker = ReturnType<typeof import('../helpers/hostDocker').hostDocker>
const NAME = 'p9m-vm', SYSTEM = `${NAME}_system`, DIRS = ['etc', 'usr', 'var', 'opt']
const w = vi.hoisted(() => ({
  /** A volume of a host folder it has, and Docker not telling of its own folders */
  volume: '', deaf: false,
  d: null as unknown, steps: [] as string[], copied: new Map<string, string>(), free: 1e12 as number | null, room: null as null | (() => number), size: 40 * 1024 ** 3, during: null as null | (() => unknown), pruned: null as null | (() => void), saved: [] as string[], beside: false, held: null as null | (() => Promise<Error>), fail: new Map<string, string>(),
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
      w.copied.set(SYSTEM, fs.readFileSync(note, 'utf8')); await w.during?.()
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
  docker().boxes.set(NAME, { Image: 'x', Mounts: overlaysOf().map(([k]) => ({ Name: `${NAME}_${k}` })), labels: [`com.docker.compose.project=${NAME}`, 'com.docker.compose.service=sandbox'], state, started: ++docker().made }); w.beside = true
}
vi.mock('../../services/compose', () => ({
  startUnderWay: () => false, composeConfig: async () => ({}), shellWithin: () => ({}), composeUpService: vi.fn(), composeUpInner: vi.fn(),
  composeUp: async (f: string) => { await compose('up', f, () => {}); await make('running') }, composeCreate: async (f: string) => { await compose('create', f, () => {}); await make('created') },
  composeStart: async (f: string) => { if (w.held) throw await w.held(); return compose('start', f, () => { Object.assign(box()!, { state: 'running', started: ++docker().made }) }) },
  composeStop: async (f: string) => compose('stop', f, () => { if (box()?.state === 'running') box()!.state = 'exited' }),
  composeDown: async (f: string) => compose('down', f, () => { docker().boxes.delete(NAME); w.beside = false }),
}))
const listed = () => { const b = box(); return (b ? ['sandbox', 'frps', 'socat'] : w.beside ? ['frps', 'socat'] : []).map(service => ({ service, state: b?.state ?? 'exited', mounts: [...(isOld(`${SYSTEM}_etc`) ? [{ Type: 'bind', Destination: '/etc/instance-name' }] : []), ...(w.volume ? [{ Type: 'volume', Name: w.volume, Destination: '/mnt/0' }] : [])] })) }
vi.mock('../../services/docker', async orig => ({
  ...(await orig<object>()), projectContainers: async () => listed(), containersByProject: async () => new Map(box() ? [[NAME, listed()]] : []), resolveHostSandboxesDir: async () => '/srv/p9m/opt/sandboxes', containerEnv: async () => null,
  getSandboxState: async () => (box() ? { status: box()!.state, finishedAt: String(box()!.started) } : null), listManagedContainers: async () => (box() ? [{ name: NAME, owner: 'admin', status: box()!.state }] : []),
}))
vi.mock('../../services/dockerClient', () => ({ dockerSocketPath: () => '', dockerode: () => ({
  getVolume: (name: string) => ({ inspect: async () => ({ Options: { device: '/srv/p9m/opt/sandboxes' } }), remove: async () => { await run(['volume', 'rm', name]) } }),
  getImage: () => ({ inspect: async () => ({}) }), listVolumes: async () => ({ Volumes: [...docker().volumes.values()] }),
}) }))
vi.mock('../../services/executor/wouldBeRefused', () => ({ assertWouldBeMade: vi.fn(async () => {}), filterHost: () => ({}), refusedBy: () => null }))
vi.mock('../../services/executor/ownFolders', async orig => ({ ...(await orig<object>()), stackOfFiles: async () => 'p9m', ownStack: async () => 'p9m', ownFolders: async () => [],
  mountRootsNow: async () => { if (w.deaf) throw new Error('Docker does not answer'); return { roots: ['/data', '/other'], inside: [], refused: [] } } }))
vi.mock('../../services/selfContainer', () => ({ selfContainerId: () => 'self' }))
vi.mock('../../services/diskFree', () => ({ dockerDiskFree: async () => w.room?.() ?? w.free }))
vi.mock('../../services/imageMigration', async orig => ({ ...(await orig<object>()), imagesThisHostRuns: async (i: unknown) => i }))
vi.mock('../../services/egress/gateways', async orig => ({ ...(await orig<object>()), egressStatus: () => 'active' }))
vi.mock('../../services/sleepPrune', async orig => ({ ...(await orig<object>()), keepLastPrune: async () => { w.pruned?.() } }))
vi.mock('../../services/project', async orig => ({ ...(await orig<object>()), exportVolume: async (v: string) => { w.saved.push(v) }, stopProjectContainers: async () => {}, removeProjectContainers: async () => { docker().boxes.delete(NAME); w.beside = false } }))
vi.mock('../../services/backup/run', async orig => ({ ...(await orig<object>()), cancelBackup: async () => {} }))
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
  Object.assign(w, { free: 1e12, room: null, size: 40 * 1024 ** 3, during: null, pruned: null, held: null, beside: was !== 'none', saved: [], kill: null, dead: false }); w.steps.length = 0; w.copied.clear(); w.fail.clear()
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
  // In deep sleep too: a delete or a backup finds its system folders by them
  expect(options, why).toBe(`lowerdir=/var/lib/docker/volumes/${BASE}/_data/etc,upperdir=/var/lib/docker/volumes/${SYSTEM}/_data/etc/upper,workdir=/var/lib/docker/volumes/${SYSTEM}/_data/etc/work`)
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
      `rm ${NAME}-holder`, `volume create ${SYSTEM}`, 'make holder', `stop ${NAME}`, 'copy', `rm ${NAME}`, `down ${NAME}`, ...DIRS.map(d => `volume rm ${SYSTEM}_${d}`), ...DIRS.map(d => `volume create ${SYSTEM}_${d}`), `up ${NAME}`,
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
  it('the copy fails, and Docker does not tell whether its host folder is still mounted so: its old containers stay stopped, for the next round', async () => {
    vi.stubEnv('HOST_MOUNT_ROOTS', '/data,/other')
    try {
      before('running'); w.volume = 'p9m_host_0123456789ab'; w.deaf = true; w.fail.set('copy', 'no room')
      expect(await start()).toMatchObject({ failed: [NAME] })
      expect(box()?.state).toBe('exited'); expect(w.steps.filter(s => s.startsWith('start '))).toEqual([]); expect(moving()).toContain('running')
      w.deaf = false; w.fail.clear(); expect(await start()).toMatchObject({ moved: [NAME] }); expect(box()?.state).toBe('running')
    } finally { vi.stubEnv('HOST_MOUNT_ROOTS', ''); Object.assign(w, { volume: '', deaf: false }) }
  })
  it('a copy that ended without a word: how it ended is said', async () => {
    before('exited')
    const d = docker(), was = d.run
    Object.assign(d, { run: async (a: string[], ms?: number) => { if (word(a) === 'copy') throw Object.assign(new Error('Command failed: docker run a long script'), { code: 141, stderr: '' }); return was(a, ms) } })
    expect(await start()).toMatchObject({ moved: [], failed: [NAME] })
    expect(errors()).toMatch(/could not be copied: it ended with 141 and said nothing/); expect(errors()).not.toContain('a long script')
    Object.assign(d, { run: was })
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
  // ---- What a delete, a backup and a copy save, and what is thrown away
  const FOLDERS = DIRS.map(d => `${SYSTEM}_${d}`)
  const toSave = async () => (await import('../../services/executor/systemBase')).volumesToSave(NAME)
  const manifest = (at: string) => JSON.parse(fs.readFileSync(path.join(at, 'manifest.json'), 'utf8')) as Record<string, unknown>
  const del = async () => (await import('../../services/executor/sandboxOps')).sandboxOps.archiveSandbox(NAME)

  it('moved in deep sleep, then deleted at once: the archive has its system folders, and only then they go', async () => {
    before('none'); await start()
    expect(await toSave()).toEqual(expect.arrayContaining(FOLDERS))
    let had: string | undefined
    const d = docker(), was = d.run
    Object.assign(d, { run: async (a: string[]) => { if (a[0] === 'volume' && a[1] === 'rm' && a[2] === SYSTEM) had = w.copied.get(SYSTEM) ?? 'gone', expect(w.saved).toEqual(expect.arrayContaining(FOLDERS)); return was(a) } })
    await del()
    expect(had).toBeDefined(); expect(w.saved).toEqual(expect.arrayContaining(FOLDERS)); expect(d.volumes.has(SYSTEM)).toBe(false); expect(fs.existsSync(dir)).toBe(false)
  })
  it('deleted while it is copied: the same', async () => {
    before('running'); let gone: Promise<unknown> | undefined
    w.during = async () => { w.during = null; gone = del(); await vi.waitFor(async () => expect((await import('../../services/removing')).isRemoving(NAME)).toBe(true), { timeout: 20_000 }) }
    await start(); await gone
    expect(w.saved).toEqual(expect.arrayContaining(FOLDERS)); expect(docker().volumes.has(SYSTEM)).toBe(false); expect(fs.existsSync(dir)).toBe(false)
  })
  it.each(['running', 'exited', 'none'] as const)('%s, and Purgatorium stopped at any step, then a delete before it is moved: all its system folders are saved, or nothing goes', async was => {
    before(was); await start(); const total = w.steps.length
    for (const when of ['before', 'after'] as const) for (let at = 1; at <= total; at++) {
      before(was); w.kill = { at, when }; await start(); const why = `${when} ${w.steps.at(-1)}`; w.kill = null; w.dead = false; vi.resetModules()
      const did = await del().then(() => true, () => false)
      if (did) expect(w.saved, why).toEqual(expect.arrayContaining(FOLDERS))
      else expect([fs.existsSync(note), w.copied.has(SYSTEM)], why).toContain(true)
    }
  })
  it('an overlay that its file names is missing and cannot be made: nothing is saved without it, nothing is removed', async () => {
    before('none'); docker().volumes.delete(`${SYSTEM}_usr`)
    await expect(toSave()).rejects.toThrow(/p9m-vm_system_usr/); await expect(del()).rejects.toThrow(/p9m-vm_system_usr/)
    expect(fs.existsSync(note)).toBe(true); expect(w.saved).toEqual([])
    before('none'); await start(); for (const v of [...FOLDERS, SYSTEM, `${NAME}-holder`]) { docker().volumes.delete(v); docker().boxes.delete(v) }
    await expect(del()).rejects.toThrow(/p9m-vm_system.*not there/); expect(fs.existsSync(note)).toBe(true)
  })
  it('its own volume is gone: not deleted before the admin says that its system folders are lost, then wholly', async () => {
    for (const overlays of [true, false]) {
      before('none'); await start(); w.copied.clear(); docker().volume(`${NAME}_docker_data`, { 'com.docker.compose.project': NAME })
      for (const v of [SYSTEM, `${NAME}-holder`, ...(overlays ? [] : FOLDERS)]) { docker().volumes.delete(v); docker().boxes.delete(v) }
      await expect(toSave()).rejects.toThrow(/p9m-vm_system.*not there/)
      await expect(del()).rejects.toThrow('touch opt/sandboxes/admin/p9m-vm/system-lost')
      expect([w.saved, fs.existsSync(note)]).toEqual([[], true])
      fs.writeFileSync(path.join(dir, 'system-lost'), '')
      await expect(toSave(), 'a backup never goes without them').rejects.toThrow(/p9m-vm_system.*not there/)
      const { archiveDir } = await del()
      expect(w.saved).toEqual([`${NAME}_docker_data`]); expect(fs.existsSync(path.join(archiveDir, 'config', 'system-lost'))).toBe(false)
      expect(manifest(archiveDir)).toMatchObject({ system_folders_lost: true })
      expect([fs.existsSync(dir), [...docker().volumes.keys()].filter(v => v.startsWith(NAME)), [...docker().boxes.keys()]]).toEqual([false, [], []])
    }
  })
  it('of its overlays only plain volumes are saved then: those hold whole folders', async () => {
    before('none'); await start(); for (const v of [SYSTEM, `${NAME}-holder`, `${SYSTEM}_opt`, `${SYSTEM}_usr`]) { docker().volumes.delete(v); docker().boxes.delete(v) }
    docker().volume(`${SYSTEM}_opt`, { 'com.docker.compose.project': NAME }); fs.writeFileSync(path.join(dir, 'system-lost'), '')
    await del(); expect(w.saved).toEqual([`${SYSTEM}_opt`]); expect([...docker().volumes.keys()].filter(v => v.startsWith(NAME))).toEqual([])
  })
  it('not moved yet, its old overlays gone and its folder whole: the changes are not lost, and nothing says so', async () => {
    for (const lost of [false, true]) {
      before('none'); for (const v of FOLDERS) docker().volumes.delete(v)
      if (lost) fs.writeFileSync(path.join(dir, 'system-lost'), '')
      const said = await del().then(() => 'deleted', (e: Error) => e.message)
      expect(said).toMatch(/in its folder system: start it once, then delete it.*make room.*cannot start.*remove that folder.*system-lost/)
      expect([w.saved, fs.existsSync(note)]).toEqual([[], true])
      await start(); await del(); expect(w.saved).toEqual(expect.arrayContaining(FOLDERS))
    }
  })
  it('system-lost, and its own volume is there: never dropped for a trouble that may pass', async () => {
    before('none'); await start(); for (const v of [...FOLDERS, BASE]) docker().volumes.delete(v)
    fs.writeFileSync(path.join(dir, 'system-lost'), '')
    const d = docker(), was = d.run
    Object.assign(d, { run: async (a: string[]) => { if (a[0] === 'image' || a[0] === 'pull') throw Object.assign(new Error('x'), { stderr: 'registry is down' }); return was(a) } })
    const said = await del().then(() => 'deleted', (e: Error) => e.message)
    expect(said).toContain(`docker volume rm ${SYSTEM}`); expect(said).not.toContain('system-lost'); expect([w.saved, d.volumes.has(SYSTEM), w.copied.get(SYSTEM)]).toEqual([[], true, 'first'])
    // Nor for a file nobody can read
    before('none'); await start(); for (const v of FOLDERS) docker().volumes.delete(v)
    fs.writeFileSync(path.join(dir, 'system-lost'), ''); fs.writeFileSync(file, '{')
    await expect(del()).rejects.toThrow(`docker volume rm ${SYSTEM}`); expect(w.copied.get(SYSTEM)).toBe('first')
  })
  it('system-lost goes once it starts with all of them', async () => {
    before('none'); await start(); const mark = path.join(dir, 'system-lost'); fs.writeFileSync(mark, '')
    const { systemReady } = await import('../../services/executor/systemBase')
    await systemReady(NAME); expect(fs.existsSync(mark)).toBe(false)
    fs.writeFileSync(mark, ''); docker().volumes.delete(SYSTEM)
    await expect(systemReady(NAME)).rejects.toThrow(/is gone/); expect(fs.existsSync(mark)).toBe(true)
  })
  it('stopped after its copy, with room for one more only once that is gone: moved', async () => {
    before('none'); await start(); const at = w.steps.indexOf('copy') + 1
    before('none'); w.kill = { at, when: 'after' }; await start(); w.kill = null; expect(w.copied.has(SYSTEM)).toBe(true)
    w.room = () => (w.copied.has(SYSTEM) ? 60 : 100) * 1024 ** 3
    expect(await start()).toMatchObject({ moved: [NAME] }); moved('none', 'first', '')
  })
  it('stopped by Purgatorium\'s own end, and then it cannot be moved: it does not say that it goes on', async () => {
    before('running'); await start(); const at = w.steps.indexOf(`stop ${NAME}`) + 1
    before('running'); w.kill = { at, when: 'after' }; await start(); w.kill = null; expect(box()?.state).toBe('exited')
    w.free = 1; expect(await start()).toMatchObject({ failed: [NAME] })
    const why = (await import('../../services/executor/moveState')).moveProblem(NAME)
    expect(why).not.toContain('goes on with its old containers'); expect(why).toContain('its old containers are stopped')
  })
  it('system-lost at one whose system folders are all there: they are saved all the same', async () => {
    before('none'); await start(); fs.writeFileSync(path.join(dir, 'system-lost'), ''); expect(manifest((await del()).archiveDir).system_folders_lost).toBeUndefined()
    expect(w.saved).toEqual(expect.arrayContaining(FOLDERS)); expect(fs.existsSync(dir)).toBe(false)
  })
  it('its folder is gone, and no overlay is left: what the refusal says ends in a deleted sandbox', async () => {
    before('running'); await start(); fs.rmSync(dir, { recursive: true }); for (const v of FOLDERS) docker().volumes.delete(v)
    ;(await import('../../services/sandboxPaths')).forgetSandboxDir(NAME)
    await expect(del()).rejects.toThrow(`docker rm -f ${NAME}-holder; docker volume rm ${SYSTEM}`)
    docker().boxes.delete(`${NAME}-holder`); docker().volumes.delete(SYSTEM); await del()
    expect([[...docker().volumes.keys()].filter(v => v.startsWith(NAME)), [...docker().boxes.keys()]]).toEqual([[], []])
  })
  it('the copy fails with its container gone: it does not say that it goes on in it', async () => {
    before('running'); w.during = () => { docker().boxes.delete(NAME); throw new Error('no room') }
    expect(await start()).toMatchObject({ failed: [NAME] })
    const why = (await import('../../services/executor/moveState')).moveProblem(NAME)
    expect(why).toContain('no room'); expect(why).not.toContain('goes on with its old containers'); expect(why).toContain('It cannot start until then')
  })
  it('a volume could not be removed: asked again, what is left of it is archived too, and the first archive stays', async () => {
    const DATA = `${NAME}_docker_data`, archives = () => fs.readdirSync(path.join(process.env.ARCHIVE_DIR!, 'admin')).filter(f => f.startsWith(NAME))
    before('running'); await start(); docker().volume(DATA, { 'com.docker.compose.project': NAME }); w.fail.set(`volume rm ${DATA}`, 'no such luck')
    await expect(del()).rejects.toThrow('Command failed'); w.fail.clear(); w.saved = []
    const first = archives(); await del()
    expect(w.saved).toContain(DATA)
    expect([archives().length, archives().filter(a => first.includes(a)), fs.existsSync(dir), docker().volumes.has(DATA), docker().volumes.has(SYSTEM)]).toEqual([first.length + 1, first, false, false, false])
  })
  it('a delete cut short after its archive goes on to the end', async () => {
    before('none'); await start(); const at = w.steps.length + 1
    const n = async () => { before('none'); await start(); w.steps.length = 0; await del(); return w.steps.length }
    const total = await n(); expect(at).toBeGreaterThan(1)
    for (let k = 1; k <= total; k++) {
      before('none'); await start(); w.steps.length = 0; w.kill = { at: k, when: 'after' }
      const died = new Promise(resolve => { w.died = () => resolve(null) }); await Promise.race([del(), died]); w.kill = null; w.dead = false; vi.resetModules()
      if (fs.existsSync(dir)) await del()
      expect([fs.existsSync(dir), docker().volumes.has(SYSTEM)], String(k)).toEqual([false, false])
    }
  })
  it('an older docker-compose.yml put back after the move: the volume, which may hold the only copy, stays', async () => {
    for (const keeps of [false, true]) {
      before('running'); await start(); write('later')
      docker().boxes.delete(NAME); w.beside = false; for (const v of FOLDERS) docker().volumes.delete(v)
      fs.writeFileSync(file, compose025('sysbox-vm', NAME))
      if (keeps) for (const d of DIRS) fs.mkdirSync(path.join(dir, 'system', d, 'upper'), { recursive: true })
      expect(await start()).toMatchObject({ failed: [NAME] })
      expect(w.copied.get(SYSTEM)).toBe('later'); expect(docker().boxes.has(`${NAME}-holder`)).toBe(true)
    }
    expect(errors()).toMatch(/p9m-vm_system is there already.*older docker-compose.yml/)
  })
  it('its move behind the gateway was under way: what that would put back is on the volume too, wherever this one was stopped', async () => {
    const back = path.join(dir, 'egress-move.json')
    for (const was of ['running', 'none'] as const) {
      before(was); await start(); const total = w.steps.length
      for (let at = 1; at <= total; at++) {
        before(was); fs.writeFileSync(back, JSON.stringify({ was: 'running', compose: compose025('sysbox-vm', NAME) })); w.kill = { at, when: 'after' }
        await start(); w.kill = null; await start()
        expect((JSON.parse(fs.readFileSync(back, 'utf8')) as { compose: string }).compose, `${was} ${at}`).not.toContain('/.Bases/')
        expect(w.copied.has(SYSTEM)).toBe(true)
      }
    }
  })
  it('started right after the last look: Docker does not remove a container that runs, and nothing it wrote is lost', async () => {
    before('running'); let n = 0
    const d = docker(), was = d.run
    Object.assign(d, { run: async (a: string[]) => { if (a[0] === 'rm' && a.at(-1) === NAME && !n++) { Object.assign(box()!, { state: 'running', started: ++d.made }); write('later') } return was(a) } })
    expect(await start()).toMatchObject({ failed: [NAME] }); expect(box()?.state).toBe('running')
    expect(await start()).toMatchObject({ moved: [NAME] }); moved('running', 'later', '')
  })
  it('the copy fails while a backup holds it: started when the backup lets it go', async () => {
    before('running'); 
    w.fail.set('copy', 'cut short')
    w.held = async () => { const { HeldError } = await import('../../services/hold'); return new HeldError(NAME, (await import('../../services/holdWrite')).holdSandbox(NAME, 'backup', false)) }
    await start()
    expect((await import('../../services/hold')).holdIn(dir)?.wakeAfter).toBe(true)
  })
  it('only a part of its folders put back whole: not taken for all of them', async () => {
    before('none'); docker().volumes.clear(); docker().volume(`${SYSTEM}_etc`, { 'com.docker.compose.project': NAME }); fs.rmSync(path.join(dir, 'system'), { recursive: true })
    expect(await start()).toMatchObject({ moved: [], failed: [NAME] }); expect(fs.readFileSync(file, 'utf8')).toContain('/.Bases/')
  })
})
