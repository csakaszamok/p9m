import fs from 'fs'
import path from 'path'
import yaml from 'js-yaml'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  baseKey, basesDir, basesInUse, cleanUnusedBases, ensureBase, ensurePinnedBase, forgetShift, imageDigest, overlayVolumes, pinOf, prepareUppers, repinBase,
  repositoryOf, shiftOfKey, subidStart, systemDirsOf, toNamedSystemVolumes, upperOf, BASE_FILE, EXTRACT_SCRIPT, type Docker,
} from '../../../services/executor/systemBase'
import { forgetSandboxDir, sandboxesDir } from '../../../services/sandboxPaths'
import { BASE_KEY } from '../../../services/dockerFilter/p9mRules'

const HEX = 'd'.repeat(64)
const HEX2 = 'e'.repeat(64)
const REPO = 'ghcr.io/csakaszamok/foxglove'
const IMAGE = `${REPO}:0.15.0-sysbox-vm`
const SHIFT = { uid: 165536, gid: 165536 }
const KEY = baseKey(HEX, SHIFT)
const KEY2 = baseKey(HEX2, SHIFT)
const SUBIDS = 'root:100000:65536\nsysbox:165536:65536\n---\nsysbox:165536:65536\n'

type Call = string[]
/** A docker that records its calls; the extraction helper makes the folders it was asked for. */
function fakeDocker(over: (args: string[]) => string | undefined = () => undefined) {
  const calls: Call[] = []
  const run: Docker = async args => {
    calls.push(args)
    const said = over(args)
    if (said !== undefined) return { stdout: said }
    if (args[0] === 'image') return { stdout: `["${REPO}@sha256:${HEX}"] sha256:${'f'.repeat(64)}` }
    if (args[0] === 'run' && args.includes('p9m.helper=subid')) return { stdout: SUBIDS }
    if (args[0] === 'run' && args.includes('p9m.helper=system-base')) {
      const at = args.indexOf('sh', args.indexOf(EXTRACT_SCRIPT))
      const dirs = args.slice(at + 3)
      const tmp = /\/(\.tmp-[0-9a-f]{12}),dst=\/out$/.exec(args.find(a => a.endsWith(',dst=/out'))!)![1]
      for (const d of dirs) fs.mkdirSync(path.join(basesDir(), tmp, d), { recursive: true })
      return { stdout: '' }
    }
    return { stdout: '' }
  }
  return { run, calls }
}

beforeEach(() => { forgetShift(); fs.mkdirSync(sandboxesDir(), { recursive: true }) })
afterEach(() => {
  if (fs.existsSync(basesDir())) for (const n of fs.readdirSync(basesDir())) { try { fs.chmodSync(path.join(basesDir(), n), 0o755) } catch { /* gone */ } }
  fs.rmSync(sandboxesDir(), { recursive: true, force: true })
  forgetSandboxDir()
})

describe('reading', () => {
  it('the system folders a runtime lays over a base', () => {
    const text = fs.readFileSync('runtimes/sysbox-vm.yaml', 'utf8')
    expect(systemDirsOf(text)).toEqual(['etc', 'usr', 'var', 'opt'])
    expect(systemDirsOf(JSON.stringify(yaml.load(text)))).toEqual(['etc', 'usr', 'var', 'opt'])
    expect(systemDirsOf(fs.readFileSync('runtimes/sysbox.yaml', 'utf8'))).toEqual([])
  })

  it("Sysbox's range in /etc/subuid: its own line, of at least 65536 ids", () => {
    expect(subidStart('root:100000:65536\nsysbox:165536:65536\n')).toBe(165536)
    expect(subidStart('sysbox:231072:65536')).toBe(231072)
    expect(subidStart('sysbox:165536:100')).toBeNull()
    expect(subidStart('root:100000:65536')).toBeNull()
    expect(subidStart('# sysbox:1:65536')).toBeNull()
  })

  it("a base's key, its shift, a pin", () => {
    expect(KEY).toMatch(BASE_KEY)
    expect(shiftOfKey(KEY)).toEqual(SHIFT)
    expect(shiftOfKey('sha256.x')).toBeNull()
    expect(pinOf(`${REPO}@sha256:${HEX}\n${KEY}\n`)).toEqual({ ref: `${REPO}@sha256:${HEX}`, key: KEY })
    expect(pinOf(`${REPO}@sha256:${HEX}\n../x\n`)).toBeNull()
    expect(pinOf(`--privileged\n${KEY}\n`)).toBeNull()
    expect(pinOf(null)).toBeNull()
  })

  it("an image's repository", () => {
    expect(repositoryOf(IMAGE)).toBe(REPO)
    expect(repositoryOf(`${REPO}@sha256:${HEX}`)).toBe(REPO)
    expect(repositoryOf('localhost:5000/x:1')).toBe('localhost:5000/x')
    expect(repositoryOf('localhost:5000/x')).toBe('localhost:5000/x')
  })
})

describe("an image's digest", () => {
  it("the registry's, of its own repository", async () => {
    const { run } = fakeDocker(a => a[0] === 'image' ? `["other/x@sha256:${HEX2}","${REPO}@sha256:${HEX}"] sha256:${'f'.repeat(64)}` : undefined)
    expect(await imageDigest(IMAGE, run)).toEqual({ ref: `${REPO}@sha256:${HEX}`, hex: HEX })
  })

  it('pulled first when it is not here', async () => {
    let pulled = false
    const { run, calls } = fakeDocker(a => {
      if (a[0] === 'pull') { pulled = true; return '' }
      if (a[0] === 'image' && !pulled) throw new Error('No such image')
      return undefined
    })
    expect((await imageDigest(IMAGE, run)).hex).toBe(HEX)
    expect(calls.map(c => c[0])).toEqual(['image', 'pull', 'image'])
  })

  it('an image built here: its id', async () => {
    const { run } = fakeDocker(a => a[0] === 'image' ? `[] sha256:${HEX2}` : undefined)
    expect(await imageDigest('mine:1', run)).toEqual({ ref: `sha256:${HEX2}`, hex: HEX2 })
  })
})

describe('the base', () => {
  const HOST = '/srv/p9m/opt/sandboxes/.Bases'

  it("is made once per digest by a helper of the image itself, shifted by Sysbox's range, read-only", async () => {
    const { run, calls } = fakeDocker()
    const base = await ensureBase(IMAGE, ['etc', 'usr'], HOST, run)
    expect(base).toEqual({ ref: `${REPO}@sha256:${HEX}`, key: KEY, shift: SHIFT })
    const helper = calls.find(c => c.includes('p9m.helper=system-base'))!
    expect(helper.slice(0, 13)).toEqual(['run', '--rm', '--label', 'p9m.helper=system-base', '--network', 'none', '--user', '0:0', '--entrypoint', '/bin/sh', '--mount', expect.stringMatching(new RegExp(`^type=bind,src=${HOST.replace(/[.]/g, '\\.')}/\\.tmp-[0-9a-f]{12},dst=/out$`)), `${REPO}@sha256:${HEX}`])
    expect(helper.slice(-4)).toEqual(['165536', '165536', 'etc', 'usr'])
    const subid = calls.find(c => c.includes('p9m.helper=subid'))!
    expect(subid).toContain('type=bind,src=/etc/subuid,dst=/subuid,readonly')
    const dir = path.join(basesDir(), KEY)
    expect(fs.readFileSync(path.join(dir, 'image'), 'utf8')).toBe(`${REPO}@sha256:${HEX}\n`)
    if (process.platform !== 'win32') expect(fs.statSync(dir).mode & 0o777).toBe(0o555)
    expect(fs.readdirSync(basesDir())).toEqual([KEY])

    // Again, and twice at once: no second copy, Sysbox's range read once
    const again = fakeDocker()
    await Promise.all([ensureBase(IMAGE, ['etc', 'usr'], HOST, again.run), ensureBase(IMAGE, ['etc', 'usr'], HOST, again.run)])
    expect(again.calls.filter(c => c[0] === 'run')).toEqual([])
  })

  it('two creates at once make it once', async () => {
    const { run, calls } = fakeDocker()
    await Promise.all([ensureBase(IMAGE, ['etc'], HOST, run), ensureBase(IMAGE, ['etc'], HOST, run)])
    expect(calls.filter(c => c.includes('p9m.helper=system-base'))).toHaveLength(1)
  })

  it('a failed copy leaves nothing, and is tried again', async () => {
    const failing = fakeDocker(a => { if (a.includes('p9m.helper=system-base')) throw new Error('no space left'); return undefined })
    await expect(ensureBase(IMAGE, ['etc'], HOST, failing.run)).rejects.toThrow(/could not be copied: no space left/)
    expect(fs.readdirSync(basesDir())).toEqual([])
    await ensureBase(IMAGE, ['etc'], HOST, fakeDocker().run)
    expect(fs.readdirSync(basesDir())).toEqual([KEY])
  })

  it('one that lacks a folder is never removed or changed (sandboxes may run on it)', async () => {
    await ensureBase(IMAGE, ['etc'], HOST, fakeDocker().run)
    const { run, calls } = fakeDocker()
    await expect(ensureBase(IMAGE, ['etc', 'usr'], HOST, run)).rejects.toThrow(/lacks a folder/)
    expect(calls.filter(c => c[0] === 'run')).toEqual([])
    expect(fs.existsSync(path.join(basesDir(), KEY, 'etc'))).toBe(true)
  })

  it('used again: its age starts again, so the clean-up leaves it while a create writes its compose file', async () => {
    await ensureBase(IMAGE, ['etc'], HOST, fakeDocker().run)
    const old = new Date(Date.now() - 5 * 3_600_000)
    fs.utimesSync(path.join(basesDir(), KEY), old, old)
    await ensureBase(IMAGE, ['etc'], HOST, fakeDocker().run)
    expect(cleanUnusedBases(Date.now(), new Set())).toEqual([])
  })

  it('without a sysbox line in /etc/subuid none is made', async () => {
    const { run } = fakeDocker(a => a.includes('p9m.helper=subid') ? 'root:100000:65536\n---\n' : undefined)
    await expect(ensureBase(IMAGE, ['etc'], HOST, run)).rejects.toThrow(/no sysbox line/)
  })

  it('refuses folders that are not plain names', async () => {
    await expect(ensureBase(IMAGE, ['../etc'], HOST, fakeDocker().run)).rejects.toThrow(/Not system folders/)
    await expect(ensureBase(IMAGE, [], HOST, fakeDocker().run)).rejects.toThrow(/Not system folders/)
  })

  it("the helper's script: tar's owner maps, Docker's own /etc files left out", () => {
    expect(EXTRACT_SCRIPT).toContain('--owner-map=/tmp/uid-map --group-map=/tmp/gid-map')
    expect(EXTRACT_SCRIPT).toContain('--exclude=etc/hosts --exclude=etc/hostname --exclude=etc/resolv.conf')
    expect(EXTRACT_SCRIPT).toContain('--same-owner --preserve-permissions --xattrs')
  })
})

describe("a sandbox's upper folders and its pin", () => {
  const own = () => path.join(sandboxesDir(), 'admin', 'p9m-vm')
  const compose = (key = KEY) => yaml.dump({
    services: { sandbox: { image: IMAGE, volumes: [{ type: 'volume', source: 'system_etc', target: '/etc', volume: { nocopy: true } }, 'sandbox_root:/root'] } },
    volumes: { system_etc: { driver_opts: { type: 'overlay', device: 'overlay', o: `lowerdir=/srv/p9m/opt/sandboxes/.Bases/${key}/etc,upperdir=/srv/p9m/opt/sandboxes/admin/p9m-vm/system/etc/upper,workdir=/srv/p9m/opt/sandboxes/admin/p9m-vm/system/etc/work` } }, sandbox_root: null },
  }, { lineWidth: -1 })
  const make = (key = KEY) => {
    fs.mkdirSync(own(), { recursive: true })
    fs.writeFileSync(path.join(own(), 'docker-compose.yml'), compose(key))
    fs.writeFileSync(path.join(own(), BASE_FILE), `${REPO}@sha256:${key.split('.')[1]}\n${key}\n`)
  }

  it('are made empty, the upper owned by Sysbox\'s root', () => {
    fs.mkdirSync(own(), { recursive: true })
    if (process.platform === 'win32' || process.getuid?.() !== 0) return
    // An id the test's own container has (it may run in a user namespace itself)
    prepareUppers(own(), ['etc', 'usr'], { ref: `${REPO}@sha256:${HEX}`, key: KEY, shift: { uid: 1000, gid: 1001 } })
    const upper = fs.statSync(path.join(own(), 'system', 'etc', 'upper'))
    expect([upper.uid, upper.gid, upper.mode & 0o777]).toEqual([1000, 1001, 0o755])
    expect(fs.statSync(path.join(own(), 'system', 'usr', 'work')).uid).toBe(0)
    expect(pinOf(fs.readFileSync(path.join(own(), BASE_FILE), 'utf8'))).toEqual({ ref: `${REPO}@sha256:${HEX}`, key: KEY })
  })

  it("an upper folder's host path", () => {
    make()
    expect(upperOf('p9m-vm', 'etc', '/srv/p9m/opt/sandboxes')).toBe('/srv/p9m/opt/sandboxes/admin/p9m-vm/system/etc/upper')
    expect(() => upperOf('p9m-vm', '../x', '/srv')).toThrow()
    expect(() => upperOf('p9m-nope', 'etc', '/srv')).toThrow()
  })

  it('a pin counts as using its base, also when the compose file was read empty', () => {
    make()
    fs.writeFileSync(path.join(own(), 'docker-compose.yml'), '')
    expect([...basesInUse()]).toEqual([KEY])
  })

  it('made again from its image when it is gone, before a start', async () => {
    make()
    const { run, calls } = fakeDocker()
    await ensurePinnedBase('p9m-vm', async () => '/srv/p9m/opt/sandboxes', run)
    expect(calls.find(c => c.includes('p9m.helper=system-base'))!.find(a => a.endsWith(',dst=/out'))).toMatch(/^type=bind,src=\/srv\/p9m\/opt\/sandboxes\/\.Bases\/\.tmp-[0-9a-f]{12},dst=\/out$/)
    expect(fs.existsSync(path.join(basesDir(), KEY, 'etc'))).toBe(true)
    const again = fakeDocker()
    await ensurePinnedBase('p9m-vm', async () => { throw new Error('not asked') }, again.run)
    expect(again.calls).toEqual([])
  })

  it('the bases in use are those a compose file names; the others go after an hour', () => {
    make()
    expect([...basesInUse()]).toEqual([KEY])
    for (const k of [KEY, KEY2, '.tmp-0123456789ab', 'notes']) fs.mkdirSync(path.join(basesDir(), k), { recursive: true })
    const later = Date.now() + 2 * 3_600_000
    expect(cleanUnusedBases(Date.now())).toEqual([])
    expect(cleanUnusedBases(later).sort()).toEqual(['.tmp-0123456789ab', KEY2])
    expect(fs.readdirSync(basesDir()).sort()).toEqual([KEY, 'notes'].sort())
  })

  it('nothing is told unused when a folder of sandboxes cannot be read', () => {
    make()
    fs.mkdirSync(path.join(basesDir(), KEY2), { recursive: true })
    const later = Date.now() + 2 * 3_600_000
    const real = fs.readdirSync
    const spy = vi.spyOn(fs, 'readdirSync').mockImplementation(((p: fs.PathLike, o?: unknown) => {
      if (String(p).endsWith('/admin')) throw Object.assign(new Error('EIO'), { code: 'EIO' })
      return (real as (p: fs.PathLike, o?: unknown) => unknown)(p, o)
    }) as typeof fs.readdirSync)
    try { expect(() => cleanUnusedBases(later)).toThrow(/EIO/) } finally { spy.mockRestore() }
    expect(fs.existsSync(path.join(basesDir(), KEY2))).toBe(true)
  })

  it("the overlay volumes of a project, from Docker's options", async () => {
    const { run } = fakeDocker(a => a[1] === 'ls' ? 'p9m-vm_system_etc\np9m-vm_sandbox_root\np9m-vm_system_x\n' : a[1] === 'inspect'
      ? JSON.stringify([{ Name: 'p9m-vm_system_etc', Options: { type: 'overlay' } }, { Name: 'p9m-vm_sandbox_root', Options: null }, { Name: 'p9m-vm_system_x', Options: {} }]) : undefined)
    expect([...(await overlayVolumes('p9m-vm', run)).entries()]).toEqual([['p9m-vm_system_etc', { dir: 'etc' }]])
  })

  describe('repinned to the base its backup names', () => {
    const volumes = (a: string[]) => a[0] !== 'volume' ? undefined : a[1] === 'ls' ? 'p9m-vm_system_etc\n' : a[1] === 'inspect' ? JSON.stringify([{ Name: 'p9m-vm_system_etc', Options: { type: 'overlay' } }]) : undefined

    it('the same base: nothing', async () => {
      make()
      const { run, calls } = fakeDocker(volumes)
      expect(await repinBase('p9m-vm', { ref: `${REPO}@sha256:${HEX}`, key: KEY }, '/srv/p9m/opt/sandboxes', run)).toBe(false)
      expect(calls.filter(c => c[1] !== 'ls' && c[1] !== 'inspect')).toEqual([])
    })

    it('the same base, a volume missing (a repin that failed half way): only that one made', async () => {
      make()
      const { run, calls } = fakeDocker(a => a[0] === 'volume' && a[1] === 'ls' ? '' : a[0] === 'volume' && a[1] === 'inspect' ? '[]' : undefined)
      expect(await repinBase('p9m-vm', { ref: `${REPO}@sha256:${HEX}`, key: KEY }, '/srv/p9m/opt/sandboxes', run)).toBe(false)
      expect(calls.filter(c => c[1] === 'create').map(c => c.at(-1))).toEqual(['p9m-vm_system_etc'])
      expect(calls.filter(c => c[1] === 'rm')).toEqual([])
    })

    it("another: made from the backup's image, the compose file names it, the overlay volumes go", async () => {
      make()
      const { run, calls } = fakeDocker(a => volumes(a) ?? (a[0] === 'image' ? `["${REPO}@sha256:${HEX2}"] sha256:${'f'.repeat(64)}` : undefined))
      expect(await repinBase('p9m-vm', { ref: `${REPO}@sha256:${HEX2}`, key: KEY2 }, '/srv/p9m/opt/sandboxes', run)).toBe(true)
      expect(calls.find(c => c.includes('p9m.helper=system-base'))).toContain(`${REPO}@sha256:${HEX2}`)
      expect(calls).toContainEqual(['volume', 'rm', 'p9m-vm_system_etc'])
      // Made again with the new lower folder, as compose would, so the restore finds the sandbox's volumes
      const create = calls.find(c => c[0] === 'volume' && c[1] === 'create')!
      expect(create.slice(-5)).toEqual(['--label', 'com.docker.compose.project=p9m-vm', '--label', 'com.docker.compose.volume=system_etc', 'p9m-vm_system_etc'])
      expect(create).toContain(`o=lowerdir=/srv/p9m/opt/sandboxes/.Bases/${KEY2}/etc,upperdir=/srv/p9m/opt/sandboxes/admin/p9m-vm/system/etc/upper,workdir=/srv/p9m/opt/sandboxes/admin/p9m-vm/system/etc/work`)
      expect(calls.indexOf(create)).toBeGreaterThan(calls.findIndex(c => c[1] === 'rm'))
      const text = fs.readFileSync(path.join(own(), 'docker-compose.yml'), 'utf8')
      expect(text).toContain(`/.Bases/${KEY2}/etc`)
      expect(text).not.toContain(KEY)
      expect(pinOf(fs.readFileSync(path.join(own(), BASE_FILE), 'utf8'))!.key).toBe(KEY2)
    })

    it("refuses another image's repository, or another Sysbox range", async () => {
      make()
      const { run, calls } = fakeDocker(volumes)
      await expect(repinBase('p9m-vm', { ref: `evil/x@sha256:${HEX2}`, key: KEY2 }, '/srv', run)).rejects.toThrow(/not of ghcr.io\/csakaszamok\/foxglove/)
      // By digest only, the one its key is of: a tag could be any image of the repository
      await expect(repinBase('p9m-vm', { ref: `${REPO}:latest`, key: KEY2 }, '/srv', run)).rejects.toThrow(/is not of the image/)
      await expect(repinBase('p9m-vm', { ref: `${REPO}@sha256:${HEX}`, key: KEY2 }, '/srv', run)).rejects.toThrow(/is not of the image/)
      await expect(repinBase('p9m-vm', { ref: `${REPO}@sha256:${HEX2}`, key: baseKey(HEX2, { uid: 231072, gid: 231072 }) }, '/srv', run)).rejects.toThrow(/ids from 231072, and here it is 165536/)
      // An image built here: only the sandbox's own id
      fs.writeFileSync(path.join(own(), BASE_FILE), `sha256:${HEX}\n${KEY}\n`)
      await expect(repinBase('p9m-vm', { ref: `sha256:${HEX2}`, key: KEY2 }, '/srv', run)).rejects.toThrow(/not of sha256:/)
      expect(calls).toEqual([])
    })
  })

  it('made named volumes again for a backup from before the overlays', async () => {
    make()
    fs.mkdirSync(path.join(own(), 'system', 'etc', 'upper'), { recursive: true })
    const { run, calls } = fakeDocker(a => a[1] === 'ls' ? 'p9m-vm_system_etc\n' : a[1] === 'inspect' ? JSON.stringify([{ Name: 'p9m-vm_system_etc', Options: { type: 'overlay' } }]) : undefined)
    expect(await toNamedSystemVolumes('p9m-vm', run)).toEqual(['etc'])
    const doc = yaml.load(fs.readFileSync(path.join(own(), 'docker-compose.yml'), 'utf8')) as { services: { sandbox: { volumes: unknown[] } }; volumes: Record<string, unknown> }
    expect(doc.services.sandbox.volumes).toEqual(['sandbox_etc:/etc', 'sandbox_root:/root'])
    expect(Object.keys(doc.volumes).sort()).toEqual(['sandbox_etc', 'sandbox_root'])
    expect(fs.existsSync(path.join(own(), 'system'))).toBe(false)
    expect(fs.existsSync(path.join(own(), BASE_FILE))).toBe(false)
    expect(calls).toContainEqual(['volume', 'rm', 'p9m-vm_system_etc'])
    expect(calls).toContainEqual(['volume', 'create', '--label', 'com.docker.compose.project=p9m-vm', '--label', 'com.docker.compose.volume=sandbox_etc', 'p9m-vm_sandbox_etc'])
  })
})
