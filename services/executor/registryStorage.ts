import fs from 'fs'
import path from 'path'
import { RAW_NAME } from '../naming'

/**
 * The registry's own storage (the registry_data volume, REGISTRY_DATA_DIR): whose images are there, and taking a removed
 * sandbox's away. The executor has no network, and its Docker calls in Purgatorium's own stack are one command only, so
 * it looks at the files. The layers themselves go at the weekly garbage collection.
 */
const storageDir = () => process.env.REGISTRY_DATA_DIR ?? '/registry-data'
const repositories = () => path.join(storageDir(), 'docker', 'registry', 'v2', 'repositories')
const blobs = () => path.join(storageDir(), 'docker', 'registry', 'v2', 'blobs')
/** For who looks into it: where it keeps the repositories and the blobs. An error when it is not mounted */
export function openStorage(): { repositories: string; blobs: string } {
  mounted()
  return { repositories: repositories(), blobs: blobs() }
}

/** Not mounted (an older docker-compose.yml), or not to be read: an error, never "no images" */
function mounted(): void {
  try { if (fs.statSync(storageDir()).isDirectory()) return } catch { /* below */ }
  throw new Error(`the registry's storage cannot be read at ${storageDir()} (registry_data in docker-compose.yml)`)
}

/** The namespaces something was pushed to: the first part of the repositories' names, those that are a sandbox's name */
export function namespaces(): string[] {
  mounted()
  try { return fs.readdirSync(repositories(), { withFileTypes: true }).filter(d => d.isDirectory() && RAW_NAME.test(d.name)).map(d => d.name) } catch (err) {
    // Nothing was ever pushed
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw err
  }
}

/** Whether something was pushed to it, also if every version was deleted since */
export function hasNamespace(raw: string): boolean {
  return namespaces().includes(raw)
}

/** Those of these namespaces that nothing is in: the web forgets what it knew of their images */
export function goneNamespaces(raws: string[]): string[] {
  const there = new Set(namespaces())
  return raws.filter(raw => !there.has(raw))
}

/** Its manifests and tags, and its links to layers: from then on the registry knows none of its images */
export async function removeNamespace(raw: string): Promise<void> {
  if (!hasNamespace(raw)) return
  // Not through a link: what is deleted is the registry's
  const top = fs.realpathSync(repositories())
  if (top !== path.join(fs.realpathSync(storageDir()), 'docker', 'registry', 'v2', 'repositories')) throw new Error("the registry's storage is not as the registry makes it")
  await fs.promises.rm(path.join(top, raw), { recursive: true, force: true })
}
