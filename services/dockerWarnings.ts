// Start-up warnings about Docker, which the executor logs (background.ts): nothing of the web's in here
import { autoRuntime, runtimeAllowed } from './allowedRuntimes'
import { modeOf } from './dockerFilter/p9mProxy'
import { ownFolderProblem, type OwnFolder } from './dockerFilter/ownFolders'
import type { HostMount } from './hostMounts'

/** DOCKER_RULES=report or off: docker-filter lets through everything Purgatorium asks Docker. Null: enforced. */
export function dockerRulesWarning(env: NodeJS.ProcessEnv = process.env): string | null {
  const mode = modeOf(env.DOCKER_RULES)
  if (mode === 'enforce') return null
  const what = mode === 'report' ? 'refuses nothing Purgatorium asks Docker, it only logs what it would refuse' : 'checks nothing Purgatorium asks Docker'
  return `[security] WARNING: DOCKER_RULES=${mode}: docker-filter ${what} (a break-in into Purgatorium gives the host). Set DOCKER_RULES=enforce (or remove the line) once you no longer need it.`
}

/** Sandboxes with a host folder that is refused now: they run on with it until their container is to be made anew. */
export function refusedMountWarnings(sandboxes: { name: string; mounts: HostMount[] }[], own: OwnFolder[]): string[] {
  return sandboxes.flatMap(({ name, mounts }) => mounts.flatMap(m => {
    const problem = ownFolderProblem(m.host, own)
    return problem ? [`[security] WARNING: ${name} has a host folder on ${m.target} that is no longer allowed: ${problem}. It keeps it while its container stays; with DOCKER_RULES=enforce (the default) docker-filter refuses to make the container anew (a wake from deep sleep, a newer image). Unmount it on the sandbox's Resources tab; its data stays.`] : []
  }))
}

/** Sandboxes made with the removed dind runtime: they keep running from their own compose file, privileged. Null: none. */
export function leftoverDindWarning(names: string[]): string | null {
  if (!names.length) return null
  const one = names.length === 1
  return `WARNING: ${one ? 'a sandbox still runs' : 'sandboxes still run'} on the removed dind runtime (privileged: root in one can reach the host), and ${one ? 'is' : 'are'} no longer updated: ${names.join(', ')}. To move ${one ? 'its' : 'their'} work to a new sandbox, export its app or archive it: a backup or a copy of a dind sandbox can only be restored into itself.`
}

/**
 * gVisor is the default, and on this Linux server new sandboxes do not run on it although .env names no default of its
 * own: what to do. Null where there is nothing to say; Docker Desktop has its own line (executor/background.ts).
 */
export function gvisorHint(env: NodeJS.ProcessEnv, host: { defaultRuntime: string; desktop: boolean; runtimes: string[] }): string | null {
  if (!autoRuntime(env) || host.desktop || host.defaultRuntime === 'gvisor') return null
  const allowed = runtimeAllowed('gvisor', env), script = 'scripts/install-gvisor.sh'
  const what = allowed
    ? `install gVisor with ${script} (see Install)`
    : `add gvisor to ALLOWED_RUNTIMES in .env, and install gVisor with ${script} where this server does not have it (see Install)`
  if (!runtimeAllowed(host.defaultRuntime, env)) {
    return allowed ? `gVisor, the default runtime, is not installed, and ALLOWED_RUNTIMES does not allow ${host.defaultRuntime}: a create without a runtime is refused: ${what}` : null
  }
  if (host.defaultRuntime === 'sysbox' && !host.runtimes.includes('sysbox-runc')) {
    return allowed
      ? `No new sandbox can be created with the default runtime: neither gVisor nor sysbox is installed on this server: ${what}, or sysbox`
      : `No new sandbox can be created with the default runtime: sysbox is not installed, and ALLOWED_RUNTIMES leaves gVisor out: ${what}`
  }
  return `New sandboxes run on ${host.defaultRuntime}, not on gVisor, the default runtime: ${what}`
}
