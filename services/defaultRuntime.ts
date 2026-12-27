import { autoRuntime, GVISOR_NOT_YET, gvisorServiceOn, qemuNamed, runtimeAllowed } from './allowedRuntimes'
import { dockerRuntimes } from './docker'
import { ExecutorError } from './executor/errors'
import { gvisorNewEnough, gvisorText, gvisorVersion, MIN_GVISOR } from './gvisorVersion'
import { kataNewEnough, kataVersion, MIN_KATA } from './kataVersion'
import { readRuntime } from './runtimeLoader'
import { KVM_UNCHECKED, kvmProblem, onDockerDesktop, onDockerDesktopWindows } from './qemuHost'
import { MIN_SYSBOX, sysboxNewEnough, sysboxVersion, versionText } from './sysboxVersion'

// What ALLOWED_RUNTIMES says needs no Docker: allowedRuntimes.ts
export { allowedRuntimes, DEFAULT_ALLOWED_RUNTIMES, gvisorServiceOn, runtimeAllowed } from './allowedRuntimes'

/** How long a list without gvisor holds: p9m-gvisor registers it only some seconds after Docker Desktop has started */
const WITHOUT_GVISOR_MS = 10_000

let installed: Promise<string[]> | null = null
let askAgainAt = Infinity

const RUNTIMES_UNKNOWN = 'Purgatorium cannot tell now which runtimes Docker has: try again in a minute'

/** The runtimes Docker lists: kept, but a list without gvisor only for a moment, and a failure not at all */
function hostRuntimes(): Promise<string[]> {
  if (!installed || Date.now() >= askAgainAt) {
    askAgainAt = Infinity
    installed = dockerRuntimes().then(list => {
      if (!list.includes('gvisor')) askAgainAt = Date.now() + WITHOUT_GVISOR_MS
      return list
    }, (err: unknown) => {
      installed = null
      console.warn(`[runtime] ${RUNTIMES_UNKNOWN} (${err instanceof Error ? err.message : err})`)
      throw new ExecutorError(503, RUNTIMES_UNKNOWN)
    })
  }
  return installed
}

/** Tests: ask Docker again. */
export function _resetDefaultRuntime(): void { installed = null }

/** Whether Docker lists gvisor now: asked each time */
export function hostHasGvisor(): Promise<boolean> {
  return dockerRuntimes().then(list => list.includes('gvisor'), () => false)
}

/**
 * The runtime for a sandbox when a request names none. DEFAULT_RUNTIME=auto (the default) picks gvisor (where allowed)
 * wherever Docker has it, and on Docker Desktop with p9m-gvisor also before it is registered. Else qemu on Docker Desktop
 * for Windows with KVM (where allowed), else sysbox: a server without gVisor goes on making sandboxes (where it has no
 * sysbox-runc either, a create says sysbox is missing). A named runtime is kept as it is.
 * Rejects where Docker does not list its runtimes, or (p9m-gvisor) does not say what host it is: no guess.
 */
export async function defaultRuntime(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  // The removed dind counts as auto (configWarnings says so at start)
  if (!autoRuntime(env)) return env.DEFAULT_RUNTIME!
  if (runtimeAllowed('gvisor', env) && (gvisorServiceOn(env) && await onDockerDesktop() || (await hostRuntimes()).includes('gvisor'))) return 'gvisor'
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

/** How gVisor is set up or upgraded on this host */
async function gvisorHow(env: NodeJS.ProcessEnv): Promise<{ missing: string; upgrade: string }> {
  if (!await onDockerDesktop()) return {
    missing: 'gVisor is not installed on this host (no gvisor runtime in Docker): run scripts/install-gvisor.sh',
    upgrade: 'upgrade gVisor with scripts/install-gvisor.sh',
  }
  if (!gvisorServiceOn(env)) {
    const add = 'add docker-compose.desktop.yml to COMPOSE_FILE in .env (see Install)'
    return { missing: `gVisor is not set up in this Docker Desktop (no gvisor runtime in Docker): ${add}`, upgrade: add }
  }
  return {
    missing: GVISOR_NOT_YET,
    upgrade: 'upgrade p9m-gvisor with docker compose pull && docker compose up -d',
  }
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
  const listed = await hostRuntimes().catch((): string[] => [])
  if (!listed.includes(oci)) {
    if (oci === 'gvisor') return (await gvisorHow(env)).missing
    // Where `auto` fell to sysbox for want of gVisor, that is what to install first. A host that cannot be asked what
    // it is gets the line about sysbox alone
    if (name === 'sysbox' && autoRuntime(env) && runtimeAllowed('gvisor', env) && !listed.includes('gvisor') && !await onDockerDesktop().catch(() => true)) {
      return 'neither gVisor nor sysbox is installed on this host (no gvisor and no sysbox-runc runtime in Docker): run scripts/install-gvisor.sh (gVisor is the default), or install sysbox (see Install)'
    }
    if (oci === 'sysbox-runc') return 'sysbox is not installed on this host (no sysbox-runc runtime in Docker): install sysbox (on a laptop: run Purgatorium in a Linux VM with Docker and sysbox; see Install)'
    if (name === 'kata') return 'Kata is not installed on this host (no kata runtime in Docker): run scripts/install-kata.sh (needs KVM)'
    return `${name} is not installed on this host (no ${oci} runtime in Docker)`
  }
  if (oci === 'sysbox-runc') {
    const version = await sysboxVersion()
    return version && !sysboxNewEnough(version) ? `sysbox ${versionText(version)} on this host is too old: the sandbox image needs ${versionText(MIN_SYSBOX)} or newer, upgrade sysbox` : null
  }
  if (oci === 'gvisor') {
    const version = await gvisorVersion()
    return version && !gvisorNewEnough(version) ? `gVisor ${gvisorText(version)} on this host is too old: the sandbox image needs ${gvisorText(MIN_GVISOR)} or newer, ${(await gvisorHow(env)).upgrade}` : null
  }
  if (name === 'kata') {
    const version = await kataVersion()
    return version && !kataNewEnough(version) ? `kata ${versionText(version)} on this host is too old: the sandbox image needs ${versionText(MIN_KATA)} or newer, upgrade Kata` : null
  }
  return null
}
