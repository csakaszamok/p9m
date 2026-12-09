import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { dockerHostInfo } from './docker'

const run = promisify(execFile)

let desktop: Promise<boolean> | null = null
let kvm: Promise<string | null> | null = null

/** Tests: ask Docker, and probe KVM, again. */
export function _resetQemuHost(): void { desktop = null; kvm = null }

/** Whether Docker here is Docker Desktop on Windows (its engine runs in WSL 2). The qemu runtime is for that host; Linux uses kata. */
export function onDockerDesktopWindows(): Promise<boolean> {
  return desktop ??= (async () => dockerHostInfo())()
    .then(i => i.OperatingSystem === 'Docker Desktop' && /WSL2/i.test(i.KernelVersion ?? ''))
    .catch(() => false)
}

/**
 * Why a container cannot use KVM here, or null when it can: a throw-away container is given /dev/kvm and must find it
 * writable. A failure (no device, no image, no Docker) is a reason, not an error. Cached for the process.
 */
export function kvmProblem(): Promise<string | null> {
  return kvm ??= run('docker', ['run', '--rm', '--network', 'none', '--device', '/dev/kvm', 'alpine', 'test', '-w', '/dev/kvm'], { timeout: 120_000 })
    .then(() => null, (err: { stderr?: string; message?: string }) => (err.stderr?.trim() || err.message || 'the probe failed'))
}
