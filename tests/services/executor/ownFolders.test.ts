import { describe, it, expect, vi } from 'vitest'

const PROJECT = 'com.docker.compose.project', SERVICE = 'com.docker.compose.service'
const docker = vi.hoisted(() => ({ inspect: vi.fn(), listContainers: vi.fn() }))
vi.mock('../../../services/dockerClient', () => ({ dockerode: () => ({ getContainer: () => ({ inspect: docker.inspect }), listContainers: docker.listContainers }) }))
vi.mock('../../../services/selfContainer', () => ({ selfContainerId: () => 'self' }))
vi.stubEnv('HOST_SANDBOXES_DIR', '/big/sandboxes')
vi.stubEnv('BACKUP_REPOSITORY', '/nas/backups')

const { ownFolders } = await import('../../../services/executor/ownFolders')

describe('ownFolders: what the executor asks Docker', () => {
  it("its own stack's containers, stopped ones too, and its own settings", async () => {
    docker.inspect.mockResolvedValue({ Config: { Labels: { [PROJECT]: 'p9m' } } })
    docker.listContainers.mockResolvedValue([{ Labels: { [SERVICE]: 'p9m', 'com.docker.compose.project.working_dir': '/srv/p9m' }, Mounts: [{ Destination: '/app/data', Source: '/fast/data' }] }])
    expect((await ownFolders()).map(f => f.path)).toEqual(['/big/sandboxes', '/fast/data', '/nas/backups', '/srv/p9m'])
    expect(docker.listContainers).toHaveBeenCalledWith({ all: true, filters: JSON.stringify({ label: [`${PROJECT}=p9m`] }) })
  })
  it('Docker does not answer: an error, never "none"', async () => {
    docker.inspect.mockResolvedValue({ Config: { Labels: { [PROJECT]: 'p9m' } } })
    docker.listContainers.mockRejectedValue(new Error('no list'))
    await expect(ownFolders()).rejects.toThrow('no list')
  })
})
