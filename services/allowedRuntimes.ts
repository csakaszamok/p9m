/** The privileged runtime that was removed: a name left in .env counts for nothing */
export const REMOVED_RUNTIME = 'dind'

/** Without ALLOWED_RUNTIMES: sysbox, its VM (sysbox-vm, no Docker), and qemu (which runtimeMissing refuses off Docker Desktop for Windows). */
export const DEFAULT_ALLOWED_RUNTIMES = ['sysbox', 'qemu', 'sysbox-vm']

/** ALLOWED_RUNTIMES: the runtimes new sandboxes may use (comma list, case-insensitive; empty: sysbox, qemu and sysbox-vm), or null = all of them (`all`). */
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

/** Whether the operator's ALLOWED_RUNTIMES names qemu (`all` does not count, nor does the default list). */
export const qemuNamed = (env: NodeJS.ProcessEnv = process.env): boolean =>
  (env.ALLOWED_RUNTIMES ?? '').split(',').some(s => s.trim().toLowerCase() === 'qemu')

/** The start of kvmProblem's answer when the probe itself could not run (no Docker, a timeout): not a verdict on KVM. */
export const KVM_UNCHECKED = 'cannot check KVM right now'
