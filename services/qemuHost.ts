import { dockerHostInfo } from './docker'
import { ExecutorError } from './executor/errors'
import { KVM_UNCHECKED } from './allowedRuntimes'
import { selfContainerId } from './selfContainer'
import { helperCommand, helperUser } from './helperCommands'

let desktop: Promise<boolean> | null = null
let anyDesktop: boolean | null = null
let kvm: Promise<string | null> | null = null

/** Tests: ask Docker, and probe KVM, again. */
export function _resetQemuHost(): void { desktop = null; anyDesktop = null; kvm = null }

/** Whether Docker here is Docker Desktop on Windows (its engine runs in WSL 2). The qemu runtime is for that host; Linux uses kata. */
export function onDockerDesktopWindows(): Promise<boolean> {
  return desktop ??= (async () => dockerHostInfo())()
    .then(i => i.OperatingSystem === 'Docker Desktop' && /WSL2/i.test(i.KernelVersion ?? ''))
    .catch(() => false)
}

const HOST_UNKNOWN = 'Docker did not say what host this is: try again in a minute'

/** Whether Docker here is Docker Desktop, on any system. Rejects (503) when Docker cannot be asked or names no system (it
 * is just starting): that is no answer, is not kept, and must not count as a Linux server. */
export async function onDockerDesktop(): Promise<boolean> {
  if (anyDesktop !== null) return anyDesktop
  let why = 'its answer names no operating system'
  const os = await dockerHostInfo().then(i => i.OperatingSystem, err => { why = err instanceof Error ? err.message : String(err) })
  if (!os) {
    console.warn(`[host] ${HOST_UNKNOWN} (${why})`)
    throw new ExecutorError(503, HOST_UNKNOWN)
  }
  return anyDesktop = os === 'Docker Desktop'
}

export { KVM_UNCHECKED }

/** The probe's outcome: definite (the container ran, or Docker refused the device) is kept for the process, the rest is asked again. */
export interface KvmProbe { problem: string | null; definite: boolean }

/** The probe through Docker, in Purgatorium's own image (busybox `test`, no pull) with no network. */
export async function probeKvm(timeoutMs = 60_000): Promise<KvmProbe> {
  let container: { start(): Promise<unknown>; wait(): Promise<unknown>; remove(o: object): Promise<unknown> } | undefined
  try {
    const { dockerode } = await import('./dockerClient')
    const docker = dockerode()
    const self = await docker.getContainer(selfContainerId()).inspect()
    const { entrypoint, cmd } = helperCommand('kvm-probe')
    container = await docker.createContainer({
      Image: self.Image, Entrypoint: entrypoint!, Cmd: cmd, User: helperUser('kvm-probe'), NetworkDisabled: true,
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
