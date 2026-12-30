import fs from 'fs'
import path from 'path'
import yaml from 'js-yaml'
import { composeCreate, composeUp, startUnderWay } from '../compose'
import { assertFilesThere } from '../composeFiles'
import { getSandboxState } from '../docker'
import { dockerode } from '../dockerClient'
import { IMAGE_REF } from '../dockerFilter/imageRef'
import { modeOf } from '../dockerFilter/p9mProxy'
import { hasGateway } from '../egress/compose'
import { assertEnvoyFile } from '../egress/envoyFile'
import { egressStatus } from '../egress/gateways'
import { readNote } from '../egress/moveNote'
import { holdIn, resumingIn } from '../hold'
import { lockIn } from '../lock'
import { removeProjectContainers } from '../project'
import { isRemoving } from '../removing'
import { listSandboxDirs, sandboxDir } from '../sandboxPaths'
import { keepLastPrune } from '../sleepPrune'
import { anyStartOf, claimStart } from '../startClaim'
import { createsUnderWay, isCreating, markWoken } from './busy'
import { announceStarted } from './events'
import { fileTurn, movingDone, noteMoving, readMoving, settled } from './moveState'
import { notMadeAgain } from './notMadeAgain'
import { assertMountsAllowed } from './ownFolders'
import { isPaused, pausing } from './pausedList'
import { foldersGone } from './refusedStarts'
import { noteAsleep } from './remadeAsleep'
import { assertOwnHolder } from './systemBase'
import { assertWouldBeMade, filterHost } from './wouldBeRefused'

/**
 * Containers from before docker-filter made them by their images' ids (dockerFilter/imageRef.ts). With Docker's
 * containerd image store each of them costs every list of containers some 0.03 s, asleep or not: hundreds of sleeping
 * sandboxes kept a server busy although nobody used it. A wake starts the same container again, so only what is made
 * anew gets quicker: that is done here for those that sleep, in the background, one after another. One that runs gets
 * its turn once it sleeps.
 */

const PROJECT = 'com.docker.compose.project', SERVICE = 'com.docker.compose.service'
const STOPPED = ['exited', 'created', 'dead']
const BETWEEN_MS = 2_000, AGAIN_MS = 60 * 60_000
const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err))
type Host = ReturnType<typeof filterHost>
type Wait = (ms: number) => Promise<void>
const sleep: Wait = ms => new Promise(resolve => { setTimeout(resolve, ms).unref() })

/** Made anew, or not to be had, since this process began: none is taken twice */
const done = new Set<string>()
/** Why one was left, as it was said last */
const said = new Map<string, string>()
export function resetForTests(): void { done.clear(); said.clear() }

/** Whether new containers would be quicker to list: an older image store looks nothing up, and only the rules make them by id */
async function helps(): Promise<boolean> {
  if (modeOf(process.env.DOCKER_RULES) !== 'enforce') return false
  const { DriverStatus } = await dockerode().info() as { DriverStatus?: [string, string][] | null }
  return (DriverStatus ?? []).some(([key, value]) => key === 'driver-type' && value.startsWith('io.containerd.snapshotter.'))
}

const containersOf = (label: string) => dockerode().listContainers({ all: true, filters: { label: [label] } })

async function withOldOnes(): Promise<string[]> {
  const old = new Set((await containersOf(PROJECT)).filter(c => c.Labels[IMAGE_REF] === undefined).map(c => c.Labels[PROJECT]))
  return listSandboxDirs().map(s => s.name).filter(name => old.has(name))
}

/** What is being done with it, or is to be done first; null: nothing */
async function inTheWay(name: string, dir: string, composePath: string): Promise<string | null> {
  if (isRemoving(name) || isCreating(name) || startUnderWay(composePath)) return 'being started, created or deleted'
  if (holdIn(dir) || resumingIn(dir)) return 'held for a backup or a restore'
  if (lockIn(dir)?.asleep) return 'locked'
  // Its start comes, and with it what its folder says of it
  if (isPaused(name) || readMoving()[name] || readNote(dir)) return 'still to be started, or made anew for another change'
  const never = notMadeAgain(name)
  if (never) return `its containers could not be made again: ${never}`
  const state = await getSandboxState(name)
  if (state && state.status !== 'exited' && state.status !== 'created') return 'it runs'
  return state?.error ? 'its last start failed' : null
}

/** Throws when they could not be made again from this file: a wake would then find none, while it can start the old ones */
async function assertComeBack(name: string, dir: string, composePath: string, host: Host): Promise<void> {
  await assertOwnHolder(name)
  assertEnvoyFile(composePath)
  assertFilesThere(composePath)
  const text = fs.readFileSync(composePath, 'utf8'), doc = yaml.load(text) as { services: Record<string, { image?: string }> }
  await assertMountsAllowed(name, text)
  // By docker-filter's own rules: one of an earlier release may have an image that is let through only while it is there
  await assertWouldBeMade(name, dir, text, host)
  if (hasGateway(doc) && egressStatus() !== 'active') throw new Error('the egress firewall is not up, which its gateway needs')
  const { services } = doc
  for (const image of new Set(Object.values(services).flatMap(s => s.image ?? []))) {
    await dockerode().getImage(image).inspect().catch(err => { throw new Error(`its image ${image} is not there: ${messageOf(err)}`) })
  }
}

const isRunning = (err: unknown): boolean => (err as { statusCode?: number }).statusCode === 409

type Containers = Awaited<ReturnType<typeof containersOf>>

/** Its old ones go, the new ones come. Null: done. Else why nothing was touched */
async function replace(name: string, dir: string, composePath: string, list: Containers): Promise<string | null> {
  let gone = 0
  for (const c of list) {
    try { await dockerode().getContainer(c.Id).remove(); gone++ } catch (err) {
      if (!gone) return isRunning(err) ? 'it runs' : messageOf(err)
      if (!isRunning(err)) throw err
      // Someone is there: it is to run, not to stay half awake
      await composeUp(composePath)
      markWoken(name)
      announceStarted(name, dir)
      return null
    }
  }
  if (!isRemoving(name)) await composeCreate(composePath) // a delete since: nothing is brought back
  return null
}

/** Null: made anew, still stopped. Else why it was left as it is */
async function renew(name: string, dir: string, host: Host): Promise<string | null> {
  const composePath = path.join(dir, 'docker-compose.yml')
  // Also one by hand, which goes on beside another's claim
  if (anyStartOf(name)) return 'being started'
  // A visit meanwhile waits for it (the waiting page) instead of starting what is on its way out
  const claim = claimStart(name)
  if (!claim) return 'being started'
  try {
    return await fileTurn(name, async () => {
      let list: Containers
      try {
        const why = await inTheWay(name, dir, composePath)
        if (why) return why
        await assertComeBack(name, dir, composePath, host)
        list = await containersOf(`${PROJECT}=${name}`)
      } catch (err) { return messageOf(err) }
      // Not all of them sleep with it (kata's dns): made anew, such a one would not run at the next wake. Its deep sleep does it
      if (list.some(c => !STOPPED.includes(c.State))) return 'a container beside it runs'
      await keepLastPrune(name)
      await noteAsleep(dir)
      // The sandbox's own first, and none by force: Docker refuses one that Sablier has started since
      list.sort((a, b) => Number(b.Labels[SERVICE] === 'sandbox') - Number(a.Labels[SERVICE] === 'sandbox'))
      // Cut short from here on, Purgatorium's next start makes them (subpathMigration.ts)
      noteMoving(name, 'stopped')
      try {
        const why = await replace(name, dir, composePath, list)
        movingDone(name)
        return why
      } catch (err) {
        // With some of them only it would read as asleep, and its wake would start what is not there: without any it is as
        // in deep sleep. Where they do not go either, its next start looks at the note
        settled.delete(name)
        await removeProjectContainers(name).then(() => movingDone(name), e => console.error(`[containers] ${name}: what was made of them could not be removed:`, messageOf(e)))
        throw err
      }
    })
  } finally { claim.release() }
}

/** One look at all of them; how many are left for the next one */
export async function renewOldContainers(wait: Wait = sleep): Promise<number> {
  if (foldersGone() || !await helps()) return 0
  const names = (await withOldOnes()).filter(name => !done.has(name))
  const host = filterHost()
  let made = 0, left = 0
  for (const [i, name] of names.entries()) {
    // It can wait, a user cannot
    while (createsUnderWay()) await wait(BETWEEN_MS)
    // The whole server is being stopped
    if (pausing()) return left + names.length - i
    const dir = sandboxDir(name)
    if (!dir) continue
    try {
      const why = await renew(name, dir, host)
      if (why === null) { done.add(name); made++; await wait(BETWEEN_MS); continue }
      left++
      if (said.get(name) !== why) console.log(`[containers] ${name}: keeps its older containers for now: ${why}`)
      said.set(name, why)
    } catch (err) {
      // Its data is in its folder and its volumes: without containers it is as in deep sleep
      done.add(name)
      console.error(`[containers] ${name}: its containers were not made anew, its next wake makes them:`, messageOf(err))
    }
  }
  if (made) console.log(`[containers] ${made} sleeping sandboxes have new containers, which Docker lists faster${left ? `; ${left} are left for later` : ''}`)
  return left
}

/** From the executor's start on, until there is none left */
export function startOldContainers(): void {
  const look = async (): Promise<void> => {
    let left = 1
    try { left = await renewOldContainers() } catch (err) { console.error('[containers] the older containers could not be looked at:', messageOf(err)) }
    if (left) setTimeout(() => void look(), AGAIN_MS).unref()
  }
  void look()
}
