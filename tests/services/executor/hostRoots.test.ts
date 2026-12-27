import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

vi.mock('../../../services/executor/ownFolders', async () => {
  const { rootsBeside } = await import('../../../services/dockerFilter/ownFolders'), { hostMountRoots } = await import('../../../services/hostMounts')
  return { stackOfFiles: vi.fn(async () => 'p9m'), mountRootsNow: async () => rootsBeside(hostMountRoots(), [{ path: '/srv/wide/p9m', what: 'its own' }]) }
})
const devices = vi.hoisted(() => new Map<string, string | Error>())
vi.mock('../../../services/dockerClient', () => ({ dockerode: () => ({ getVolume: (name: string) => ({ inspect: async () => {
  const device = devices.get(name) ?? Object.assign(new Error('no such volume'), { statusCode: 404 })
  if (device instanceof Error) throw device
  return { Options: { type: 'none', o: 'rbind,rslave', device } }
} }) }) }))
const { stackOfFiles } = await import('../../../services/executor/ownFolders')
const { hostRootVolume } = await import('../../../services/dockerFilter/volumeNames')
const { insideRootOf, migrateHostRoots, sayRefusedRoots } = await import('../../../services/executor/hostRoots')
const { mountForms, readMounts, withMounts } = await import('../../../services/hostMounts')

describe('HOST_MOUNT_ROOTS changed: the compose files name the volumes there are now', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-roots-'))
  const file = (n: string) => path.join(root, n, 'docker-compose.yml')
  const put = (n: string, host: string, roots: string[]) => {
    fs.mkdirSync(path.join(root, n), { recursive: true })
    fs.writeFileSync(file(n), withMounts('services:\n  sandbox:\n    image: x\n', [{ host, target: '/mnt/x', readonly: true }], { stack: 'p9m', roots }))
  }
  const text = (n: string) => fs.readFileSync(file(n), 'utf8')
  beforeEach(() => { vi.mocked(stackOfFiles).mockClear(); vi.spyOn(console, 'log').mockImplementation(() => {}) })
  afterEach(() => { vi.unstubAllEnvs(); vi.mocked(console.log).mockRestore(); for (const n of fs.readdirSync(root)) fs.rmSync(path.join(root, n), { recursive: true }) })

  it('a folder whose root is gone, but which another root holds, is mounted from that one', async () => {
    put('p9m-a', '/srv/shared/x', ['/srv/gone', '/srv']); put('p9m-b', '/srv/other', ['/srv']); put('p9m-c', '/srv/shared/x', ['/srv/shared'])
    const before = ['p9m-b', 'p9m-c'].map(text)
    vi.stubEnv('HOST_MOUNT_ROOTS', '/srv/shared')
    expect(await migrateHostRoots(root)).toEqual(['p9m-a'])
    expect(text('p9m-a')).toBe(text('p9m-c'))
    // No root holds it any more: refused at its next making
    expect(['p9m-b', 'p9m-c'].map(text)).toEqual(before)
    expect(await migrateHostRoots(root)).toEqual([])
  })
  it('a root inside another one: a sandbox that has its folder from there gets it from the wider one, in any order of the list', async () => {
    for (const roots of ['/data/a,/data', '/data,/data/a', '/data/a/b,/data/a,/data']) {
      put('p9m-a', '/data/a/b/x', ['/data/a']); put('p9m-b', '/data/a/b', ['/data/a/b']); put('p9m-c', '/data/a/x', ['/data'])
      const c = text('p9m-c')
      vi.stubEnv('HOST_MOUNT_ROOTS', roots)
      expect((await migrateHostRoots(root)).sort(), roots).toEqual(['p9m-a', 'p9m-b'])
      expect(mountForms(text('p9m-a'))).toEqual([{ mount: { host: '/data/a/b/x', target: '/mnt/x', readonly: true }, volume: hostRootVolume('p9m', '/data') }])
      expect(mountForms(text('p9m-b'))).toEqual([{ mount: { host: '/data/a/b', target: '/mnt/x', readonly: true }, volume: hostRootVolume('p9m', '/data') }])
      expect(text('p9m-a')).toContain('subpath: a/b/x')
      expect(text('p9m-c')).toBe(c)
      expect(await migrateHostRoots(root)).toEqual([])
    }
  })
  it('the wider one is not taken: the narrower one keeps its sandboxes', async () => {
    put('p9m-a', '/srv/wide/media/x', ['/srv/wide/media'])
    vi.stubEnv('HOST_MOUNT_ROOTS', '/srv/wide,/srv/wide/media')
    expect(await migrateHostRoots(root)).toEqual([])
  })
  it('the wider one by another name of the Windows folder', async () => {
    put('p9m-a', '/host_mnt/c/Work/App/x', ['/host_mnt/c/Work/App'])
    vi.stubEnv('HOST_MOUNT_ROOTS', '/host_mnt/c/Work/App,/run/desktop/mnt/host/c/Work')
    expect(await migrateHostRoots(root)).toEqual(['p9m-a'])
    expect(mountForms(text('p9m-a'))).toEqual([{ mount: { host: '/host_mnt/c/Work/App/x', target: '/mnt/x', readonly: true }, volume: hostRootVolume('p9m', '/run/desktop/mnt/host/c/Work') }])
    expect(readMounts(text('p9m-a'))).toHaveLength(1)
    expect(await migrateHostRoots(root)).toEqual([])
  })
  it("a root that is not taken is named in the log, with why and what to do", async () => {
    vi.stubEnv('HOST_MOUNT_ROOTS', '/srv/wide,/srv/shared')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try { await sayRefusedRoots(); expect(warn.mock.calls.flat()).toEqual([expect.stringMatching(/WARNING: HOST_MOUNT_ROOTS.*\/srv\/wide holds.*name the folders themselves/)]) } finally { warn.mockRestore() }
  })
  it('one inside another is said too, as no error', async () => {
    vi.stubEnv('HOST_MOUNT_ROOTS', '/data,/data/a')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await sayRefusedRoots()
      expect(warn).not.toHaveBeenCalled()
      expect(vi.mocked(console.log).mock.calls.flat()).toEqual([expect.stringMatching(/^HOST_MOUNT_ROOTS: \/data\/a .*is inside \/data there: .*mounted from \/data/)])
    } finally { warn.mockRestore() }
  })
  it('no host folder anywhere: Docker is not asked', async () => {
    fs.mkdirSync(path.join(root, 'p9m-n')); fs.writeFileSync(file('p9m-n'), 'services: {}\n')
    expect(await migrateHostRoots(root)).toEqual([])
    expect(stackOfFiles).not.toHaveBeenCalled()
  })
})

describe('a volume whose folder is mounted from a wider one now', () => {
  const vol = (root: string) => hostRootVolume('p9m', root), is = async (roots: string, ...volumes: string[]) => { vi.stubEnv('HOST_MOUNT_ROOTS', roots); return insideRootOf(volumes) }
  beforeEach(() => { devices.clear(); for (const r of ['/data', '/data/media', '/srv/wide/media']) devices.set(vol(r), r); vi.mocked(stackOfFiles).mockClear() })
  afterEach(() => { vi.unstubAllEnvs() })
  it('by the folder it is bound from, whether its entry is in the list or not', async () => {
    for (const roots of ['/data/media,/data', '/data', '/data,/other', '/other,/data']) expect(await is(roots, vol('/data'), vol('/data/media')), roots).toEqual({ root: '/data/media', by: '/data' })
    for (const roots of ['', '/data/media', '/other', '/data/media/films,/data/me', '/data/media,/other']) expect(await is(roots, vol('/data/media')), roots).toBeNull()
    expect(await is('/data', vol('/data'))).toBeNull()
  })
  it('the wider one is not taken: nothing', async () => { expect(await is('/srv/wide', vol('/srv/wide/media'))).toBeNull() })
  it('under each name Docker Desktop has for a folder of a drive', async () => {
    const vm = '/run/desktop/mnt/host/c/Work/App'
    for (const [name, wide] of [['/c/Work/App', '/c/Work'], ['/host_mnt/c/Work/App', '/run/desktop/mnt/host/c/work'], ['/mnt/host/c/Work/App', '/c']]) { devices.set(vol(name), vm); expect(await is(wide, vol(name)), name).toEqual({ root: name, by: wide }) }
  })
  it('named as its entry was: the volume has its name from it', async () => {
    const vm = '/run/desktop/mnt/host/c/Work/App'
    for (const name of [vm, '/C/Work/App', '/host_mnt/C/Work/App', '/run/desktop/mnt/host/C/Work/App', '/mnt/host/c/Work/App']) { devices.set(vol(name), vm); expect(await is('/c/Work', vol(name)), name).toEqual({ root: name, by: '/c/Work' }) }
    // A whole drive, and a volume whose name says nothing of its folder
    devices.set(vol('/c/Else'), vm); expect(await is('/c', vol('/c/Else'))).toEqual({ root: vm, by: '/c' })
  })
  it('the same folder is not a wider one: in another case, under another name of the drive, beside it in the list', async () => {
    const vm = '/run/desktop/mnt/host/c/Work'
    for (const roots of ['/c/work', '/C/Work', '/host_mnt/c/Work', '/mnt/host/c/work', vm, `/other,${vm}`]) { devices.set(vol('/c/Work'), vm); expect(await is(roots, vol('/c/Work')), roots).toBeNull() }
    for (const roots of ['/d/data', '/d/data,/d/Data', '/d/Data,/d/data']) for (const name of ['/d/data', '/d/Data']) { devices.set(vol(name), name); expect(await is(roots, vol(name)), `${name} ${roots}`).toBeNull() }
    // Of three the widest counts
    expect(await is('/d/data,/d/Data,/d', vol('/d/Data'))).toEqual({ root: '/d/Data', by: '/d' })
  })
  it('gone: nothing; Docker does not tell: an error; of another kind: Docker is not asked', async () => {
    expect(await is('/data', vol('/data/gone'))).toBeNull()
    devices.set(vol('/data/media'), new Error('Docker does not answer')); await expect(is('/data', vol('/data/media'))).rejects.toThrow(/does not answer/)
    vi.mocked(stackOfFiles).mockClear(); expect(await is('/data', 'p9m_sandboxes', 'p9m-a_system')).toBeNull(); expect(stackOfFiles).not.toHaveBeenCalled()
  })
})
