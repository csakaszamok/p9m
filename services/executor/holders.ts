import path from 'path'
import { dockerode } from '../dockerClient'
import { projectContainers } from '../docker'
import { systemVolume } from '../dockerFilter/systemVolumes'
import { listSandboxDirs } from '../sandboxPaths'
import { holdersOf } from './holderList'
import { ownStack } from './ownFolders'
import { foldersGone } from './refusedStarts'
import { everySandboxDir } from './systemBase'

/**
 * The holders (dockerFilter/systemVolumes.ts) of sandboxes that are gone. A delete removes its own; one cut short, or a
 * create that failed and could not undo itself, leaves a holder. It would keep the sandbox's volume and its base for
 * ever, from `docker volume prune -a` too.
 */

/** As a base: a create makes the holder before the sandbox has containers */
const YOUNG_MS = 60 * 60_000

/** Never throws: what stays is looked at again at the next delete or start */
export async function removeLeftHolders(now = Date.now()): Promise<void> {
  // Its disk may only be missing: without its holder a sandbox's changes are open to a prune
  if (foldersGone()) return
  try {
    const stack = await ownStack()
    const old = stack ? (await holdersOf(stack)).filter(h => now - h.createdMs >= YOUNG_MS) : []
    if (!old.length) return
    // Throws when a folder cannot be read, where sandboxDir would call its sandboxes gone
    const folders = new Set(everySandboxDir().map(d => path.basename(d)))
    if (!listSandboxDirs().length) return
    for (const h of old) {
      if (folders.has(h.project) || (await projectContainers(h.project)).length) continue
      try {
        await dockerode().getContainer(h.id).remove({ force: true })
        // Not removed with it: it holds what its user changed in the system folders
        console.warn(`[base] ${h.project} has neither a folder nor containers: the container that kept its system folders is removed, their volume ${systemVolume(h.project)} is not. If you deleted this sandbox: docker volume rm ${systemVolume(h.project)}`)
      } catch (err) { console.error(`[base] the holder of ${h.project} stays:`, err instanceof Error ? err.message : err) }
    }
  } catch (err) { console.error('[base] left holders could not be looked for:', err instanceof Error ? err.message : err) }
}
