import { describe, it, expect, vi, beforeEach } from 'vitest'

const execFile = vi.fn()
vi.mock('node:child_process', () => ({ execFile }))
let info: { OperatingSystem?: string; KernelVersion?: string } = {}
vi.mock('../../services/docker', () => ({ dockerHostInfo: vi.fn(async () => info) }))
const { kvmProblem, onDockerDesktopWindows, _resetQemuHost } = await import('../../services/qemuHost')

// promisify(execFile) calls the mock with a trailing callback
const ok = () => execFile.mockImplementation((...a: unknown[]) => (a.at(-1) as (e: unknown, r: unknown) => void)(null, { stdout: '', stderr: '' }))
const fail = (stderr: string) => execFile.mockImplementation((...a: unknown[]) => (a.at(-1) as (e: unknown) => void)(Object.assign(new Error('exit 1'), { stderr })))

beforeEach(() => { _resetQemuHost(); execFile.mockReset() })

describe('kvmProblem', () => {
  it('probes once for two calls; null when /dev/kvm is writable in a container', async () => {
    ok()
    expect(await kvmProblem()).toBeNull()
    expect(await kvmProblem()).toBeNull()
    expect(execFile).toHaveBeenCalledTimes(1)
    expect(execFile.mock.calls[0].slice(0, 2)).toEqual(['docker', expect.arrayContaining(['--device', '/dev/kvm', 'test', '-w', '/dev/kvm'])])
  })
  it('a failing probe: its stderr is the reason, cached too', async () => {
    fail('error gathering device information: /dev/kvm: no such file\n')
    expect(await kvmProblem()).toMatch(/no such file/)
    expect(await kvmProblem()).toMatch(/no such file/)
    expect(execFile).toHaveBeenCalledTimes(1)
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
