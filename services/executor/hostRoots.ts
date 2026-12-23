import fs from 'fs'
import { hostMountRoots, readMounts, withMounts } from '../hostMounts'
import { entriesIn, listSandboxDirs } from '../sandboxPaths'
import { stackOfFiles } from './ownFolders'

/**
 * A sandbox's host folder is mounted from the volume of the root that held it when it was added. With HOST_MOUNT_ROOTS
 * changed that volume may be gone while another root still holds the folder: the compose file gets that one's. Only the
 * file: the container is made anew from it when it next is. Returns the sandboxes changed.
 */
export async function migrateHostRoots(flatDir?: string): Promise<string[]> {
  const changed: string[] = []
  let stack: string | undefined
  for (const { name, dir } of flatDir === undefined ? listSandboxDirs() : entriesIn(flatDir)) {
    const file = `${dir}/docker-compose.yml`
    let text: string
    try { text = fs.readFileSync(file, 'utf8') } catch { continue }
    if (!text.includes('_host_')) continue // most have none: Docker is not asked then
    const mounts = readMounts(text)
    if (!mounts.length) continue
    try {
      const roots = hostMountRoots()
      // Written as it is read, to see a change of the mounts only, never of the file's layout
      const next = withMounts(text, mounts, { stack: stack ??= await stackOfFiles(), roots })
      if (next === withMounts(text, mounts, { stack, roots: [] })) continue
      fs.writeFileSync(file, next)
      changed.push(name)
      console.log(`[mounts] ${name}: its host folders are mounted from the folders HOST_MOUNT_ROOTS has now`)
    } catch (err) { console.error(`[mounts] ${name} failed:`, err instanceof Error ? err.message : err) }
  }
  return changed
}
