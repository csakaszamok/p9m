import { afterAll, beforeEach, describe, it, expect, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const sandboxes = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-old-containers-'))
vi.stubEnv('SANDBOXES_DIR', sandboxes); vi.stubEnv('EXECUTOR_DATA_DIR', path.join(sandboxes, '.executor'))
afterAll(() => fs.rmSync(sandboxes, { recursive: true, force: true }))

interface C { Id: string; State: string; Labels: Record<string, string> }
const docker = vi.hoisted(() => ({ list: [] as unknown[], driver: 'io.containerd.snapshotter.v1', noImage: false, steps: [] as string[], runs: new Set<string>(), errors: new Map<string, string>(), onRemove: null as null | (() => void) }))
const all = () => docker.list as C[]
vi.mock('../../../services/dockerClient', () => ({ dockerode: () => ({
  info: async () => ({ DriverStatus: [['driver-type', docker.driver]] }),
  listContainers: async (o: { filters: { label: string[] } }) => { const [, project] = o.filters.label[0].split('='); return all().filter(c => !project || c.Labels['com.docker.compose.project'] === project).map(c => ({ ...c })) },
  getImage: () => ({ inspect: async () => { if (docker.noImage) throw Object.assign(new Error('no such image'), { statusCode: 404 }); return {} } }),
  getContainer: (id: string) => ({ remove: async (force: unknown) => {
    docker.onRemove?.()
    if (force !== undefined) throw new Error('never by force')
    if (docker.runs.has(id)) throw Object.assign(new Error('container is running: stop the container before removing'), { statusCode: 409 })
    docker.steps.push(`remove ${id}`)
    docker.list = all().filter(c => c.Id !== id)
  } }),
}) }))
vi.mock('../../../services/docker', () => ({ getSandboxState: async (name: string) => { const c = all().find(x => x.Id === name); return c ? { name, status: c.State, error: docker.errors.get(name) ?? '' } : null } }))
const nameOf = (file: string) => path.basename(path.dirname(file))
const fails = vi.hoisted(() => ({ create: null as Error | null, half: false }))
vi.mock('../../../services/compose', () => ({
  startUnderWay: () => false,
  composeCreate: async (file: string) => { docker.steps.push(`create ${nameOf(file)}`); if (fails.half) docker.list = [...all(), { Id: nameOf(file), State: 'created', Labels: { 'com.docker.compose.project': nameOf(file), [IMAGE_REF]: 'e/f:1' } }]; if (fails.create) throw fails.create; add(nameOf(file), 'created', true) },
  composeUp: async (file: string) => { docker.steps.push(`up ${nameOf(file)}`) },
}))
vi.mock('../../../services/sleepPrune', () => ({ keepLastPrune: async (name: string) => { docker.steps.push(`prune line ${name}`) } }))
vi.mock('../../../services/executor/remadeAsleep', () => ({ noteAsleep: async (dir: string) => { docker.steps.push(`note ${path.basename(dir)}`) } }))
vi.mock('../../../services/executor/events', () => ({ announceStarted: (name: string) => { docker.steps.push(`started ${name}`) } }))
vi.mock('../../../services/project', () => ({ removeProjectContainers: async (name: string) => { docker.steps.push(`remove all of ${name}`); docker.list = all().filter(c => c.Labels['com.docker.compose.project'] !== name) } }))
const refused = vi.hoisted(() => ({ mounts: false, name: '', filter: false, holder: false }))
vi.mock('../../../services/executor/wouldBeRefused', () => ({ filterHost: () => ({}), assertWouldBeMade: async () => { if (refused.filter) throw new Error('docker-filter would not let its container sandbox be made again') } }))
vi.mock('../../../services/executor/systemBase', () => ({ assertOwnHolder: async () => { if (refused.holder) throw new Error('made under the old name') } }))
const egress = vi.hoisted(() => ({ status: 'active' }))
vi.mock('../../../services/egress/gateways', () => ({ egressStatus: () => egress.status }))
const server = vi.hoisted(() => ({ stops: false }))
vi.mock('../../../services/executor/pausedList', () => ({ isPaused: () => false, pausing: () => server.stops }))
vi.mock('../../../services/executor/ownFolders', () => ({ assertMountsAllowed: async () => { if (refused.mounts) throw new Error('a mount is not allowed') } }))
vi.mock('../../../services/executor/notMadeAgain', () => ({ notMadeAgain: (name: string) => (name === refused.name ? 'its name' : null) }))
vi.mock('../../../services/executor/refusedStarts', () => ({ foldersGone: () => false }))

const { renewOldContainers, resetForTests } = await import('../../../services/executor/oldContainers')
const { claimStart, startBeside } = await import('../../../services/startClaim')
const { readMoving } = await import('../../../services/executor/moveState')
const { IMAGE_REF } = await import('../../../services/dockerFilter/imageRef')

/** The sandbox's container has its name as id here, the one beside it -frps */
function add(name: string, state: string, byId = false): void {
  const labels = (service: string) => ({ 'com.docker.compose.project': name, 'com.docker.compose.service': service, ...(byId ? { [IMAGE_REF]: 'e/f:1' } : {}) })
  docker.list = [...all(), { Id: `${name}-frps`, State: state, Labels: labels('frps') }, { Id: name, State: state, Labels: labels('sandbox') }]
}
const dirOf = (name: string) => path.join(sandboxes, 'admin', name)
function sandbox(name: string, state: string, byId = false): void {
  fs.mkdirSync(dirOf(name), { recursive: true })
  fs.writeFileSync(path.join(dirOf(name), 'docker-compose.yml'), 'services: { sandbox: { image: "e/f:1" }, frps: { image: "g/h:1" } }\n')
  add(name, state, byId)
}
const renewed = (name: string) => [`prune line ${name}`, `note ${name}`, `remove ${name}`, `remove ${name}-frps`, `create ${name}`]
const round = () => renewOldContainers(async () => {})

describe('the containers of sleeping sandboxes that were made by their images\' names', () => {
  beforeEach(() => {
    fs.rmSync(path.join(sandboxes, 'admin'), { recursive: true, force: true })
    Object.assign(docker, { list: [], driver: 'io.containerd.snapshotter.v1', noImage: false, steps: [], runs: new Set(), errors: new Map(), onRemove: null })
    Object.assign(refused, { mounts: false, name: '', filter: false, holder: false }); Object.assign(fails, { create: null, half: false }); egress.status = 'active'; server.stops = false
    vi.stubEnv('DOCKER_RULES', 'enforce')
    resetForTests()
    for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {})
  })

  it('are made anew, one sandbox after another, still stopped: what the old ones know is kept first', async () => {
    sandbox('p9m-a', 'exited'); sandbox('p9m-b', 'created'); sandbox('p9m-new', 'exited', true)
    expect(await round()).toBe(0)
    expect(docker.steps).toEqual([...renewed('p9m-a'), ...renewed('p9m-b')])
  })

  it('a running one is left, and looked at again once it sleeps', async () => {
    sandbox('p9m-a', 'running')
    expect(await round()).toBe(1)
    expect(docker.steps).toEqual([])
    for (const c of all()) c.State = 'exited'
    expect(await round()).toBe(0)
    expect(docker.steps).toEqual(renewed('p9m-a'))
  })

  it.each<[string, () => void]>([
    ['held for a backup', () => fs.writeFileSync(path.join(dirOf('p9m-a'), 'hold.json'), JSON.stringify({ reason: 'backup', since: 'x', wasRunning: false }))],
    ['locked and asleep', () => fs.writeFileSync(path.join(dirOf('p9m-a'), 'lock.json'), JSON.stringify({ role: 'admin', at: '2026-01-01T00:00:00Z', asleep: true }))],
    ['its last start failed: that is said of the old container', () => { docker.errors.set('p9m-a', 'no such file') }],
    ['its containers could not be made again', () => { refused.name = 'p9m-a' }],
    ['a half finished move', () => fs.writeFileSync(path.join(dirOf('p9m-a'), 'egress-move.json'), '{')],
    ['a mount that is refused now', () => { refused.mounts = true }],
    ['an image that is not there', () => { docker.noImage = true }],
    ['docker-filter would refuse the new ones', () => { refused.filter = true }],
    ['made under the old name', () => { refused.holder = true }],
    ['it has a gateway, and the firewall is not up', () => { egress.status = 'pending'; fs.writeFileSync(path.join(dirOf('p9m-a'), 'envoy.yaml'), 'admin: {}\n'); fs.writeFileSync(path.join(dirOf('p9m-a'), 'docker-compose.yml'), 'services: { sandbox: { image: "e/f:1" }, egress: { image: "g/h:1" } }\n') }],
  ])('nothing of it is touched: %s', async (_why, make) => {
    sandbox('p9m-a', 'exited'); make()
    expect(await round()).toBe(1)
    expect(docker.steps).toEqual([])
  })

  it('nor of one that is being started', async () => {
    sandbox('p9m-a', 'exited')
    const claim = claimStart('p9m-a')!
    expect(await round()).toBe(1)
    expect(docker.steps).toEqual([])
    claim.release()
    expect(await round()).toBe(0)
  })

  it('nor of one that a person starts beside a visit', async () => {
    sandbox('p9m-a', 'exited')
    const over = startBeside('p9m-a')
    expect(await round()).toBe(1)
    expect(docker.steps).toEqual([])
    over()
  })

  it('the whole server is being stopped: none is begun', async () => {
    sandbox('p9m-a', 'exited'); sandbox('p9m-b', 'exited')
    server.stops = true
    expect(await round()).toBe(2)
    expect(docker.steps).toEqual([])
  })

  it('it is noted on the disk while its containers are away: cut short then, the next start of Purgatorium makes them', async () => {
    sandbox('p9m-a', 'exited')
    const noted: unknown[] = []
    docker.onRemove = () => { noted.push(readMoving()['p9m-a']) }
    await round()
    expect(noted).toEqual(['stopped', 'stopped'])
    expect(readMoving()).toEqual({})
  })

  it('Docker fails before any of them is gone: they stay as they are, for the next look', async () => {
    sandbox('p9m-a', 'exited')
    docker.onRemove = () => { throw Object.assign(new Error('driver failed'), { statusCode: 500 }) }
    expect(await round()).toBe(1)
    expect(all()).toHaveLength(2)
    expect(docker.steps.filter(s => /^(remove|create)/.test(s))).toEqual([])
    expect(readMoving()).toEqual({})
  })

  it('only some of them could be made: those go too, so that its next wake makes all of them', async () => {
    sandbox('p9m-a', 'exited')
    Object.assign(fails, { create: new Error('no space left on device'), half: true })
    await round()
    expect(docker.steps.at(-1)).toBe('remove all of p9m-a')
    expect(all()).toEqual([])
    expect(readMoving()).toEqual({})
  })

  it('one beside it runs on while it sleeps (kata\'s dns): left as it is, and not taken for a visit', async () => {
    sandbox('p9m-a', 'exited')
    all().find(c => c.Id === 'p9m-a-frps')!.State = 'running'
    docker.runs.add('p9m-a-frps')
    expect(await round()).toBe(1)
    expect(docker.steps).toEqual([])
  })

  it('started by a visit just before its container goes: it runs on, nothing is removed', async () => {
    sandbox('p9m-a', 'exited')
    docker.runs.add('p9m-a')
    expect(await round()).toBe(1)
    expect(docker.steps.filter(s => /^(remove|create|up)/.test(s))).toEqual([])
  })

  it('a visit came while its container was away: started, not left stopped', async () => {
    sandbox('p9m-a', 'exited')
    docker.runs.add('p9m-a-frps')
    await round()
    expect(docker.steps.slice(2)).toEqual(['remove p9m-a', 'up p9m-a', 'started p9m-a'])
  })

  it('a visit meanwhile waits for it, and gets its turn afterwards', async () => {
    sandbox('p9m-a', 'exited')
    let taken: unknown
    docker.onRemove = () => { taken = claimStart('p9m-a') }
    await round()
    expect(taken).toBeNull()
    const next = claimStart('p9m-a')
    expect(next).not.toBeNull()
    next!.release()
  })

  it('one that fails does not stop the others, and is not tried again and again', async () => {
    sandbox('p9m-a', 'exited'); sandbox('p9m-b', 'exited')
    fails.create = new Error('boom')
    await round()
    expect(docker.steps.filter(s => s.startsWith('create'))).toEqual(['create p9m-a', 'create p9m-b'])
    // They read as in deep sleep now: the next wake makes them
    docker.steps = []; add('p9m-a', 'exited')
    expect(await round()).toBe(0)
    expect(docker.steps).toEqual([])
  })

  it('only where it helps: not with Docker\'s older image store, nor where the filter makes them by name', async () => {
    sandbox('p9m-a', 'exited')
    docker.driver = 'overlay2'
    expect(await round()).toBe(0)
    docker.driver = 'io.containerd.snapshotter.v1'
    for (const mode of ['report', 'off']) { vi.stubEnv('DOCKER_RULES', mode); expect(await round()).toBe(0) }
    expect(docker.steps).toEqual([])
  })

  it('not those of another project on the host', async () => {
    add('somebody-elses', 'exited')
    expect(await round()).toBe(0)
    expect(docker.steps).toEqual([])
  })
})
