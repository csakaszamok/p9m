import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'fs'
import path from 'path'
import yaml from 'js-yaml'
import { composeCreate, composeDown, composeStart, composeUp } from './compose'
import { assertFilesThere, hostPathsIn, namesAnotherFolder } from './composeFiles'
import { containersByProject, projectContainers, resolveHostSandboxesDir } from './docker'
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
import { announceStarted } from './executor/events'
import { lookAtFolder, noRootWords, rememberLooks, type Look } from './executor/hostFolders'
import { clearProblem, movingDone, noteMoving, readMoving, setProblem, type Ran } from './executor/moveState'
import { nameNotMadeAgain } from './executor/notMadeAgain'
import { assertMountsAllowed, ownFolders, stackOfFiles } from './executor/ownFolders'
import { ensurePinnedBase } from './executor/systemBase'
import { assertNotHeld, HeldError, skipHeld } from './hold'
import { wakeAfterHold } from './holdWrite'
import { hostMountRoots, readMounts } from './hostMounts'
import { imagesThisHostRuns } from './imageMigration'
import { lockIn } from './lock'
import { runtimeImages } from './networkMigration'
import { isRemoving } from './removing'
import { readSandboxFileIfAny, writeSandboxFileAtomic } from './sandboxFs'
import { listSandboxDirs, sandboxDir, sandboxesDir } from './sandboxPaths'
import { keepLastPrune } from './sleepPrune'
import { claimStart } from './startClaim'
import { madeBefore, withSubpaths, type Form } from './subpathForm'

/**
 * Every sandbox made before 0.26 is made anew once: its files and host folders as subpaths, since docker-filter takes no
 * path of the host any more. At the executor's start, one at a time, those that run first; one that is started meanwhile
 * is moved by that start. What could keep it from coming back is looked at before anything of it is touched: such a
 * sandbox keeps its file and its containers, runs on, and is named in the log and in the list with what to do.
 */

const COMPOSE = 'docker-compose.yml'
/** The file as 0.25 had it, for the way back (docs/upgrading.md) */
export const BEFORE_FILE = 'docker-compose.yml.before-0.26'
const messageOf = (err: unknown) => err instanceof Error ? err.message : String(err)
const docker = (args: string[], timeout = 0) => promisify(execFile)('docker', args, { timeout })

/** It was not touched: its old containers, if it has any, can be started as they are */
export class NotMovedError extends Error {}

/** What is asked of Docker once for a whole round */
class Round {
  private once = new Map<string, Promise<unknown>>()
  constructor(readonly look: Look = lookAtFolder) {}
  private ask<T>(key: string, work: () => Promise<T>): Promise<T> {
    let p = this.once.get(key) as Promise<T> | undefined
    if (!p) { p = work(); this.once.set(key, p); p.catch(() => this.once.delete(key)) }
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
  own = (): Promise<OwnFolder[]> => this.ask('own', ownFolders)
  /** /opt/sandboxes without HOST_SANDBOXES_DIR is "cannot tell" */
  host = () => this.ask('host', async () => { const h = await resolveHostSandboxesDir(); return h === '/opt/sandboxes' && !process.env.HOST_SANDBOXES_DIR ? null : h })
  images = () => this.ask('images', () => imagesThisHostRuns(runtimeImages()))
  async form(text: string, dir: string): Promise<Form> {
    const own = readMounts(text).length ? await this.own() : null, named = hostMountRoots()
    return {
      own: dir.slice(sandboxesDir().length + 1), stack: await this.stack(), roots: own ? rootsBeside(named, own).roots : [], images: {}, hostSandboxes: await this.host(),
      enforce: modeOf(process.env.DOCKER_RULES) === 'enforce', noGateway: !firewallOn(), ...(own ? { noRoot: (h: string) => noRootWords(h, { roots: named, own }) } : {}),
    }
  }
}

/** Its file when it was last found right: nothing is asked for it again */
const settled = new Map<string, string>()
/** A round is still to come, or under way: until then also a new file may have old containers */
let ahead = false
export const roundAhead = (): void => { ahead = true }

/** Whether a start has to look closer, told from its file alone */
const mayNeed = (name: string, text: string, own: string): boolean =>
  settled.get(name) !== text && (ahead || hostPathsIn(text).size > 0 || namesAnotherFolder(text, own) || readMoving()[name] !== undefined)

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
  try { if (!o.edit && !o.round && !mayNeed(name, read(), own)) return 'nothing' } catch { return 'nothing' }
  // One at a time: a start of the user's during the round waits for the round's
  while (under.has(name)) await under.get(name)!.catch(() => {})
  const work = (async () => {
    if (o.start) return move(name, dir, o)
    if (skipHeld('subpaths', name, dir)) return 'held' as const
    // A start under way moves it itself
    const claim = claimStart(name)
    if (!claim || isRemoving(name) || isCreating(name)) { claim?.release(); console.log(`[subpaths] ${name}: being started, created or deleted, left as it is`); return 'held' as const }
    try { return await move(name, dir, o) } finally { claim.release() }
  })()
  under.set(name, work)
  try { return await work } finally { under.delete(name) }
}

async function move(name: string, dir: string, o: MoveOptions): Promise<'moved' | 'nothing' | 'held'> {
  const file = path.join(dir, COMPOSE), round = o.round ?? new Round()
  const before = fs.readFileSync(file, 'utf8')
  let list: Awaited<ReturnType<typeof projectContainers>>, next: string | null, want: Ran | 'none', oldImage: string
  try {
    const text = o.edit ? o.edit(before) : before
    const form = await round.form(text, dir)
    list = await projectContainers(name)
    const noted = readMoving()[name]
    want = o.start ? 'running' : noted ?? wasOf(list)
    next = withSubpaths(text, form)
    if (next === null && !madeBefore(text, list)) {
      const there = wasOf(list)
      // A create that failed may have made some of them only
      if (!noted || (allThere(text, list) && (o.start || there === noted))) {
        settled.set(name, before); clearProblem(name)
        if (noted && !o.start) movingDone(name)
        return 'nothing'
      }
      // Cut short after its containers were gone: they are made as they were
      console.log(`[subpaths] ${name}: an earlier start was stopped half way: its containers are ${noted === 'running' ? 'started' : 'made'} again`)
    }
    if (list.length && lockIn(dir)?.asleep && !o.start) { console.log(`[subpaths] ${name}: locked and asleep, left for when it is unlocked`); return 'held' }
    if (o.start) assertNotHeld(file)
    oldImage = withSubpaths(text, { ...form, always: true })!
    next = withSubpaths(text, { ...form, always: true, images: await round.images() })!
    next = await comesBack(name, dir, next, oldImage, want, round)
  } catch (err) {
    if (err instanceof HeldError) throw err
    const why = messageOf(err)
    setProblem(name, { why: `This sandbox was not made anew for this version of Purgatorium: ${why}. ${list! && !list.length ? 'It cannot start until then' : 'Until then it goes on with its old containers, and its settings cannot be changed'}. Once that is put right, restart the sandbox`, state: 'kept' })
    throw new NotMovedError(why)
  }

  // Every time it comes from 0.25: after a way back its settings may be others
  if (hostPathsIn(before).size && !before.includes('p9m_files')) writeSandboxFileAtomic(dir, BEFORE_FILE, before, 0o644)
  const write = (text: string) => { writeSandboxFileAtomic(dir, COMPOSE, text, 0o644); forgetGateways() }
  // On the disk before its containers go: whoever comes after a power cut finds the new file and what it was
  if (want !== 'none') noteMoving(name, want)
  write(next)
  const done = (): void => { movingDone(name); clearProblem(name); settled.set(name, next!) }
  if (want === 'none') { await noteInNewForm(name, dir, round); await dropOldOverlays(name, next); done(); return 'moved' }

  if (want === 'running') markWoken(name) // its address shows the waiting page
  if (list.length) {
    await keepLastPrune(name)
    try { await composeDown(file, { orphans: true }) } catch (err) {
      const left = await projectContainers(name).catch(() => [])
      if (left.length === list.length) {
        // Nothing went: back to what it was, and what the take-down stopped is started
        write(before)
        if (want === 'running') await composeStart(file).catch(e => console.error(`[subpaths] ${name}: its old containers did not start again: ${messageOf(e)}`))
        movingDone(name)
        setProblem(name, { why: `This sandbox was not made anew for this version of Purgatorium, since its containers could not be taken down: ${messageOf(err)}. Restart it to try again`, state: 'kept' })
        throw new NotMovedError(messageOf(err))
      }
      throw failed(name, err)
    }
  }
  try {
    await noteInNewForm(name, dir, round)
    if (isRemoving(name)) { movingDone(name); return 'held' } // a delete since: nothing is brought back
    await dropOldOverlays(name, next)
    const up = want === 'running' ? composeUp : composeCreate
    try { await up(file) } catch (err) {
      if (err instanceof HeldError || next === oldImage) throw err
      // The new image may be the reason: once more on the one it had
      console.warn(`[subpaths] ${name}: did not start on its new image (${messageOf(err)}): tried on the one it had`)
      await composeDown(file, { orphans: true })
      write(next = oldImage)
      await up(file)
    }
  } catch (err) {
    if (err instanceof HeldError && want === 'running') wakeAfterHold(name) // held since: started afterwards
    throw failed(name, err)
  }
  done()
  if (want === 'running') { markWoken(name); announceStarted(name, dir) }
  return 'moved'
}

const allThere = (text: string, list: { service: string }[]): boolean =>
  Object.keys((yaml.load(text) as { services: object }).services).every(s => list.some(c => c.service === s))

/** Its containers are gone, its file is the new one: a start, or Purgatorium's next start, tries again */
function failed(name: string, err: unknown): Error {
  setProblem(name, { why: `This sandbox was made anew for this version of Purgatorium, but did not start: ${messageOf(err)}. Its data is there: start it once that is put right`, state: 'down' })
  return err instanceof Error ? err : new Error(messageOf(err))
}

/**
 * Before anything of it is touched: throws when its containers could not be made from this file. The file to take: the
 * one with the old image where the new one cannot be had.
 */
async function comesBack(name: string, dir: string, next: string, oldImage: string, want: Ran | 'none', round: Round): Promise<string> {
  const file = path.join(dir, COMPOSE)
  const never = nameNotMadeAgain(name)
  if (never) throw new Error(never)
  await assertMountsAllowed(name, next, { folders: round.own, stack: round.stack, look: round.look })
  if (want === 'none') return next
  const gated = hasGateway(yaml.load(next) as Record<string, unknown>)
  if (gated) {
    if (egressStatus() !== 'active') throw new Error(egressStatus() === 'pending' ? egressPendingWhy() : 'the egress firewall is on, but Purgatorium is not on egress-net, so its gateway could not be made (see check-host.sh)')
    await serial(name, () => applyMode(name))
  }
  assertFilesThere(file, undefined, next)
  await ensurePinnedBase(name, resolveHostSandboxesDir)
  const others = (await holdersElsewhere(round)).filter(p => p !== name)
  if (others.length) throw new Error(`the volume of opt/sandboxes still points to where the install folder was, and ${others.join(', ')} use${others.length > 1 ? '' : 's'} it: restart Purgatorium`)
  try { await havePulled(next, round); return next } catch (err) {
    if (next === oldImage) throw err
    console.warn(`[subpaths] ${name}: its new image cannot be had (${messageOf(err)}): made anew on the one it has`)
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
  for (const name of holders) {
    const list = await projectContainers(name), was = readMoving()[name] ?? wasOf(list)
    if (was !== 'none') noteMoving(name, was)
    await keepLastPrune(name)
    await composeDown(path.join(sandboxDir(name)!, COMPOSE), { orphans: true })
  }
  return holders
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

/** What an interrupted move behind its gateway would put back (egress-move.json) is in the old form too */
async function noteInNewForm(name: string, dir: string, round: Round): Promise<void> {
  const text = readSandboxFileIfAny(dir, MOVE_FILE, 4 * 1024 * 1024)
  if (text === null) return
  try {
    const note = JSON.parse(text) as { compose: string }
    const compose = withSubpaths(note.compose, await round.form(note.compose, dir))
    if (compose !== null) writeSandboxFileAtomic(dir, MOVE_FILE, JSON.stringify({ ...note, compose }), 0o600)
  } catch (err) { console.warn(`[subpaths] ${name}: its ${MOVE_FILE} is left as it is (${messageOf(err)})`) }
}

/** Every sandbox, one at a time: those that run, then the stopped ones, then those in deep sleep, which are only a file */
export async function migrateSubpaths(): Promise<{ moved: string[]; failed: string[]; held: string[] }> {
  const out = { moved: [] as string[], failed: [] as string[], held: [] as string[] }
  const round = new Round(rememberLooks())
  try {
    const all = await containersByProject(), noted = readMoving(), entries = listSandboxDirs()
    for (const name of Object.keys(noted)) if (!entries.some(e => e.name === name)) movingDone(name)
    const todo: { name: string; order: number }[] = []
    for (const { name, dir } of entries) {
      const list = all.get(name) ?? []
      try {
        const text = fs.readFileSync(path.join(dir, COMPOSE), 'utf8')
        if (!noted[name] && !madeBefore(text, list) && withSubpaths(text, await round.form(text, dir)) === null) { settled.set(name, text); continue }
      } catch (err) { if ((err as { code?: string }).code === 'ENOENT') continue } // moveSandbox says what is wrong
      const was = noted[name] ?? wasOf(list)
      todo.push({ name, order: was === 'running' ? 0 : was === 'stopped' ? 1 : 2 })
    }
    todo.sort((a, b) => a.order - b.order || (a.name < b.name ? -1 : 1))
    const running = todo.filter(t => t.order === 0).length
    if (todo.length) console.log(`[subpaths] ${todo.length} sandboxes are made anew once for this version, one after another, ${running} of them running: each of those is away for about as long as a restart. The console works meanwhile`)
    for (const [i, { name }] of todo.entries()) {
      try {
        const did = await moveSandbox(name, { round })
        if (did === 'moved') { out.moved.push(name); console.log(`[subpaths] ${name}: made anew (${i + 1} of ${todo.length})`) }
        if (did === 'held') out.held.push(name)
      } catch (err) {
        out.failed.push(name)
        console.error(err instanceof NotMovedError
          ? `[subpaths] ${name}: NOT made anew, it keeps its old containers and file: ${messageOf(err)}. Put that right, then restart the sandbox`
          : `[subpaths] ${name}: made anew, but it did not start: ${messageOf(err)}. Its data is there; it is tried again at its next start`)
      }
    }
    if (todo.length) console.log(`[subpaths] done: ${out.moved.length} made anew, ${out.failed.length} failed${out.failed.length ? ` (${out.failed.join(', ')})` : ''}, ${out.held.length} left for later`)
  } finally { ahead = false }
  return out
}
