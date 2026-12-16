import fs from 'fs'
import path from 'path'
import { SANDBOX_NAME, listSandboxDirs, sandboxesDir } from '../sandboxPaths'

/** The owner (an e-mail, or admin) of the sandbox with this full name; undefined when there is none. Never throws. */
export function sandboxOwner(name: string): string | undefined {
  try {
    if (!SANDBOX_NAME.test(name)) return undefined
    const hit = listSandboxDirs().find(e => e.name === name)
    if (hit) return hit.owner
    // The older flat layout (opt/sandboxes/<name>) belongs to admin
    return fs.existsSync(path.join(sandboxesDir(), name, 'docker-compose.yml')) ? 'admin' : undefined
  } catch {
    return undefined
  }
}
