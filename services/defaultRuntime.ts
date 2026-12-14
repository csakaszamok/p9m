import { dockerRuntimes } from './docker'
import { kataNewEnough, kataVersion, MIN_KATA } from './kataVersion'
import { loadRuntime } from './runtimeLoader'
import { KVM_UNCHECKED, kvmProblem, onDockerDesktopWindows } from './qemuHost'
import { MIN_SYSBOX, sysboxNewEnough, sysboxVersion, versionText } from './sysboxVersion'

/** sysbox needs this OCI runtime on the host (Linux only; not in Docker Desktop) */
const SYSBOX_RUNC = 'sysbox-runc'
let installed: Promise<string[]> | null = null
const hostRuntimes = () => (installed ??= dockerRuntimes().catch(() => []))

/** Tests: ask Docker again. */
export function _resetDefaultRuntime(): void { installed = null }

/**
 * The runtime for a sandbox when a request names none. DEFAULT_RUNTIME=auto (the default) picks sysbox — no
 * privileged container — where the host has sysbox-runc, or where dind is not allowed (a create then says sysbox is
 * missing); dind otherwise. On Docker Desktop for Windows with KVM (and qemu allowed) it is qemu. A named runtime is kept as it is.
 */
export async function defaultRuntime(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const raw = env.DEFAULT_RUNTIME || 'auto'
  if (raw !== 'auto') return raw
  if (runtimeAllowed('qemu', env) && await onDockerDesktopWindows() && !(await kvmProblem())) return 'qemu'
  return (await hostRuntimes()).includes(SYSBOX_RUNC) || !runtimeAllowed('dind', env) ? 'sysbox' : 'dind'
}

/** The OCI runtime a runtime's sandbox service asks Docker for (sysbox-runc, kata), or null: none (dind) or an unknown runtime. */
export function ociRuntimeOf(name: string): string | null {
  try {
    const services = loadRuntime(name).docker_compose.services as Record<string, { runtime?: unknown }> | undefined
    const runtime = services?.sandbox?.runtime
    return typeof runtime === 'string' ? runtime : null
  } catch { return null }
}

/** qemu on a host it is not for: not Docker Desktop for Windows, and ALLOWED_RUNTIMES does not name it (`all` does not count, nor does the default list: only a value the operator set). */
export async function qemuWrongHost(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const named = (env.ALLOWED_RUNTIMES ?? '').split(',').some(s => s.trim().toLowerCase() === 'qemu')
  return !named && !(await onDockerDesktopWindows())
}

/** Why this runtime cannot run on this host, or null: its OCI runtime is not in Docker, or its version is too old for the sandbox image. */
export async function runtimeMissing(name: string, env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  if (name === 'qemu') {
    // On Linux, kata is the VM runtime
    if (await qemuWrongHost(env)) return 'the qemu runtime is for Docker Desktop on Windows; on Linux use kata (scripts/install-kata.sh)'
    const kvm = await kvmProblem()
    if (kvm === null) return null
    // The probe could not run (Docker busy starting, a timeout): no verdict on KVM, the next request asks again
    if (kvm.startsWith(KVM_UNCHECKED)) return `${kvm}: the qemu runtime needs KVM, try again in a moment`
    return 'KVM is not available in Docker Desktop on this machine: the qemu runtime needs it (WSL 2 and nested virtualization; see Install)'
  }
  const oci = ociRuntimeOf(name)
  if (!oci) return null
  if (!(await hostRuntimes()).includes(oci)) {
    if (oci === 'sysbox-runc') return 'sysbox is not installed on this host (no sysbox-runc runtime in Docker): install sysbox (the privileged dind runtime is for development only: ALLOWED_RUNTIMES=sysbox,dind)'
    if (name === 'kata') return 'Kata is not installed on this host (no kata runtime in Docker): run scripts/install-kata.sh (needs KVM)'
    return `${name} is not installed on this host (no ${oci} runtime in Docker)`
  }
  if (oci === 'sysbox-runc') {
    const version = await sysboxVersion()
    return version && !sysboxNewEnough(version) ? `sysbox ${versionText(version)} on this host is too old: the sandbox image needs ${versionText(MIN_SYSBOX)} or newer, upgrade sysbox` : null
  }
  if (name === 'kata') {
    const version = await kataVersion()
    return version && !kataNewEnough(version) ? `kata ${versionText(version)} on this host is too old: the sandbox image needs ${versionText(MIN_KATA)} or newer, upgrade Kata` : null
  }
  return null
}

/** Without ALLOWED_RUNTIMES: sysbox, its VM (sysbox-vm, no Docker), and qemu (which runtimeMissing refuses off Docker Desktop for Windows). The privileged dind is for development */
export const DEFAULT_ALLOWED_RUNTIMES = ['sysbox', 'qemu', 'sysbox-vm']

/** ALLOWED_RUNTIMES: the runtimes new sandboxes may use (comma list, case-insensitive; empty: sysbox, qemu and sysbox-vm), or null = all of them (`all`). */
export function allowedRuntimes(env: NodeJS.ProcessEnv = process.env): string[] | null {
  const list = (env.ALLOWED_RUNTIMES ?? '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
  if (list.includes('all')) return null
  return list.length ? list : DEFAULT_ALLOWED_RUNTIMES
}

/** Whether new sandboxes may use this runtime (existing ones keep running whatever it says). */
export function runtimeAllowed(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const allowed = allowedRuntimes(env)
  return !allowed || allowed.includes(name.toLowerCase())
}
