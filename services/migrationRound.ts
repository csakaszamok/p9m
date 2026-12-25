import { takeLeft } from './hold'
import { entriesIn, listSandboxDirs, type SandboxDirEntry } from './sandboxPaths'

/** The second pass of the migrations at the start: backups run beside them, so one that was held may be free by its end; and one
 * that was made anew only in part is gone on with */

let only: Set<string> | null = null

/** The sandboxes a migration looks at: all, or in the second pass those that were held in the first, or not finished */
export function roundEntries(flatDir?: string): SandboxDirEntry[] {
  const all = flatDir === undefined ? listSandboxDirs() : entriesIn(flatDir)
  return only ? all.filter(e => only!.has(e.name)) : all
}

/** Once more, all of them in their order, for what was held or not finished; what still is waits for Purgatorium's next start */
export async function secondPass(migrations: () => Promise<unknown>): Promise<void> {
  const held = takeLeft()
  if (!held.size) return
  console.log(`[migrations] held for a backup or a restore meanwhile, or not finished, looked at once more: ${[...held].join(', ')}`)
  only = held
  try { await migrations() } finally {
    only = null
    const still = takeLeft()
    if (still.size) console.log(`[migrations] still held or not finished, left for Purgatorium's next start: ${[...still].join(', ')}`)
  }
}
