import { dockerHostInfo } from './docker'
import { selfContainerId } from './selfContainer'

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

/** The start of kvmProblem's answer when the probe itself could not run (no Docker, a timeout): not a verdict on KVM. */
export const KVM_UNCHECKED = 'cannot check KVM right now'

/** The probe's outcome: definite (the container ran, or Docker refused the device) is kept for the process, the rest is asked again. */
export interface KvmProbe { problem: string | null; definite: boolean }

/** The probe through Docker, in Purgatorium's own image (busybox `test`, no pull) with no network. */
export async function probeKvm(timeoutMs = 60_000): Promise<KvmProbe> {
  let container: { start(): Promise<unknown>; wait(): Promise<unknown>; remove(o: object): Promise<unknown> } | undefined
  try {
    const { default: Dockerode } = await import('dockerode')
    const docker = new Dockerode({ socketPath: '/var/run/docker.sock' })
    const self = await docker.getContainer(selfContainerId()).inspect()
    container = await docker.createContainer({
      Image: self.Image, Entrypoint: ['test', '-w', '/dev/kvm'], Cmd: [], NetworkDisabled: true,
      HostConfig: { NetworkMode: 'none', Devices: [{ PathOnHost: '/dev/kvm', PathInContainer: '/dev/kvm', CgroupPermissions: 'rwm' }] },
      Labels: { 'p9m.helper': 'kvm-probe' },
    })
    const c = container
    const { StatusCode } = await Promise.race([
      c.start().then(() => c.wait() as Promise<{ StatusCode: number }>),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`the probe took longer than ${Math.round(timeoutMs / 1000)} s`)), timeoutMs).unref?.()),
    ])
    return StatusCode === 0 ? { problem: null, definite: true } : { problem: '/dev/kvm is not writable in a container', definite: true }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    // Docker refused the device (e.g. "error gathering device information while adding custom device \"/dev/kvm\"")
    if (/\/dev\/kvm/.test(msg)) return { problem: msg.trim(), definite: true }
    return { problem: `${KVM_UNCHECKED}: ${msg.trim() || 'the probe failed'}`, definite: false }
  } finally {
    await container?.remove({ force: true }).catch(() => {})
  }
}

/**
 * Why a container cannot use KVM here, or null when it can: a throw-away container is given /dev/kvm and must find it
 * writable. A definite answer is cached for the process; a probe that could not run (starts with KVM_UNCHECKED) is not.
 */
export function kvmProblem(probe: () => Promise<KvmProbe> = probeKvm): Promise<string | null> {
  return kvm ??= probe().catch((err: unknown): KvmProbe => ({ problem: `${KVM_UNCHECKED}: ${err instanceof Error ? err.message : String(err)}`, definite: false })).then(r => {
    if (!r.definite) kvm = null
    return r.problem
  })
}
