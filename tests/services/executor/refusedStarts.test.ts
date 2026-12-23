import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-refused-'))
const sandboxes = path.join(root, 'sandboxes')
vi.stubEnv('SANDBOXES_DIR', sandboxes); vi.stubEnv('EXECUTOR_DATA_DIR', path.join(root, 'executor'))
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

interface C { service: string; state: string; error: string; finishedAt?: string }
const made = vi.hoisted(() => new Map<string, { service: string; state: string; error: string }[]>())
const docker = vi.hoisted(() => ({ down: false, fails: 0 }))
const holders = vi.hoisted(() => ({ of: [] as string[] }))
vi.mock('../../../services/executor/ownFolders', () => ({ ownStack: async () => 'p9m' }))
vi.mock('../../../services/executor/holderList', () => ({ holdersOf: async (stack: string) => (stack === 'p9m' ? holders.of.map(project => ({ id: project, project, volumes: [], createdMs: 0 })) : []) }))
vi.mock('../../../services/docker', () => ({
  projectContainers: async (name: string) => structuredClone(made.get(name) ?? []),
  // As Docker's list: without why a start failed
  containersByProject: async () => { if (docker.down || docker.fails-- > 0) throw new Error('connect ENOENT'); return new Map([...made].map(([n, l]) => [n, l.map(c => ({ ...c, error: '' }))])) },
}))
const started = vi.hoisted(() => ({ names: [] as string[], fail: new Set<string>(), full: new Set<string>() }))
// The start with the owner's limit, not the one that goes past it (resumeSandbox)
vi.mock('../../../services/executor/sandboxOps', () => ({ sandboxOps: { startSandbox: async (name: string) => {
  started.names.push(name)
  if (started.fail.has(name)) throw new Error('no space left on device')
  if (started.full.has(name)) throw Object.assign(new Error('At most 1 of your sandboxes can run'), { code: 'LIMIT' })
  return { result: 'started' }
} } }))

import { assertFoldersThere, foldersGone, foldersMissing, mountRefusal, noFolders, startRefused } from '../../../services/executor/refusedStarts'
import { ownFileWords } from '../../../services/mountRefusal'

const DATA = '/var/lib/docker/volumes/p9m_sandboxes/_data', MEDIA = '/var/lib/docker/volumes/p9m_host_0123456789ab/_data'
const missing = (file: string) => `cannot access path ${DATA}/admin/${file}: lstat ${DATA}/admin/${file.split('/')[0]}: no such file or directory`
const outside = (file: string) => `path concatenation escapes the base directory, base: ${DATA}, subpath: admin/${file}`

const dirOf = (name: string) => path.join(sandboxes, 'admin', name)
function sandbox(name: string, error = '', over: Partial<C>[] = []): string {
  const dir = dirOf(name)
  fs.mkdirSync(path.join(dir, 'ssh-host-keys'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'docker-compose.yml'), 'services: {sandbox: {image: x}}\n')
  made.set(name, [{ service: 'sandbox', state: 'exited', error }, ...over.map(o => ({ service: 'frps', state: 'exited', error: '', ...o }))])
  return dir
}
let said: string[] = []
beforeEach(() => {
  fs.rmSync(sandboxes, { recursive: true, force: true }); fs.mkdirSync(sandboxes, { recursive: true })
  made.clear(); holders.of = []; docker.fails = 0; started.names = []; started.fail.clear(); started.full.clear(); docker.down = false; said = []
  for (const kind of ['log', 'warn', 'error'] as const) vi.spyOn(console, kind).mockImplementation((...a: unknown[]) => { said.push(a.map(String).join(' ')) })
})

const DOCKER_TEXTS: [string, ReturnType<typeof mountRefusal>][] = [
  [missing('p9m-a/envoy.yaml'), { kind: 'missing', path: `${DATA}/admin/p9m-a/envoy.yaml` }],
  [`Error response from daemon: ${missing('p9m-a/ssh-host-keys')}\n`, { kind: 'missing', path: `${DATA}/admin/p9m-a/ssh-host-keys` }],
  [`cannot access path ${MEDIA}/a b: lstat ${MEDIA}/a b: no such file or directory`, { kind: 'missing', path: `${MEDIA}/a b` }],
  [`error while mounting volume '${DATA}': failed to mount local volume: mount /srv/p9m/opt/sandboxes:${DATA}, flags: 0x81000: no such file or directory`, { kind: 'missing', path: DATA }],
  [outside('p9m-a/ssh-host-keys'), { kind: 'outside', path: `${DATA}/admin/p9m-a/ssh-host-keys` }],
  [`path concatenation escapes the base directory, base: "${DATA}", subpath: "admin/p9m-a/inner"`, { kind: 'outside', path: `${DATA}/admin/p9m-a/inner` }],
  [`cannot access path ${DATA}/admin/p9m-a/inner: too many links`, { kind: 'outside', path: `${DATA}/admin/p9m-a/inner` }],
  // The last part of the way is the circle (Docker 28.3)
  [`error while resolving symlinks in combined path "${DATA}/admin/p9m-a/inner": EvalSymlinks: too many links`, { kind: 'outside', path: `${DATA}/admin/p9m-a/inner` }],
  ['no such network', null],
  ['error mounting "daemon.json": not a directory', null],
  ['OCI runtime create failed: exec: "/init": stat /init: no such file or directory: unknown', null],
  [`cannot access path ${DATA}/admin/p9m-a/inner: permission denied`, null],
  ['', null],
]
it.each(DOCKER_TEXTS)('tells a missing path from a link outside, and both from another error: %s', (text, want) => {
  expect(mountRefusal(text)).toEqual(want)
})

it("a file of the sandbox by its own path, not Docker's; nothing of a host folder", () => {
  expect(ownFileWords(outside('p9m-a/ssh-host-keys'))).toBe('a file of the sandbox was replaced by a link: ssh-host-keys')
  expect(ownFileWords(missing('p9m-a/certs/server'))).toBe('a file of the sandbox is not there: certs/server')
  expect(ownFileWords(DOCKER_TEXTS[3][0])).toMatch(/opt\/sandboxes is not there.*disk/)
  expect(ownFileWords(DOCKER_TEXTS[2][0])).toBeNull()
  expect(ownFileWords('no such network')).toBeNull()
})

describe('sandboxes Docker refused to start', () => {
  it('starts the refused ones at its start; not one that sleeps, is held, is locked or was stopped by hand', async () => {
    sandbox('p9m-a', missing('p9m-a/inner'))
    sandbox('p9m-asleep')
    fs.mkdirSync(dirOf('p9m-deep'), { recursive: true }) // no containers
    fs.writeFileSync(path.join(sandbox('p9m-held', missing('p9m-held/inner')), 'hold.json'), JSON.stringify({ reason: 'backup', since: new Date().toISOString(), wasRunning: true }))
    fs.writeFileSync(path.join(sandbox('p9m-locked', missing('p9m-locked/inner')), 'lock.json'), JSON.stringify({ at: new Date().toISOString(), by: 'admin', asleep: true }))
    fs.writeFileSync(path.join(sandbox('p9m-hand', missing('p9m-hand/inner')), 'slept-by-hand.json'), '{}')
    sandbox('p9m-other', 'no such network')
    sandbox('p9m-z', missing('p9m-z/inner'))
    expect(await startRefused()).toEqual(['p9m-a', 'p9m-z'])
    expect(started.names).toEqual(['p9m-a', 'p9m-z'])
  })

  it('a gateway or frps that was refused counts, not only the sandbox container', async () => {
    sandbox('p9m-a', '', [{ error: missing('p9m-a/frps.toml') }])
    sandbox('p9m-b', '', [{ service: 'egress', error: missing('p9m-b/envoy.yaml') }])
    made.get('p9m-b')![0].state = 'running'
    expect(await startRefused()).toEqual(['p9m-a', 'p9m-b'])
  })

  it('one that fails again is logged; the next is started', async () => {
    sandbox('p9m-a', missing('p9m-a/inner')); sandbox('p9m-b', missing('p9m-b/inner'))
    started.fail.add('p9m-a')
    expect(await startRefused()).toEqual(['p9m-b'])
    expect(started.names).toEqual(['p9m-a', 'p9m-b'])
    expect(said.filter(l => /p9m-a.*no space left on device/.test(l))).toHaveLength(1)
  })

  it('the one that ran last comes first: past the limit, one that slept already stays asleep', async () => {
    for (const [n, finishedAt] of [['p9m-a', '0001-01-01T00:00:00Z'], ['p9m-b', '2026-12-01T10:00:00Z'], ['p9m-c', '2026-12-20T10:00:00Z']]) { sandbox(n, missing(`${n}/inner`)); Object.assign(made.get(n)![0], { finishedAt }) }
    expect(await startRefused()).toEqual(['p9m-c', 'p9m-b', 'p9m-a'])
  })

  it('past its owner\'s limit: left asleep, said, and the next is started', async () => {
    for (const n of ['p9m-a', 'p9m-b', 'p9m-c']) sandbox(n, missing(`${n}/inner`))
    started.full.add('p9m-b')
    expect(await startRefused()).toEqual(['p9m-a', 'p9m-c'])
    expect(said.filter(l => /p9m-b.*left asleep.*At most 1/.test(l))).toHaveLength(1)
  })

  it('a link that leads out is still there: left alone, and said; once the folder is back it is started', async () => {
    const keys = path.join(sandbox('p9m-a', outside('p9m-a/ssh-host-keys')), 'ssh-host-keys')
    fs.rmdirSync(keys); fs.symlinkSync(os.tmpdir(), keys)
    expect(await startRefused()).toEqual([])
    expect(said.join('\n')).toMatch(/p9m-a.*replaced by a link: ssh-host-keys/)
    fs.unlinkSync(keys); fs.mkdirSync(keys)
    expect(await startRefused()).toEqual(['p9m-a'])
  })
})

describe('an empty opt/sandboxes', () => {
  it('is told from no sandbox anywhere', () => {
    expect(foldersMissing(['p9m-a'], [])).toBe(true)
    expect(foldersMissing([], [])).toBe(false)
    expect(foldersMissing(['p9m-a'], ['p9m-b'])).toBe(false)
  })

  it('Docker has sandboxes and the folder is empty: said, and nothing is removed in this run', async () => {
    made.set('p9m-a', [{ service: 'sandbox', state: 'exited', error: '' }])
    expect(await noFolders()).toMatch(/opt\/sandboxes is empty, but Docker has sandboxes: is its disk mounted\?/)
    expect(foldersGone()).toBe(true)
    expect(() => assertFoldersThere()).toThrow(/is its disk mounted.*Nothing is removed/)
    expect(() => assertFoldersThere('No sandbox is made')).toThrow(/is its disk mounted.*No sandbox is made/)
  })

  it('says which services see the disk only after a restart, and the way out when the sandboxes are really gone', async () => {
    made.set('p9m-a', [{ service: 'sandbox', state: 'exited', error: '' }])
    const said = await noFolders()
    let refusal = ''
    try { assertFoldersThere() } catch (err) { refusal = (err as Error).message }
    for (const text of [said, refusal]) {
      expect(text).toContain('docker compose restart docker-filter p9m p9m-executor')
      expect(text).toContain('docker rm -f $(docker ps -aq --filter label=com.docker.compose.project=p9m-a)')
    }
  })

  it('all in deep sleep, so that only the holders of their system folders are left: the same, and the way out names those', async () => {
    holders.of = ['p9m-a', 'p9m-b']; made.set('p9m-c', [{ service: 'sandbox', state: 'exited', error: '' }])
    const said = await noFolders()
    expect(said).toMatch(/is its disk mounted\?.*p9m-c.*p9m-a.*p9m-b/); expect(foldersGone()).toBe(true)
    expect(said).toContain('docker rm p9m-a-holder p9m-b-holder')
    made.clear()
    const alone = await noFolders()
    expect(alone).toContain('docker rm p9m-a-holder p9m-b-holder'); expect(alone).not.toContain('docker ps -aq')
  })

  it('no sandbox anywhere is not that case, nor one of another prefix, nor a folder that has some', async () => {
    expect(await noFolders()).toBeNull()
    made.set('other-a', [{ service: 'sandbox', state: 'running', error: '' }]); made.set('p9m-tools', [{ service: 'db', state: 'running', error: '' }])
    expect(await noFolders()).toBeNull()
    sandbox('p9m-a')
    docker.down = true // not even asked
    expect(await noFolders()).toBeNull()
    expect(() => assertFoldersThere()).not.toThrow()
  })

  it('a new install beside another one that runs, whose sandboxes they are: not that case', async () => {
    const mounts = [{ Type: 'bind', Source: '/srv/other/opt/sandboxes', Destination: '/opt/sandboxes' }]
    made.set('other', [{ service: 'p9m-executor', state: 'running', error: '', mounts } as never])
    made.set('p9m-a', [{ service: 'sandbox', state: 'running', error: '', mounts: [{ Type: 'volume', Name: 'other_sandboxes', Destination: '/inner' }] } as never])
    expect(await noFolders()).toBeNull()
  })

  it('empty, and Docker does not answer at first: asked again', async () => {
    docker.fails = 2
    expect(await noFolders(0)).toBeNull(); expect(foldersGone()).toBe(false)
  })

  it('empty, and Docker does not say what it has: taken for that case', async () => {
    docker.down = true
    expect(await noFolders(0)).toMatch(/connect ENOENT/)
  })
})
