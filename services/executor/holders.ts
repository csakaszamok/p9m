import { dockerode } from '../dockerClient'
import { projectContainers } from '../docker'
import { HOLDER, HOLDS, holderIsOf, systemVolume } from '../dockerFilter/systemVolumes'
import { sandboxDir } from '../sandboxPaths'
import { ownStack } from './ownFolders'
import { foldersGone } from './refusedStarts'

/**
 * The holders (dockerFilter/systemVolumes.ts) of sandboxes that are gone. A delete removes its own; one cut short, or a
 * create that failed and could not undo itself, leaves a holder. It would keep the sandbox's volume and its base for
 * ever, from `docker volume prune -a` too.
 */

/** As a base: a create makes the holder before the sandbox has containers */
const YOUNG_MS = 60 * 60_000

export interface HolderSeen { id: string; project: string; volumes: unknown[]; createdMs: number }

/** Those nobody needs: of this Purgatorium, over an hour old, whose sandbox has neither a folder nor containers */
export async function leftHolders(all: HolderSeen[], o: { stack: string; now: number; hasFolder: (project: string) => boolean; hasContainers: (project: string) => Promise<boolean> }): Promise<HolderSeen[]> {
  const left: HolderSeen[] = []
  for (const h of all) {
    // Another Purgatorium on this Docker has holders too, and its sandboxes are no folder here
    if (!h.project || !holderIsOf(o.stack, h.volumes) || o.now - h.createdMs < YOUNG_MS) continue
    if (!o.hasFolder(h.project) && !await o.hasContainers(h.project)) left.push(h)
  }
  return left
}

/** Never throws: what stays is looked at again at the next delete or start */
export async function removeLeftHolders(now = Date.now()): Promise<void> {
  // Its disk may only be missing: without its holder a sandbox's changes are open to a prune
  if (foldersGone()) return
  try {
    const docker = dockerode()
    const all = (await docker.listContainers({ all: true, filters: { label: [`p9m.helper=${HOLDER}`] } })).map(c => ({
      id: c.Id, project: c.Labels[HOLDS] ?? '', volumes: c.Mounts.map(m => m.Name), createdMs: c.Created * 1000,
    }))
    const stack = all.length ? await ownStack() : undefined
    if (!stack) return
    for (const h of await leftHolders(all, { stack, now, hasFolder: p => sandboxDir(p) !== null, hasContainers: async p => (await projectContainers(p)).length > 0 })) {
      try {
        await docker.getContainer(h.id).remove({ force: true })
        // Not removed with it: it holds what its user changed in the system folders
        console.warn(`[base] ${h.project} is gone, and so is the container that kept its system folders. If the volume ${systemVolume(h.project)} is still there, nothing uses it: docker volume rm ${systemVolume(h.project)}`)
      } catch (err) { console.error(`[base] the holder of ${h.project} stays:`, err instanceof Error ? err.message : err) }
    }
  } catch (err) { console.error('[base] left holders could not be looked for:', err instanceof Error ? err.message : err) }
}
