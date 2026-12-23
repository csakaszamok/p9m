import fs from 'node:fs'
import path from 'node:path'
import { sandboxesDir } from './sandboxPaths'

/** Where something is mounted, from the text of /proc/<pid>/mountinfo: a space and the like are octal there */
export const unescaped = (s: string): string => s.replace(/\\([0-7]{3})/g, (_, o: string) => String.fromCharCode(parseInt(o, 8)))

/**
 * Throws when a disk of its own is mounted at a sandbox's folder, above it (its owner's) or in it. The volume of
 * opt/sandboxes and a subpath of it are plain binds: a container would see the empty folder under that disk, without a
 * word, and a backup would leave the disk's files out. The mounts are those this container was started with. system/ is
 * left out: its folders are mounted by their paths.
 */
export function assertNoDiskIn(dir: string, mounts: () => string = () => fs.readFileSync('/proc/self/mountinfo', 'utf8')): void {
  let text: string
  try { text = mounts() } catch { return } // not Linux
  const all = path.posix.resolve(sandboxesDir()), own = path.posix.resolve(dir)
  for (const line of text.split('\n')) {
    const at = unescaped(line.split(' ')[4] ?? '')
    if (!at.startsWith(`${all}/`) || at.startsWith(`${own}/system/`)) continue
    if (at === own || at.startsWith(`${own}/`) || own.startsWith(`${at}/`)) {
      throw new Error(`A disk is mounted at opt/sandboxes/${at.slice(all.length + 1)}, whose files the sandbox's containers and its backups would not see: mount the disk at opt/sandboxes itself, or put its files into the folder and unmount it, then restart Purgatorium`)
    }
  }
}
