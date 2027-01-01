import fs from 'fs'
import os from 'os'
import path from 'path'
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-restore-backups-'))
vi.stubEnv('SANDBOXES_DIR', path.join(root, 'sandboxes'))
vi.stubEnv('BACKUPS_DELETED_FILE', path.join(root, 'backups-deleted.json'))
vi.stubEnv('RUNTIMES_DIR', path.resolve('runtimes'))
vi.stubEnv('TEMPLATES_DIR', path.resolve('templates'))
vi.stubEnv('SANDBOX_PREFIX', 'p9m')
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

// What happened, in order
const log = vi.hoisted(() => [] as string[])
vi.mock('../../services/holdWrite', async orig => {
  const real = await orig<typeof import('../../services/holdWrite')>()
  return {
    ...real,
    holdSandbox: vi.fn((...a: Parameters<typeof real.holdSandbox>) => { const hold = real.holdSandbox(...a); log.push(`hold ${a[1]}`); return hold }),
    releaseHold: vi.fn((...a: Parameters<typeof real.releaseHold>) => { const hold = real.releaseHold(...a); if (hold) log.push('release'); return hold }),
  }
})
vi.mock('../../services/backup/stateWrite', async orig => {
  const real = await orig<typeof import('../../services/backup/stateWrite')>()
  const { backupState } = await import('../../services/backup/state')
  return {
    ...real,
    writeBackupState: vi.fn((...a: Parameters<typeof real.writeBackupState>) => { real.writeBackupState(...a); log.push(`backup.json${backupState(a[0]) && holdOf(a[0]) ? ' (held)' : ''}`) }),
  }
})

// Once let go, its compose file follows its rules (No gateway): tests/services/egress/migration.test.ts
const egress = vi.hoisted(() => ({ migrateEgressOf: vi.fn(async (_name: string) => { log.push('egress'); return false }) }))
vi.mock('../../services/egress/migration', () => egress)

import { confirmOldServerGone, listServerBackups, restoreServerBackups, type ServerRestoreDeps } from '../../services/backup/serverRestore'
import { backupState, deletedSandboxes, MANIFEST_FILE, STATE_FILE } from '../../services/backup/state'
import { recordDeleted } from '../../services/backup/stateWrite'
import { expired, tidyDue } from '../../services/backup/upkeep'
import type { Restic, Snapshot } from '../../services/backup/restic'
import { holdOf, NOTHING_HELD } from '../../services/hold'
import { forgetSandboxDir, sandboxDir } from '../../services/sandboxPaths'
import { loadRuntime } from '../../services/runtimeLoader'
import { _resetVersion } from '../../services/version'
// @ts-expect-error a plain .mjs script
import { parse, printable } from '../../scripts/restore-backups.mjs'
import { fakeWeb, scriptLogin } from '../helpers/fakeWeb'

const OWNER = 'a@b.c'
const MIN = 60_000
const DAY = 24 * 60 * MIN
const GB = 1024 ** 3
const IMAGE = (loadRuntime('sysbox', path.resolve('runtimes')).docker_compose.services as Record<string, { image: string }>).sandbox.image
const VOLUMES = ['docker_data', 'sandbox_srv']
const DAILY = { cron: '0 3 * * *', timeZone: 'Europe/Budapest' }
const ID1 = 'aaaa1111-0000-4000-8000-000000000001', ID2 = 'bbbb2222-0000-4000-8000-000000000002'
const snap = (n: number | string) => String(n).padStart(64, '0')
const dirOf = (name: string, owner = OWNER) => path.join(root, 'sandboxes', owner, name)
const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl laptop'

const composeOf = (name: string, owner: string, mounts = '') => `services:
  sandbox:
    image: ${IMAGE}
    labels:
      p9m.owner: ${JSON.stringify(owner)}
${mounts}`
const MOUNTS = `      p9m.mounts: '[{"host":"/srv/shared","target":"/mnt/shared","readonly":true}]'\n    volumes:\n      - {type: bind, source: /srv/shared, target: /mnt/shared, read_only: true, bind: {create_host_path: false}}\n`

/** What the repository holds: its snapshots, and the files of each one's sandbox directory */
let snapshots: Snapshot[]
let files: Record<string, Record<string, string>>
let d: ReturnType<typeof fakes>

function manifestOf(over: Record<string, unknown> = {}) {
  return {
    format: 1, source: 'p9m-shop', owner: OWNER, runtime: 'sysbox', template: 'starter', image: IMAGE,
    limits: { cpus: 2, memory: 4 * GB }, idle_timeout: '1h', deep_sleep_after: '3d', copied_at: '2026-12-08T03:04:00.000Z',
    secrets_excluded: true, volumes: VOLUMES, backupId: ID1, schedule: DAILY, ...over,
  }
}

/** A backup in the repository: its tags as run.ts gives them, and its directory's files */
function backedUp(n: number | string, o: { backupId?: string; name?: string; owner?: string; time?: string; tag?: string; manifest?: Record<string, unknown>; files?: Record<string, string> } = {}) {
  const backupId = o.backupId ?? ID1, name = o.name ?? 'p9m-shop', owner = o.owner ?? OWNER
  snapshots.push({ id: snap(n), time: o.time ?? '2026-12-08T03:04:05.123456789+01:00', host: backupId, tags: [o.tag ?? 'p9m:backup', `name:${name}`, `owner:${owner}`] })
  files[snap(n)] = {
    [MANIFEST_FILE]: JSON.stringify(manifestOf({ source: name, owner, backupId, ...o.manifest })),
    [STATE_FILE]: JSON.stringify({ backupId, enabled: true, enabledAt: '2026-11-01T00:00:00.000Z', schedule: DAILY, backups: [] }),
    'docker-compose.yml': composeOf(name, owner),
    ...o.files,
  }
}

function fakes() {
  const restic = {
    ready: vi.fn<Restic['ready']>(async () => {}),
    backup: vi.fn<Restic['backup']>(),
    snapshots: vi.fn<Restic['snapshots']>(async o => snapshots.filter(s => o?.backupId === undefined || s.host === o.backupId)),
    restoreVolume: vi.fn<Restic['restoreVolume']>(async o => { log.push(`load ${o.volume} from ${o.snapshot.replace(/^0+/, '')}`) }),
    volumesIn: vi.fn<Restic['volumesIn']>(async () => [...VOLUMES]),
    readConfig: vi.fn<Restic['readConfig']>(async (s, file) => files[s]?.[file] ?? null),
    forget: vi.fn<Restic['forget']>(),
    keepLast: vi.fn<Restic['keepLast']>(),
    upkeep: vi.fn<Restic['upkeep']>(),

    size: vi.fn<Restic['size']>(async () => 0),
    cleanUp: vi.fn<Restic['cleanUp']>(async () => {}),
  }
  return {
    config: { repository: 's3:https://minio.example.org/bucket', password: 'the-password', minIntervalMs: DAY, keep: 7, keepDeletedMs: 30 * DAY, maxStopMs: 30 * MIN, env: {} },
    restic,
    /** As POST /sandboxes makes one: new certificates, no inner stack, extras.json empty */
    create: vi.fn<ServerRestoreDeps['create']>(async body => {
      const name = `p9m-${body.name as string}`, owner = body.owner as string
      log.push(`create ${name}`)
      const dir = dirOf(name, owner)
      fs.mkdirSync(path.join(dir, 'inner'), { recursive: true })
      fs.mkdirSync(path.join(dir, 'certs', 'server'), { recursive: true })
      fs.writeFileSync(path.join(dir, 'docker-compose.yml'), composeOf(name, owner))
      fs.writeFileSync(path.join(dir, 'certs', 'server', 'cert.pem'), 'a new certificate')
      fs.writeFileSync(path.join(dir, 'extras.json'), '{}')
      if (Array.isArray(body.ssh_keys)) fs.writeFileSync(path.join(dir, 'ssh-extra-keys'), (body.ssh_keys as string[]).map(k => `${k}\n`).join(''))
      forgetSandboxDir()
      return { status: 201, json: { name } }
    }),
    volumes: vi.fn<ServerRestoreDeps['volumes']>(async name => VOLUMES.map(v => `${name}_${v}`)),
    down: vi.fn<ServerRestoreDeps['down']>(async name => { log.push(`down ${name}`) }),
    host: vi.fn<ServerRestoreDeps['host']>(async () => ({ cpus: 16, memory: 64 * GB })),
  }
}

const restore = (names: string[], opts: { oldServerIsGone?: boolean; signal?: AbortSignal; owner?: string } = {}) =>
  restoreServerBackups({ names }, { oldServerIsGone: false, ...opts }, d)
const restoreAll = (opts: { oldServerIsGone?: boolean } = {}) => restoreServerBackups({ all: true }, { oldServerIsGone: false, ...opts }, d)
const read = (name: string, file: string, owner = OWNER) => fs.readFileSync(path.join(dirOf(name, owner), file), 'utf8')

beforeEach(() => {
  fs.rmSync(path.join(root, 'sandboxes'), { recursive: true, force: true })
  fs.rmSync(path.join(root, 'backups-deleted.json'), { force: true })
  forgetSandboxDir()
  log.length = 0
  snapshots = []
  files = {}
  d = fakes()
})

describe('list', () => {
  it('shows the newest backup of each backup id, with its name, owner and time', async () => {
    backedUp(1, { time: '2026-12-06T03:04:00Z' })
    backedUp(2, { time: '2026-12-07T03:04:00Z' })
    backedUp(3, { time: '2026-12-08T01:00:00Z', tag: 'p9m:ahead' })
    backedUp(4, { time: '2026-12-08T02:00:00Z', tag: 'p9m:safety' })
    backedUp(5, { backupId: ID2, name: 'p9m-blog', owner: 'x@y.z', time: '2026-12-05T03:00:00Z' })
    const list = await listServerBackups(d)
    expect(list).toEqual([
      { backupId: ID2, name: 'p9m-blog', owner: 'x@y.z', at: '2026-12-05T03:00:00.000Z', snapshot: snap(5), here: null },
      { backupId: ID1, name: 'p9m-shop', owner: OWNER, at: '2026-12-07T03:04:00.000Z', snapshot: snap(2), here: null },
    ])
    expect(d.restic.ready).not.toHaveBeenCalled() // it would make a repository where there is none
  })

  it('says whether a sandbox of that name, or with that backup id, is here already', async () => {
    backedUp(1)
    backedUp(2, { backupId: ID2, name: 'p9m-blog' })
    await restore(['p9m-shop'])
    fs.mkdirSync(dirOf('p9m-blog'), { recursive: true })
    fs.writeFileSync(path.join(dirOf('p9m-blog'), 'docker-compose.yml'), composeOf('p9m-blog', OWNER))
    forgetSandboxDir()
    const here = Object.fromEntries((await listServerBackups(d)).map(b => [b.name, b.here]))
    expect(here['p9m-shop']).toMatch(/p9m-shop/)
    expect(here['p9m-blog']).toMatch(/p9m-blog/)
  })

  it('leaves out what is not a backup of Purgatorium', async () => {
    backedUp(1)
    snapshots.push({ id: snap(9), time: '2026-12-09T00:00:00Z', host: 'someone', tags: [] })
    snapshots.push({ id: 'latest', time: '2026-12-09T00:00:00Z', host: ID2, tags: ['p9m:backup', 'name:p9m-x'] })
    expect((await listServerBackups(d)).map(b => b.name)).toEqual(['p9m-shop'])
  })

  it('without the settings it says so', async () => {
    vi.stubEnv('BACKUP_REPOSITORY', '')
    await expect(listServerBackups({ ...d, config: undefined })).rejects.toThrow(/BACKUP_REPOSITORY and BACKUP_PASSWORD/)
  })

  it('never prints where the storage is', async () => {
    d.restic.snapshots.mockRejectedValue(new Error('The backup storage cannot be reached: dial tcp minio.example.org:443: no such host'))
    const err = await listServerBackups(d).then(() => new Error('it did not fail'), (e: Error) => e)
    expect(err.message).toMatch(/cannot be reached/)
    expect(err.message).not.toMatch(/minio/)
  })
})

describe('restore', () => {
  it('brings it back under its name and owner with its backup id and schedule, and leaves backups off', async () => {
    backedUp(1)
    const [r] = await restore(['p9m-shop'])
    expect(r).toMatchObject({ asked: 'p9m-shop', name: 'p9m-shop', ok: true })
    expect(d.create).toHaveBeenCalledWith(expect.objectContaining({ name: 'shop', owner: OWNER, runtime: 'sysbox', template: 'starter', create_inner_stack: false, cpus: 2, memory: '4096m', idle_timeout: '1h', deep_sleep_after: '3d' }), expect.anything())
    const state = backupState('p9m-shop')!
    expect(state).toMatchObject({ backupId: ID1, enabled: false, schedule: DAILY })
    expect(Date.now() - Date.parse(state.enabledAt)).toBeLessThan(MIN)
    expect(r.notes.join('\n')).toMatch(/off/)
  })

  describe('a backup made by another version is restored, whatever its age, and the admin is told', () => {
    const file = path.join(root, 'package.json')
    const runs = (version: string) => { fs.writeFileSync(file, JSON.stringify({ version })); vi.stubEnv('P9M_PACKAGE_JSON', file); _resetVersion() }
    afterEach(() => { vi.stubEnv('P9M_PACKAGE_JSON', undefined); _resetVersion() })
    it.each([
      ['0.29.0', '0.26.3', /from Purgatorium 0\.26\.3, more than one minor version older.*0\.29\.0.*newest 0\.27/],
      ['0.26.0', undefined, /does not say which version.*0\.25 or older/], ['0.29.0', 'dev', /does not say which version.*0\.25 or older/], ['0.29.0', 5, /does not say which version/],
      ['0.27.0', '0.30.0', /from a newer Purgatorium, 0\.30\.0/],
      ['0.27.0', '0.26.9', null], ['0.27.1', '0.27.4', null],
    ] as const)('%s restores one of %j', async (now, p9m_version, note) => {
      runs(now)
      backedUp(1, { manifest: { p9m_version } })
      const [r] = await restore(['p9m-shop'])
      expect(r.ok).toBe(true)
      if (note) expect(r.notes.join('\n')).toMatch(note)
      else expect(r.notes.join('\n')).not.toMatch(/version|Purgatorium/)
    })
  })

  it('without --old-server-is-gone it is marked: this server makes and forgets none of its backups', async () => {
    backedUp(1)
    backedUp(2, { time: '2026-12-01T03:00:00Z' })
    await restore(['p9m-shop'])
    const state = backupState('p9m-shop')!
    expect(state.foreign).toEqual({ enabled: true })
    expect(tidyDue('p9m-shop', state, new Date())).toBe(false)
    snapshots = []
    backedUp(3, { backupId: ID2, name: 'p9m-blog' })
    await restore(['p9m-blog'], { oldServerIsGone: true })
    expect(backupState('p9m-blog')!.foreign).toBeUndefined()
  })

  it('with --old-server-is-gone backups are on, if they were on the old server', async () => {
    backedUp(1)
    backedUp(2, { backupId: ID2, name: 'p9m-blog', files: { [STATE_FILE]: JSON.stringify({ backupId: ID2, enabled: false, enabledAt: '2026-11-01T00:00:00.000Z', schedule: DAILY, backups: [] }) } })
    await restoreAll({ oldServerIsGone: true })
    expect(backupState('p9m-shop')!.enabled).toBe(true)
    expect(backupState('p9m-blog')!.enabled).toBe(false)
  })

  it('lists every backup of it that the repository has, the newest first, with their times', async () => {
    backedUp(1, { time: '2026-12-06T03:04:00Z' })
    backedUp(2, { time: '2026-12-08T03:04:00Z' })
    backedUp(3, { time: '2026-12-07T10:00:00Z', tag: 'p9m:safety' })
    backedUp(4, { time: '2026-12-08T05:00:00Z', tag: 'p9m:ahead' })
    backedUp(5, { backupId: ID2, name: 'p9m-blog' })
    await restore(['p9m-shop'])
    expect(backupState('p9m-shop')!.backups).toEqual([
      { id: snap(2), at: '2026-12-08T03:04:00.000Z', stoppedMs: null },
      { id: snap(3), at: '2026-12-07T10:00:00.000Z', stoppedMs: null, safetyUntil: '2026-12-14T10:00:00.000Z' },
      { id: snap(1), at: '2026-12-06T03:04:00.000Z', stoppedMs: null },
    ])
    expect(log).toContain('load p9m-shop_docker_data from 2') // the newest
  })

  it('with their sizes, where restic gives them', async () => {
    backedUp(1, { time: '2026-12-06T03:04:00Z' })
    Object.assign(snapshots.at(-1)!, { size: 4000, added: 300 })
    backedUp(2, { time: '2026-12-08T03:04:00Z' })
    await restore(['p9m-shop'])
    expect(backupState('p9m-shop')!.backups.map(b => [b.size, b.added])).toEqual([[undefined, undefined], [4000, 300]])
  })

  it('holds it, and writes its backup.json, before anything is loaded; leaves it stopped', async () => {
    backedUp(1)
    await restore(['p9m-shop'])
    expect(log).toEqual(['create p9m-shop', 'hold restore', 'backup.json (held)', 'down p9m-shop', 'load p9m-shop_docker_data from 1', 'load p9m-shop_sandbox_srv from 1', 'release', 'egress'])
    expect(holdOf('p9m-shop')).toBeNull()
    expect(fs.existsSync(path.join(dirOf('p9m-shop'), 'hold.json'))).toBe(false) // nothing left to start it
    expect(d.restic.cleanUp).not.toHaveBeenCalled() // the server's own restic containers are not this script's
  })

  it('keeps its app names, SSH public keys, the template extras and the inner compose file; certificates are new', async () => {
    backedUp(1, { files: {
      'app-names.json': JSON.stringify({ names: ['shop', 'Not a name!'] }),
      'ssh-extra-keys': `${KEY}\nnot a key\n`,
      'extras.json': JSON.stringify({ db_password: 's3cret' }),
      'inner/docker-compose.yml': 'services:\n  db:\n    environment:\n      PASSWORD: s3cret\n',
      'certs/server/cert.pem': 'the old certificate',
    } })
    const [r] = await restore(['p9m-shop'])
    expect(r.ok).toBe(true)
    expect(JSON.parse(read('p9m-shop', 'app-names.json'))).toEqual({ names: ['shop'] })
    expect(read('p9m-shop', 'ssh-extra-keys')).toBe(`${KEY}\n`)
    expect(JSON.parse(read('p9m-shop', 'extras.json'))).toEqual({ db_password: 's3cret' })
    expect(read('p9m-shop', 'inner/docker-compose.yml')).toMatch(/PASSWORD: s3cret/)
    expect(read('p9m-shop', 'certs/server/cert.pem')).toBe('a new certificate')
  })

  // A VM sandbox's apps are its declared ports, kept in its folder, not in its volumes: they come back with it
  it('keeps its declared ports, with frpc\'s file for this server, and says which entries it left out', async () => {
    backedUp(1, { files: { 'ports.json': JSON.stringify([{ port: 8080, name: 'web', type: 'http', access: 'public' }, { port: 7400, name: 'admin', type: 'http' }]) } })
    const [r] = await restore(['p9m-shop'])
    expect(r.ok).toBe(true)
    expect(JSON.parse(read('p9m-shop', 'ports.json'))).toEqual([{ port: 8080, name: 'web', type: 'http', access: 'public' }])
    expect(read('p9m-shop', 'ports/p9m.toml')).toMatch(/name = "shop-web"/)
    expect(r.notes.join('\n')).toMatch(/1 of its declared ports.*left out/)
  })

  it('keeps its outgoing rules as they were, what the admin gave too, and lets its compose file follow them once let go', async () => {
    const rules = {
      mode: 'monitor', privateOpen: true, baseList: false, gateway: false,
      entries: [{ host: '10.0.0.5', port: 5432, by: 'boss@x', role: 'admin', at: '2026-12-01T00:00:00.000Z' }],
    }
    backedUp(1, { files: { 'egress.json': JSON.stringify(rules) } })
    const [r] = await restore(['p9m-shop'])
    expect(r.ok).toBe(true)
    expect(JSON.parse(read('p9m-shop', 'egress.json'))).toEqual(rules)
    if (process.platform !== 'win32') expect(fs.statSync(path.join(dirOf('p9m-shop'), 'egress.json')).mode & 0o777).toBe(0o640)
    expect(log.slice(log.indexOf('release'))).toEqual(['release', 'egress'])
    expect(egress.migrateEgressOf).toHaveBeenCalledWith('p9m-shop')
  })
  it('damaged outgoing rules are left out, with a note: it has those of a new sandbox', async () => {
    backedUp(1, { files: { 'egress.json': '{"mode":' } })
    const [r] = await restore(['p9m-shop'])
    expect(r.ok).toBe(true)
    expect(fs.existsSync(path.join(dirOf('p9m-shop'), 'egress.json'))).toBe(false)
    expect(r.notes.join('\n')).toMatch(/outgoing rules.*could not be read.*a new sandbox/)
  })

  it('writes its files before its volumes are loaded', async () => {
    backedUp(1, { files: { 'extras.json': JSON.stringify({ p: 'x' }) } })
    d.restic.restoreVolume.mockImplementation(async () => { log.push(`extras ${read('p9m-shop', 'extras.json')}`) })
    await restore(['p9m-shop'])
    expect(log).toContain('extras {"p":"x"}')
  })

  it('prints its host mounts and does not make them', async () => {
    backedUp(1, { files: { 'docker-compose.yml': composeOf('p9m-shop', OWNER, MOUNTS) } })
    const [r] = await restore(['p9m-shop'])
    expect(r.notes.join('\n')).toMatch(/\/srv\/shared.*\/mnt\/shared.*read-only/)
    expect(read('p9m-shop', 'docker-compose.yml')).not.toMatch(/srv\/shared/)
    expect(d.create.mock.calls[0][0]).not.toHaveProperty('mounts')
  })

  it('refuses a name that exists, and goes on with the others', async () => {
    backedUp(1)
    backedUp(2, { backupId: ID2, name: 'p9m-blog' })
    fs.mkdirSync(dirOf('p9m-shop', 'other@x'), { recursive: true })
    fs.writeFileSync(path.join(dirOf('p9m-shop', 'other@x'), 'docker-compose.yml'), composeOf('p9m-shop', 'other@x'))
    forgetSandboxDir()
    const results = await restore(['p9m-shop', 'p9m-blog'])
    expect(results.map(r => [r.asked, r.ok])).toEqual([['p9m-shop', false], ['p9m-blog', true]])
    expect(results[0].message).toMatch(/exists/)
    expect(d.create).toHaveBeenCalledTimes(1)
    expect(fs.readdirSync(dirOf('p9m-shop', 'other@x'))).toEqual(['docker-compose.yml'])
  })

  it('brings its title back', async () => {
    backedUp(1, { manifest: { title: 'Shop, test' } })
    expect((await restore(['p9m-shop']))[0].ok).toBe(true)
    expect(JSON.parse(read('p9m-shop', 'title.json'))).toEqual({ title: 'Shop, test' })
  })

  it('brings back one whose template was removed since, with the passwords and the stack it had, and says so', async () => {
    backedUp(1, { manifest: { template: 'dind-standard' }, files: { 'extras.json': '{"portainer_password":"x"}', 'inner/docker-compose.yml': 'services: {}\n' } })
    const [r] = await restore(['p9m-shop'])
    expect(r.ok).toBe(true)
    expect(JSON.parse(read('p9m-shop', 'extras.json'))).toEqual({ portainer_password: 'x' })
    expect(read('p9m-shop', 'inner/docker-compose.yml')).toBe('services: {}\n')
    expect(log.filter(l => l.startsWith('load '))).toHaveLength(VOLUMES.length)
    expect(r.notes.join('\n')).toMatch(/dind-standard.*removed since/)
  })

  it('refuses a sandbox whose template this server does not have, clearly, and goes on', async () => {
    backedUp(1, { manifest: { template: 'gone-template' } })
    backedUp(2, { backupId: ID2, name: 'p9m-blog' })
    const results = await restoreAll()
    const shop = results.find(r => r.asked === 'p9m-shop')!
    expect(shop.ok).toBe(false)
    expect(shop.message).toMatch(/template "gone-template"/)
    expect(results.find(r => r.asked === 'p9m-blog')!.ok).toBe(true)
    expect(sandboxDir('p9m-shop')).toBeNull()
  })

  it('refuses a backup whose manifest is of another backup id, another prefix, or a bad owner', async () => {
    backedUp(1, { manifest: { backupId: ID2 } })
    backedUp(2, { backupId: ID2, name: 'xyz-blog' })
    backedUp(3, { backupId: 'cccc', name: 'p9m-odd', manifest: { owner: 'evil\u001b[2J@x' } })
    const results = await restoreAll()
    expect(results.every(r => !r.ok)).toBe(true)
    expect(d.create).not.toHaveBeenCalled()
  })

  it('refuses a backup with a newer sandbox image', async () => {
    backedUp(1, { manifest: { image: IMAGE.replace(/:\d+/, ':99') } })
    const [r] = await restore(['p9m-shop'])
    expect(r).toMatchObject({ ok: false })
    expect(r.message).toMatch(/updated first/)
  })

  it('says when there is no backup of that name', async () => {
    backedUp(1)
    const [r] = await restore(['p9m-none'])
    expect(r).toMatchObject({ asked: 'p9m-none', ok: false })
    expect(r.message).toMatch(/no backup/i)
  })

  it('takes a raw name or a backup id too', async () => {
    backedUp(1)
    backedUp(2, { backupId: ID2, name: 'p9m-blog' })
    const results = await restore(['shop', ID2])
    expect(results.map(r => r.name)).toEqual(['p9m-shop', 'p9m-blog'])
  })

  it('refuses a name two backup ids have, naming them; --all takes the newer first', async () => {
    backedUp(1, { time: '2026-12-01T00:00:00Z' })
    backedUp(2, { backupId: ID2, time: '2026-12-08T00:00:00Z' })
    const [r] = await restore(['p9m-shop'])
    expect(r.ok).toBe(false)
    expect(r.message).toContain(ID1)
    expect(r.message).toContain(ID2)
    const all = await restoreAll()
    expect(all.map(x => x.ok)).toEqual([true, false])
    expect(backupState('p9m-shop')!.backupId).toBe(ID2)
  })

  it('a backup whose sandbox is here with that backup id under another name is refused', async () => {
    backedUp(1)
    await restore(['p9m-shop'])
    snapshots = []
    backedUp(2, { name: 'p9m-renamed' })
    const [r] = await restore(['p9m-renamed'])
    expect(r.ok).toBe(false)
    expect(r.message).toMatch(/p9m-shop/)
  })

  it('its record among the deleted sandboxes goes by itself', async () => {
    backedUp(1)
    recordDeleted({ backupId: ID1, name: 'p9m-shop', owner: OWNER, runtime: 'sysbox', deletedAt: new Date(Date.now() - 40 * DAY).toISOString(), backups: [{ id: snap(1), at: '2026-12-08T02:04:05.123Z', stoppedMs: 1 }] })
    await restore(['p9m-shop'])
    expect(expired(new Date(), d.config)).toEqual([]) // its backups are not forgotten
    expect(deletedSandboxes()).toEqual([])
  })

  it('a load that fails leaves it held, as failed, with its backup.json; it can be restored again in place', async () => {
    backedUp(1)
    backedUp(2, { backupId: ID2, name: 'p9m-blog' })
    d.restic.restoreVolume.mockImplementation(async o => { if (o.volume === 'p9m-shop_sandbox_srv') throw new Error('restic: disk full') })
    const results = await restoreAll()
    const shop = results.find(r => r.asked === 'p9m-shop')!
    expect(shop.ok).toBe(false)
    expect(shop.message).toMatch(/disk full/)
    expect(shop.message).toMatch(/p9m-shop is there|delete it|again/)
    expect(holdOf('p9m-shop')).toMatchObject({ reason: 'restore', failed: expect.stringMatching(/disk full/), safety: NOTHING_HELD })
    expect(backupState('p9m-shop')!.backupId).toBe(ID1)
    expect(results.find(r => r.asked === 'p9m-blog')!.ok).toBe(true)
  })

  it('stopped half way (Ctrl-C): held, as failed', async () => {
    backedUp(1)
    const stop = new AbortController()
    d.restic.restoreVolume.mockImplementation(o => new Promise((_, reject) => {
      o.signal!.addEventListener('abort', () => reject(o.signal!.reason))
      stop.abort(new Error('Stopped by the administrator'))
    }))
    const [r] = await restore(['p9m-shop'], { signal: stop.signal })
    expect(r.ok).toBe(false)
    expect(holdOf('p9m-shop')).toMatchObject({ failed: expect.stringMatching(/Stopped/), safety: NOTHING_HELD })
  })

  it('once stopped, the others are not begun', async () => {
    backedUp(1, { time: '2026-12-08T00:00:00Z' })
    backedUp(2, { backupId: ID2, name: 'p9m-blog', time: '2026-12-07T00:00:00Z' })
    const stop = new AbortController()
    d.restic.restoreVolume.mockImplementation(async () => { stop.abort(new Error('Stopped by the administrator')) })
    const results = await restoreServerBackups({ all: true }, { oldServerIsGone: false, signal: stop.signal }, d)
    expect(results.map(r => [r.asked, r.ok])).toEqual([['p9m-shop', false], ['p9m-blog', false]])
    expect(results[1].message).toMatch(/stopped/)
    expect(d.create).toHaveBeenCalledTimes(1)
  })

  it('a manifest that names another sandbox than its backup does is refused', async () => {
    backedUp(1, { manifest: { source: 'p9m-other' } })
    const [r] = await restore(['p9m-shop'])
    expect(r.ok).toBe(false)
    expect(r.message).toMatch(/p9m-other/)
    expect(d.create).not.toHaveBeenCalled()
  })

  it('one whose manifest names another owner than its backup does is refused', async () => {
    backedUp(1, { manifest: { owner: 'x@y.z' } })
    const [r] = await restore(['p9m-shop'])
    expect(r.ok).toBe(false)
    expect(r.message).toMatch(/x@y\.z/)
    expect(d.create).not.toHaveBeenCalled()
  })

  it("an owner with $$ in it may be another's: only with the owner the admin names, one of the two it can be", async () => {
    backedUp(1, { owner: 'a$$b@x' })
    const [r] = await restore(['p9m-shop'])
    expect(r.ok).toBe(false)
    expect(r.message).toMatch(/--owner/)
    expect(r.message).toContain('a$$b@x')
    expect((await restore(['p9m-shop'], { owner: 'mallet@x' }))[0]).toMatchObject({ ok: false, message: expect.stringMatching(/not one of/) })
    expect(d.create).not.toHaveBeenCalled()
    expect((await restore(['p9m-shop'], { owner: 'a$b@x' }))[0].ok).toBe(true)
    expect(d.create).toHaveBeenCalledWith(expect.objectContaining({ owner: 'a$b@x' }), expect.anything())
  })

  it('or it is the $$ one', async () => {
    backedUp(1, { owner: 'a$$b@x' })
    expect((await restore(['p9m-shop'], { owner: 'a$$b@x' }))[0].ok).toBe(true)
    expect(d.create).toHaveBeenCalledWith(expect.objectContaining({ owner: 'a$$b@x' }), expect.anything())
  })

  it('no other sandbox is given to another owner', async () => {
    backedUp(1)
    expect((await restore(['p9m-shop'], { owner: 'mallet@x' }))[0]).toMatchObject({ ok: false, message: expect.stringMatching(/--owner/) })
    expect(d.create).not.toHaveBeenCalled()
  })

  it('held as made by restore-backups, from the start', async () => {
    backedUp(1)
    d.restic.restoreVolume.mockImplementation(async () => { log.push(`remade ${holdOf('p9m-shop')?.remade}`) })
    await restore(['p9m-shop'])
    expect(log).toContain('remade true')
  })

  it('volumes only the backup has: held as failed, nothing loaded', async () => {
    backedUp(1)
    d.restic.volumesIn.mockResolvedValue([...VOLUMES, 'sandbox_extra'])
    const [r] = await restore(['p9m-shop'])
    expect(r.ok).toBe(false)
    expect(r.message).toMatch(/sandbox_extra/)
    expect(d.restic.restoreVolume).not.toHaveBeenCalled()
    expect(holdOf('p9m-shop')?.failed).toBeTruthy()
  })

  it("without a create of the test's own: POST /sandboxes on the web's socket, with a proof of the admin's", async () => {
    backedUp(1)
    const { create: _, ...rest } = d
    const seen: unknown[] = []
    const w = await fakeWeb((req, body) => { seen.push([req.method, req.url, req.headers['x-p9m-proof'], JSON.parse(body).name]); return [400, { error: 'no such owner' }] })
    const lg = await scriptLogin()
    vi.stubEnv('P9M_WEB_SOCKET', w.socket); vi.stubEnv('P9M_LOGIN_SCRIPTS_SOCKET', lg.socket)
    try {
      const [r] = await restoreServerBackups({ names: ['p9m-shop'] }, { oldServerIsGone: false }, rest)
      expect(r.message).toMatch(/no such owner/)
      expect(seen).toEqual([['POST', '/sandboxes', lg.given[0], 'shop']])
      expect(lg.given).toHaveLength(1)
      // Nothing was asked of the web: nothing may be half made
      vi.stubEnv('P9M_LOGIN_SCRIPTS_SOCKET', path.join(root, 'none.sock'))
      const [none] = await restoreServerBackups({ names: ['p9m-shop'] }, { oldServerIsGone: false }, rest)
      expect(none.message).toMatch(/p9m-login is not listening/)
      expect(none.message).not.toMatch(/may have been made/)
      expect(seen).toHaveLength(1)
    } finally {
      vi.stubEnv('P9M_WEB_SOCKET', undefined); vi.stubEnv('P9M_LOGIN_SCRIPTS_SOCKET', undefined)
      await w.close(); await lg.close()
    }
  })

  it('a create that is refused leaves nothing, and says why', async () => {
    backedUp(1)
    d.create.mockResolvedValue({ status: 400, json: { error: 'a@b.c cannot sign in to this server' } })
    const [r] = await restore(['p9m-shop'])
    expect(r).toMatchObject({ ok: false, message: expect.stringMatching(/cannot sign in/) })
    expect(log.filter(l => l.startsWith('hold'))).toEqual([])
  })

  it('a create refused for want of ports or subnets (503) made nothing', async () => {
    backedUp(1)
    d.create.mockResolvedValue({ status: 503, json: { error: 'No free subnet' } })
    const [r] = await restore(['p9m-shop'])
    expect(r.message).toBe('Not restored: No free subnet')
    d.create.mockResolvedValue({ status: 500, json: { error: 'compose up failed' } })
    const [again] = await restore(['p9m-shop'])
    expect(again.message).toMatch(/compose up failed.*may have been made/)
  })

  it('limits above the host are cut to it', async () => {
    backedUp(1, { manifest: { limits: { cpus: 64, memory: 512 * GB } } })
    await restore(['p9m-shop'])
    expect(d.create).toHaveBeenCalledWith(expect.objectContaining({ cpus: 16, memory: '65536m' }), expect.anything())
  })

  it('the disk limit the admin gave comes back; one that is too small for the data gets more, and it is said', async () => {
    backedUp(1, { manifest: { disk: 50 * GB } })
    const [r] = await restore(['p9m-shop'])
    expect(d.create).toHaveBeenLastCalledWith(expect.objectContaining({ disk: '51200m' }), expect.anything())
    expect(JSON.stringify(r)).not.toContain('disk limit')
    backedUp(2, { backupId: ID2, name: 'p9m-blog' })
    snapshots.at(-1)!.size = 40 * GB
    const [big] = await restore(['p9m-blog'])
    expect(d.create).toHaveBeenLastCalledWith(expect.objectContaining({ disk: `${51 * 1024}m` }), expect.anything())
    expect(JSON.stringify(big)).toContain('Its disk limit is 51 GB here, since it holds about 40 GB')
  })
  it('no disk limit of its own: none is asked for', async () => {
    backedUp(1)
    await restore(['p9m-shop'])
    expect(d.create.mock.lastCall![0]).not.toHaveProperty('disk')
  })
})

describe('the old server is gone', () => {
  beforeEach(async () => {
    backedUp(1)
    backedUp(2, { backupId: ID2, name: 'p9m-blog', files: { [STATE_FILE]: JSON.stringify({ backupId: ID2, enabled: false, enabledAt: '2026-11-01T00:00:00.000Z', schedule: DAILY, backups: [] }) } })
    backedUp(3, { backupId: 'cccc-3', name: 'p9m-wiki' })
    await restore(['p9m-shop', 'p9m-blog'])
    await restore(['p9m-wiki'], { oldServerIsGone: true })
  })

  it('drops the mark, and turns backups on as they were on the old server', () => {
    const results = confirmOldServerGone({ names: ['shop', 'p9m-blog'] })
    expect(results.map(r => [r.name, r.ok])).toEqual([['p9m-shop', true], ['p9m-blog', true]])
    expect(backupState('p9m-shop')).toMatchObject({ enabled: true, backupId: ID1, schedule: DAILY })
    expect(backupState('p9m-shop')!.foreign).toBeUndefined()
    expect(Date.now() - Date.parse(backupState('p9m-shop')!.enabledAt)).toBeLessThan(MIN)
    expect(backupState('p9m-blog')).toMatchObject({ enabled: false })
    expect(backupState('p9m-blog')!.foreign).toBeUndefined()
    expect(results[1].message).toMatch(/off/)
  })

  it('--all: every sandbox that is marked', () => {
    expect(confirmOldServerGone({ all: true }).map(r => r.name).sort()).toEqual(['p9m-blog', 'p9m-shop'])
    expect(confirmOldServerGone({ all: true })).toEqual([])
  })

  it('one that is not marked, or not here, is said so', () => {
    const [wiki, none] = confirmOldServerGone({ names: ['p9m-wiki', 'p9m-none'] })
    expect(wiki).toMatchObject({ ok: true, message: expect.stringMatching(/nothing to do/i) })
    expect(none).toMatchObject({ ok: false, message: expect.stringMatching(/no sandbox/i) })
  })
})

describe('the script', () => {
  it('reads its arguments', () => {
    expect(parse(['list'])).toEqual({ command: 'list', names: [], all: false, oldServerIsGone: false })
    expect(parse(['restore', 'p9m-a', 'p9m-b'])).toEqual({ command: 'restore', names: ['p9m-a', 'p9m-b'], all: false, oldServerIsGone: false })
    expect(parse(['restore', '--all', '--old-server-is-gone'])).toEqual({ command: 'restore', names: [], all: true, oldServerIsGone: true })
    expect(parse(['restore', '--all'])).toEqual({ command: 'restore', names: [], all: true, oldServerIsGone: false })
    expect(parse(['old-server-is-gone', 'p9m-a'])).toEqual({ command: 'old-server-is-gone', names: ['p9m-a'], all: false, oldServerIsGone: false })
    expect(parse(['old-server-is-gone', '--all'])).toEqual({ command: 'old-server-is-gone', names: [], all: true, oldServerIsGone: false })
  })

  it('--owner: for one sandbox', () => {
    expect(parse(['restore', 'p9m-a', '--owner=a$b@x'])).toEqual({ command: 'restore', names: ['p9m-a'], all: false, oldServerIsGone: false, owner: 'a$b@x' })
    for (const args of [['restore', 'p9m-a', '--owner='], ['restore', 'p9m-a', '--owner'], ['restore', 'p9m-a', 'p9m-b', '--owner=x'], ['restore', '--all', '--owner=x'], ['restore', 'p9m-a', '--owner=x', '--owner=y'], ['old-server-is-gone', 'p9m-a', '--owner=x'], ['list', '--owner=x']]) expect(parse(args)).toBeNull()
  })

  it('refuses what it cannot do', () => {
    for (const args of [[], ['restore'], ['restore', '--all', 'p9m-a'], ['list', 'x'], ['restore', '--nope', 'a'], ['other'], ['old-server-is-gone'], ['old-server-is-gone', 'a', '--old-server-is-gone']]) expect(parse(args)).toBeNull()
  })

  it('prints no control character, nor a line of its own, from what it was given', () => {
    expect(printable('p9m-x\nforged line\u001b[2J\u009b')).toBe('p9m-x?forged line?[2J?')
  })
})
