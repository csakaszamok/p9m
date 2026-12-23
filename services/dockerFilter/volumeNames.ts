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
