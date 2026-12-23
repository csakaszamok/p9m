import { describe, it, expect, vi } from 'vitest'

const PROJECT = 'com.docker.compose.project', SERVICE = 'com.docker.compose.service'
const docker = vi.hoisted(() => ({ inspect: vi.fn(), listContainers: vi.fn(), info: vi.fn(async () => ({ DockerRootDir: '/var/lib/docker' })) }))
vi.mock('../../../services/dockerClient', () => ({ dockerode: () => ({ getContainer: () => ({ inspect: docker.inspect }), listContainers: docker.listContainers, info: docker.info }) }))
vi.mock('../../../services/selfContainer', () => ({ selfContainerId: () => 'self' }))
vi.stubEnv('HOST_SANDBOXES_DIR', '/big/sandboxes')
vi.stubEnv('BACKUP_REPOSITORY', '/nas/backups')

const { assertMountsAllowed, ownFolders } = await import('../../../services/executor/ownFolders')
const { withMounts } = await import('../../../services/hostMounts')

describe('ownFolders: what the executor asks Docker', () => {
  it("its own stack's containers, stopped ones too, and its own settings", async () => {
    docker.inspect.mockResolvedValue({ Config: { Labels: { [PROJECT]: 'p9m' } } })
    docker.listContainers.mockResolvedValue([{ Labels: { [SERVICE]: 'p9m', 'com.docker.compose.project.working_dir': '/srv/p9m' }, Mounts: [{ Destination: '/app/data', Source: '/fast/data' }] }])
    expect((await ownFolders()).map(f => f.path)).toEqual(['/big/sandboxes', '/fast/data', '/nas/backups', '/var/lib/docker', '/var/lib/containerd', '/run/containerd', '/var/run/containerd', '/run/docker.sock', '/var/run/docker.sock', '/srv/p9m'])
    expect(docker.listContainers).toHaveBeenCalledWith({ all: true, filters: JSON.stringify({ label: [`${PROJECT}=p9m`] }) })
  })
  it('Docker does not answer: an error, never "none"', async () => {
    docker.inspect.mockResolvedValue({ Config: { Labels: { [PROJECT]: 'p9m' } } })
    docker.listContainers.mockRejectedValue(new Error('no list'))
    await expect(ownFolders()).rejects.toThrow('no list')
    docker.listContainers.mockResolvedValue([])
    docker.info.mockRejectedValueOnce(new Error('no info'))
    await expect(ownFolders()).rejects.toThrow('no info')
  })
})

describe('assertMountsAllowed: before a sandbox\'s containers are taken down to be made anew', () => {
  const text = (host: string) => withMounts('services:\n  sandbox:\n    image: x\n', [{ host, target: '/mnt/x', readonly: true }], { stack: '', roots: [] })
  const own = vi.fn(async () => [{ path: '/srv/p9m', what: "Purgatorium's own folder" }])
  it('a folder that is refused: the sandbox, the folder, and what to do', async () => {
    await expect(assertMountsAllowed('p9m-a', text('/srv'), own)).rejects.toThrow(/p9m-a.*\/mnt\/x.*\/srv holds \/srv\/p9m.*unmount it/)
    await expect(assertMountsAllowed('p9m-a', text('/srv/media'), own)).resolves.toBeUndefined()
  })
  it('no mounts: Docker is not asked; Docker does not answer: an error', async () => {
    own.mockClear()
    await assertMountsAllowed('p9m-a', 'services:\n  sandbox:\n    image: x\n', own)
    expect(own).not.toHaveBeenCalled()
    await expect(assertMountsAllowed('p9m-a', text('/srv/media'), async () => { throw new Error('no list') })).rejects.toThrow('no list')
  })
  it('DOCKER_RULES=report or off: docker-filter lets it be made anew, so nothing is held back', async () => {
    for (const mode of ['report', 'off']) {
      vi.stubEnv('DOCKER_RULES', mode)
      await expect(assertMountsAllowed('p9m-a', text('/srv'), own)).resolves.toBeUndefined()
    }
    vi.stubEnv('DOCKER_RULES', '')
  })
})
