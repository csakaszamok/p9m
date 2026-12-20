// Start-up warnings about Docker, which the executor logs (background.ts): nothing of the web's in here
import { modeOf } from './dockerFilter/p9mProxy'

/** DOCKER_RULES=report or off: docker-filter lets through everything Purgatorium asks Docker. Null: enforced. */
export function dockerRulesWarning(env: NodeJS.ProcessEnv = process.env): string | null {
  const mode = modeOf(env.DOCKER_RULES)
  if (mode === 'enforce') return null
  const what = mode === 'report' ? 'refuses nothing Purgatorium asks Docker, it only logs what it would refuse' : 'checks nothing Purgatorium asks Docker'
  return `[security] WARNING: DOCKER_RULES=${mode}: docker-filter ${what} (a break-in into Purgatorium gives the host). Set DOCKER_RULES=enforce (or remove the line) once you no longer need it.`
}

/** Sandboxes made with the removed dind runtime: they keep running from their own compose file, privileged. Null: none. */
export function leftoverDindWarning(names: string[]): string | null {
  if (!names.length) return null
  const one = names.length === 1
  return `WARNING: ${one ? 'a sandbox still runs' : 'sandboxes still run'} on the removed dind runtime (privileged: root in one can reach the host), and ${one ? 'is' : 'are'} no longer updated: ${names.join(', ')}. To move ${one ? 'its' : 'their'} work to a new sandbox, export its app or archive it: a backup or a copy of a dind sandbox can only be restored into itself.`
}
