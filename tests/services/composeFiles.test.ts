import { afterAll, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import yaml from 'js-yaml'
const disk = vi.hoisted(() => ({ at: '' }))
vi.mock('../../services/diskInFolder', () => ({ assertNoDiskIn: (dir: string) => { if (disk.at.startsWith(dir)) throw new Error('a disk') } }))
import { assertFilesThere, fileMount, fileOf, withFilesVolume, withoutFilesVolume } from '../../services/composeFiles'
import { composeCreate, composeStart, composeUp, composeUpService } from '../../services/compose'
import { diskPaths } from '../../services/diskUsage'
import { mountedUsersDir, withBasesDir, withUsersDir } from '../../services/pathMigration'
import { withReadOnlyMounts } from '../../services/mountMigration'
import { newCompose, HOST_SANDBOXES, RUNTIME_NAMES } from '../helpers/sandboxCompose'
import { withBinds } from '../helpers/composeBodies'

const NAME = 'p9m-x', OWN = `admin/${NAME}`
type Doc = { services: Record<string, { volumes?: unknown[] }>; volumes: Record<string, { external?: boolean; name?: string; driver_opts?: { o: string } } | null> }
const load = (text: string) => yaml.load(text) as Doc

describe('a file of a sandbox as compose writes it', () => {
  it('a subpath of the volume of opt/sandboxes, never filled from the image', () => {
    expect(fileMount(OWN, 'inner', '/inner', 'ro')).toEqual({ type: 'volume', source: 'p9m_files', target: '/inner', read_only: true, volume: { subpath: `${OWN}/inner`, nocopy: true } })
    expect(fileMount(OWN, 'ssh-host-keys', '/k', 'rw').read_only).toBe(false)
  })
  it('the volume is named after the stack, and goes with the last mount of it', () => {
    const doc: Record<string, unknown> = { services: { a: { volumes: [fileMount(OWN, 'inner', '/inner', 'ro')] } }, volumes: { data: null } }
    withFilesVolume(doc, 'mine')
    expect(doc.volumes).toEqual({ data: null, p9m_files: { external: true, name: 'mine_sandboxes' } })
    withoutFilesVolume(doc)
    expect(doc.volumes).toHaveProperty('p9m_files')
    ;(doc.services as Doc['services']).a.volumes = []
    withoutFilesVolume(doc)
    expect(doc.volumes).toEqual({ data: null })
    const none: Record<string, unknown> = {}
    withFilesVolume(none, 'p9m'); withoutFilesVolume(none)
    expect(none).toEqual({})
  })
  it('fileOf reads it back, and nothing else', () => {
    expect(fileOf(fileMount(OWN, 'certs/server', '/c', 'ro'))).toEqual({ own: OWN, file: 'certs/server' })
    for (const v of [null, 'docker_data:/x', `${HOST_SANDBOXES}/${OWN}/inner:/inner:ro`, { type: 'bind', source: 'p9m_files', target: '/x' }, { type: 'volume', source: 'system_etc', target: '/etc', volume: { nocopy: true } },
      { type: 'volume', source: 'p9m_files', target: '/x' }, { type: 'volume', source: 'p9m_files', target: '/x', volume: { subpath: OWN } }]) expect(fileOf(v), JSON.stringify(v)).toBeNull()
  })
})

describe.each(RUNTIME_NAMES)('a new sandbox of runtimes/%s.yaml', rt => {
  const text = newCompose(rt, NAME, { gateway: true })
  it('mounts its files from the volume: no bind and no path of the host', () => {
    const doc = load(text)
    expect(doc.volumes.p9m_files).toEqual({ external: true, name: 'p9m_sandboxes' })
    const all = Object.values(doc.services).flatMap(s => s.volumes ?? [])
    for (const v of all) {
      if (typeof v === 'string') expect(v).toMatch(/^[a-z_]+:/)
      else expect(v).toMatchObject({ type: 'volume' })
    }
    expect(all.map(fileOf).filter(Boolean).every(f => f!.own === OWN)).toBe(true)
    // sysbox-vm's system folders are overlays, whose options need the host's path (docs/sysbox-vm-system-folders.md)
    const rest = text.split('\n').filter(l => !/^\s*o: /.test(l)).join('\n')
    expect(rest).not.toContain(HOST_SANDBOXES)
    expect(text.includes(HOST_SANDBOXES)).toBe(rt === 'sysbox-vm')
    expect(text).not.toMatch(/\$\{(files_volume|sandbox_|system_)/)
  })
  it('the readers of a compose file take both forms', () => {
    const old = withBinds(text, `${HOST_SANDBOXES}/${OWN}`)
    expect(old).toContain(`${HOST_SANDBOXES}/${OWN}/authorized_keys:`)
    // The disk page lists the sandbox's data, not its files
    expect(diskPaths(text)).toEqual(diskPaths(old))
    expect(diskPaths(text)).not.toHaveProperty('p9m_files')
    expect(withReadOnlyMounts(text)).toBe(text)
    // The install folder moved: only what names the host's path needs a new file
    expect(mountedUsersDir(old, NAME)).toBe(`${HOST_SANDBOXES}/admin`)
    expect(mountedUsersDir(text, NAME)).toBe(rt === 'sysbox-vm' ? `${HOST_SANDBOXES}/admin` : null)
    if (rt === 'sysbox-vm') {
      const moved = withBasesDir(withUsersDir(text, NAME, `${HOST_SANDBOXES}/admin`, '/new/sb/admin'), `${HOST_SANDBOXES}/admin`, '/new/sb/admin')
      expect(moved).not.toContain(HOST_SANDBOXES)
      expect(load(moved).volumes.system_usr!.driver_opts!.o).toContain('upperdir=/new/sb/admin/p9m-x/system/usr/upper,')
      expect(load(moved).services).toEqual(load(text).services)
    }
  })
})

describe('a file that is not there', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-files-'))
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }))
  const dir = path.join(root, 'admin', NAME), file = path.join(dir, 'docker-compose.yml')
  fs.mkdirSync(dir, { recursive: true })
  const makeAll = (text: string) => {
    fs.writeFileSync(file, text)
    for (const f of Object.values(load(text).services).flatMap(s => s.volumes ?? []).map(fileOf)) if (f) {
      fs.mkdirSync(path.dirname(path.join(dir, f.file)), { recursive: true })
      fs.writeFileSync(path.join(dir, f.file), '')
    }
  }
  const SAYS = /^p9m-x is not started: its frps\.toml is missing from opt\/sandboxes\/admin\/p9m-x/

  it('is named before Docker is asked, whatever makes or starts the containers', async () => {
    makeAll(newCompose('sysbox', NAME))
    expect(() => assertFilesThere(file)).not.toThrow()
    fs.rmSync(path.join(dir, 'frps.toml'))
    expect(() => assertFilesThere(file)).toThrow(SAYS)
    const asked: string[] = []
    const exec = async (cmd: string) => { asked.push(cmd) }
    await expect(composeUp(file, 'missing', { run: exec, out: async c => { asked.push(c); return '{}' } })).rejects.toThrow(SAYS)
    await expect(composeStart(file, exec)).rejects.toThrow(SAYS)
    await expect(composeCreate(file)).rejects.toThrow(SAYS)
    for (const start of [true, false]) await expect(composeUpService(file, 'sandbox', start, exec)).rejects.toThrow(SAYS)
    expect(asked).toEqual([])
  })
  it('a link in its place, or on the way to it, is no file: Docker would look it up elsewhere', () => {
    for (const [at, to] of [['frps.toml', 'other.toml'], ['frps.toml', '/none/frps.toml'], ['certs', 'elsewhere']]) {
      makeAll(newCompose('sysbox', NAME))
      fs.writeFileSync(path.join(dir, 'other.toml'), ''); fs.mkdirSync(path.join(dir, 'elsewhere', 'server'), { recursive: true })
      fs.renameSync(path.join(dir, at), path.join(dir, `${at}.was`))
      fs.symlinkSync(to, path.join(dir, at))
      expect(() => assertFilesThere(file), `${at} -> ${to}`).toThrow(new RegExp(`^p9m-x is not started: its ${at === 'certs' ? 'certs/server' : 'frps\\.toml'} was replaced by a link`))
      fs.rmSync(path.join(dir, at)); fs.renameSync(path.join(dir, `${at}.was`), path.join(dir, at))
    }
    expect(() => assertFilesThere(file)).not.toThrow()
  })
  it("a file that mounts another sandbox's folder than the one it is in: both are named", () => {
    makeAll(newCompose('sysbox', NAME))
    fs.writeFileSync(file, newCompose('sysbox', NAME).split(`${OWN}/`).join('ann/p9m-x/'))
    expect(() => assertFilesThere(file)).toThrow(/^p9m-x is not started: its docker-compose\.yml mounts the files of opt\/sandboxes\/ann\/p9m-x, but it is in opt\/sandboxes\/admin\/p9m-x/)
  })
  it('a disk mounted in its folder, which its containers would not see: refused', () => {
    makeAll(newCompose('sysbox', NAME)); fs.writeFileSync(file, newCompose('sysbox', NAME))
    disk.at = path.join(dir, 'inner')
    try { expect(() => assertFilesThere(file)).toThrow(/a disk/) } finally { disk.at = '' }
  })
  it('an old file with binds, and one that cannot be read, are left to Docker', () => {
    fs.writeFileSync(file, withBinds(newCompose('sysbox', NAME), `${HOST_SANDBOXES}/${OWN}`))
    expect(() => assertFilesThere(file)).not.toThrow()
    fs.writeFileSync(file, '{')
    expect(() => assertFilesThere(file)).not.toThrow()
    expect(() => assertFilesThere(path.join(root, 'none', 'docker-compose.yml'))).not.toThrow()
  })
})
