import { containersByProject } from '../docker'
import { wayBelow } from '../dockerFilter/ownFolders'
import { sandboxesVolume } from '../dockerFilter/volumeNames'
import { listSandboxDirs } from '../sandboxPaths'
import { setProblem } from './moveState'
import { ownStack } from './ownFolders'
import type { ProjectContainer } from './types'

/**
 * A copy of an install, started beside the original on the same Docker: its sandboxes have the same names, so the
 * containers Docker has of them are the original's. Told by what those mount, not by SANDBOX_PREFIX, which a list of
 * containers does not show. An install that was renamed or moved is no copy: its old stack does not run any more.
 */

const SERVICES = new Set(['p9m-executor', 'docker-filter', 'p9m'])
const RUNS = new Set(['running', 'restarting', 'paused'])

/** Of these sandboxes, those whose containers are of another Purgatorium that runs here, with its compose project */
export function heldElsewhere(all: Map<string, ProjectContainer[]>, own: string, names: string[]): Map<string, string> {
  const others: { project: string; folder: string }[] = []
  for (const [project, list] of all) {
    if (project === own) continue
    for (const c of list) {
      const folder = SERVICES.has(c.service) && RUNS.has(c.state) && c.mounts?.find(m => m.Destination === '/opt/sandboxes')?.Source
      if (folder) others.push({ project, folder })
    }
  }
  const held = new Map<string, string>()
  if (!others.length) return held
  for (const name of names) {
    const mounts = (all.get(name) ?? []).flatMap(c => c.mounts ?? [])
    const whose = others.find(o => mounts.some(m => m.Type === 'volume' ? m.Name === sandboxesVolume(o.project) : !!m.Source && wayBelow(m.Source, o.folder) !== null))
    if (whose) held.set(name, whose.project)
  }
  return held
}

/** For its owner too: without the other one's name */
export const OF_ANOTHER = 'its containers are those of another Purgatorium that runs on this Docker with a sandbox of the same name. The admin finds in the log of p9m-executor what to do'

/** Docker, asked for up to half a minute: without its answer neither migrations nor backups run until the next start */
export async function asked<T>(ask: () => Promise<T>, pauseMs = 5_000): Promise<T> {
  for (let left = 5; ; left--) {
    try { return await ask() } catch (err) { if (!left) throw err }
    await new Promise(r => setTimeout(r, pauseMs))
  }
}

/** Before the migrations and the backups: why there are none in this run (for the log), or null */
export async function noRoundBeside(pauseMs?: number): Promise<string | null> {
  try {
    const found = await asked(async () => { const own = await ownStack(); return own ? { own, all: await containersByProject() } : null }, pauseMs)
    if (!found) return null
    const held = heldElsewhere(found.all, found.own, listSandboxDirs().map(s => s.name))
    if (!held.size) return null
    for (const name of held.keys()) setProblem(name, { why: `This sandbox was not made anew for this version of Purgatorium: ${OF_ANOTHER}`, state: 'kept' })
    const names = [...held.keys()], other = [...held.values()][0]
    return `WARNING: another Purgatorium runs on this Docker, and ${names.length} sandboxes here have its containers: ${names.slice(0, 5).join(', ')}${names.length > 5 ? ', …' : ''} (compose project ${other}). `
      + 'Is this install a copy of it? Migrating them here would take its containers away, so nothing is migrated and no backup is made. '
      + `If this one takes its place: docker compose -p ${other} stop, then docker compose restart p9m-executor here. `
      + 'To run both: move the copied sandboxes out of opt/sandboxes here, set another SANDBOX_PREFIX in .env, then docker compose up -d'
  } catch (err) {
    return `nothing is migrated and no backup is made in this run: Docker does not say whether another Purgatorium runs here (${err instanceof Error ? err.message : err}). Restart p9m-executor to try again`
  }
}
