import { qemuNamed, REMOVED_RUNTIME, runtimeAllowed } from './allowedRuntimes'
import { dockerRuntimes } from './docker'
import { kataNewEnough, kataVersion, MIN_KATA } from './kataVersion'
import { readRuntime } from './runtimeLoader'
import { KVM_UNCHECKED, kvmProblem, onDockerDesktopWindows } from './qemuHost'
import { MIN_SYSBOX, sysboxNewEnough, sysboxVersion, versionText } from './sysboxVersion'

// What ALLOWED_RUNTIMES says needs no Docker: allowedRuntimes.ts
export { allowedRuntimes, DEFAULT_ALLOWED_RUNTIMES, runtimeAllowed } from './allowedRuntimes'

let installed: Promise<string[]> | null = null
const hostRuntimes = () => (installed ??= dockerRuntimes().catch(() => []))

/** Tests: ask Docker again. */
export function _resetDefaultRuntime(): void { installed = null }

/**
 * The runtime for a sandbox when a request names none. DEFAULT_RUNTIME=auto (the default) picks sysbox (where the
 * host has no sysbox-runc, a create says sysbox is missing). On Docker Desktop for Windows with KVM (and qemu allowed)
 * it is qemu. A named runtime is kept as it is.
 */
export async function defaultRuntime(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const raw = env.DEFAULT_RUNTIME || 'auto'
  // The removed dind counts as auto (configWarnings says so at start)
  if (raw !== 'auto' && raw.trim().toLowerCase() !== REMOVED_RUNTIME) return raw
  if (runtimeAllowed('qemu', env) && await onDockerDesktopWindows() && !(await kvmProblem())) return 'qemu'
  return 'sysbox'
}

/** The OCI runtime a runtime's sandbox service asks Docker for (sysbox-runc, kata), or null: none (qemu) or an unknown runtime. */
export function ociRuntimeOf(name: string): string | null {
  try {
    const services = readRuntime(name).docker_compose.services as Record<string, { runtime?: unknown }> | undefined
    const runtime = services?.sandbox?.runtime
    return typeof runtime === 'string' ? runtime : null
  } catch { return null }
}

/** qemu on a host it is not for: not Docker Desktop for Windows, and ALLOWED_RUNTIMES does not name it (`all` does not count, nor does the default list: only a value the operator set). */
export async function qemuWrongHost(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  return !qemuNamed(env) && !(await onDockerDesktopWindows())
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
    return 'KVM is not available in Docker Desktop on this machine: the qemu runtime needs it (WSL 2 and nested virtualization; see Install). Without it, run Purgatorium in a Linux VM: https://csakaszamok.github.io/p9m/latest/windows-vm/'
  }
  const oci = ociRuntimeOf(name)
  if (!oci) return null
  if (!(await hostRuntimes()).includes(oci)) {
    if (oci === 'sysbox-runc') return 'sysbox is not installed on this host (no sysbox-runc runtime in Docker): install sysbox (on a laptop: run Purgatorium in a Linux VM with Docker and sysbox; see Install)'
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
