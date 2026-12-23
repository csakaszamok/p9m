import fs from 'fs'
import path from 'path'
import { containersByProject, projectContainers } from '../docker'
import { holdOf } from '../hold'
import { lockOf } from '../lock'
import { belowSandboxes, mountRefusal, ownFileWords, type MountRefusal } from '../mountRefusal'
import { rawNameOf } from '../naming'
import { isRemoving } from '../removing'
import { listSandboxDirs, sandboxesDir } from '../sandboxPaths'
import { sleptByHand } from '../sleptByHand'
import { startInProgress } from '../startClaim'
import { isCreating } from './busy'
import { heldElsewhere } from './otherInstall'
import { ownStack } from './ownFolders'

export { mountRefusal } from '../mountRefusal'

/**
 * A sandbox whose files were not there when Docker started its containers (a disk mounted after Docker) stays down:
 * neither Docker nor Sablier tries again. Purgatorium does, once at its start.
 */

const messageOf = (err: unknown) => err instanceof Error ? err.message : String(err)

/** Docker has containers of sandboxes whose folders are not there: the disk is probably not mounted */
export const foldersMissing = (projects: string[], folders: string[]): boolean => projects.length > 0 && folders.length === 0

const EMPTY = 'opt/sandboxes is empty, but Docker has sandboxes: is its disk mounted?'
/** All three have the folder from their own start on: one that started before the disk goes on seeing the empty one */
const ONCE_BACK = 'Mount the disk, then docker compose restart docker-filter p9m p9m-executor'
let gone = false
/** Its containers are what is left of a sandbox whose folder was removed by hand: then that is no missing disk */
let wayOut = ''
const wayOutOf = (projects: string[]): string => projects.length
  ? ` If the sandboxes are really gone, remove what is left of each: docker rm -f $(docker ps -aq --filter label=com.docker.compose.project=${projects[0]})${projects.length > 1 ? ` (the same for ${projects.slice(1).join(', ')})` : ''}, then the same restart` : ''
/** So it was at this start: nothing is removed until the next one */
export const foldersGone = (): boolean => gone

/** At the start: why nothing may be migrated or cleaned up in this run, or null */
export async function noFolders(): Promise<string | null> {
  gone = false; wayOut = ''
  // Docker is asked only when there is a doubt
  if (listSandboxDirs().length) return null
  try {
    const all = await containersByProject()
    const named = [...all].filter(([p, list]) => rawNameOf(p) !== null && list.some(c => c.service === 'sandbox')).map(([p]) => p)
    // A new install beside another one: those are the other's
    const others = named.length ? heldElsewhere(all, await ownStack() ?? '', named) : null
    const projects = named.filter(p => !others!.has(p))
    if (!foldersMissing(projects, [])) return null
    gone = true; wayOut = wayOutOf(projects)
    return `${EMPTY} (${projects.slice(0, 5).join(', ')}${projects.length > 5 ? ` and ${projects.length - 5} more` : ''}). Nothing is migrated, made, removed or backed up. ${ONCE_BACK}.${wayOut}`
  } catch (err) {
    gone = true
    return `opt/sandboxes is empty, and Docker does not say whether it has sandboxes (${messageOf(err)}). Nothing is migrated, made, removed or backed up until the next start of p9m-executor`
  }
}

/**
 * Before a sandbox without a folder is taken for a leftover, and its volumes for nobody's; and before one is made: at
 * the next start the folder would not be empty any more, and all the others would look removed. what: what is not done
 */
export function assertFoldersThere(what = 'Nothing is removed'): void {
  if (gone) throw new Error(`opt/sandboxes was empty when Purgatorium started: is its disk mounted? ${what} until then. ${ONCE_BACK}.${wayOut}`)
}

/** Whether a link is still on the way to it, seen on the executor's own mount. Of a host folder it cannot tell: Docker looks again */
function linkThere(r: MountRefusal): boolean {
  const below = belowSandboxes(r.path)
  if (!below) return false
  let at = sandboxesDir()
  for (const part of below.split('/')) {
    at = path.join(at, part)
    try { if (fs.lstatSync(at).isSymbolicLink()) return true } catch { return false }
  }
  return false
}

/** Starts, once and one at a time, those Docker refused to start, now that their files may be there. Returns the started */
export async function startRefused(): Promise<string[]> {
  const started: string[] = []
  const all = await containersByProject()
  for (const { name } of listSandboxDirs()) {
    if (!all.get(name)?.some(c => c.state !== 'running')) continue
    try {
      // One that Sablier, Purgatorium or a user stopped has no such error
      const refusals = (await projectContainers(name)).flatMap(c => c.state === 'running' ? [] : mountRefusal(c.error) ?? [])
      if (!refusals.length) continue
      if (sleptByHand(name) || lockOf(name) || holdOf(name) || isRemoving(name) || isCreating(name) || startInProgress(name)) continue
      const link = refusals.find(r => r.kind === 'outside' && linkThere(r))
      if (link) {
        console.error(`[start] ${name}: left stopped, a file of the sandbox was replaced by a link: ${belowSandboxes(link.path)!.split('/').slice(2).join('/')}. Put the folder back, then start it`)
        continue
      }
      const { sandboxOps } = await import('./sandboxOps')
      // Within its owner's limit: a sleeping one that a visit tried to wake has the same error
      if ((await sandboxOps.startSandbox(name)).result === 'under_way') continue
      started.push(name)
      console.log(`[start] ${name}: Docker had refused to start it, since a file or folder of it was not there; started again`)
    } catch (err) {
      const why = messageOf(err)
      if ((err as { code?: unknown }).code === 'LIMIT') { console.warn(`[start] ${name}: Docker had refused to start it, and now it is left asleep: ${why}`); continue }
      console.error(`[start] ${name}: Docker had refused to start it, and it does not start now either: ${ownFileWords(why) ?? why}. Start it once that is put right`)
    }
  }
  return started
}
