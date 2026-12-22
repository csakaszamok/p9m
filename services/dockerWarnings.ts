// Start-up warnings about Docker, which the executor logs (background.ts): nothing of the web's in here
import path from 'node:path'
import { modeOf } from './dockerFilter/p9mProxy'
import { hostMountRoots, underRoot } from './hostMounts'

/** DOCKER_RULES=report or off: docker-filter lets through everything Purgatorium asks Docker. Null: enforced. */
export function dockerRulesWarning(env: NodeJS.ProcessEnv = process.env): string | null {
  const mode = modeOf(env.DOCKER_RULES)
  if (mode === 'enforce') return null
  const what = mode === 'report' ? 'refuses nothing Purgatorium asks Docker, it only logs what it would refuse' : 'checks nothing Purgatorium asks Docker'
  return `[security] WARNING: DOCKER_RULES=${mode}: docker-filter ${what} (a break-in into Purgatorium gives the host). Set DOCKER_RULES=enforce (or remove the line) once you no longer need it.`
}

/**
 * A HOST_MOUNT_ROOTS folder that is, or holds, the sandboxes folder or Purgatorium's own: mounted whole, it gives a
 * sandbox's owner what is in it, and docker-filter lets that through. / has its own warning (hostMountWarnings).
 * ownMount: the host path of a mount of Purgatorium's own container; null: Docker did not tell.
 */
export async function mountRootWarnings(env: NodeJS.ProcessEnv, ownMount: (destination: string) => Promise<string | null>): Promise<string[]> {
  const roots = hostMountRoots(env).filter(r => r !== '/')
  if (!roots.length) return []
  const sandboxes = env.HOST_SANDBOXES_DIR?.replace(/\\/g, '/').replace(/\/$/, '') || await ownMount('/opt/sandboxes')
  // The executor has only its own part of data/
  const executorData = await ownMount('/app/data/executor')
  const data = executorData && path.posix.dirname(executorData)
  const places: [string | null, string][] = [
    [sandboxes, "every sandbox's files and keys"], [data, "Purgatorium's own data"], [data && path.posix.dirname(data), "Purgatorium's .env with its secrets"],
    [executorData, "the executor's own files (its log, copies and exports of sandboxes)"],
  ]
  return roots.flatMap(root => {
    const opens = places.filter(([place]) => place && underRoot(place, [root]) && !(place === executorData && data && underRoot(data, [root]))).map(([, what]) => what)
    return opens.length ? [`[security] WARNING: HOST_MOUNT_ROOTS: ${root} holds ${opens.join(', ')}: mounted whole into a sandbox, it gives them to the sandbox's owner. Name narrower folders.`] : []
  })
}

/** Sandboxes made with the removed dind runtime: they keep running from their own compose file, privileged. Null: none. */
export function leftoverDindWarning(names: string[]): string | null {
  if (!names.length) return null
  const one = names.length === 1
  return `WARNING: ${one ? 'a sandbox still runs' : 'sandboxes still run'} on the removed dind runtime (privileged: root in one can reach the host), and ${one ? 'is' : 'are'} no longer updated: ${names.join(', ')}. To move ${one ? 'its' : 'their'} work to a new sandbox, export its app or archive it: a backup or a copy of a dind sandbox can only be restored into itself.`
}
