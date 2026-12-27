import yaml from 'js-yaml'
import { ownFolderProblem, rootsBeside } from '../dockerFilter/ownFolders'
import { modeOf } from '../dockerFilter/p9mProxy'
import { hostMountOf, hostMountRoots, MountError, ownTargets, validateMounts, withMounts, type HostMount } from '../hostMounts'
import { sandboxesDir } from '../sandboxPaths'
import type { SandboxTemplate } from '../templateLoader'
import { assertHardened, brokenMounts, noRootWords, type Look } from './hostFolders'
import { ownFolders } from './ownFolders'

/**
 * The host folders of a create: what setMounts (settings.ts) asks of a new one, all of it before anything of the
 * sandbox is made, so that a refusal leaves nothing. Gives what puts them into its compose file. runtime: the runtime
 * file's compose, for the places the sandbox has already; look: kept by the caller, so that a folder is looked at once.
 */
export async function createMounts(asked: HostMount[], runtime: Record<string, unknown>, o: { stack: string; look: Look }): Promise<(compose: string) => string> {
  if (!asked.length) return compose => compose
  const all = hostMountRoots(), mounts = validateMounts(asked, { roots: all, own: ownTargets(yaml.dump(runtime)) })
  if (typeof mounts === 'string') throw new MountError(mounts, 400)
  const own = await ownFolders()
  const to = { stack: o.stack, roots: rootsBeside(all, own).roots }
  const known = { stack: o.stack, roots: all, own, enforce: modeOf(process.env.DOCKER_RULES) === 'enforce', look: o.look }
  for (const m of mounts) {
    const problem = ownFolderProblem(m.host, own)
    if (problem) throw new MountError(`${problem}: choose another folder`, 400)
    if (!hostMountOf(m, to)) throw new MountError(noRootWords(m.host, known), 400)
  }
  // Its own file has no values yet: a file with the mounts alone is looked at in its place
  const alone = withMounts(yaml.dump({ services: { sandbox: { image: 'none' } } }), mounts, to)
  const [broken] = await brokenMounts(alone, known)
  if (broken) throw new MountError(broken.problem, 400)
  await assertHardened(null, alone, { dir: sandboxesDir(), stack: o.stack, look: o.look, own })
  return compose => withMounts(compose, mounts, to)
}

/** Without its folder what is written there would be in the sandbox's container, and lost at its first deep sleep */
export function assertNeededMount(template: SandboxTemplate, mounts: HostMount[]): void {
  const at = template.needs_mount
  if (at && !mounts.some(m => m.target === at)) throw new MountError(`the template ${template.name} needs a host folder on ${at}`, 400)
}
