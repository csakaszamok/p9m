import fs from 'node:fs'
import path from 'node:path'
import { runtimeAllowed } from '../../allowedRuntimes'
import { syncFolder, syncTreeNow, writeFileDurable } from '../../atomicWrite'
import { memoryTooSmall } from '../../capacity'
import { runtimeMissing } from '../../defaultRuntime'
import { listManagedContainers } from '../../docker'
import { dockerode } from '../../dockerClient'
import { sandboxesVolume } from '../../dockerFilter/volumeNames'
import { forgetGateways } from '../../egress/gateways'
import { rawNameOf, sandboxName } from '../../naming'
import { listProjectVolumes, removeProjectContainers, removeVolume } from '../../project'
import { isRemoving, removeOnce } from '../../removing'
import { MADE_FOR_NOBODY, NOBODY } from '../../sandboxIdentity'
import { existingRawNames, freeRawName } from '../../sandboxNames'
import { allSandboxDirs, forgetSandboxDir, isNobodys, POOL_DIR, POOL_MARKER, sandboxDir, sandboxesDir, sandboxesMounted, whoseAre } from '../../sandboxPaths'
import { creatingDone, isCreating, markCreating } from '../busy'
import { removeLeftHolders } from '../holders'
import { refuseOthersName, wasNobodys } from '../nameOwners'
import { ownStack } from '../ownFolders'
import { assertFoldersThere } from '../refusedStarts'
import { CleaningUpError, pendingRemoval } from '../removals'
import { makeSandbox } from '../sandboxOps'
import { writeAuthorizedKeys } from '../sshKeys'
import { cleanUnusedBases, hasSystemVolume, removeHolder, removeSystemVolume } from '../systemBase'
import { poolSpec } from './spec'

const STATES = ['filling', 'ready', 'claimed', 'dropping'] as const

/**
 * One ready sandbox of the pool: made for nobody, and taken away whole. While its marker is there it is nobody's
 * (services/sandboxPaths.ts), so the marker is in its folder before that has its name, and goes last.
 */
export interface Marker { state: typeof STATES[number]; key: string; madeAt: string; failures?: number; error?: string }

/** Taken by a hand-out (give.ts), for as long as this process lives: none is ever given twice */
export const claimed = new Set<string>()
/** Those whose hand-out is under way: nobody else may take them apart */
export const handing = new Set<string>()

const READY_WITHIN_S = 120
const poolDir = () => `${sandboxesDir()}/${POOL_DIR}`
const messageOf = (err: unknown): string => err instanceof Error ? err.message : String(err)

/** null: there is none, or it cannot be read. The sandbox is nobody's then too, unless its file names an owner. */
export function readMarker(dir: string): Marker | null {
  try {
    const m = JSON.parse(fs.readFileSync(`${dir}/${POOL_MARKER}`, 'utf8')) as Marker | null
    return m && STATES.includes(m.state) ? m : null
  } catch { return null }
}

/** A marker is there but says nothing (a damaged file, a disk's error), and its file names an owner: it may be theirs */
export function markerUnclear(name: string, dir: string): boolean {
  if (!fs.existsSync(`${dir}/${POOL_MARKER}`) || readMarker(dir)) return false
  const owner = whoseAre([name]).get(name)?.said?.owner
  return owner !== undefined && owner !== NOBODY
}

/**
 * Without its marker, but it was given: only its file does not say to whom (changed by hand). Not known counts as given,
 * and so does a marker that cannot be read beside an owner's name. Such a one is never the pool's to remove.
 */
export function wasGiven(name: string, dir: string): boolean {
  if (fs.existsSync(`${dir}/${POOL_MARKER}`)) return markerUnclear(name, dir)
  if (fs.existsSync(`${dir}/incarnation`)) return true
  try { return !wasNobodys(rawNameOf(name) ?? name) } catch { return true }
}

export function writeMarker(dir: string, m: Marker): void {
  fs.statSync(dir) // one that is gone is not made again by the write
  writeFileDurable(`${dir}/${POOL_MARKER}`, `${JSON.stringify(m)}\n`)
}

/** Its folder, with its marker from the moment it has the sandbox's name */
export function newPoolDir(name: string, key: string): string {
  const fresh = `${poolDir()}/.new-${name}`, dir = `${poolDir()}/${name}`
  fs.rmSync(fresh, { recursive: true, force: true })
  fs.mkdirSync(poolDir(), { recursive: true })
  fs.mkdirSync(fresh, { mode: 0o700 })
  writeMarker(fresh, { state: 'filling', key, madeAt: new Date().toISOString() })
  fs.renameSync(fresh, dir)
  syncFolder(poolDir())
  return dir
}

/** Null once every container of it runs and its tunnel is up (socat's health); else what is missing */
export async function notReadyWhy(name: string): Promise<string | null> {
  try {
    const all = (await dockerode().listContainers({ all: true, filters: { label: [`com.docker.compose.project=${name}`] } }))
      .map(c => ({ service: c.Labels['com.docker.compose.service'] ?? '?', runs: c.State === 'running', status: c.Status }))
    const ok = all.every(c => c.runs) && all.some(c => c.service === 'socat' && c.status.includes('(healthy)'))
    return ok ? null : all.map(c => `${c.service}: ${c.status}`).join(', ') || 'it has no containers'
  } catch (err) { return messageOf(err) }
}

export async function untilReady(name: string): Promise<void> {
  const end = Date.now() + READY_WITHIN_S * 1000
  for (;;) {
    const why = await notReadyWhy(name)
    if (why === null) return
    if (Date.now() >= end) throw new Error(`${name} is not ready after ${READY_WITHIN_S} s: ${why}`)
    await new Promise(resolve => setTimeout(resolve, 1000))
  }
}

/** Makes one of the server's defaults, and answers its name once it can be given. Nothing of it is left when that fails. */
export async function makeReady(key: string): Promise<string> {
  // Before its folder is: a missing opt/sandboxes with a folder in it would look like one that is there
  assertFoldersThere('No sandbox is made')
  if (!sandboxesMounted()) throw new Error('opt/sandboxes is not mounted from the host: no sandbox is made for the pool')
  const taken = existingRawNames(await listManagedContainers({ fresh: true, nobodys: true }))
  // Nor one that was given once: it could not be given again
  for (const n of claimed) taken.add(rawNameOf(n) ?? n)
  const rawName = freeRawName(taken)
  if (!rawName) throw new Error('No free sandbox name was found')
  const { runtime, template, limits } = await poolSpec()
  // What a create through the web is refused for
  const no = !runtimeAllowed(runtime) ? `the runtime ${runtime} is not in ALLOWED_RUNTIMES` : memoryTooSmall(runtime, limits.memory) ?? await runtimeMissing(runtime)
  if (no) throw new Error(no)
  const name = sandboxName(rawName), began = Date.now()
  refuseOthersName(rawName, NOBODY)
  if (pendingRemoval(name)) throw new CleaningUpError(name)
  if (!markCreating(name)) throw new Error(`Sandbox already exists: ${name}`)
  try {
    const dir = newPoolDir(name, key)
    try {
      // The file has to be there for its container to start; no key opens it
      await makeSandbox({ rawName, dir, owner: NOBODY, template, runtime, limits, innerStack: false }, async () => { writeAuthorizedKeys(name, [], path.posix.dirname(dir)) })
      await untilReady(name)
      const m = readMarker(dir)
      if (m?.state !== 'filling') throw new Error(`${name} was taken away while it was made`)
      // All of it on the disk by then: the hand-out syncs only what it writes
      syncTreeNow(dir)
      writeMarker(dir, { ...m, state: 'ready' })
    } catch (err) {
      await dropPoolSandbox(name).catch(e => console.error(`[pool] ${name}: not all of it could be removed:`, messageOf(e)))
      throw err
    }
  } finally { creatingDone(name) }
  console.log(`[pool] ${name} is ready, after ${Math.round((Date.now() - began) / 1000)} s`)
  return name
}

/** What a make or a removal that was cut short left beside the sandboxes' folders: nothing in Docker belongs to it */
export function clearLeftFolders(): void {
  let names: string[] = []
  try { names = fs.readdirSync(poolDir()) } catch { return }
  for (const n of names) if (/^\.(new|gone)-/.test(n)) fs.rmSync(`${poolDir()}/${n}`, { recursive: true, force: true })
}

const networksOf = async (name: string) => dockerode().listNetworks({ filters: { label: [`com.docker.compose.project=${name}`] } })

/** Everything of it in Docker. By label, never by its compose file: that may be missing or half written */
async function takeApart(name: string): Promise<void> {
  await removeHolder(name)
  await removeProjectContainers(name)
  for (const n of await networksOf(name)) await dockerode().getNetwork(n.Id).remove()
  for (const volume of await listProjectVolumes(name)) await removeVolume(volume)
  await removeSystemVolume(name)
  const containers = await dockerode().listContainers({ all: true, filters: { label: [`com.docker.compose.project=${name}`] } })
  const left = [...containers.map(() => 'a container'), ...(await networksOf(name)).map(() => 'a network'), ...await listProjectVolumes(name), ...(await hasSystemVolume(name) ? ['its system volume'] : [])]
  if (left.length) throw new Error(`still there: ${left.join(', ')}`)
}

/**
 * Takes one that is nobody's away: no archive, as it holds nothing of anybody's. Its folder stays, with its marker, until
 * Docker has nothing of it, so its name, its network's addresses and the marker's error stay known. Throws what could
 * not be removed; called again it goes on from there.
 */
export async function dropPoolSandbox(name: string): Promise<void> {
  await removeOnce(name, async () => {
    const dir = sandboxDir(name), gone = `${poolDir()}/.gone-${name}`
    if (handing.has(name)) throw new Error(`${name} is being given: it is not removed`)
    if (dir && (!isNobodys(name) || wasGiven(name, dir))) throw new Error(`${name} is somebody's: the pool does not remove it`)
    if (dir) {
      const m: Marker = { key: '', madeAt: new Date().toISOString(), ...readMarker(dir), state: 'dropping' }
      try { writeMarker(dir, m) } catch (err) {
        // On a full disk too, where its removal makes room. The marker that is there keeps it nobody's until its folder goes
        if (!readMarker(dir)) throw err
        console.error(`[pool] ${name}: its marker could not be changed, it is removed all the same:`, messageOf(err))
      }
      try {
        await takeApart(name)
        fs.rmSync(gone, { recursive: true, force: true })
        // First out of its name, whole: a removal in place could take the marker before the rest
        fs.renameSync(dir, gone)
        syncFolder(poolDir())
      } catch (err) {
        try { writeMarker(dir, { ...m, failures: (m.failures ?? 0) + 1, error: messageOf(err) }) } catch (e) { console.error(`[pool] ${name}: its failed removal was not noted:`, messageOf(e)) }
        throw err
      }
      forgetSandboxDir(name)
      forgetGateways()
      // Its base, if no other sandbox uses it
      void removeLeftHolders().then(() => cleanUnusedBases()).catch(err => console.error('[base] clean-up failed:', messageOf(err)))
    }
    fs.rmSync(gone, { recursive: true, force: true })
    return ''
  })
}

const toldStray = new Set<string>()

/**
 * Ready ones whose folder was removed by hand: their containers go, so that they do not run for ever. Their volumes
 * stay, and the log names them: the label is of a given one's containers too, for life, and only the name's record
 * tells the two apart. Any doubt keeps the containers as well. Never while opt/sandboxes is empty (its disk may be
 * missing), nor another Purgatorium's.
 */
export async function removeStrays(): Promise<void> {
  const stack = await ownStack()
  if (!stack) return
  const files = sandboxesVolume(stack)
  const found = (await dockerode().listContainers({ all: true, filters: { label: [MADE_FOR_NOBODY] } }))
    .filter(c => c.Mounts?.some(m => m.Type === 'volume' && m.Name === files)).map(c => c.Labels['com.docker.compose.project'] ?? '')
  for (const name of new Set(found)) {
    // Looked at for each one, after what was awaited: a create or a restore may have made its folder
    const folders = allSandboxDirs(), raw = rawNameOf(name)
    if (!folders.length) return
    if (raw === null || folders.some(s => s.name === name) || isCreating(name) || isRemoving(name) || pendingRemoval(name) || handing.has(name)) continue
    if (!wasNobodys(raw)) {
      if (!toldStray.has(name)) console.warn(`[pool] ${name} has no folder, but its name is somebody's: its containers and its data stay`)
      toldStray.add(name)
      continue
    }
    try {
      await removeOnce(name, async () => { await removeProjectContainers(name); return '' })
      const volumes = await listProjectVolumes(name)
      console.warn(`[pool] ${name} had no folder any more: its containers are removed${volumes.length ? `, its volumes stay: ${volumes.join(', ')}` : ''}`)
    } catch (err) { console.error(`[pool] ${name}, whose folder is gone: its containers could not be removed, it is tried again:`, messageOf(err)) }
  }
}
