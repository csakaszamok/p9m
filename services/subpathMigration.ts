import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'fs'
import path from 'path'
import yaml from 'js-yaml'
import { composeCreate, composeDown, composeStart, composeStop, composeUp, shellWithin } from './compose'
import { assertFilesThere, hostPathsIn, namesAnotherFolder } from './composeFiles'
import { dockerDiskFree } from './diskFree'
import { containersByProject, getSandboxState, projectContainers, resolveHostSandboxesDir } from './docker'
import { dockerode } from './dockerClient'
import { rootsBeside, type OwnFolder } from './dockerFilter/ownFolders'
import { sameDevice } from './dockerFilter/ownVolumes'
import { modeOf } from './dockerFilter/p9mProxy'
import { sandboxesVolume } from './dockerFilter/volumeNames'
import { hasGateway } from './egress/compose'
import { egressPendingWhy, egressStatus, firewallOn, forgetGateways } from './egress/gateways'
import { wasOf } from './egress/migration'
import { MOVE_FILE } from './egress/state'
import { isCreating, markWoken } from './executor/busy'
import { serial } from './executor/egress'
import { applyMode } from './executor/egressFiles'
import { announceStarted, announceStopped } from './executor/events'
import { lookAtFolder, noRootWords, rememberLooks, type Look } from './executor/hostFolders'
import { barredBy, hostVolumesIn, insideRootOf, keepBarred, wasToRun } from './executor/hostRoots'
import { asking, clearProblem, fileTurn, isBarred, isKept, isRoundAhead, isUnanswered, movingDone, noteBarred, noteMoving, readMoving, roundAhead, setProblem, settled, type Ran } from './executor/moveState'
import { nameNotMadeAgain } from './executor/notMadeAgain'
import { dropInner } from './executor/innerLink'
import { heldElsewhere, OF_ANOTHER } from './executor/otherInstall'
import { assertMountsAllowed, ownFolders, stackOfFiles } from './executor/ownFolders'
import { addPaused, pausing, readPaused } from './executor/pausedList'
import { assertOwnHolder, baseOfPin, beginMove, copiesInUse, copyInUse, copyOldSystem, dropOldSystem, ensureHolder, makeOverlays, oldSystemBytes, putBackWhole, RenamedError, undoMove } from './executor/systemBase'
import { assertWouldBeMade, filterHost, refusedBy } from './executor/wouldBeRefused'
import { assertNotHeld, HeldError, heldMeanwhile, holdIn, resumingIn, skipHeld } from './hold'
import { wakeAfterHold } from './holdWrite'
import { hostMountRoots, readMounts } from './hostMounts'
import { imagesThisHostRuns } from './imageMigration'
import { lockIn } from './lock'
import { forgetRefusal, noteBarredStart } from './mountRefusal'
import { isDindText, runtimeImages } from './networkMigration'
import { isRemoving } from './removing'
import { readSandboxFileIfAny, writeSandboxFileAtomic } from './sandboxFs'
import { listSandboxDirs, sandboxDir, sandboxesDir } from './sandboxPaths'
import { formatBytes } from './resources'
import { noteAsleep } from './executor/remadeAsleep'
import { keepLastPrune } from './sleepPrune'
import { claimStart } from './startClaim'
import { madeBefore, oldOverlays, withSubpaths, type Form } from './subpathForm'

/**
 * Every sandbox made before 0.26 is made anew once: its files and host folders as subpaths, since docker-filter takes no
 * path of the host any more. At the executor's start, one at a time, those that run first; one that is started meanwhile
 * is moved by that start. What could keep it from coming back is looked at before anything of it is touched: such a
 * sandbox keeps its file and its containers, runs on, and is named in the log and in the list with what to do.
 */

const COMPOSE = 'docker-compose.yml'
const messageOf = (err: unknown) => err instanceof Error ? err.message : String(err)
/** For the log, which only the admin reads: with the names of others' sandboxes */
const forLog = (err: unknown): string => (err as { log?: string } | null)?.log ?? messageOf(err)
/** Each compose call of a move, its images being there: a stop's grace is 4 minutes at most. One that hangs keeps no other waiting for good */
const STEP_MS = 10 * 60_000
const docker = (args: string[], timeout = 0) => promisify(execFile)('docker', args, { timeout })

/** It was not touched: its old containers, if it has any, can be started as they are */
export class NotMovedError extends Error {
  /** renamed: nor can those be started (RenamedError); barred: nor may they be, for a volume they have (barredBy); unanswered: since Docker did not answer, to the move or to whether those may be started */
  constructor(message: string, readonly log = message, readonly renamed = false, readonly barred = false, readonly unanswered = false) { super(message) }
}

/** What is asked of Docker once for a whole round */
class Round {
  private once = new Map<string, Promise<unknown>>()
  constructor(readonly look: Look = lookAtFolder) {}
  private ask<T>(key: string, work: () => Promise<T>): Promise<T> {
    let p = this.once.get(key) as Promise<T> | undefined
    if (!p) { p = asking(work()); this.once.set(key, p); p.catch(() => this.once.delete(key)) }
    return p
  }
  private pulls = new Map<string, Promise<unknown>>()
  /** One that cannot be had is not asked for again: every sandbox would wait for the same registry */
  pulled(image: string): Promise<unknown> {
    let p = this.pulls.get(image)
    if (!p) {
      p = dockerode().getImage(image).inspect().catch(() => docker(['pull', '-q', image], 15 * 60_000))
      this.pulls.set(image, p); p.catch(() => {})
    }
    return p
  }
  stack = () => this.ask('stack', stackOfFiles)
  projects = () => this.ask('projects', containersByProject)
  filter = () => this.ask('filter', async () => filterHost())
  own = (): Promise<OwnFolder[]> => this.ask('own', ownFolders)
  /** /opt/sandboxes without HOST_SANDBOXES_DIR is "cannot tell" */
  host = () => this.ask('host', async () => { const h = await resolveHostSandboxesDir(); return h === '/opt/sandboxes' && !process.env.HOST_SANDBOXES_DIR ? null : h })
  images = () => this.ask('images', () => imagesThisHostRuns(runtimeImages()))
  async form(text: string, dir: string): Promise<Form> {
    const own = readMounts(text).length ? await this.own() : null, named = hostMountRoots()
    return {
      own: dir.slice(sandboxesDir().length + 1), stack: await this.stack(), roots: own ? rootsBeside(named, own).roots : [], images: {},
      enforce: modeOf(process.env.DOCKER_RULES) === 'enforce', noGateway: !firewallOn(), ...(own ? { noRoot: (h: string) => noRootWords(h, { roots: named, own }) } : {}),
    }
  }
}

export { roundAhead }

/** Purgatorium's own project, asked once: it is the same for as long as this runs. Null: Docker does not say now */
let ownStack: string | undefined
async function stackNow(): Promise<string | null> {
  try { return ownStack ??= await stackOfFiles() } catch { return null }
}

/** Its volumes of files and host folders are those of another project: put back from an archive of one, or this one was renamed */
async function ofAnotherStack(text: string): Promise<boolean> {
  if (!/p9m_(files|host_)/.test(text)) return false
  const volumes = Object.values((yaml.load(text) as { volumes?: Record<string, { external?: unknown; name?: unknown } | null> } | null)?.volumes ?? {})
  const names = volumes.filter(v => v?.external).map(v => String(v!.name)).filter(n => /_sandboxes$|_host_[0-9a-f]{12}$/.test(n))
  const stack = names.length ? await stackNow() : null
  return stack !== null && names.some(n => n !== sandboxesVolume(stack) && !n.startsWith(`${stack}_host_`))
}

/** Its file was changed for the folders of HOST_MOUNT_ROOTS (executor/hostRoots.ts) and its containers not, or neither could be */
const ofOtherRoots = async (name: string, text: string): Promise<boolean> =>
  text.includes('_host_') && (madeBefore(text, await projectContainers(name)) || await insideRootOf(hostVolumesIn(text)) !== null)

/** Whether a start has to look closer, told from its file, and from what kept it back before: that may be put right by now. Until the round is over also a new file may have old containers */
const mayNeed = async (name: string, text: string, own: string): Promise<boolean> =>
  isKept(name) || (settled.get(name) !== text && (isRoundAhead() || oldOverlays(text).length > 0 || hostPathsIn(text).size > 0 || namesAnotherFolder(text, own) || readMoving()[name] !== undefined || await ofAnotherStack(text) || await ofOtherRoots(name, text)))

const under = new Map<string, Promise<unknown>>()

export interface MoveOptions {
  /** The caller has the sandbox's start claim, and starts it: whatever it did, it runs afterwards */
  start?: boolean
  round?: Round
  /** Another change of the file in the same step (its mounts) */
  edit?: (text: string) => string
}

/**
 * One sandbox: made anew if it has to be, as it was: running, stopped, or without containers. 'held': left for later. Throws
 * NotMovedError when it was not touched, any other error once its containers are gone (it is started later).
 */
export async function moveSandbox(name: string, o: MoveOptions = {}): Promise<'moved' | 'nothing' | 'held'> {
  const dir = sandboxDir(name)
  if (!dir) return 'nothing'
  const read = () => fs.readFileSync(path.join(dir, COMPOSE), 'utf8')
  const own = dir.slice(sandboxesDir().length + 1)
  try { if (!o.edit && !o.round && !await mayNeed(name, read(), own)) return 'nothing' } catch { return 'nothing' }
  // One at a time: a start of the user's during the round waits for the round's
  while (under.has(name)) await under.get(name)!.catch(() => {})
  const work = (async () => {
    if (o.start) return await move(name, dir, o)
    if (skipHeld('subpaths', name, dir)) return 'held' as const
    // A start under way moves it itself
    const claim = claimStart(name)
    if (!claim || isRemoving(name) || isCreating(name)) { claim?.release(); console.log(`[subpaths] ${name}: being started, created or deleted, left as it is`); return 'held' as const }
    try { return await move(name, dir, o) } finally { claim.release() }
  })()
  under.set(name, work)
  try { return await work } finally { under.delete(name) }
}

/** What was made for its system folders goes, unless its file names it by now: the next try begins anew */
async function undoUnused(name: string, dir: string): Promise<void> {
  const dirs = oldOverlays(textNow(path.join(dir, COMPOSE)) ?? '')
  if (!dirs.length) return
  await undoMove(name, dirs).catch(err => console.warn(`[subpaths] ${name}: the volume made for its system folders stays for now: ${messageOf(err)}`))
}

/** Its file now; null: it is gone */
const textNow = (file: string): string | null => { try { return fs.readFileSync(file, 'utf8') } catch { return null } }

/** What was found of it, and what is to be written */
interface Plan { before: string; next: string; oldImage: string; want: Ran | 'none'; list: ProjectContainers; form: Form; system: OldSystem | null }
/** The system folders of a sysbox-vm sandbox made before 0.26, which go into its volume while it stands still */
interface OldSystem { own: string; dirs: string[]; bytes: number }
type ProjectContainers = Awaited<ReturnType<typeof projectContainers>>
/** Which containers there are, and whether it runs: not each state, which goes up and down by itself */
const shapeOf = (list: ProjectContainers): string => [wasOf(list), ...list.map(c => c.service).sort()].join()

const hasOwn = (list: ProjectContainers): boolean => list.some(c => c.service === 'sandbox')

/** Whether its old containers may be started again after all: not when Docker does not tell */
const mayRunAgain = (list: ProjectContainers): Promise<boolean> => barredBy(list).then(barred => barred === null, () => false)

/** list: its containers now; null: not known */
async function kept(name: string, err: unknown, list: ProjectContainers | null): Promise<NotMovedError> {
  const why = messageOf(err)
  let unanswered = isUnanswered(err)
  const barred = list && await barredBy(list).catch(() => { unanswered = true; return null })
  if (barred) {
    const until = keepBarred(name, why, barred)
    return new NotMovedError(`${why}. ${until}`, `${forLog(err)}. ${until}`, err instanceof RenamedError, true, unanswered)
  }
  // An earlier try was cut short with it stopped, or it did not start again
  const down = list !== null && readMoving()[name] === 'running' && wasOf(list) !== 'running'
  const until = list && !hasOwn(list) ? 'It cannot start until then'
    : down ? 'It ran, and its old containers are stopped now: a visit to its address wakes them. Until then its settings cannot be changed' : 'Until then it goes on with its old containers, and its settings cannot be changed'
  setProblem(name, { why: `This sandbox was not made anew for this version of Purgatorium: ${why}. ${until}. Once that is put right, restart the sandbox`, state: 'kept' })
  return new NotMovedError(why, forLog(err), err instanceof RenamedError, false, unanswered)
}

async function move(name: string, dir: string, o: MoveOptions): Promise<'moved' | 'nothing' | 'held'> {
  try {
    const did = await tryMove(name, dir, o)
    if (did === 'moved') await dropInner(name) // to the containers that are gone
    return did
  } finally { await undoUnused(name, dir) }
}

async function tryMove(name: string, dir: string, o: MoveOptions): Promise<'moved' | 'nothing' | 'held'> {
  const file = path.join(dir, COMPOSE), round = o.round ?? new Round()
  // Looking takes up to minutes (its images), in which its settings are changed or it is stopped: then once more
  for (let tries = 1; ; tries++) {
    const before = textNow(file)
    if (before === null) return 'nothing'
    let list: ProjectContainers | null = null
    try {
      list = await asking(projectContainers(name))
      const plan = await prepare(name, dir, before, list, o, round)
      if (typeof plan === 'string') return plan
      const did = await fileTurn(name, async () => {
        if (isRemoving(name) || textNow(file) === null) return 'held' as const
        if (o.start) assertNotHeld(file)
        else if (skipHeld('subpaths', name, dir)) return 'held' as const
        if (textNow(file) !== before || shapeOf(await asking(projectContainers(name))) !== shapeOf(plan.list)) return 'changed' as const
        return replace(name, dir, plan, round, o.start === true)
      })
      if (did !== 'changed') return did
      if (tries === 5) throw new Error('it was changed again and again while it was looked at')
    } catch (err) {
      if (err instanceof HeldError || err instanceof GoneError || err instanceof NotMovedError) throw err instanceof GoneError ? err.why : err
      const now = textNow(file)
      if (now === null || isRemoving(name)) return 'held'
      if (now !== before && tries < 5) continue
      throw await kept(name, err, list)
    }
    console.log(`[subpaths] ${name}: it was changed or stopped meanwhile, looked at again`)
  }
}

/** It fails with its containers gone: whoever asks gets `why` */
class GoneError extends Error { constructor(readonly why: Error) { super(why.message) } }

/** Whether it has to be made anew, and that it could be: nothing of it is touched */
async function prepare(name: string, dir: string, before: string, list: ProjectContainers, o: MoveOptions, round: Round): Promise<Plan | 'nothing' | 'held'> {
  if (isDindText(before)) {
    // docker-filter would let none be made: it runs, sleeps and wakes on the containers it has (notMovedWhy)
    if (o.edit) throw new NotMovedError('it was made with the removed dind runtime, so its container cannot be made again')
    return 'nothing'
  }
  const text = o.edit ? o.edit(before) : before
  const form = await round.form(text, dir), noted = readMoving()[name]
  const sealed = !o.start && lockIn(dir)?.asleep === true
  // Of a backup or a restore cut short: it ran, and runs again afterwards
  const hold = holdIn(dir) ?? resumingIn(dir)
  const want: Ran | 'none' = o.start ? 'running' : sealed && !list.length ? 'none' : noted ?? (hold?.wasRunning ? 'running' : wasOf(list))
  if (withSubpaths(text, form) === null && !madeBefore(text, list)) {
    // Its containers are as the file says, and may not be started: nothing Purgatorium writes there
    const byHand = await barredBy(list, round)
    if (byHand) throw new Error(`its docker-compose.yml names the volume of ${byHand.root}, which Purgatorium does not mount any more`)
    const there = wasOf(list)
    // Sablier started it since, and it sleeps again: not "still to be started", whose containers never ran
    const barred = isBarred(name), slept = there === 'stopped' && list.some(c => c.service === 'sandbox' && c.state === 'exited')
    // A create that failed may have made some of them only
    if (!noted || (allThere(text, list) && (o.start || there === noted || slept || barred))) {
      settled.set(name, before); clearProblem(name)
      // Its containers may be started again: the round does (startBarred)
      if (noted && !o.start && !(barred && there !== 'running')) movingDone(name)
      return 'nothing'
    }
    // Cut short after its containers were gone: they are made as they were
    console.log(`[subpaths] ${name}: an earlier start was stopped half way: its containers are ${noted === 'running' ? 'started' : 'made'} again`)
  }
  if (sealed && list.length) { console.log(`[subpaths] ${name}: locked and asleep, left for when it is unlocked`); return 'held' }
  if (o.start) assertNotHeld(path.join(dir, COMPOSE))
  // A start in a copied install: no round went before it (otherInstall.ts)
  if (list.length && heldElsewhere(await round.projects(), await round.stack(), [name]).size) throw new Error(OF_ANOTHER)
  const system = await systemToMove(name, dir, text, form)
  const oldImage = withSubpaths(text, { ...form, always: true })!
  const next = withSubpaths(text, { ...form, always: true, images: await round.images() })!
  return { before, next: await comesBack(name, dir, next, oldImage, want, round), oldImage, want, list, form, system }
}

/** Its base and its own volume, made while it still runs, and `form` told where they are; null: nothing is to be copied */
async function systemToMove(name: string, dir: string, text: string, form: Form): Promise<OldSystem | null> {
  const dirs = oldOverlays(text)
  if (!dirs.length) return null
  if (await putBackWhole(name, dirs)) { form.system = 'whole'; return null }
  // The copy of an earlier try that was cut short takes room that this one needs
  await undoMove(name, dirs)
  const base = await baseOfPin(dir, dirs), bytes = await oldSystemBytes(dir), free = await dockerDiskFree(true)
  if (free !== null && free < 2 * bytes) throw new Error(`its system folders (${formatBytes(bytes)}) are copied into a volume, which needs twice that free on the disk, and ${formatBytes(free)} is free`)
  form.system = await beginMove(name, base)
  return { own: form.own, dirs, bytes }
}

/** Why it could not be made anew even with this change of its file (without any mount); null: it could */
export async function stillKept(name: string, edit: (text: string) => string): Promise<string | null> {
  const dir = sandboxDir(name)
  if (!dir) return null
  while (under.has(name)) await under.get(name)!.catch(() => {})
  const work = (async () => {
    try { await prepare(name, dir, fs.readFileSync(path.join(dir, COMPOSE), 'utf8'), [], { edit }, new Round()); return null } catch (err) { return messageOf(err) } finally { await undoUnused(name, dir) }
  })()
  under.set(name, work)
  try { return await work } finally { under.delete(name) }
}

/** Its old containers go, its new ones come. 'held': a backup came in between, and what it was is noted: whoever comes next makes them. Throws NotMovedError with everything as it was, GoneError once they are gone */
async function replace(name: string, dir: string, { before, next: planned, oldImage, want, list, form, system }: Plan, round: Round, start: boolean): Promise<'moved' | 'held'> {
  const file = path.join(dir, COMPOSE)
  let next = planned
  const write = (text: string) => { writeSandboxFileAtomic(dir, COMPOSE, text, 0o644); forgetGateways() }
  const noted = readMoving()[name]
  try {
    // On the disk before its containers go: whoever comes after a power cut finds the new file and what it was
    if (want !== 'none') noteMoving(name, want)
    if (!system) { await noteInNewForm(name, dir, round, form); write(next) }
  } catch (err) { // a full disk
    if (!noted) try { movingDone(name) } catch { /* the same disk: the next round finds nothing to do for the note */ }
    throw err
  }
  if (system) {
    // Its file is the last to change: cut short before that, all of this is done anew, with what it wrote since. So its old
    // containers are gone by then, else one that Sablier starts would write where nobody looks any more
    const ran = noted === 'running' || wasOf(list) === 'running', mayRun = await mayRunAgain(list)
    try { await copySystem(name, file, system, list.some(c => c.service === 'sandbox'), ran) } catch (err) {
      const again = !ran || !list.length || (mayRun && await composeStart(file, shellWithin(STEP_MS).run).then(() => true, e => {
        if (e instanceof HeldError) { wakeAfterHold(name); return true } // a backup's: it starts it when it is done
        console.error(`[subpaths] ${name}: its old containers did not start again: ${messageOf(e)}`); return false
      }))
      if (again && list.length) movingDone(name)
      // The copy may have failed with its container gone already
      throw await kept(name, err, await projectContainers(name).catch(() => list))
    }
    try {
      if (list.length) await composeDown(file, { orphans: true, limitMs: STEP_MS })
      await dropOldOverlays(name, next)
      await noteInNewForm(name, dir, round, form)
      write(next)
      // Not left to its next start: a delete or a backup before that saves its system folders through them
      try { await makeOverlays(name) } finally { copyInUse(name) }
    } catch (err) { throw failed(name, err) }
  }
  const done = (): void => { movingDone(name); clearProblem(name); settled.set(name, next) }
  if (want === 'none') { await dropOldOverlays(name, next); done(); return 'moved' }

  if (want === 'running') markWoken(name) // its address shows the waiting page
  if (list.length && !system) {
    await keepLastPrune(name)
    await noteAsleep(dir)
    try { await composeDown(file, { orphans: true, limitMs: STEP_MS }) } catch (err) {
      const left = await projectContainers(name).catch(() => [])
      if (left.length === list.length) {
        // Nothing went: back to what it was, and what the take-down stopped is started
        write(before)
        const why = `its containers could not be taken down: ${messageOf(err)}`
        if (!await mayRunAgain(left)) throw await kept(name, new Error(why), left)
        if (want === 'running') await composeStart(file, shellWithin(STEP_MS).run).catch(e => console.error(`[subpaths] ${name}: its old containers did not start again: ${messageOf(e)}`))
        movingDone(name)
        setProblem(name, { why: `This sandbox was not made anew for this version of Purgatorium, since ${why}. Restart it to try again`, state: 'kept' })
        throw new NotMovedError(messageOf(err))
      }
      throw failed(name, err)
    }
  }
  try {
    if (isRemoving(name)) { movingDone(name); return 'held' } // a delete since: nothing is brought back
    await dropOldOverlays(name, next)
    const up = () => want === 'running' ? composeUp(file, 'missing', shellWithin(STEP_MS)) : composeCreate(file, shellWithin(STEP_MS).run)
    try { await up() } catch (err) {
      if (err instanceof HeldError || next === oldImage) throw err
      // The new image may be the reason: once more on the one it had, if that one may be made
      try { await wouldBeMade(name, dir, oldImage, round) } catch { throw err }
      console.warn(`[subpaths] ${name}: did not start on its new image (${messageOf(err)}): tried on the one it had`)
      await composeDown(file, { orphans: true, limitMs: STEP_MS })
      write(next = oldImage)
      await up()
    }
  } catch (err) {
    if (err instanceof HeldError) {
      if (want === 'running') wakeAfterHold(name)
      if (start) throw err
      heldMeanwhile('subpaths', name, err)
      return 'held'
    }
    throw failed(name, err)
  }
  done()
  if (want === 'running') { markWoken(name); announceStarted(name, dir) }
  return 'moved'
}

/** Its system folders into its volume, while it stands still. Throws when they are not all there, or not the last it wrote */
async function copySystem(name: string, file: string, { own, dirs, bytes }: OldSystem, containers: boolean, ran: boolean): Promise<void> {
  if (ran) markWoken(name)
  if (containers) await composeStop(file)
  const still = async () => { const s = await getSandboxState(name); return s && ['exited', 'created', 'dead'].includes(s.status) ? `${s.status} ${s.finishedAt}` : null }
  const stopped = containers ? await still() : null
  if (containers && !stopped) throw new Error('it could not be stopped, which the copy of its system folders needs')
  console.log(`[subpaths] ${name}: its system folders, ${formatBytes(bytes)}, are copied into its volume${ran ? '. It is away until that is done' : ''}`)
  await copyOldSystem(name, own, dirs)
  if (!containers) return
  await keepLastPrune(name)
  await noteAsleep(path.dirname(file))
  const woken = 'it was started while its system folders were copied'
  if (await still() !== stopped) throw new Error(woken)
  // Without force: Docker refuses one that runs, so none can write past this
  await docker(['rm', name], STEP_MS).catch(err => { throw new Error(/is running/.test(messageOf(err)) ? woken : `its container could not be removed: ${messageOf(err)}`) })
}

const allThere = (text: string, list: { service: string }[]): boolean =>
  Object.keys((yaml.load(text) as { services: object }).services).every(s => list.some(c => c.service === s))

/** Its containers are gone, its file is the new one: a start, or Purgatorium's next start, tries again */
function failed(name: string, err: unknown): GoneError {
  const rule = refusedBy(messageOf(err))
  if (rule) console.error(`[subpaths] ${name}: a fault of Purgatorium's own, please report it: docker-filter refuses a container that was found right by the same rules before the old one was taken down: ${rule}`)
  setProblem(name, { why: `This sandbox was made anew for this version of Purgatorium, but did not start: ${messageOf(err)}. Its data is there: start it once that is put right`, state: 'down' })
  return new GoneError(err instanceof Error ? err : new Error(messageOf(err)))
}

/** By docker-filter's own rules, unless it lets everything through */
async function wouldBeMade(name: string, dir: string, text: string, round: Round): Promise<void> {
  if (modeOf(process.env.DOCKER_RULES) === 'enforce') await assertWouldBeMade(name, dir, text, await round.filter())
}

/**
 * Before anything of it is touched: throws when its containers could not be made from this file. The file to take: the
 * one with the old image where the new one cannot be had.
 */
async function comesBack(name: string, dir: string, next: string, oldImage: string, want: Ran | 'none', round: Round): Promise<string> {
  const file = path.join(dir, COMPOSE)
  const never = nameNotMadeAgain(name)
  if (never) throw new Error(never)
  await assertOwnHolder(name) // first: one that is refused for anything else may still be restarted
  await assertMountsAllowed(name, next, { folders: round.own, stack: round.stack, look: round.look })
  await wouldBeMade(name, dir, next, round)
  if (want === 'none') return next
  const gated = hasGateway(yaml.load(next) as Record<string, unknown>)
  if (gated) {
    if (egressStatus() !== 'active') throw new Error(egressStatus() === 'pending' ? egressPendingWhy() : 'the egress firewall is on, but Purgatorium is not on egress-net, so its gateway could not be made (see check-host.sh)')
    await serial(name, () => applyMode(name))
  }
  assertFilesThere(file, undefined, next)
  // What its system folders stand on, while it still runs: a base that is gone is copied from its image
  await ensureHolder(name)
  const others = (await holdersElsewhere(round)).filter(p => p !== name)
  if (others.length) {
    const says = (who: string) => `the volume of opt/sandboxes still points to where the install folder was, since containers of ${who} use it: restart Purgatorium`
    // Another owner's sandboxes, maybe: their names are the admin's to read
    throw Object.assign(new Error(says("other sandboxes (named in p9m-executor's log)")), { log: says(others.join(', ')) })
  }
  try { await havePulled(next, round); return next } catch (err) {
    if (next === oldImage) throw err
    console.warn(`[subpaths] ${name}: its new image cannot be had (${messageOf(err)}): made anew on the one it has`)
    await wouldBeMade(name, dir, oldImage, round)
    await havePulled(oldImage, round)
    return oldImage
  }
}

/** While the sandbox still runs: a pull takes minutes. Images that every sandbox needs are asked for once */
async function havePulled(text: string, round: Round): Promise<void> {
  const services = (yaml.load(text) as { services: Record<string, { image?: unknown }> }).services
  for (const image of new Set(Object.values(services).map(s => s?.image).filter((i): i is string => typeof i === 'string'))) await round.pulled(image)
}

/** The projects whose containers hold the volume of opt/sandboxes while it points to another folder than now; [] when it is right */
async function holdersElsewhere(round: Round): Promise<string[]> {
  const volume = sandboxesVolume(await round.stack()), here = await round.host()
  let device: unknown
  try { device = (await dockerode().getVolume(volume).inspect()).Options?.device } catch { return [] } // docker-filter makes it
  if (here === null || typeof device !== 'string' || sameDevice(device, here, true)) return []
  return [...await containersByProject()].filter(([, list]) => list.some(c => c.mounts?.some(m => m.Type === 'volume' && m.Name === volume))).map(([p]) => p)
}

/**
 * The install folder was moved, or HOST_SANDBOXES_DIR changed: Docker keeps the volume of opt/sandboxes at the old place, and
 * docker-filter makes it anew only once no container uses it, a stopped one too. So all of them go, and the round that
 * follows makes them as they were (moving.json). Returns the names taken down.
 */
export async function leaveOldFolder(): Promise<string[]> {
  const round = new Round(), holders = await holdersElsewhere(round)
  if (!holders.length) return []
  const stuck = holders.filter(p => sandboxDir(p) !== null && nameNotMadeAgain(p))
  if (stuck.length) throw new Error(`the install folder has moved, but the containers of ${stuck.join(', ')} could not be made again, so no sandbox is taken down for it: move the folder back, copy ${stuck.length > 1 ? 'those' : 'that one'} to another name and delete the old`)
  const strangers = holders.filter(p => sandboxDir(p) === null)
  if (strangers.length) throw new Error(`the volume ${sandboxesVolume(await round.stack())} points to where the install folder was, and is used by containers that are not of a sandbox here (${strangers.join(', ')}): remove them, then restart Purgatorium`)
  console.warn(`[subpaths] the install folder has moved to ${await round.host()}: all ${holders.length} sandboxes that use its old place are taken down, then made anew one after another`)
  const gone: string[] = [], stay: string[] = []
  const takeDown = (name: string) => fileTurn(name, async () => {
    const list = await projectContainers(name), hold = holdIn(sandboxDir(name)!) ?? resumingIn(sandboxDir(name)!)
    const was = readMoving()[name] ?? (hold?.wasRunning ? 'running' : wasOf(list))
    if (was !== 'none') noteMoving(name, was)
    await keepLastPrune(name)
    await noteAsleep(sandboxDir(name)!)
    await composeDown(path.join(sandboxDir(name)!, COMPOSE), { orphans: true, limitMs: STEP_MS })
  })
  for (const name of holders) {
    // One that does not go down keeps the volume, and with it all of them: once more, then the rest all the same
    try { await takeDown(name).catch(err => { console.warn(`[subpaths] ${name}: not taken down (${messageOf(err)}): once more`); return takeDown(name) }); gone.push(name) } catch (err) {
      stay.push(name); console.error(`[subpaths] ${name}: its containers could not be taken down: ${messageOf(err)}`)
    }
  }
  if (stay.length) throw new Error(`the install folder has moved, but the containers of ${stay.join(', ')} could not be taken down. Until they are, no sandbox can start: remove them (docker rm -f), then restart Purgatorium. ${gone.length} others were taken down, and are started then`)
  return gone
}

/** A sysbox-vm sandbox's overlay volumes that name other folders than its file: Docker keeps a volume's options from its create. Only the volume goes, its files are in the sandbox's folder */
async function dropOldOverlays(name: string, text: string): Promise<void> {
  if (!text.includes('type: overlay')) return
  const declared = (yaml.load(text) as { volumes?: Record<string, { driver_opts?: { o?: string } } | null> }).volumes ?? {}
  const { Volumes } = await dockerode().listVolumes({ filters: JSON.stringify({ label: [`com.docker.compose.project=${name}`] }) })
  for (const v of Volumes ?? []) {
    const want = declared[v.Name.slice(name.length + 1)]?.driver_opts?.o
    if (want !== undefined && v.Options?.type === 'overlay' && v.Options.o !== want.replace(/\$\$/g, '$')) await dockerode().getVolume(v.Name).remove()
  }
}

/** What an interrupted move behind its gateway would put back (egress-move.json) is in the old form too. Before its file: cut short in between, nothing would tell any more */
async function noteInNewForm(name: string, dir: string, round: Round, { system }: Form): Promise<void> {
  const text = readSandboxFileIfAny(dir, MOVE_FILE, 4 * 1024 * 1024)
  if (text === null) return
  try {
    const note = JSON.parse(text) as { compose: string }
    const compose = withSubpaths(note.compose, { ...await round.form(note.compose, dir), system })
    if (compose !== null) writeSandboxFileAtomic(dir, MOVE_FILE, JSON.stringify({ ...note, compose }), 0o600)
  } catch (err) { console.warn(`[subpaths] ${name}: its ${MOVE_FILE} is left as it is (${messageOf(err)})`) }
}

/**
 * One that was not made anew and may not be started as it is (barredBy) runs all the same when Docker started it by
 * itself: it is stopped, and noted as one that ran, for the round after that is put right. Not when Docker or its file cannot be read.
 */
async function stopBarred(name: string, dir: string): Promise<void> {
  const stopped = await fileTurn(name, async () => {
    if (isRemoving(name) || holdIn(dir)) return false
    const list = await projectContainers(name)
    if (!await barredBy(list)) return false
    yaml.load(fs.readFileSync(path.join(dir, COMPOSE), 'utf8'))
    noteBarredStart(name)
    const runs = wasOf(list) === 'running'
    // Asleep because of a stop of the whole server, or of a backup: it was to run
    if (runs || wasToRun(name)) noteBarred(name)
    if (!runs) return false
    await composeStop(path.join(dir, COMPOSE))
    await dropInner(name)
    return true
  })
  if (!stopped) return
  announceStopped(name, dir)
  console.error(`[subpaths] ${name}: it ran, and is stopped until that is put right. Then it is started again`)
}

/** One that stopBarred stopped, and that has the containers its file names after all: HOST_MOUNT_ROOTS was changed for it */
async function startBarred(name: string): Promise<void> {
  forgetRefusal(name)
  // The whole server is being stopped (pause.ts), or was: on its list it wakes with the others, after those that ran
  if (pausing() || readPaused()?.length) { addPaused([name]); return }
  const { sandboxOps } = await import('./executor/sandboxOps')
  // Within its owner's limit, as after a stop of the whole server. One that fails is tried again by the next round
  try {
    const { result } = await sandboxOps.startSandbox(name, { unlessUnderWay: true })
    if (result !== 'under_way') console.log(`[subpaths] ${name}: started again, HOST_MOUNT_ROOTS fits its containers now`)
    // The stop began just now. Not one that was locked since
    else if (pausing() && isBarred(name)) addPaused([name])
  } catch (err) {
    console.error(`[subpaths] ${name}: not started again: ${messageOf(err)}`)
  }
}

/** Every sandbox, one at a time: those that run, then the stopped ones, then those in deep sleep, which are only a file.
 * begun: once it is known that there is work, which may take an hour */
export async function migrateSubpaths(begun: () => void = () => {}): Promise<{ moved: string[]; failed: string[]; held: string[] }> {
  const out = { moved: [] as string[], failed: [] as string[], held: [] as string[] }
  const round = new Round(rememberLooks())
  try {
    await copiesInUse()
    const all = await containersByProject(), noted = readMoving(), entries = listSandboxDirs()
    for (const name of Object.keys(noted)) if (!entries.some(e => e.name === name)) movingDone(name)
    const todo: { name: string; order: number }[] = []
    for (const { name, dir } of entries) {
      const list = all.get(name) ?? []
      try {
        const text = fs.readFileSync(path.join(dir, COMPOSE), 'utf8')
        if (isDindText(text)) { console.log(`[subpaths] ${name}: made with the removed dind runtime, left on the containers it has`); continue }
        if (!noted[name] && !madeBefore(text, list) && withSubpaths(text, await round.form(text, dir)) === null && !await barredBy(list, round)) { settled.set(name, text); continue }
      } catch (err) { if ((err as { code?: string }).code === 'ENOENT') continue } // moveSandbox says what is wrong
      const was = noted[name] ?? ((holdIn(dir) ?? resumingIn(dir))?.wasRunning ? 'running' : wasOf(list))
      todo.push({ name, order: was === 'running' ? 0 : was === 'stopped' ? 1 : 2 })
    }
    todo.sort((a, b) => a.order - b.order || (a.name < b.name ? -1 : 1))
    const running = todo.filter(t => t.order === 0).length
    if (todo.length) {
      console.log(`[subpaths] ${todo.length} sandboxes are made anew once for this version, one after another, ${running} of them running: each of those is away for about as long as a restart. The console works meanwhile`)
      begun()
    }
    let count = 0
    // A running one is stopped if it is barred, and it may be that Docker only failed to answer once: asked anew, all of
    // it. Once more for either: one that is barred at the second try only is tried again before it is stopped
    const moveOrBar = async (name: string) => {
      const before = new Set<string>()
      for (let asked = round; ; asked = new Round(rememberLooks())) {
        try { return await moveSandbox(name, { round: asked }) } catch (err) {
          const why = !(err instanceof NotMovedError) ? null : err.barred ? 'barred' : err.unanswered ? 'unanswered' : null
          if (!why || before.has(why)) throw err
          before.add(why)
        }
      }
    }
    const one = async (name: string): Promise<void> => {
      try {
        const did = await moveOrBar(name)
        if (did === 'held') { out.held.push(name); return }
        if (did === 'nothing' && isBarred(name)) await startBarred(name)
        if (did === 'moved') { out.moved.push(name); console.log(`[subpaths] ${name}: made anew (${++count} of ${todo.length})`); await dropOldSystem(name) }
      } catch (err) {
        out.failed.push(name)
        const barred = err instanceof NotMovedError && err.barred
        // renamed: said once for all of them (systemBase.ts)
        if (barred) console.error(`[subpaths] ${name}: NOT made anew, and not started as it is: ${err.log}`)
        else if (!(err instanceof NotMovedError)) console.error(`[subpaths] ${name}: made anew, but it did not start: ${messageOf(err)}. Its data is there; it is tried again at its next start`)
        else if (!err.renamed) console.error(`[subpaths] ${name}: NOT made anew, it keeps its old containers: ${err.log}. Put that right, then restart the sandbox`)
        const dir = barred ? sandboxDir(name) : null
        const stop = async () => { if (dir) await stopBarred(name, dir) }
        await stop().catch(e => { console.warn(`[subpaths] ${name}: not stopped (${messageOf(e)}): once more`); return stop() }).catch(e => console.error(`[subpaths] ${name}: if it runs, it runs on: it could not be stopped: ${messageOf(e)}`))
      }
    }
    for (const { name } of todo) await one(name)
    // Their backup, or their start, may be over by now. What is held still is made anew by its next start
    for (const name of out.held.splice(0)) await one(name)
    if (todo.length) console.log(`[subpaths] done: ${out.moved.length} made anew, ${out.failed.length} failed${out.failed.length ? ` (${out.failed.join(', ')})` : ''}, ${out.held.length} left for later`)
  } finally { roundAhead(false) }
  return out
}
