import fs from 'fs'
import os from 'os'
import path from 'path'
import yaml from 'js-yaml'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

const creating = vi.hoisted(() => new Set<string>())
vi.mock('../../../services/executor/ownFolders', () => ({ ownStack: async () => 'p9m', stackOfFiles: async () => 'p9m' }))
vi.mock('../../../services/selfContainer', () => ({ selfContainerId: () => 'self' }))
vi.mock('../../../services/executor/busy', () => ({ isCreating: (n: string) => creating.has(n) }))
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-system-base-'))
vi.stubEnv('EXECUTOR_DATA_DIR', data)

import {
  assertOwnHolder, baseKey, basesDir, basesInUse, cleanUnusedBases, ensureBase, ensureHolder, ensureHolders, forgetShift, hasSystemVolume, imageDigest, makeSystem, overlayVolumes, pinOf, pipeDocker, removeHolder, removeSystemVolume,
  repinBase, repositoryOf, shiftOfKey, subidStart, systemDirsOf, systemReady, RenamedError, toNamedSystemVolumes, withSystemVolume, BASE_FILE, type Docker,
} from '../../../services/executor/systemBase'
import { forgetSandboxDir, sandboxesDir } from '../../../services/sandboxPaths'
import { BASE_KEY } from '../../../services/dockerFilter/p9mRules'
import { baseVolume, overlayOf } from '../../../services/dockerFilter/volumeNames'

const HEX = 'd'.repeat(64)
const HEX2 = 'e'.repeat(64)
const REPO = 'ghcr.io/csakaszamok/foxglove'
const IMAGE = `${REPO}:0.15.0-sysbox-vm`
const SHIFT = { uid: 165536, gid: 165536 }
const KEY = baseKey(HEX, SHIFT)
const KEY2 = baseKey(HEX2, SHIFT)
const BASE = baseVolume('p9m', KEY), BASE2 = baseVolume('p9m', KEY2)
const SUBIDS = 'root:100000:65536\nsysbox:165536:65536\n---\nsysbox:165536:65536\n'
const NAME = 'p9m-vm', SYSTEM = `${NAME}_system`, HOLDER = `${NAME}-holder`

interface Vol { Name: string; Labels: Record<string, string>; Options: Record<string, string> | null; Mountpoint: string; CreatedAt: string }
interface Box { Image: string; Mounts: { Name: string }[]; labels: string[] }
const failure = (stderr: string, code = 1, stdout = '') => Object.assign(new Error(`Command failed\n${stderr}`), { code, stderr, stdout })
const all = (args: string[], flag: string) => args.flatMap((a, i) => (args[i - 1] === flag ? [a] : []))
const sourceOf = (mount: string) => /src=([^,]+)/.exec(mount)![1]

/** A Docker with volumes and containers. over: another answer, or a failure */
function hostDocker(over: (args: string[]) => string | undefined = () => undefined) {
  const calls: string[][] = [], volumes = new Map<string, Vol>(), boxes = new Map<string, Box>(), whole = new Set<string>()
  const d = { calls, volumes, boxes, whole, root: '/var/lib/docker', image: 'sha256:today', digest: HEX, made: 0,
    /** The calls that change something */
    did: () => calls.filter(c => !['image', 'ps', 'container'].includes(c[0]) && !(c[0] === 'volume' && ['ls', 'inspect'].includes(c[1])) && !c.includes('p9m.helper=subid')),
    volume(Name: string, Labels: Record<string, string> = {}, Options: Vol['Options'] = null, ageHours = 0) {
      volumes.set(Name, { Name, Labels, Options, Mountpoint: '', CreatedAt: new Date(Date.now() - ageHours * 3_600_000 + d.made++ * 1000).toISOString() })
    } }
  const at = (v: Vol) => ({ ...v, Mountpoint: `${d.root}/volumes/${v.Name}/_data` })
  const answer = (args: string[]): string => {
    calls.push(args)
    const said = over(args)
    if (said !== undefined) return said
    const [what, verb] = args, last = args.at(-1)!
    if (what === 'image') return `["${REPO}@sha256:${args.at(-1)!.includes('@') ? args.at(-1)!.slice(-64) : d.digest}"] sha256:${'f'.repeat(64)}`
    if (what === 'volume' && verb === 'inspect') {
      const names = args.slice(2), there = names.filter(n => volumes.has(n)), out = JSON.stringify(there.map(n => at(volumes.get(n)!)))
      if (there.length < names.length) throw failure('Error response from daemon: get x: no such volume', 1, out)
      return out
    }
    if (what === 'volume' && verb === 'ls') {
      const want = all(args, '--filter').map(f => f.replace(/^label=/, '').split('='))
      return [...volumes.values()].filter(v => want.every(([k, x]) => k in v.Labels && (x === undefined || v.Labels[k] === x))).map(v => v.Name).join('\n')
    }
    if (what === 'volume' && verb === 'create') {
      const pairs = (flag: string) => Object.fromEntries(all(args, flag).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]))
      if (!volumes.has(last)) d.volume(last, pairs('--label'), all(args, '--opt').length ? pairs('--opt') : null)
      return last
    }
    if (what === 'volume' && verb === 'rm') {
      if ([...boxes.values()].some(b => b.Mounts.some(m => m.Name === last))) throw failure(`remove ${last}: volume is in use`)
      volumes.delete(last); whole.delete(last)
      return last
    }
    if (what === 'container') {
      if (last === 'self') return `${d.image}\n`
      if (!boxes.has(last)) throw failure(`Error response from daemon: No such container: ${last}`)
      return JSON.stringify(boxes.get(last))
    }
    if (what === 'create') { boxes.set(all(args, '--name')[0], { Image: last, Mounts: all(args, '--mount').map(m => ({ Name: sourceOf(m) })), labels: all(args, '--label') }); return 'id' }
    if (what === 'ps') { const l = all(args, '--filter')[0].replace(/^label=/, ''); return [...boxes].filter(([, b]) => b.labels.includes(l)).map(([n]) => n).join('\n') }
    if (what === 'rm') { for (const n of args.slice(2)) if (!boxes.delete(n)) throw failure(`No such container: ${n}`); return '' }
    if (args.includes('p9m.helper=subid')) return SUBIDS
    if (args.includes('p9m.helper=base-unpack') && !whole.has(sourceOf(all(args, '--mount')[0]))) throw failure('', 1)
    return ''
  }
  const run: Docker = async args => ({ stdout: answer(args) })
  run.pipe = async (from, to) => { answer(from); calls.push(to); whole.add(sourceOf(all(to, '--mount')[0])) }
  return Object.assign(d, { run })
}
type Host = ReturnType<typeof hostDocker>

const own = () => path.join(sandboxesDir(), 'admin', NAME)
const read = (file: string) => fs.readFileSync(path.join(own(), file), 'utf8')
const mount = (volume: string, root = '/var/lib/docker') => `${root}/volumes/${volume}/_data`
const optionsOf = (base = BASE, root?: string) => overlayOf(mount(base, root), mount(SYSTEM, root), 'etc')
const START = ['container', 'inspect', '--format', '{{json .}}', HOLDER]

/** A sandbox as the create makes one, with compose's overlay */
async function sandbox(d: Host, key = KEY): Promise<void> {
  fs.mkdirSync(own(), { recursive: true })
  d.digest = key.split('.')[1]
  const vars = await makeSystem(NAME, own(), ['etc'], await ensureBase(IMAGE, ['etc'], d.run), d.run)
  const doc = { services: { sandbox: { image: IMAGE, volumes: [{ type: 'volume', source: 'system_etc', target: '/etc', volume: { nocopy: true } }, 'sandbox_root:/root'] } },
    volumes: { system_etc: { driver_opts: { type: 'overlay', device: 'overlay', o: overlayOf(vars.system_base, vars.system_dir, 'etc') } } } }
  withSystemVolume(doc, 'p9m')
  fs.writeFileSync(path.join(own(), 'docker-compose.yml'), yaml.dump(doc, { lineWidth: -1 }))
  d.volume(`${SYSTEM}_etc`, { 'com.docker.compose.project': NAME }, { type: 'overlay', device: 'overlay', o: optionsOf(baseVolume('p9m', key)) })
  d.calls.length = 0
}

beforeEach(() => { forgetShift(); creating.clear(); fs.mkdirSync(sandboxesDir(), { recursive: true }); fs.rmSync(path.join(data, 'bases.json'), { force: true }); for (const k of ['log', 'warn', 'error'] as const) vi.spyOn(console, k).mockImplementation(() => {}) })
afterEach(() => { fs.rmSync(sandboxesDir(), { recursive: true, force: true }); forgetSandboxDir() })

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
    const { run } = hostDocker(a => a[0] === 'image' ? `["other/x@sha256:${HEX2}","${REPO}@sha256:${HEX}"] sha256:${'f'.repeat(64)}` : undefined)
    expect(await imageDigest(IMAGE, run)).toEqual({ ref: `${REPO}@sha256:${HEX}`, hex: HEX })
  })

  it('pulled first when it is not here', async () => {
    let pulled = false
    const { run, calls } = hostDocker(a => {
      if (a[0] === 'pull') { pulled = true; return '' }
      if (a[0] === 'image' && !pulled) throw new Error('No such image')
      return undefined
    })
    expect((await imageDigest(IMAGE, run)).hex).toBe(HEX)
    expect(calls.map(c => c[0])).toEqual(['image', 'pull', 'image'])
  })

  it('an image built here: its id', async () => {
    const { run } = hostDocker(a => a[0] === 'image' ? `[] sha256:${HEX2}` : undefined)
    expect(await imageDigest('mine:1', run)).toEqual({ ref: `sha256:${HEX2}`, hex: HEX2 })
  })
})

describe('the base', () => {
  it("is made once per digest: the image's own programs read it, without the volume; Purgatorium's write it, without a network", async () => {
    const d = hostDocker()
    expect(await ensureBase(IMAGE, ['etc', 'usr'], d.run)).toEqual({ ref: `${REPO}@sha256:${HEX}`, key: KEY, shift: SHIFT, mountpoint: mount(BASE) })
    const [create, out, into, ...more] = d.did()
    expect(create).toEqual(['volume', 'create', '--label', 'p9m.base=p9m', BASE])
    expect(out.slice(0, 11)).toEqual(['run', '--rm', '--init', '--label', 'p9m.helper=system-base', '--network', 'none', '--user', '0:0', '--entrypoint', '/bin/sh'])
    expect(out[11]).toBe(`${REPO}@sha256:${HEX}`); expect(out.slice(-4)).toEqual(['165536', '165536', 'etc', 'usr']); expect(out).not.toContain('--mount')
    expect(into.slice(0, 11)).toEqual(['run', '--rm', '--init', '-i', '--label', 'p9m.helper=base-unpack', '--network', 'none', '--mount', `type=volume,src=${BASE},dst=/b,volume-nocopy`, 'debian:13-slim'])
    expect(more).toEqual([])
    d.calls.length = 0
    await ensureBase(IMAGE, ['etc', 'usr'], d.run)
    expect(d.did()).toEqual([])
  })
  it('two creates at once make it once', async () => {
    const d = hostDocker()
    await Promise.all([ensureBase(IMAGE, ['etc'], d.run), ensureBase(IMAGE, ['etc'], d.run)])
    expect(d.calls.filter(c => c.includes('p9m.helper=system-base'))).toHaveLength(1)
  })
  it('one left half made is removed and made again; a whole one that is not noted is only looked at', async () => {
    const d = hostDocker()
    d.volume(BASE, { 'p9m.base': 'p9m' })
    await ensureBase(IMAGE, ['etc'], d.run)
    expect(d.did().map(c => c.slice(0, 2).join(' '))).toEqual(['run --rm', 'volume rm', 'volume create', 'run --rm', 'run --rm'])
    fs.rmSync(path.join(data, 'bases.json')); d.calls.length = 0
    await ensureBase(IMAGE, ['etc'], d.run)
    expect(d.did()).toEqual([['run', '--rm', '--label', 'p9m.helper=base-unpack', '--network', 'none', '--mount', `type=volume,src=${BASE},dst=/b,readonly,volume-nocopy`, 'debian:13-slim', 'test', '-f', '/b/complete']])
    // Made again by someone since: what was noted is of the one before
    d.volume(BASE, { 'p9m.base': 'p9m' }); d.whole.delete(BASE); d.calls.length = 0
    await ensureBase(IMAGE, ['etc'], d.run)
    expect(d.did().map(c => c[1])).toContain('rm')
  })
  it("a volume of that name without p9m's label is somebody's: neither used nor removed, also one made in between", async () => {
    const d = hostDocker()
    d.volume(BASE); d.whole.add(BASE)
    await expect(ensureBase(IMAGE, ['etc'], d.run)).rejects.toThrow(/not Purgatorium's/)
    expect(d.volumes.has(BASE)).toBe(true); expect(d.did()).toEqual([])
    // `docker volume create` gives back one that is there, as it is
    const late = hostDocker(a => { if (a[1] === 'create') late.volume(a.at(-1)!); return undefined })
    await expect(ensureBase(IMAGE, ['etc'], late.run)).rejects.toThrow(/not Purgatorium's/)
    expect(late.volumes.has(BASE)).toBe(true); expect(late.whole.size).toBe(0)
  })
  it('Docker cannot say whether it is whole: it stays', async () => {
    const d = hostDocker(a => { if (a.includes('test')) throw failure('daemon is busy', 125); return undefined })
    d.volume(BASE, { 'p9m.base': 'p9m' })
    await expect(ensureBase(IMAGE, ['etc'], d.run)).rejects.toThrow(/busy/)
    expect(d.volumes.has(BASE)).toBe(true)
  })
  it('a failed copy leaves nothing, and is tried again', async () => {
    let full = true
    const d = hostDocker(a => { if (full && a.includes('p9m.helper=system-base')) throw new Error('no space left'); return undefined })
    await expect(ensureBase(IMAGE, ['etc'], d.run)).rejects.toThrow(/could not be copied: no space left/)
    expect(d.volumes.size).toBe(0)
    full = false
    await ensureBase(IMAGE, ['etc'], d.run)
    expect(d.volumes.has(BASE)).toBe(true)
  })
  it('without a sysbox line in /etc/subuid, or of folders that are not plain names: none', async () => {
    await expect(ensureBase(IMAGE, ['etc'], hostDocker(a => a.includes('p9m.helper=subid') ? 'root:100000:65536\n---\n' : undefined).run)).rejects.toThrow(/no sysbox line/)
    for (const dirs of [['../etc'], []]) await expect(ensureBase(IMAGE, dirs, hostDocker().run)).rejects.toThrow(/Not system folders/)
  })
})

describe.skipIf(process.platform === 'win32')('one docker run into another', () => {
  const bin = path.join(data, 'bin')
  fs.mkdirSync(bin, { recursive: true }); fs.writeFileSync(path.join(bin, 'docker'), '#!/bin/sh\nexec sh -c "$1"\n', { mode: 0o755 })
  const PATH = process.env.PATH
  beforeEach(() => { process.env.PATH = `${bin}:${PATH}` })
  afterEach(() => { process.env.PATH = PATH })
  it('passes when both do', async () => { await pipeDocker(['echo hi'], ['grep -q hi']) })
  it('fails when either does, with its words; and when it never ends or is too large, both stopped', async () => {
    await expect(pipeDocker(['echo hi; echo broken >&2; exit 3'], ['cat'])).rejects.toThrow('broken')
    await expect(pipeDocker(['exec sleep 60'], ['echo full >&2; exit 1'])).rejects.toThrow('full')
    await expect(pipeDocker(['exec sleep 60'], ['exec cat'], { ms: 50 })).rejects.toThrow(/longer than/)
    await expect(pipeDocker(['exec cat /dev/zero'], ['exec cat'], { bytes: 1e6 })).rejects.toThrow(/larger than/)
  }, 10_000)
})

describe("a new sandbox's own", () => {
  it('volume, holder, folders, pin; and where the two volumes are, for its overlays', async () => {
    const d = hostDocker()
    fs.mkdirSync(own(), { recursive: true })
    const base = await ensureBase(IMAGE, ['etc', 'usr'], d.run)
    d.calls.length = 0
    expect(await makeSystem(NAME, own(), ['etc', 'usr'], base, d.run)).toEqual({ system_base: mount(BASE), system_dir: mount(SYSTEM) })
    const [volume, holder, folders, ...more] = d.did()
    expect(volume).toEqual(['volume', 'create', '--label', `com.docker.compose.project=${NAME}`, '--label', 'com.docker.compose.volume=system', '--label', 'p9m.system=p9m', SYSTEM])
    expect(holder).toEqual(['create', '--pull', 'never', '--name', HOLDER, '--label', 'p9m.helper=holder', '--label', `p9m.holds=${NAME}`, '--network', 'none', '--cap-drop', 'ALL', '--entrypoint', 'true',
      '--mount', `type=volume,src=${SYSTEM},dst=/system,readonly,volume-nocopy`, '--mount', `type=volume,src=${BASE},dst=/base,readonly,volume-nocopy`, 'sha256:today'])
    expect(folders.slice(0, 9)).toEqual(['run', '--rm', '--label', 'p9m.helper=system-folders', '--network', 'none', '--mount', `type=volume,src=${SYSTEM},dst=/s,volume-nocopy`, 'ghcr.io/csakaszamok/alpine:3.22'])
    expect(folders.slice(-4)).toEqual(['165536', '165536', 'etc', 'usr']); expect(more).toEqual([])
    expect(pinOf(read(BASE_FILE))).toEqual({ ref: `${REPO}@sha256:${HEX}`, key: KEY })
  })
  it('one that fails leaves neither the holder nor the volume', async () => {
    const d = hostDocker(a => { if (a.includes('p9m.helper=system-folders')) throw new Error('no space left'); return undefined })
    fs.mkdirSync(own(), { recursive: true })
    await expect(makeSystem(NAME, own(), ['etc'], await ensureBase(IMAGE, ['etc'], d.run), d.run)).rejects.toThrow('no space left')
    expect(d.volumes.has(SYSTEM)).toBe(false); expect(d.boxes.size).toBe(0)
  })
  it("an earlier sandbox's volume of that name: refused and left alone, another user's files may be in it", async () => {
    const d = hostDocker()
    d.volume(SYSTEM, { 'com.docker.compose.project': NAME, 'p9m.system': 'p9m' })
    await expect(makeSystem(NAME, own(), ['etc'], await ensureBase(IMAGE, ['etc'], d.run), d.run)).rejects.toThrow(`docker volume rm ${SYSTEM}`)
    expect(d.volumes.has(SYSTEM)).toBe(true)
  })
  it("at a delete the holder goes, then the volume with p9m's label; an admin's own `system` is not it", async () => {
    const d = hostDocker()
    await sandbox(d)
    expect(await hasSystemVolume(NAME, d.run)).toBe(true)
    await removeHolder(NAME, d.run); expect(d.boxes.size).toBe(0)
    await removeSystemVolume(NAME, d.run)
    expect(d.volumes.has(SYSTEM)).toBe(false)
    d.volume(SYSTEM, { 'com.docker.compose.project': NAME })
    await removeSystemVolume(NAME, d.run)
    expect(d.volumes.has(SYSTEM)).toBe(true); expect(await hasSystemVolume(NAME, d.run)).toBe(false)
  })
})

describe('before every start', () => {
  it('all as it should be: Docker is only asked', async () => {
    const d = hostDocker()
    await sandbox(d); await systemReady(NAME, d.run)
    expect(d.did()).toEqual([]); expect(d.calls).toContainEqual(START)
  })
  it("the holder missing (docker container prune), of an earlier release's image, or on another base: made anew", async () => {
    const d = hostDocker()
    await sandbox(d)
    for (const spoil of [() => { d.boxes.delete(HOLDER) }, () => { d.boxes.get(HOLDER)!.Image = 'sha256:old' }, () => { d.boxes.get(HOLDER)!.Mounts[1].Name = BASE2 }]) {
      spoil(); await systemReady(NAME, d.run)
      expect(d.boxes.get(HOLDER)).toMatchObject({ Image: 'sha256:today', Mounts: [{ Name: SYSTEM }, { Name: BASE }] })
    }
  })
  it('the base is gone: made again from its image; another image than its pin says is refused', async () => {
    const d = hostDocker()
    await sandbox(d)
    d.boxes.clear(); d.volumes.delete(BASE); d.whole.clear()
    await systemReady(NAME, d.run)
    expect(d.whole.has(BASE)).toBe(true); expect(d.boxes.has(HOLDER)).toBe(true)
    d.boxes.clear(); d.volumes.delete(BASE); fs.writeFileSync(path.join(own(), BASE_FILE), `${REPO}@sha256:${HEX2}\n${KEY}\n`)
    await expect(systemReady(NAME, d.run)).rejects.toThrow(/cannot be made again/)
  })
  it('its own volume is gone: said, not started on empty folders', async () => {
    const d = hostDocker()
    await sandbox(d)
    d.boxes.clear(); d.volumes.delete(SYSTEM); d.calls.length = 0
    await expect(systemReady(NAME, d.run)).rejects.toThrow(/p9m-vm_system.*is gone.*backup/)
    expect(d.did()).toEqual([])
  })
  it("Docker's data folder was moved: the overlays are made again, the containers on them too", async () => {
    const d = hostDocker()
    await sandbox(d)
    d.boxes.set(NAME, { Image: 'x', Mounts: [{ Name: `${SYSTEM}_etc` }], labels: [`com.docker.compose.project=${NAME}`] })
    d.root = '/mnt/big/docker'
    await systemReady(NAME, d.run)
    expect(d.volumes.get(`${SYSTEM}_etc`)!.Options!.o).toBe(optionsOf(BASE, '/mnt/big/docker'))
    expect(read('docker-compose.yml')).toContain(optionsOf(BASE, '/mnt/big/docker')); expect(read('docker-compose.yml')).not.toContain('/var/lib/docker')
    expect(d.did().at(-1)).toEqual(['compose', '-f', expect.stringMatching(/p9m-vm\/docker-compose\.yml$/), 'up', '--no-start'])
    expect(d.volumes.has(SYSTEM)).toBe(true)
    d.calls.length = 0; await systemReady(NAME, d.run); expect(d.did()).toEqual([])
  })
  it('one made before 0.26, one without system folders, or one put back by hand from an archive with whole volumes: nothing', async () => {
    const d = hostDocker()
    await sandbox(d)
    d.volumes.delete(SYSTEM); d.boxes.clear(); d.volumes.get(`${SYSTEM}_etc`)!.Options = null; d.calls.length = 0
    await systemReady(NAME, d.run); expect(d.did()).toEqual([])
    for (const text of [`volumes:\n  system_etc: { driver_opts: { type: overlay, device: overlay, o: "lowerdir=/srv/.Bases/${KEY}/etc" } }\n`, 'services: {}\n']) {
      fs.writeFileSync(path.join(own(), 'docker-compose.yml'), text); d.calls.length = 0
      await systemReady(NAME, d.run); expect(d.calls).toEqual([])
    }
  })
  it("at the executor's start: every sandbox's, in deep sleep too; one that fails does not stop the next", async () => {
    const d = hostDocker()
    await sandbox(d); d.boxes.clear()
    const bad = path.join(sandboxesDir(), 'admin', 'p9m-a'); fs.mkdirSync(bad)
    fs.copyFileSync(path.join(own(), 'docker-compose.yml'), path.join(bad, 'docker-compose.yml'))
    await ensureHolders(d.run)
    expect(d.boxes.has(HOLDER)).toBe(true); expect(vi.mocked(console.error).mock.calls.flat().join()).toContain('p9m-a')
    d.boxes.clear(); creating.add(NAME); await ensureHolders(d.run); expect(d.boxes.size).toBe(0)
  })
  describe("the install folder was renamed: docker-filter shows nobody the holder, which names a base of the old project", () => {
    const refused = (args: string[]) => {
      if (args[0] === 'container' && args.at(-1) === HOLDER) throw failure('Error response from daemon: refused: container (rule: whose)')
      if (args[0] === 'rm' && args.at(-1) === HOLDER) throw failure('Error response from daemon: refused: container (rule: whose)')
      return undefined
    }
    /** The sandbox of the project `old`, looked at by p9m, with its containers and an overlay that is somewhere else */
    const renamed = async () => {
      const d = hostDocker(refused)
      fs.mkdirSync(own(), { recursive: true }); fs.writeFileSync(path.join(own(), BASE_FILE), `${REPO}@sha256:${HEX}\n${KEY}\n`)
      const o = overlayOf(mount(baseVolume('old', KEY)), mount(SYSTEM), 'etc')
      fs.writeFileSync(path.join(own(), 'docker-compose.yml'), yaml.dump({ services: {}, volumes: { system_etc: { driver_opts: { type: 'overlay', device: 'overlay', o } }, system: { labels: { 'p9m.system': 'old' } } } }, { lineWidth: -1 }))
      d.volume(SYSTEM, { 'com.docker.compose.project': NAME, 'p9m.system': 'old' }); d.volume(`${SYSTEM}_etc`, { 'com.docker.compose.project': NAME }, { type: 'overlay', o })
      d.boxes.set(NAME, { Image: 'x', Mounts: [], labels: [`com.docker.compose.project=${NAME}`] })
      return d
    }
    const wayOut = /made under another compose project \(old\).*COMPOSE_PROJECT_NAME=old in \.env/
    it('a start and a delete say the way out; no base is copied, nothing of the sandbox is touched', async () => {
      const d = await renamed(), file = read('docker-compose.yml')
      for (const work of [() => systemReady(NAME, d.run), () => ensureHolder(NAME, d.run), () => removeHolder(NAME, d.run), () => removeSystemVolume(NAME, d.run), () => assertOwnHolder(NAME, d.run)]) {
        const err = await work().catch(e => e)
        expect(err).toBeInstanceOf(RenamedError); expect(err.message).toMatch(wayOut); expect(err.message).not.toMatch(/docker rm/)
      }
      expect(d.did().filter(c => c.at(-1) !== HOLDER)).toEqual([])
      expect(d.boxes.has(NAME)).toBe(true); expect(read('docker-compose.yml')).toBe(file)
    })
    it("the executor's start says it once for all of them", async () => {
      const d = await renamed(), other = path.join(sandboxesDir(), 'admin', 'p9m-vb')
      fs.cpSync(own(), other, { recursive: true }); d.volume('p9m-vb_system', { 'com.docker.compose.project': 'p9m-vb', 'p9m.system': 'old' })
      const over = d.run
      await ensureHolders(async a => (a.at(-1) === 'p9m-vb-holder' ? over([...a.slice(0, -1), HOLDER]) : over(a)))
      const said = vi.mocked(console.error).mock.calls.map(c => c.join(' '))
      expect(said).toHaveLength(1); expect(said[0]).toMatch(wayOut); expect(said[0]).toMatch(/p9m-vb.*p9m-vm|p9m-vm.*p9m-vb/)
    })
    it('no compose file to read the old name from', async () => {
      const d = await renamed(); fs.rmSync(path.join(own(), 'docker-compose.yml'))
      await expect(removeHolder(NAME, d.run)).rejects.toThrow(/COMPOSE_PROJECT_NAME=<the name it had before>/)
    })
  })
  it('two at once make one holder', async () => {
    const d = hostDocker()
    await sandbox(d); d.boxes.clear()
    await Promise.all([ensureHolder(NAME, d.run), systemReady(NAME, d.run)])
    expect(d.did().filter(c => c[0] === 'create')).toHaveLength(1)
  })
})

describe('which bases go', () => {
  const AGED = { 'p9m.base': 'p9m' }
  it('those over an hour old that no compose file and no pin names, or were just asked for; never while a folder cannot be read', async () => {
    const d = hostDocker()
    await sandbox(d)
    forgetShift()
    d.volumes.get(BASE)!.CreatedAt = new Date(Date.now() - 5 * 3_600_000).toISOString(); d.boxes.clear()
    d.volume(BASE2, AGED, null, 5); d.volume(baseVolume('p9m', baseKey('c'.repeat(64), SHIFT)), AGED); d.volume(baseVolume('other', KEY2), { 'p9m.base': 'other' }, null, 5)
    const real = fs.readdirSync
    const spy = vi.spyOn(fs, 'readdirSync').mockImplementation(((p: fs.PathLike, o?: unknown) => {
      if (String(p).endsWith('/admin')) throw Object.assign(new Error('EIO'), { code: 'EIO' })
      return (real as (p: fs.PathLike, o?: unknown) => unknown)(p, o)
    }) as typeof fs.readdirSync)
    try { await expect(cleanUnusedBases(Date.now(), d.run)).rejects.toThrow(/EIO/) } finally { spy.mockRestore() }
    expect(await cleanUnusedBases(Date.now(), d.run)).toEqual([KEY2])
    expect([...basesInUse()]).toEqual([KEY])
    // By its pin alone, the compose file read empty while it is written; by the file alone
    for (const file of ['docker-compose.yml', BASE_FILE]) { const text = read(file); fs.writeFileSync(path.join(own(), file), ''); expect([...basesInUse()]).toEqual([KEY]); fs.writeFileSync(path.join(own(), file), text) }
    d.volume(BASE2, AGED, null, 5); d.whole.add(BASE2); d.digest = HEX2
    await ensureBase(IMAGE, ['etc'], d.run)
    expect(await cleanUnusedBases(Date.now(), d.run)).toEqual([])
  })
  it('one a holder still names stays, and the rest goes on', async () => {
    const d = hostDocker()
    d.volume(BASE, AGED, null, 5); d.volume(BASE2, AGED, null, 5); d.boxes.set('x-holder', { Image: '', Mounts: [{ Name: BASE }], labels: [] })
    expect(await cleanUnusedBases(Date.now(), d.run)).toEqual([KEY2])
  })
  it('of sandboxes from before 0.26: the folders under .Bases, as they went before', async () => {
    fs.mkdirSync(own(), { recursive: true }); fs.writeFileSync(path.join(own(), 'docker-compose.yml'), `lowerdir=/srv/.Bases/${KEY}/etc`)
    for (const k of [KEY, KEY2, '.tmp-0123456789ab', 'notes']) fs.mkdirSync(path.join(basesDir(), k), { recursive: true })
    expect(await cleanUnusedBases(Date.now(), hostDocker().run)).toEqual([])
    expect((await cleanUnusedBases(Date.now() + 2 * 3_600_000, hostDocker().run)).sort()).toEqual(['.tmp-0123456789ab', KEY2])
  })
})

describe('for a restore', () => {
  const pin = (hex: string, key: string) => ({ ref: `${REPO}@sha256:${hex}`, key })
  it("the overlay volumes of a project, from Docker's options", async () => {
    const d = hostDocker()
    await sandbox(d); d.volume(`${NAME}_sandbox_root`, { 'com.docker.compose.project': NAME }); d.volume(`${SYSTEM}_x`, { 'com.docker.compose.project': NAME })
    expect([...(await overlayVolumes(NAME, d.run)).entries()]).toEqual([[`${SYSTEM}_etc`, { dir: 'etc' }]])
  })
  it('the same base: nothing; an overlay missing since a repin that was cut short: only that one made', async () => {
    const d = hostDocker()
    await sandbox(d)
    expect(await repinBase(NAME, pin(HEX, KEY), d.run)).toBe(false); expect(d.did()).toEqual([])
    d.volumes.delete(`${SYSTEM}_etc`)
    expect(await repinBase(NAME, pin(HEX, KEY), d.run)).toBe(false)
    expect(d.did().map(c => c.at(-1))).toEqual([`${SYSTEM}_etc`])
  })
  it('one made before 0.26: its own base is as it is, another only once it was moved', async () => {
    const d = hostDocker()
    await sandbox(d)
    fs.writeFileSync(path.join(own(), 'docker-compose.yml'), `volumes: { system_etc: { driver_opts: { type: overlay, o: "lowerdir=/srv/.Bases/${KEY}/etc" } } }`)
    expect(await repinBase(NAME, pin(HEX, KEY), d.run)).toBe(false); expect(d.calls).toEqual([])
    await expect(repinBase(NAME, pin(HEX2, KEY2), d.run)).rejects.toThrow(/not moved/)
    expect(pinOf(read(BASE_FILE))!.key).toBe(KEY)
  })
  it("another: made from the backup's image; the pin, the compose file, the overlays and the holder name it", async () => {
    const d = hostDocker()
    await sandbox(d)
    expect(await repinBase(NAME, pin(HEX2, KEY2), d.run)).toBe(true)
    expect(d.calls.find(c => c.includes('p9m.helper=system-base'))).toContain(`${REPO}@sha256:${HEX2}`)
    expect(d.volumes.get(`${SYSTEM}_etc`)).toMatchObject({ Labels: { 'com.docker.compose.project': NAME, 'com.docker.compose.volume': 'system_etc' }, Options: { o: optionsOf(BASE2) } })
    expect(read('docker-compose.yml')).toContain(optionsOf(BASE2)); expect(read('docker-compose.yml')).not.toContain(KEY)
    expect(pinOf(read(BASE_FILE))!.key).toBe(KEY2)
    expect(d.boxes.get(HOLDER)!.Mounts).toEqual([{ Name: SYSTEM }, { Name: BASE2 }])
  })
  it("refuses another image's repository, another Sysbox range, or a tag", async () => {
    const d = hostDocker()
    await sandbox(d)
    await expect(repinBase(NAME, { ref: `evil/x@sha256:${HEX2}`, key: KEY2 }, d.run)).rejects.toThrow(/not of ghcr.io\/csakaszamok\/foxglove/)
    // By digest only, the one its key is of: a tag could be any image of the repository
    await expect(repinBase(NAME, { ref: `${REPO}:latest`, key: KEY2 }, d.run)).rejects.toThrow(/is not of the image/)
    await expect(repinBase(NAME, pin(HEX, KEY2), d.run)).rejects.toThrow(/is not of the image/)
    await expect(repinBase(NAME, pin(HEX2, baseKey(HEX2, { uid: 231072, gid: 231072 })), d.run)).rejects.toThrow(/ids from 231072, and here it is 165536/)
    // An image built here: only the sandbox's own id
    fs.writeFileSync(path.join(own(), BASE_FILE), `sha256:${HEX}\n${KEY}\n`)
    await expect(repinBase(NAME, { ref: `sha256:${HEX2}`, key: KEY2 }, d.run)).rejects.toThrow(/not of sha256:/)
    expect(d.calls).toEqual([])
  })
  it('named volumes again for a backup from before the overlays: nothing of the others is left', async () => {
    const d = hostDocker()
    await sandbox(d)
    expect(await toNamedSystemVolumes(NAME, d.run)).toEqual(['etc'])
    const doc = yaml.load(read('docker-compose.yml')) as { services: { sandbox: { volumes: unknown[] } }; volumes: Record<string, unknown> }
    expect(doc.services.sandbox.volumes).toEqual(['sandbox_etc:/etc', 'sandbox_root:/root'])
    expect(Object.keys(doc.volumes)).toEqual(['sandbox_etc'])
    expect(fs.existsSync(path.join(own(), BASE_FILE))).toBe(false)
    expect([...d.volumes.keys()].sort()).toEqual([BASE, `${NAME}_sandbox_etc`].sort()); expect(d.boxes.size).toBe(0)
  })
})
