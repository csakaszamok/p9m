import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

vi.mock('../../../services/executor/ownFolders', () => ({ stackOfFiles: vi.fn(async () => 'p9m'), mountRootsNow: async () => ({ roots: (process.env.HOST_MOUNT_ROOTS ?? '').split(',').filter(r => r && r !== '/srv/wide'), refused: (process.env.HOST_MOUNT_ROOTS ?? '').includes('/srv/wide') ? [{ root: '/srv/wide', problem: '/srv/wide holds /srv/wide/p9m (its own)' }] : [] }) }))
const { stackOfFiles } = await import('../../../services/executor/ownFolders')
const { migrateHostRoots, sayRefusedRoots } = await import('../../../services/executor/hostRoots')
const { readMounts, withMounts } = await import('../../../services/hostMounts')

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
    put('p9m-a', '/srv/shared/x', ['/srv']); put('p9m-b', '/srv/other', ['/srv']); put('p9m-c', '/srv/shared/x', ['/srv/shared'])
    const before = ['p9m-b', 'p9m-c'].map(text)
    vi.stubEnv('HOST_MOUNT_ROOTS', '/srv/shared')
    expect(await migrateHostRoots(root)).toEqual(['p9m-a'])
    expect(text('p9m-a')).toBe(text('p9m-c'))
    // No root holds it any more: refused at its next making
    expect(['p9m-b', 'p9m-c'].map(text)).toEqual(before)
    expect(await migrateHostRoots(root)).toEqual([])
  })
  it('a narrower root added holds it from now on: it may be named for a disk below the folder', async () => {
    put('p9m-a', '/srv/shared/x', ['/srv'])
    vi.stubEnv('HOST_MOUNT_ROOTS', '/srv/shared,/srv')
    expect(await migrateHostRoots(root)).toEqual(['p9m-a'])
    expect(readMounts(text('p9m-a'))).toHaveLength(1)
    expect(await migrateHostRoots(root)).toEqual([])
  })
  it("a root that is not taken is named in the log, with why and what to do", async () => {
    vi.stubEnv('HOST_MOUNT_ROOTS', '/srv/wide,/srv/shared')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try { await sayRefusedRoots(); expect(warn.mock.calls.flat()).toEqual([expect.stringMatching(/WARNING: HOST_MOUNT_ROOTS.*\/srv\/wide holds.*name the folders themselves/)]) } finally { warn.mockRestore() }
  })
  it('no host folder anywhere: Docker is not asked', async () => {
    fs.mkdirSync(path.join(root, 'p9m-n')); fs.writeFileSync(file('p9m-n'), 'services: {}\n')
    expect(await migrateHostRoots(root)).toEqual([])
    expect(stackOfFiles).not.toHaveBeenCalled()
  })
})
