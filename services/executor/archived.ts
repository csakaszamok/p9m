import fs from 'fs'
import { identityOf } from '../sandboxIdentity'
import { archiveDir } from '../sandboxPaths'

let cached: { dir: string; at: number; owners: string[] } | null = null

/**
 * The owner of every archive: opt/archive/<owner>/<entry>/ (manifest `owner`, else its compose file's label), and
 * flat opt/archive/<entry>/ ones not moved yet (the label, admin without one). An archive has a manifest and the
 * sandbox's config: a save of orphan volumes has no config.
 */
export async function archivedOwners(dir = archiveDir()): Promise<string[]> {
  if (cached && cached.dir === dir && Date.now() - cached.at < 30_000) return cached.owners
  let names: string[]
  try { names = fs.readdirSync(dir).map(String) } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.error('[archive] cannot read the archived sandboxes:', (err as Error).message)
    return []
  }
  const owners: string[] = []
  const ownerOf = (entry: string): string | null => {
    if (!fs.existsSync(`${entry}/manifest.json`) || !fs.existsSync(`${entry}/config`)) return null
    try {
      const m = JSON.parse(fs.readFileSync(`${entry}/manifest.json`, 'utf8')) as { owner?: unknown }
      if (typeof m.owner === 'string' && m.owner) return m.owner
    } catch { /* unreadable manifest: the label */ }
    try { return identityOf(fs.readFileSync(`${entry}/config/docker-compose.yml`, 'utf8')).owner } catch { return 'admin' }
  }
  for (const n of names) {
    const flat = ownerOf(`${dir}/${n}`)
    if (flat !== null) { owners.push(flat); continue }
    if (fs.existsSync(`${dir}/${n}/manifest.json`)) continue // orphan volumes
    let inner: string[] = []
    try { inner = fs.readdirSync(`${dir}/${n}`).map(String) } catch { continue }
    for (const e of inner) {
      const o = ownerOf(`${dir}/${n}/${e}`)
      if (o !== null) owners.push(o)
    }
  }
  cached = { dir, at: Date.now(), owners }
  return owners
}
