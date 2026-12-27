/** The privileged runtime that was removed: a name left in .env counts for nothing */
export const REMOVED_RUNTIME = 'dind'

/** Whether .env names no default runtime of its own: `auto` (the removed dind counts as it) */
export function autoRuntime(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.DEFAULT_RUNTIME || 'auto'
  return raw === 'auto' || raw.trim().toLowerCase() === REMOVED_RUNTIME
}

/** Marked beta by GET /runtimes and the picker */
export const BETA_RUNTIMES = ['kata', 'qemu']

/** Without ALLOWED_RUNTIMES: sysbox, its VM (sysbox-vm, no Docker), qemu (which runtimeMissing refuses off Docker Desktop for Windows), and gvisor. */
export const DEFAULT_ALLOWED_RUNTIMES = ['sysbox', 'qemu', 'sysbox-vm', 'gvisor']

/** ALLOWED_RUNTIMES: the runtimes new sandboxes may use (comma list, case-insensitive; empty: sysbox, qemu, sysbox-vm and gvisor), or null = all of them (`all`). */
export function allowedRuntimes(env: NodeJS.ProcessEnv = process.env): string[] | null {
  const list = (env.ALLOWED_RUNTIMES ?? '').split(',').map(s => s.trim().toLowerCase()).filter(s => s && s !== REMOVED_RUNTIME)
  if (list.includes('all')) return null
  return list.length ? list : DEFAULT_ALLOWED_RUNTIMES
}

/** Whether new sandboxes may use this runtime (existing ones keep running whatever it says). */
export function runtimeAllowed(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (name.toLowerCase() === REMOVED_RUNTIME) return false
  const allowed = allowedRuntimes(env)
  return !allowed || allowed.includes(name.toLowerCase())
}

/** Whether the operator's ALLOWED_RUNTIMES names this runtime (`all` does not count, nor does the default list). */
export const runtimeNamed = (name: string, env: NodeJS.ProcessEnv = process.env): boolean =>
  (env.ALLOWED_RUNTIMES ?? '').split(',').some(s => s.trim().toLowerCase() === name)

export const qemuNamed = (env: NodeJS.ProcessEnv = process.env): boolean => runtimeNamed('qemu', env)

/** The service of docker-compose.desktop.yml, which registers gVisor in Docker Desktop, is in use here */
export const gvisorServiceOn = (env: NodeJS.ProcessEnv = process.env) => env.P9M_GVISOR_SERVICE === 'on'

/** Where that service is in use and Docker does not list gvisor */
export const GVISOR_NOT_YET = 'gVisor is not registered with Docker yet (p9m-gvisor does that after each start of Docker Desktop): try again in a moment'

/** The start of kvmProblem's answer when the probe itself could not run (no Docker, a timeout): not a verdict on KVM. */
export const KVM_UNCHECKED = 'cannot check KVM right now'
