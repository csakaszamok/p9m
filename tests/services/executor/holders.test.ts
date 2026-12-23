import { afterAll, beforeEach, expect, it, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-holders-'))
vi.stubEnv('SANDBOXES_DIR', root)
afterAll(() => { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }) })

const BASE = `p9m_base_sha256.${'a'.repeat(64)}.1.1`
const docker = vi.hoisted(() => ({ list: [] as unknown[], removed: [] as string[], down: false }))
vi.mock('../../../services/dockerClient', () => ({ dockerode: () => ({
  listContainers: async () => { if (docker.down) throw new Error('connect ENOENT'); return docker.list },
  getContainer: (id: string) => ({ remove: async () => { if (id === 'stuck') throw new Error('in use'); docker.removed.push(id) } }),
}) }))
vi.mock('../../../services/docker', () => ({ projectContainers: async (p: string) => (p === 'p9m-half' ? [{}] : []) }))
vi.mock('../../../services/executor/ownFolders', () => ({ ownStack: async () => 'p9m' }))
const folders = vi.hoisted(() => ({ gone: false }))
vi.mock('../../../services/executor/refusedStarts', () => ({ foldersGone: () => folders.gone }))
import { removeLeftHolders } from '../../../services/executor/holders'

const NOW = 10_000_000_000
const holder = (Id: string, project: string, base = BASE, ageMin = 120) => ({ Id, Labels: { 'p9m.helper': 'holder', 'p9m.holds': project }, Created: NOW / 1000 - ageMin * 60, Mounts: [{ Name: `${project}_system` }, { Name: base }] })
const said = vi.spyOn(console, 'warn').mockImplementation(() => {})
const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
beforeEach(() => {
  docker.list = []; docker.removed = []; docker.down = false; folders.gone = false; said.mockClear(); errors.mockClear()
  fs.rmSync(root, { recursive: true, force: true }); fs.mkdirSync(path.join(root, 'admin', 'p9m-here'), { recursive: true }); fs.mkdirSync(path.join(root, 'ann'))
})

it('only the holder of a sandbox that is gone: not one with a folder or containers, a young one, or another Purgatorium\'s', async () => {
  docker.list = [holder('here', 'p9m-here'), holder('half', 'p9m-half'), holder('stuck', 'p9m-stuck'), holder('left', 'p9m-left'), holder('young', 'p9m-young', BASE, 5), holder('other', 'p9m-left', BASE.replace('p9m_', 'p9m2_')), holder('nameless', '')]
  await removeLeftHolders(NOW)
  expect(docker.removed).toEqual(['left'])
  // Its volume stays, and is named; it is the user's data, so only on that condition
  expect(said.mock.calls.flat().join()).toMatch(/[Ii]f you deleted this sandbox.*docker volume rm p9m-left_system/)
  expect(errors.mock.calls.flat().join()).toContain('p9m-stuck')
})
it('opt/sandboxes was empty at the start, or is now: none, its disk may only be missing', async () => {
  docker.list = [holder('left', 'p9m-left')]; folders.gone = true
  await removeLeftHolders(NOW)
  folders.gone = false; fs.rmSync(path.join(root, 'admin'), { recursive: true })
  await removeLeftHolders(NOW)
  expect(docker.removed).toEqual([])
})
it('an owner\'s folder that cannot be read: none, since its sandboxes would look removed', async () => {
  docker.list = [holder('left', 'p9m-left')]
  const real = fs.readdirSync
  const spy = vi.spyOn(fs, 'readdirSync').mockImplementation(((p: fs.PathLike, o?: unknown) => {
    if (String(p).endsWith('/ann')) throw Object.assign(new Error('EIO'), { code: 'EIO' })
    return (real as (p: fs.PathLike, o?: unknown) => unknown)(p, o)
  }) as typeof fs.readdirSync)
  try { await removeLeftHolders(NOW) } finally { spy.mockRestore() }
  expect(docker.removed).toEqual([]); expect(errors.mock.calls.flat().join()).toContain('EIO')
})
it('Docker does not answer: said, nothing thrown', async () => {
  docker.down = true
  await removeLeftHolders(NOW)
  expect(errors).toHaveBeenCalled()
})
