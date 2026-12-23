import fs from 'fs'
import path from 'path'
import yaml from 'js-yaml'
import { composeCreate, composeDown, composeUp, composeUpService } from '../compose'
import { projectContainers, type ProjectContainer } from '../docker'
import { HeldError, heldMeanwhile, holdIn, skipHeld } from '../hold'
import { wakeAfterHold } from '../holdWrite'
import { roundEntries } from '../migrationRound'
import { foxgloveVersion, imagesThisHostRuns, movedImage, older, withLogRotation } from '../imageMigration'
import { lockIn } from '../lock'
import { imageKind, isDindSandbox, runtimeImages, runtimeLabelOf } from '../networkMigration'
import { isRemoving } from '../removing'
import { readRuntime, type RuntimeEgress } from '../runtimeLoader'
import { readSandboxFileIfAny, writeSandboxFileAtomic } from '../sandboxFs'
import { WEB_READS } from '../webUser'
import { listSandboxDirs, sandboxDir, sandboxesDir } from '../sandboxPaths'
import { freeSubnet, subnetLock } from '../sandboxSubnet'
import { keepLastPrune } from '../sleepPrune'
import { claimStart } from '../startClaim'
import { allocateSubnet } from '../subnetPool'
import { serial } from '../executor/egress'
import { applyMode, writeState } from '../executor/egressFiles'
import { copyMounts } from '../hostMounts'
import { assertMadeAgain, skipNotMoved } from '../executor/notMadeAgain'
import { rememberLooks, type Look } from '../executor/hostFolders'
import { assertMountsAllowed, stackOfFiles } from '../executor/ownFolders'
import { assertFilesThere, withFilesVolume } from '../composeFiles'
import { EgressError, NOT_FILTERED } from './rules'
import { GATEWAY_SERVICE, hasGateway, sandboxAddressesIn, withGateway, withoutGateway, type ComposeDoc } from './compose'
import { egressNet, egressPendingWhy, egressStatus, firewallOn, forgetGateways, freeEgressIp } from './gateways'
import { assertEnvoyFile, ENVOY_FILE } from './envoyFile'
import { EGRESS_IMAGE } from './image'
import { EGRESS_FILE, MOVE_FILE, stateOf, type EgressState } from './state'

/**
 * Existing sandboxes behind their gateway, and the way back. At Purgatorium's start (server.ts) every sandbox's compose
 * file is brought to what is wanted: a gateway when the firewall is on and its rules (egress.json) do not say No
 * gateway, none when EGRESS_FIREWALL=off; the gateway on this release's image. Its containers are made anew through
 * compose, as for a new sandbox (the Docker filter lets a gateway be made only in that shape): a running sandbox is
 * taken down with what it had and brought up with the new file, a stopped one made again stopped, a deep-sleeping one
 * only gets its files. A note in its directory (egress-move.json) holds what it was until that is done: a failure puts
 * it back as it was, and a Purgatorium stopped half way finishes it (or puts it back) at its next start.
 */

/** The image a sandbox needs behind a gateway: it takes its default route from EGRESS_GATEWAY (foxglove 0.15.0) */
export const MIN_GATEWAY_IMAGE = [0, 15, 0]
/** The rules a sandbox moved by the upgrade gets: what worked goes on working, but for the never list */
export const MOVED_STATE: EgressState = { mode: 'monitor', privateOpen: true, baseList: true, gateway: true, entries: [] }
const COMPOSE = 'docker-compose.yml'
const DAEMON = 'daemon.json'

export const OFF_HERE = 'Outgoing traffic is not filtered on this server (EGRESS_FIREWALL=off, or Purgatorium is not on egress-net): no sandbox has a gateway to take off or put back'

/** What the firewall is on this start: on (EGRESS_FIREWALL), and working (Purgatorium on egress-net). */
export interface Env { firewall: boolean; active: boolean }

export type Plan =
  | { kind: 'add'; network: RuntimeEgress['network']; text: string }
  | { kind: 'remove'; text: string }
  | { kind: 'image'; text: string }
  | { kind: 'none' }
  | { kind: 'skip'; why: string }

type Service = { image?: unknown; labels?: unknown }
const load = (text: string) => yaml.load(text) as ComposeDoc & { services?: Record<string, Service | null> }
const dump = (doc: unknown) => yaml.dump(doc, { lineWidth: -1 })
const messageOf = (err: unknown) => err instanceof Error ? err.message : String(err)

/** Its runtime's egress block: by its p9m.runtime label, else its image tag's suffix; undefined for none (a custom runtime) */
function runtimeEgress(sandbox: Service): RuntimeEgress | undefined {
  const name = runtimeLabelOf(sandbox) ?? imageKind(sandbox.image)
  if (!name) return undefined
  try { return readRuntime(name).egress } catch { return undefined }
}

/** Whether its sandbox image is older than the gateway needs: the runtimes' images are asked for only then. */
export function needsNewImage(text: string): boolean {
  const have = foxgloveVersion(load(text)?.services?.sandbox?.image)
  return have !== null && older(have, MIN_GATEWAY_IMAGE) < 0
}

/**
 * What is to be done to a sandbox's compose file. state: its egress.json (null: none yet); images: the runtimes' images
 * this host runs (imagesThisHostRuns), needed only when its own is too old (needsNewImage).
 */
export function planOf(text: string, state: EgressState | null, env: Env, images: Record<string, string> = {}): Plan {
  const doc = load(text)
  const has = !!doc && hasGateway(doc)
  if (!env.firewall) return has ? { kind: 'remove', text } : { kind: 'none' }
  // Without egress-net no gateway can work, nor be taken off safely: as it is, until a start where it can
  if (!env.active) return { kind: 'none' }
  if (state?.gateway === false) return has ? { kind: 'remove', text } : { kind: 'none' }
  if (has) {
    const image = (doc!.services?.[GATEWAY_SERVICE] as Service | undefined)?.image
    return image === EGRESS_IMAGE ? { kind: 'none' } : { kind: 'image', text }
  }
  const sandbox = doc?.services?.sandbox
  if (!sandbox) return { kind: 'skip', why: 'it has no sandbox service' }
  if (isDindSandbox(sandbox)) return { kind: 'skip', why: 'it runs the removed dind runtime' }
  const egress = runtimeEgress(sandbox)
  if (!egress) return { kind: 'skip', why: 'its runtime has no gateway (a custom runtime)' }
  const have = foxgloveVersion(sandbox.image)
  if (!have) return { kind: 'skip', why: `its image ${String(sandbox.image)} is not one that takes the gateway's route` }
  if (older(have, MIN_GATEWAY_IMAGE) >= 0) return { kind: 'add', network: egress.network, text }
  const moved = movedImage(text, images)
  const now = moved === null ? null : foxgloveVersion(load(moved).services?.sandbox?.image)
  if (!moved || !now || older(now, MIN_GATEWAY_IMAGE) < 0) return { kind: 'skip', why: `its image cannot move to foxglove ${MIN_GATEWAY_IMAGE.join('.')} on this host yet` }
  return { kind: 'add', network: egress.network, text: moved }
}

/**
 * The new compose text; under subnetLock, which a create holds too: the /28 and the egress-net address it takes are in
 * no other compose file, and no other one takes them before this one is written. A sandbox that has its own /28 (Kata,
 * or one taken off its gateway before) keeps it.
 */
async function build(plan: Exclude<Plan, { kind: 'none' | 'skip' }>, name: string, files: { own: string; stack: string } | null): Promise<string> {
  const doc = load(plan.text)
  if (plan.kind === 'remove') withoutGateway(doc, name)
  else if (plan.kind === 'image') (doc.services![GATEWAY_SERVICE] as Service).image = EGRESS_IMAGE
  else {
    const own = sandboxAddressesIn(plan.text)
    const subnet = (doc as { networks?: { default?: { ipam?: { config?: Array<{ subnet?: string }> } } } }).networks?.default?.ipam?.config?.[0]?.subnet
    const block = own && subnet ? allocateSubnet(subnet, [])! : await freeSubnet()
    withGateway(doc, name, { network: plan.network, block, egressIp: freeEgressIp(), via: egressNet().via, own: files!.own })
    // Also for a sandbox whose other files are still binds: the gateway's one is in the new form
    withFilesVolume(doc, files!.stack)
  }
  return dump(doc)
}

type Was = 'running' | 'stopped' | 'none'
/** What it was before it was moved: compose file, daemon.json and egress.json as they were (null: none) */
interface Note { was: Was; compose: string; daemon: string | null; egress: string | null }

const RUNNING = new Set(['running', 'restarting', 'paused'])
/** What its project was, from every container of it: none (deep sleep), running (one runs, or its own last start failed), stopped.
 * Not the error of one beside it: Docker tries those of a sandbox put to sleep too, when it starts itself */
export function wasOf(list: ProjectContainer[]): Was {
  if (!list.length) return 'none'
  return list.some(c => RUNNING.has(c.state) || (c.service === 'sandbox' && c.error)) ? 'running' : 'stopped'
}

/** What the note says it was, but a sandbox somebody started since runs on */
const wasOrRuns = async (name: string, note: Note): Promise<Was> => wasOf(await projectContainers(name)) === 'running' ? 'running' : note.was

/**
 * Its containers were made from another file than the one it has: a gateway the file names that none of them is, or a
 * gateway container the file no longer names (an earlier move cut short, a take-down that failed). They are made
 * anew from the file: until then the sandbox could run open while its file and its view say it is filtered.
 */
export function outOfStep(list: ProjectContainer[], gatewayInFile: boolean): boolean {
  return list.length > 0 && gatewayInFile !== list.some(c => c.service === GATEWAY_SERVICE)
}

/**
 * A create's or a delete's compose is half way: its containers may look out of step (socat before the gateway, the
 * gateway gone before socat), and a heal would bring back what a delete takes away.
 */
async function beingMadeOrRemoved(name: string): Promise<boolean> {
  const { isCreating } = await import('../executor/busy')
  return isCreating(name) || isRemoving(name)
}

/** A delete (or a create) that began after its containers were taken down: nothing of it is brought back up. */
class GoneMeanwhile extends EgressError {
  constructor(name: string) { super(409, `${name} is being deleted or created: its containers were not brought back up`) }
}

/**
 * Runs fn as the sandbox's start: a wake meanwhile waits (the waiting page) instead of starting it between its
 * take-down and its making anew; a lock taken meanwhile is seen. Refused while a start of it is under way.
 */
async function claimed<T>(name: string, dir: string, fn: () => Promise<T>): Promise<T> {
  const claim = claimStart(name)
  if (!claim) throw new EgressError(409, `${name} is being started: try again when that is done`)
  try {
    if (lockIn(dir)) throw new EgressError(409, `${name} is locked: unlock it first`)
    if (await beingMadeOrRemoved(name)) throw new EgressError(409, `${name} is being created or deleted: try again when that is done`)
    return await fn()
  } finally { claim.release() }
}

/**
 * The note's compose file with the host mounts the sandbox has now: one the admin took away (or added) since the note was
 * made stays so when the file is put back.
 */
const withMountsOfNow = (dir: string, compose: string): string => copyMounts(compose, fs.readFileSync(path.join(dir, COMPOSE), 'utf8'))

/** null: no note; throws for one that cannot be read (nothing tells what the sandbox was: it is left alone) */
function readNote(dir: string): Note | null {
  if (!fs.existsSync(path.join(dir, MOVE_FILE))) return null
  const n = JSON.parse(readSandboxFileIfAny(dir, MOVE_FILE, 4 * 1024 * 1024) ?? 'null') as Partial<Note> | null
  const text = (v: unknown) => v === null || typeof v === 'string'
  if (!n || !['running', 'stopped', 'none'].includes(n.was as string) || typeof n.compose !== 'string' || !text(n.daemon) || !text(n.egress)) {
    throw new Error(`its ${MOVE_FILE} cannot be read`)
  }
  return { ...n as Note, compose: withMountsOfNow(dir, n.compose) }
}
const writeNote = (dir: string, note: Note) => writeSandboxFileAtomic(dir, MOVE_FILE, JSON.stringify(note), 0o600)
const removeNote = (dir: string) => fs.rmSync(path.join(dir, MOVE_FILE), { force: true })

/** Before its containers are taken down: throws when they could not be made again from this file. look: the round's, which remembers */
async function assertComesBack(name: string, composePath: string, look?: Look): Promise<void> {
  assertMadeAgain(name)
  assertEnvoyFile(composePath)
  assertFilesThere(composePath)
  await assertMountsAllowed(name, fs.readFileSync(composePath, 'utf8'), { look })
}

/** Every container of it gone, the file's and those the file no longer names (the gateway on the way back). */
async function takeDown(name: string, composePath: string, was: Was): Promise<void> {
  if (was === 'none') return
  // Its last prune line is in the stopped container's log, which goes with it
  if (was === 'stopped') await keepLastPrune(name)
  await composeDown(composePath, { orphans: true })
}

/**
 * As it was: started (with a Sablier session for its new containers, as after any start), made stopped, or nothing.
 * A delete takes no start claim: one that began since its take-down finds nothing brought back (GoneMeanwhile, the
 * note gone).
 */
async function bringUp(name: string, composePath: string, was: Was): Promise<void> {
  if (was === 'none') return
  if (await beingMadeOrRemoved(name)) {
    removeNote(path.dirname(composePath))
    throw new GoneMeanwhile(name)
  }
  if (was === 'running') {
    try { await composeUp(composePath) } catch (err) {
      if (err instanceof HeldError) wakeAfterHold(name) // it ran: started after the backup
      throw err
    }
    const { markWoken } = await import('../executor/busy')
    markWoken(name)
    // A new run: the web opens its session from its event
    ;(await import('../executor/events')).announceStarted(name, path.dirname(composePath))
  } else if (was === 'stopped') await composeCreate(composePath)
}

/** Its compose file, whole or not at all (a stop half way must not leave half a file) */
const writeCompose = (dir: string, text: string) => writeSandboxFileAtomic(dir, COMPOSE, text, 0o644)

function putBack(dir: string, file: string, text: string | null, mode: number): void {
  if (text === null) fs.rmSync(path.join(dir, file), { force: true })
  else writeSandboxFileAtomic(dir, file, text, mode)
}

/** Its files as the note has them, its containers from them as they were; true when that worked (the note goes). */
async function undo(name: string, dir: string, note: Note, look?: Look): Promise<boolean> {
  const composePath = path.join(dir, COMPOSE)
  try {
    writeCompose(dir, note.compose)
    forgetGateways()
    putBack(dir, DAEMON, note.daemon, 0o644)
    putBack(dir, EGRESS_FILE, note.egress, WEB_READS)
    if (note.was !== 'none') { assertEnvoyFile(composePath); assertFilesThere(composePath); await assertMountsAllowed(name, note.compose, { look }) }
    await takeDown(name, composePath, note.was)
    await bringUp(name, composePath, note.was)
    removeNote(dir)
    return true
  } catch (err) {
    if (!heldMeanwhile('egress', name, err)) console.error(`[egress] ${name}: could not be put back as it was (${messageOf(err)}): Purgatorium tries again at its next start`)
    return false
  }
}

/**
 * Moves one sandbox as the plan says, as its start (claimed). wanted: its new rules (setGateway), written with the new
 * file. Throws when it could not, after putting it back as it was; when Docker could not be asked what it runs,
 * before anything is written.
 */
function move(name: string, dir: string, plan: Exclude<Plan, { kind: 'none' | 'skip' }>, { wanted, look }: { wanted?: EgressState; look?: Look } = {}): Promise<void> {
  return claimed(name, dir, async () => {
    const composePath = path.join(dir, COMPOSE)
    const prior = readNote(dir)
    const list = prior ? null : await projectContainers(name)
    const was = prior ? await wasOrRuns(name, prior) : wasOf(list!)
    const note: Note = prior ? { ...prior, was } : { was, compose: fs.readFileSync(composePath, 'utf8'), daemon: readSandboxFileIfAny(dir, DAEMON), egress: readSandboxFileIfAny(dir, EGRESS_FILE) }
    const files = plan.kind === 'add' ? { own: dir.slice(sandboxesDir().length + 1), stack: await stackOfFiles() } : null
    // A new gateway image: only the gateway's container is made anew (its address is fixed in the file, the sandbox's
    // route goes on to it); the sandbox runs on
    const gateway = plan.kind === 'image' ? list?.find(c => c.service === GATEWAY_SERVICE) : undefined
    if (was !== 'none') {
      // Also for the gateway alone: undo takes every container down. Envoy's file the move itself writes
      try { assertMadeAgain(name); assertFilesThere(composePath, ENVOY_FILE); await assertMountsAllowed(name, fs.readFileSync(composePath, 'utf8'), { look }) } catch (e) { throw new EgressError(409, messageOf(e)) }
    }
    let noted = false
    try {
      await subnetLock(async () => {
        const next = await build(plan, name, files) // a throw here has changed nothing
        writeNote(dir, note)
        noted = true
        if (wanted) writeState(name, wanted)
        else if (plan.kind === 'add' && !stateOf(name)) writeState(name, MOVED_STATE)
        // Envoy's file before the gateway's container is made (it is not made without)
        if (plan.kind !== 'remove') await applyMode(name)
        // dockerd reads it when the sandbox starts: with the new image, log rotation (as the image migration gives it)
        const rotated = plan.kind === 'add' && note.daemon !== null ? withLogRotation(note.daemon) : null
        if (rotated !== null) writeSandboxFileAtomic(dir, DAEMON, rotated, 0o644)
        writeCompose(dir, next)
        forgetGateways()
      })
      if (gateway) {
        if (await beingMadeOrRemoved(name)) { removeNote(dir); throw new GoneMeanwhile(name) }
        await composeUpService(composePath, GATEWAY_SERVICE, RUNNING.has(gateway.state))
      } else {
        await takeDown(name, composePath, was)
        await bringUp(name, composePath, was)
      }
    } catch (err) {
      // Held since its take-down: putting it back would meet the same hold. Its file is the new one, and the note says
      // what it was: the second pass, or a start, makes its containers
      if (!noted || err instanceof GoneMeanwhile || err instanceof HeldError) throw err
      const back = await undo(name, dir, note, look)
      throw new Error(`${messageOf(err)}. ${back ? 'It is as it was' : "It could not be put back as it was: Purgatorium tries again at its next start"}`)
    }
    removeNote(dir)
  })
}

/** Containers made from another file than its own (outOfStep): made anew from it, with a note until that is done. */
function heal(name: string, dir: string, text: string, list: ProjectContainer[], look?: Look): Promise<void> {
  return claimed(name, dir, async () => {
    // Not taken down when it could not be brought up again
    await assertComesBack(name, path.join(dir, COMPOSE), look)
    const note: Note = { was: wasOf(list), compose: text, daemon: readSandboxFileIfAny(dir, DAEMON), egress: readSandboxFileIfAny(dir, EGRESS_FILE) }
    writeNote(dir, note)
    await finish(name, dir, note, look)
  })
}

/** A move a stopped Purgatorium left half done, whose file is already right: its containers as they were. */
async function finish(name: string, dir: string, note: Note, look?: Look): Promise<void> {
  const composePath = path.join(dir, COMPOSE)
  const was = await wasOrRuns(name, note)
  if (was !== 'none') await assertComesBack(name, composePath, look)
  await takeDown(name, composePath, was)
  await bringUp(name, composePath, was)
  removeNote(dir)
}

const DONE: Record<Exclude<Plan, { kind: 'none' | 'skip' }>['kind'], string> = {
  add: 'behind its gateway',
  remove: 'taken off its gateway',
  image: `its gateway on ${EGRESS_IMAGE}`,
}

// From the same three-state value as a create and the view: pending (wanted, not ready) moves nothing either way
const envNow = (): Env => ({ firewall: firewallOn(), active: egressStatus() === 'active' })

/** The runtimes' images this host runs, asked for once per run and only when a sandbox's own is too old. */
function imagesOnce(): (text: string) => Promise<Record<string, string>> {
  let images: Promise<Record<string, string>> | null = null
  return text => needsNewImage(text) ? (images ??= imagesThisHostRuns(runtimeImages())) : Promise.resolve({})
}

/**
 * One sandbox at the start (or once unlocked): moved, finished, healed, or left for later. true: it was moved. Never
 * throws: whatever goes wrong with one sandbox is logged, it is left as it is, and the next start tries again.
 */
async function migrateOne(name: string, dir: string, env: Env, images: (text: string) => Promise<Record<string, string>>, look?: Look): Promise<boolean> {
  try {
    if (skipHeld('egress', name, dir) || skipNotMoved('egress', name)) return false
    if (lockIn(dir)) { console.log(`[egress] ${name}: locked, left for when it is unlocked`); return false }
    if (await beingMadeOrRemoved(name)) { console.log(`[egress] ${name}: being created or deleted, left as it is`); return false }
    const note = readNote(dir)
    const text = fs.readFileSync(path.join(dir, COMPOSE), 'utf8')
    const plan = planOf(text, stateOf(name), env, await images(text))
    if (plan.kind !== 'none' && plan.kind !== 'skip') {
      await move(name, dir, plan, { look })
      console.log(`[egress] ${name}: ${DONE[plan.kind]}`)
      return true
    }
    if (plan.kind === 'skip') console.log(`[egress] ${name}: no gateway, ${plan.why}`)
    if (note) {
      await claimed(name, dir, () => finish(name, dir, note, look))
      console.log(`[egress] ${name}: what an earlier start left half done is finished`)
      return false
    }
    const gated = hasGateway(load(text))
    // Without egress-net a gateway cannot be made: its containers are left as they are until then
    if (gated && !(env.firewall && env.active)) return false
    // Envoy's file as this release and the rules make it (a copy, a restore, a new never list while it was off). One
    // that cannot be written leaves the last one written, for the heal below; with none, the heal refuses
    // (assertEnvoyFile: a gateway started without its file would leave a directory at its place)
    if (gated) await applyMode(name).catch(err => console.error(`[egress] ${name}: its gateway's configuration could not be written (${messageOf(err)})`))
    const list = await projectContainers(name)
    if (outOfStep(list, gated)) {
      await heal(name, dir, text, list, look)
      console.log(`[egress] ${name}: its containers were not made from its file (${gated ? 'no gateway among them' : 'a gateway it no longer has'}): made anew from it`)
    }
    return false
  } catch (err) {
    if (err instanceof GoneMeanwhile) { console.log(`[egress] ${name}: ${err.message}`); return false }
    if (heldMeanwhile('egress', name, err)) return false
    console.error(`[egress] ${name}: left as it is, tried again at the next start (${messageOf(err)})`)
    return false
  }
}

/**
 * Every sandbox, one at a time (each in its rules' queue, so no change of them runs meanwhile): behind its gateway, off
 * it, or its gateway on the current image. Held and locked ones are left for later. Returns the names moved.
 */
export async function migrateEgress(): Promise<string[]> {
  const env = envNow()
  if (env.firewall && !env.active) {
    console.log(egressStatus() === 'pending'
      ? `[egress] ${egressPendingWhy()}: no sandbox is moved onto or off its gateway`
      : "[egress] Purgatorium is not on egress-net: no sandbox is moved behind a gateway (see check-host.sh)")
  }
  const images = imagesOnce(), look = rememberLooks()
  const moved: string[] = []
  for (const { name, dir } of roundEntries()) {
    if (await serial(name, () => migrateOne(name, dir, env, images, look))) moved.push(name)
  }
  return moved
}

/** One sandbox, as at the start: once it is unlocked (lockActions.ts). */
export async function migrateEgressOf(name: string): Promise<boolean> {
  const dir = sandboxDir(name)
  if (!dir) return false
  return serial(name, () => migrateOne(name, dir, envNow(), imagesOnce()))
}

/**
 * The admin's No gateway (on: false) and Put behind a gateway (on: true). Its containers are made anew; its rules are
 * kept either way. EgressError for what cannot be done now; an Error (after putting it back) when Docker refused.
 */
export function setGateway(name: string, on: boolean): Promise<void> {
  return serial(name, async () => {
    const dir = sandboxDir(name)
    if (!dir) throw new Error(`Sandbox not found: ${name}`)
    const state = stateOf(name)
    if (!state) throw new EgressError(409, NOT_FILTERED)
    const env = envNow()
    if (env.firewall && egressStatus() === 'pending') throw new EgressError(503, egressPendingWhy())
    if (!env.firewall || !env.active) throw new EgressError(409, OFF_HERE)
    const hold = holdIn(dir)
    if (hold) throw new EgressError(409, new HeldError(name, hold).message)
    if (lockIn(dir)) throw new EgressError(409, `${name} is locked: unlock it first`)
    if (await beingMadeOrRemoved(name)) throw new EgressError(409, `${name} is being created or deleted: try again when that is done`)
    if (readNote(dir)) throw new EgressError(409, `${name} is still being moved: try again after Purgatorium's next start`)
    const wanted = { ...state, gateway: on }
    const text = fs.readFileSync(path.join(dir, COMPOSE), 'utf8')
    const plan = planOf(text, wanted, env, await imagesOnce()(text))
    if (plan.kind === 'skip') throw new EgressError(409, `It cannot be put behind a gateway: ${plan.why}`)
    if (plan.kind === 'none') {
      if (state.gateway !== on) writeState(name, wanted)
      return
    }
    try { await move(name, dir, plan, { wanted }) } catch (err) {
      if (err instanceof HeldError) throw new EgressError(409, `${err.message}. The change is written: it counts from the sandbox's next start`)
      throw err
    }
    console.log(`[egress] ${name}: ${on ? 'put behind its gateway' : 'taken off its gateway'} by an admin`)
  })
}
