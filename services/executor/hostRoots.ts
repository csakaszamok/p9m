import fs from 'fs'
import { hostMountRoots, mountForms, readMounts, withMounts } from '../hostMounts'
import { entriesIn, listSandboxDirs, sandboxDir } from '../sandboxPaths'
import { projectContainers } from '../docker'
import { dockerode } from '../dockerClient'
import { narrowerRoot, rootInside, rootRefusal, type InsideRoot, type OwnFolder } from '../dockerFilter/ownFolders'
import { resumingOf } from '../hold'
import { noteBarred, readMoving, setProblem } from './moveState'
import { mountRootsNow, stackOfFiles } from './ownFolders'
import { isPaused } from './pausedList'
import { rewriteSandboxFile } from '../sandboxFs'

/** At the start: which folders of HOST_MOUNT_ROOTS are not taken and why, and which are mounted from another one there */
export async function sayRefusedRoots(): Promise<void> {
  const { inside, refused } = await mountRootsNow()
  for (const r of refused) console.warn(`WARNING: HOST_MOUNT_ROOTS: ${rootRefusal(r)}. A sandbox that has a folder from there runs on with it, but cannot be made anew until the folder is named or unmounted`)
  for (const r of inside) console.log(`HOST_MOUNT_ROOTS: ${rootInside(r)}`)
}

/** What a round asked Docker for already */
export interface Asked { stack?: () => Promise<string>; own?: () => Promise<OwnFolder[]> }

/** Where a volume is bound from; null: there is none of that name */
async function deviceOfVolume(name: string): Promise<unknown> {
  try { return (await dockerode().getVolume(name).inspect()).Options?.device ?? null } catch (err) {
    if ((err as { statusCode?: number } | null)?.statusCode === 404) return null
    throw err
  }
}

/** The folder that one of these volumes is, although it is mounted from a wider one of HOST_MOUNT_ROOTS now (narrowerRoot). Null: none is. Throws when Docker does not tell */
export async function insideRootOf(volumes: string[], asked: Asked = {}): Promise<InsideRoot | null> {
  const named = hostMountRoots()
  if (!named.length || !volumes.some(v => /_host_[0-9a-f]{12}$/.test(v))) return null
  return narrowerRoot(volumes, { stack: await (asked.stack ?? stackOfFiles)(), named, now: () => mountRootsNow(asked.own), device: deviceOfVolume })
}

/** The volumes of host folders that a compose file names */
export const hostVolumesIn = (text: string): string[] => text.match(/[\w.-]+_host_[0-9a-f]{12}/g) ?? []

type Containers = Awaited<ReturnType<typeof projectContainers>>

/** Its containers have a folder that is mounted from a wider one of HOST_MOUNT_ROOTS now: they are not started again. Throws when Docker does not tell */
export const barredBy = (list: Containers, asked?: Asked): Promise<InsideRoot | null> =>
  insideRootOf(list.flatMap(c => c.mounts ?? []).flatMap(m => m.Type === 'volume' && m.Name ? [m.Name] : []), asked)

/** It ran, or was to run, when its containers were found barred: it was stopped for being made anew, or for a backup, or with the whole server */
export const wasToRun = (name: string): boolean => readMoving()[name] === 'running' || resumingOf(name)?.wasRunning === true || isPaused(name)

/** Notes that it is not started as it is, for its page and for the round after that is put right. Returns what to do */
export function keepBarred(name: string, why: string, { root, by }: InsideRoot): string {
  if (wasToRun(name)) noteBarred(name)
  const until = `It does not start until then: its containers are from when ${root} was mounted by itself, and HOST_MOUNT_ROOTS has ${by} now, which it is mounted from. Put that right and start the sandbox; or name the folders one by one in HOST_MOUNT_ROOTS in place of ${by}, ${root} among them, and restart Purgatorium`
  setProblem(name, { why: `This sandbox was not made anew for this version of Purgatorium: ${why}. ${until}`, state: 'kept' })
  return until
}

/**
 * The last look before containers that are there are started, or are made from the file as it is, whatever was found
 * before: throws when they are barred, and when Docker does not tell. Its next start looks closer. why: why it was not made anew
 */
export async function assertMayStart(name: string, why = 'Docker did not answer when it was looked at'): Promise<void> {
  if (!hostMountRoots().length) return
  const list = await projectContainers(name), barred = await barredBy(list)
  if (barred) throw new Error(`${why}. ${keepBarred(name, why, barred)}`)
  if (list.some(c => c.service === 'sandbox')) return
  let text = ''
  try { text = fs.readFileSync(`${sandboxDir(name)}/docker-compose.yml`, 'utf8') } catch { /* compose says so */ }
  const named = await insideRootOf(hostVolumesIn(text))
  if (named) throw new Error(`${why}, and its docker-compose.yml is from when ${named.root} was mounted by itself, which is mounted from ${named.by} now: start it again`)
}

/**
 * A sandbox's host folder is mounted from the volume of the root that held it when it was added. With HOST_MOUNT_ROOTS
 * changed that volume may be gone, or a wider root holds the folder: the compose file gets that one's. Only the
 * file: the container is made anew from it (subpathMigration.ts). Returns the sandboxes changed.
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
      const next = withMounts(text, mounts, { stack: stack ??= await stackOfFiles(), roots })
      // A change of the mounts only, never of the file's layout
      if (JSON.stringify(mountForms(next)) === JSON.stringify(mountForms(text))) continue
      rewriteSandboxFile(file, next)
      changed.push(name)
      console.log(`[mounts] ${name}: its host folders are mounted from the folders HOST_MOUNT_ROOTS has now`)
    } catch (err) { console.error(`[mounts] ${name} failed:`, err instanceof Error ? err.message : err) }
  }
  return changed
}
