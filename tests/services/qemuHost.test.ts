import { describe, it, expect, vi, beforeEach } from 'vitest'

let info: { OperatingSystem?: string; KernelVersion?: string } = {}
vi.mock('../../services/docker', () => ({ dockerHostInfo: vi.fn(async () => info) }))
vi.mock('../../services/selfContainer', () => ({ selfContainerId: () => 'self' }))
// Docker as the probe sees it: what start does and the exit code
const docker = { start: vi.fn(async () => {}), status: 0, createOpts: undefined as unknown, removed: 0 }
vi.mock('dockerode', () => ({
  default: class {
    getContainer() { return { inspect: async () => ({ Image: 'sha256:own' }) } }
    async createContainer(o: unknown) {
      docker.createOpts = o
      return { start: docker.start, wait: async () => ({ StatusCode: docker.status }), remove: async () => { docker.removed++ } }
    }
  },
}))
const { kvmProblem, probeKvm, onDockerDesktop, onDockerDesktopWindows, _resetQemuHost, KVM_UNCHECKED } = await import('../../services/qemuHost')
const { dockerHostInfo } = await import('../../services/docker')

beforeEach(() => { _resetQemuHost(); docker.start.mockReset(); docker.start.mockResolvedValue(undefined); docker.status = 0; docker.removed = 0 })

describe('probeKvm', () => {
  it("runs `test -w /dev/kvm` in Purgatorium's own image, given the device and no network; removes the container", async () => {
    expect(await probeKvm()).toEqual({ problem: null, definite: true })
    expect(docker.createOpts).toMatchObject({
      Image: 'sha256:own', Entrypoint: ['test', '-w', '/dev/kvm'], User: '0:0', NetworkDisabled: true,
      HostConfig: { NetworkMode: 'none', Devices: [expect.objectContaining({ PathOnHost: '/dev/kvm' })] },
    })
    expect(docker.removed).toBe(1)
  })
  it('the container ran and /dev/kvm is not writable: definite', async () => {
    docker.status = 1
    expect(await probeKvm()).toEqual({ problem: expect.stringMatching(/not writable/), definite: true })
  })
  it('Docker refused the device: definite', async () => {
    docker.start.mockRejectedValue(new Error('error gathering device information while adding custom device "/dev/kvm": no such file or directory'))
    expect(await probeKvm()).toEqual({ problem: expect.stringMatching(/no such file/), definite: true })
  })
  it('another error or a timeout: not definite', async () => {
    docker.start.mockRejectedValue(new Error('connect ENOENT /var/run/docker.sock'))
    expect(await probeKvm()).toEqual({ problem: expect.stringContaining(KVM_UNCHECKED), definite: false })
    docker.start.mockImplementation(() => new Promise(() => {}))
    expect(await probeKvm(20)).toEqual({ problem: expect.stringMatching(/longer than/), definite: false })
    expect(docker.removed).toBe(2)
  })
})

describe('kvmProblem', () => {
  it('a success is cached: one probe for two calls', async () => {
    const probe = vi.fn(async () => ({ problem: null, definite: true }))
    expect(await kvmProblem(probe)).toBeNull()
    expect(await kvmProblem(probe)).toBeNull()
    expect(probe).toHaveBeenCalledTimes(1)
  })
  it('a device failure is cached', async () => {
    const probe = vi.fn(async () => ({ problem: '/dev/kvm: no such file', definite: true }))
    expect(await kvmProblem(probe)).toMatch(/no such file/)
    expect(await kvmProblem(probe)).toMatch(/no such file/)
    expect(probe).toHaveBeenCalledTimes(1)
  })
  it('a transient failure is not cached: the next call probes again', async () => {
    const probe = vi.fn()
      .mockResolvedValueOnce({ problem: `${KVM_UNCHECKED}: timeout`, definite: false })
      .mockResolvedValueOnce({ problem: null, definite: true })
    expect(await kvmProblem(probe)).toContain(KVM_UNCHECKED)
    expect(await kvmProblem(probe)).toBeNull()
    expect(probe).toHaveBeenCalledTimes(2)
  })
})

describe('onDockerDesktopWindows', () => {
  it('Docker Desktop on a WSL 2 kernel only', async () => {
    info = { OperatingSystem: 'Docker Desktop', KernelVersion: '5.15.153.1-microsoft-standard-WSL2' }
    expect(await onDockerDesktopWindows()).toBe(true)
    _resetQemuHost(); info = { OperatingSystem: 'Docker Desktop', KernelVersion: '6.10.14-linuxkit' }
    expect(await onDockerDesktopWindows()).toBe(false)
    _resetQemuHost(); info = { OperatingSystem: 'Ubuntu 24.04', KernelVersion: '6.8.0' }
    expect(await onDockerDesktopWindows()).toBe(false)
  })
})

describe('onDockerDesktop', () => {
  it('Docker Desktop on any kernel; the answer is kept', async () => {
    info = { OperatingSystem: 'Docker Desktop', KernelVersion: '6.10.14-linuxkit' }
    expect(await onDockerDesktop()).toBe(true)
    info = { OperatingSystem: 'Ubuntu 24.04' }
    expect(await onDockerDesktop()).toBe(true)
    _resetQemuHost()
    expect(await onDockerDesktop()).toBe(false)
  })
  it('a Docker that does not answer is not a Linux server: asked again', async () => {
    vi.mocked(dockerHostInfo).mockRejectedValueOnce(new Error('starting')).mockResolvedValueOnce({ OperatingSystem: 'Docker Desktop' })
    await expect(onDockerDesktop()).rejects.toMatchObject({ status: 503, message: 'Docker did not say what host this is: try again in a minute' })
    expect(await onDockerDesktop()).toBe(true)
  })
  it.each([{}, { OperatingSystem: '' }])('an answer without an operating system is none: refused and not kept (%j)', async answer => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    info = answer
    await expect(onDockerDesktop()).rejects.toMatchObject({ status: 503, message: 'Docker did not say what host this is: try again in a minute' })
    info = { OperatingSystem: 'Docker Desktop' }
    expect(await onDockerDesktop()).toBe(true)
  })
})
