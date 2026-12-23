import { beforeEach, expect, it, vi } from 'vitest'

const BASE = `p9m_base_sha256.${'a'.repeat(64)}.1.1`
const docker = vi.hoisted(() => ({ list: [] as unknown[], removed: [] as string[], down: false }))
vi.mock('../../../services/dockerClient', () => ({ dockerode: () => ({
  listContainers: async () => { if (docker.down) throw new Error('connect ENOENT'); return docker.list },
  getContainer: (id: string) => ({ remove: async () => { if (id === 'stuck') throw new Error('in use'); docker.removed.push(id) } }),
}) }))
vi.mock('../../../services/docker', () => ({ projectContainers: async (p: string) => (p === 'p9m-half' ? [{}] : []) }))
vi.mock('../../../services/sandboxPaths', () => ({ sandboxDir: (p: string) => (p === 'p9m-here' ? '/x' : null) }))
vi.mock('../../../services/executor/ownFolders', () => ({ ownStack: async () => 'p9m' }))
const folders = vi.hoisted(() => ({ gone: false }))
vi.mock('../../../services/executor/refusedStarts', () => ({ foldersGone: () => folders.gone }))
import { removeLeftHolders } from '../../../services/executor/holders'

const NOW = 10_000_000_000
const holder = (Id: string, project: string, base = BASE, ageMin = 120) => ({ Id, Labels: { 'p9m.helper': 'holder', 'p9m.holds': project }, Created: NOW / 1000 - ageMin * 60, Mounts: [{ Name: `${project}_system` }, { Name: base }] })
const said = vi.spyOn(console, 'warn').mockImplementation(() => {})
const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
beforeEach(() => { docker.list = []; docker.removed = []; docker.down = false; folders.gone = false; said.mockClear(); errors.mockClear() })

it('only the holder of a sandbox that is gone: not one with a folder or containers, a young one, or another Purgatorium\'s', async () => {
  docker.list = [holder('here', 'p9m-here'), holder('half', 'p9m-half'), holder('stuck', 'p9m-stuck'), holder('left', 'p9m-left'), holder('young', 'p9m-young', BASE, 5), holder('other', 'p9m-left', BASE.replace('p9m_', 'p9m2_')), holder('nameless', '')]
  await removeLeftHolders(NOW)
  expect(docker.removed).toEqual(['left'])
  // Its volume stays, and is named
  expect(said.mock.calls.flat().join()).toContain('docker volume rm p9m-left_system')
  expect(errors.mock.calls.flat().join()).toContain('p9m-stuck')
})
it('opt/sandboxes was empty at the start: none, its disk may only be missing', async () => {
  docker.list = [holder('left', 'p9m-left')]; folders.gone = true
  await removeLeftHolders(NOW)
  expect(docker.removed).toEqual([])
})
it('Docker does not answer: said, nothing thrown', async () => {
  docker.down = true
  await removeLeftHolders(NOW)
  expect(errors).toHaveBeenCalled()
})
