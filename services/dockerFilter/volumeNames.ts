import { createHash } from 'node:crypto'

/** The names of the volumes only docker-filter makes (ownVolumes.ts). `stack`: Purgatorium's own compose project. The executor writes them into the sandboxes' compose files, so nothing of the filter is imported here. */

/** Of opt/sandboxes */
export const sandboxesVolume = (stack: string): string => `${stack}_sandboxes`

/** What such a volume's name says of its folder */
export const hostRootId = (root: string): string => createHash('sha256').update(root.replace(/(?<=.)\/+$/, '')).digest('hex').slice(0, 12)

/** Of a folder of HOST_MOUNT_ROOTS */
export const hostRootVolume = (stack: string, root: string): string => `${stack}_host_${hostRootId(root)}`

/** One of them by its name, a root's also when HOST_MOUNT_ROOTS no longer has the root */
export const isOwnVolume = (name: string, stack: string): boolean =>
  name === sandboxesVolume(stack) || (name.startsWith(`${stack}_host_`) && /^[0-9a-f]{12}$/.test(name.slice(`${stack}_host_`.length)))

// ---- The system folders of the sysbox-vm sandboxes (systemVolumes.ts)

/** One of them: etc, usr, … */
export const SYSTEM_DIR = /^[a-z]{1,16}$/
/** A base's name: sha256.<image digest>.<uid offset>.<gid offset> */
export const BASE_KEY = /^sha256\.[0-9a-f]{64}\.\d{1,10}\.\d{1,10}$/
/** A base's label, with Purgatorium's own compose project. A base is of no sandbox, so it has none of compose's */
export const BASE_LABEL = 'p9m.base'
/**
 * The label of a sandbox's own changes, beside compose's, with the compose project of the Purgatorium that made it. The
 * name alone does not tell them: before 0.26 a runtime could have a volume `system`, and what a sandbox wrote there must
 * never become an overlay's folder. No new one of that name is made without it, nor is one mounted (p9mRules.ts)
 */
export const SYSTEM_LABEL = 'p9m.system'

/** A sandbox's own changes */
export const systemVolume = (project: string): string => `${project}_system`
/** The folders of an image */
export const baseVolume = (stack: string, key: string): string => `${stack}_base_${key}`
/** The key in such a name; null: it is none of this stack's */
export function baseKeyOf(name: string, stack: string): string | null {
  const start = baseVolume(stack, ''), key = name.slice(start.length)
  return name.startsWith(start) && BASE_KEY.test(key) ? key : null
}
/** Such a name, of any stack: this one may have had another name when a container on that base was made */
export const isBaseName = (name: string): boolean => /_base_sha256\.[0-9a-f]{64}\.\d{1,10}\.\d{1,10}$/.test(name)

/** The options of an overlay volume. base, system: the Mountpoint Docker gives for each volume, as it is */
export const overlayOf = (base: string, system: string, dir: string): string =>
  `lowerdir=${base}/${dir},upperdir=${system}/${dir}/upper,workdir=${system}/${dir}/work`
