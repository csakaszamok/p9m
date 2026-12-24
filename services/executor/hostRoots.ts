import fs from 'fs'
import { readMounts, withMounts } from '../hostMounts'
import { entriesIn, listSandboxDirs } from '../sandboxPaths'
import { rootRefusal } from '../dockerFilter/ownFolders'
import { mountRootsNow, stackOfFiles } from './ownFolders'
import { rewriteSandboxFile } from '../sandboxFs'

/** At the start: which folders of HOST_MOUNT_ROOTS are not taken, and why */
export async function sayRefusedRoots(): Promise<void> {
  for (const r of (await mountRootsNow()).refused) console.warn(`WARNING: HOST_MOUNT_ROOTS: ${rootRefusal(r)}. A sandbox that has a folder from there runs on with it, but cannot be made anew until the folder is named or unmounted`)
}

/**
 * A sandbox's host folder is mounted from the volume of the root that held it when it was added. With HOST_MOUNT_ROOTS
 * changed that volume may be gone, or a longer root holds the folder: the compose file gets that one's. Only the
 * file: the container is made anew from it when it next is. Returns the sandboxes changed.
 */
export async function migrateHostRoots(flatDir?: string): Promise<string[]> {
  const changed: string[] = []
  let roots: string[] | undefined
  let stack: string | undefined
  for (const { name, dir } of flatDir === undefined ? listSandboxDirs() : entriesIn(flatDir)) {
    const file = `${dir}/docker-compose.yml`
    let text: string
    try { text = fs.readFileSync(file, 'utf8') } catch { continue }
    if (!text.includes('_host_')) continue // most have none: Docker is not asked then
    const mounts = readMounts(text)
    if (!mounts.length) continue
    try {
      roots ??= (await mountRootsNow()).roots
      // Written as it is read, to see a change of the mounts only, never of the file's layout
      const next = withMounts(text, mounts, { stack: stack ??= await stackOfFiles(), roots })
      if (next === withMounts(text, mounts, { stack, roots: [] })) continue
      rewriteSandboxFile(file, next)
      changed.push(name)
      console.log(`[mounts] ${name}: its host folders are mounted from the folders HOST_MOUNT_ROOTS has now`)
    } catch (err) { console.error(`[mounts] ${name} failed:`, err instanceof Error ? err.message : err) }
  }
  return changed
}
