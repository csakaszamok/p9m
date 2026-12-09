import fs from 'fs'
import { restartIfRunning } from './docker'
import { withVhostTimeout } from './frpsApi'
import { entriesIn, listSandboxDirs } from './sandboxPaths'
import { skipHeld } from './hold'

/**
 * Before 0.21.10 frps gave up on an app that took more than 60 seconds to answer (its default). Gives the sandboxes
 * made before the timeout new ones get; a running frps is restarted (its sandbox's addresses are gone for a few
 * seconds, and its open connections end), any other reads the file when it next starts. Returns the migrated names.
 */
export async function migrateVhostTimeout(flatDir?: string): Promise<string[]> {
  const entries = flatDir === undefined ? listSandboxDirs() : entriesIn(flatDir)
  const migrated: string[] = []
  for (const { name, dir } of entries) {
    const tomlPath = `${dir}/frps.toml`
    let original: string
    try { original = fs.readFileSync(tomlPath, 'utf8') } catch { continue }
    const next = withVhostTimeout(original)
    if (next === null) continue
    if (skipHeld('timeout', name, dir)) continue
    try {
      fs.writeFileSync(tomlPath, next)
      await restartIfRunning(`${name}-frps`)
      migrated.push(name)
      console.log(`[timeout] ${name}: its apps have longer to answer`)
    } catch (err) {
      fs.writeFileSync(tomlPath, original) // retried on the next start
      console.error(`[timeout] ${name} failed:`, err instanceof Error ? err.message : err)
    }
  }
  return migrated
}
