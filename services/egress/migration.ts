import fs from 'fs'
import path from 'path'
import yaml from 'js-yaml'
import { composeCreate, composeDown, composeUp } from '../compose'
import { projectContainers, type ProjectContainer } from '../docker'
import { HeldError, heldMeanwhile, holdIn, lookAgain, skipHeld } from '../hold'
import { wakeAfterHold } from '../holdWrite'
import { roundEntries } from '../migrationRound'
import { foxgloveVersion, imagesThisHostRuns, movedImage, older, withLogRotation } from '../imageMigration'
import { lockIn, LockedError } from '../lock'
import { imageKind, isDindSandbox, runtimeImages, runtimeLabelOf } from '../networkMigration'
import { readRuntime, type RuntimeEgress, type SandboxRuntime } from '../runtimeLoader'
import { readSandboxFileIfAny, writeSandboxFileAtomic } from '../sandboxFs'
import { WEB_READS } from '../webUser'
import { listSandboxDirs, sandboxDir, sandboxesDir } from '../sandboxPaths'
import { freeSubnet, subnetLock } from '../sandboxSubnet'
import { keepLastPrune } from '../sleepPrune'
import { claimStart, startInProgress } from '../startClaim'
import { allocateSubnet } from '../subnetPool'
import { serial } from '../executor/egress'
import { applyMode, writeState } from '../executor/egressFiles'
import { assertMadeAgain, skipNotMoved } from '../executor/notMadeAgain'
import { rememberLooks, type Look } from '../executor/hostFolders'
import { assertMountsAllowed, stackOfFiles } from '../executor/ownFolders'
import { noteAsleep } from '../executor/remadeAsleep'
import { assertFilesThere, withFilesVolume } from '../composeFiles'
import { EgressError, NOT_FILTERED } from './rules'
import { GATEWAY_SERVICE, hasGateway, renewGateway, sandboxAddressesIn, withGateway, withoutGateway, type ComposeDoc } from './compose'
import { egressNet, egressPendingWhy, egressStatus, firewallOn, forgetGateways, freeEgressIp } from './gateways'
import { assertEnvoyFile, ENVOY_FILE } from './envoyFile'
import { EGRESS_IMAGE } from './image'
import { EGRESS_FILE, stateOf, type EgressState } from './state'
import { ensureGatewayImage } from './gatewayImage'
import { forgetNoImage } from './noImage'
import { readNote, removeNote, wasOf, writeNote, type Note, type Was } from './moveNote'
import { beingMadeOrRemoved, GoneMeanwhile, HalfRenewed, lastLineOf, renewContainers, renewsOneByOne, startedAgain, toRenew } from './renew'

export { wasOf }

/**
 * Existing sandboxes behind their gateway, and the way back. At Purgatorium's start (server.ts) every sandbox's compose
 * file is brought to what is wanted: a gateway when the firewall is on and its rules (egress.json) do not say No
 * gateway, none when EGRESS_FIREWALL=off; the gateway, and frps and socat beside it, as this release makes them. Its
 * containers are made anew through compose, as for a new sandbox (the Docker filter lets a gateway be made only in that
 * shape): a running sandbox is taken down with what it had and brought up with the new file, a stopped one made again
 * stopped, a deep-sleeping one only gets its files. A note in its directory (egress-move.json) holds what it was until
 * that is done: a failure puts it back as it was, and a Purgatorium stopped half way finishes it (or puts it back) at its
 * next start. A gateway of an earlier release is another matter (renew.ts): only the gateway, frps and socat are made
 * anew, the sandbox runs on, also a locked one, and nothing is put back.
 */

/** The image a sandbox needs behind a gateway: it takes its default route from EGRESS_GATEWAY (foxglove 0.15.0) */
export const MIN_GATEWAY_IMAGE = [0, 15, 0]
/** The rules a sandbox moved by the upgrade gets: what worked goes on working, but for the never list */
export const MOVED_STATE: EgressState = { mode: 'monitor', privateOpen: true, baseList: true, gateway: true, entries: [] }
const COMPOSE = 'docker-compose.yml'
const DAEMON = 'daemon.json'

export const OFF_HERE = 'Outgoing traffic is not filtered on this server (EGRESS_FIREWALL=off, or Purgatorium is not on egress-net): no sandbox has a gateway to take off or put back'

/** What the firewall is on this start: on (EGRESS_FIREWALL), and working (Purgatorium on egress-net) */
export interface Env { firewall: boolean; active: boolean }

export type Plan =
  | { kind: 'add'; network: RuntimeEgress['network']; text: string }
  | { kind: 'remove'; text: string }
  | { kind: 'renew'; text: string }
  | { kind: 'none' }
  | { kind: 'skip'; why: string }

type Service = { image?: unknown; labels?: unknown }
const load = (text: string) => yaml.load(text) as ComposeDoc & { services?: Record<string, Service | null> }
const dump = (doc: unknown) => yaml.dump(doc, { lineWidth: -1 })
const messageOf = (err: unknown) => err instanceof Error ? err.message : String(err)

/** Its runtime: by its p9m.runtime label, else its image tag's suffix; undefined when there is no such file */
function runtimeOf(sandbox: Service): SandboxRuntime | undefined {
  const name = runtimeLabelOf(sandbox) ?? imageKind(sandbox.image)
  if (!name) return undefined
  try { return readRuntime(name) } catch { return undefined }
}

/**
 * Its daemon.json once it is behind a gateway (add), or without one (remove): its runtime's settings for behind the
 * gateway only (egress.daemon_json) put in, or taken out; with a gateway also log rotation, as the image migration gives
 * it. null: as it is. A network its Docker made before keeps the options it was made with.
 */
function daemonFor(kind: Plan['kind'], text: string, sandbox: Service | null | undefined): string | null {
  if (kind !== 'add' && kind !== 'remove') return null
  const rotated = kind === 'add' ? withLogRotation(text) : null
  const runtime = sandbox ? runtimeOf(sandbox) : undefined
  const there = runtime?.egress?.daemon_json
  if (!there) return rotated
  try {
    const cfg = JSON.parse(rotated ?? text) as Record<string, unknown>
    for (const key of Object.keys(there)) {
      const value = kind === 'add' ? there[key] : runtime?.daemon_json?.[key]
      if (value === undefined) delete cfg[key]
      else cfg[key] = value
    }
    return JSON.stringify(cfg, null, 2)
  } catch { return rotated }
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
  // frps and socat of an earlier release, also where there is no gateway to be
  const beside = (none: Plan): Plan => toRenew(text, null).length ? { kind: 'renew', text } : none
  if (!env.firewall) return has ? { kind: 'remove', text } : beside({ kind: 'none' })
  // Without egress-net no gateway can work, nor be taken off safely: as it is, until a start where it can
  if (!env.active) return has ? { kind: 'none' } : beside({ kind: 'none' })
  if (state?.gateway === false) return has ? { kind: 'remove', text } : beside({ kind: 'none' })
  if (has) return beside({ kind: 'none' })
  const sandbox = doc?.services?.sandbox
  if (!sandbox) return { kind: 'skip', why: 'it has no sandbox service' }
  if (isDindSandbox(sandbox)) return { kind: 'skip', why: 'it runs the removed dind runtime' }
  const egress = runtimeOf(sandbox)?.egress
  if (!egress) return beside({ kind: 'skip', why: 'its runtime has no gateway (a custom runtime)' })
  const have = foxgloveVersion(sandbox.image)
  if (!have) return beside({ kind: 'skip', why: `its image ${String(sandbox.image)} is not one that takes the gateway's route` })
  const network = egress.network
  if (older(have, MIN_GATEWAY_IMAGE) >= 0) return { kind: 'add', network, text }
  const moved = movedImage(text, images)
  const now = moved === null ? null : foxgloveVersion(load(moved).services?.sandbox?.image)
  if (!moved || !now || older(now, MIN_GATEWAY_IMAGE) < 0) return beside({ kind: 'skip', why: `its image cannot move to foxglove ${MIN_GATEWAY_IMAGE.join('.')} on this host yet` })
  return { kind: 'add', network, text: moved }
}

/**
 * The new compose text; under subnetLock, which a create holds too: the /28 and the egress-net address it takes are in
 * no other compose file, and no other one takes them before this one is written. A sandbox that has its own /28 (Kata,
 * or one taken off its gateway before) keeps it.
 */
async function build(plan: Exclude<Plan, { kind: 'none' | 'skip' }>, name: string, files: { own: string; stack: string } | null): Promise<string> {
  const doc = load(plan.text)
  if (plan.kind === 'remove') withoutGateway(doc, name)
  else if (plan.kind === 'add') {
    const own = sandboxAddressesIn(plan.text)
    const subnet = (doc as { networks?: { default?: { ipam?: { config?: Array<{ subnet?: string }> } } } }).networks?.default?.ipam?.config?.[0]?.subnet
    const block = own && subnet ? allocateSubnet(subnet, [])! : await freeSubnet()
    withGateway(doc, name, { network: plan.network, block, egressIp: freeEgressIp(), via: egressNet().via, own: files!.own })
    // Also for a sandbox whose other files are still binds: the gateway's one is in the new form
    withFilesVolume(doc, files!.stack)
  }
  renewGateway(doc)
  return dump(doc)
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

/** Its turn came while it was being started: looked at once more when that is over */
class BeingStarted extends EgressError {
  constructor(name: string) { super(409, `${name} is being started: try again when that is done`) }
}

/** Left as it is on purpose, and not a failure: why */
class LeftAlone extends Error {}

/**
 * Runs fn as the sandbox's start: a wake meanwhile waits (the waiting page) instead of starting it between its
 * take-down and its making anew; a lock taken meanwhile is seen, and the lock watch takes nothing away until the end.
 * Refused while a start of it is under way. locked: also one that is locked, for what neither stops nor wakes it.
 */
async function claimed<T>(name: string, dir: string, fn: () => Promise<T>, o: { locked?: boolean } = {}): Promise<T> {
  const claim = claimStart(name)
  if (!claim) throw new BeingStarted(name)
  try {
    if (!o.locked && lockIn(dir)) throw new EgressError(409, `${name} is locked: unlock it first`)
    if (await beingMadeOrRemoved(name)) throw new EgressError(409, `${name} is being created or deleted: try again when that is done`)
    return await fn()
  } finally { claim.release() }
}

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
  if (was === 'stopped') { await keepLastPrune(name); await noteAsleep(path.dirname(composePath)) }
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
    await startedAgain(name, path.dirname(composePath))
  } else if (was === 'stopped') await composeCreate(composePath)
}

/** Its compose file, whole or not at all (a stop half way must not leave half a file) */
const writeCompose = (dir: string, text: string) => writeSandboxFileAtomic(dir, COMPOSE, text, 0o644)

function putBack(dir: string, file: string, text: string | null, mode: number): void {
  if (text === null) fs.rmSync(path.join(dir, file), { force: true })
  else writeSandboxFileAtomic(dir, file, text, mode)
}

/** A file as it was, but its gateway, frps and socat as this release makes them: the Docker filter lets no earlier ones be made */
function restorable(compose: string): string {
  const doc = load(compose)
  return doc && renewGateway(doc).length ? dump(doc) : compose
}

/** Its files as the note has them, its containers from them as they were; true when that worked (the note goes). */
async function undo(name: string, dir: string, note: Note, look?: Look): Promise<boolean> {
  const composePath = path.join(dir, COMPOSE)
  try {
    const compose = restorable(note.compose)
    writeCompose(dir, compose)
    forgetGateways()
    putBack(dir, DAEMON, note.daemon, 0o644)
    putBack(dir, EGRESS_FILE, note.egress, WEB_READS)
    if (note.was !== 'none') { assertEnvoyFile(composePath); assertFilesThere(composePath); await assertMountsAllowed(name, compose, { look }) }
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
    const was = prior ? await wasOrRuns(name, prior) : wasOf(await projectContainers(name))
    const note: Note = prior ? { ...prior, was, renew: undefined } : { was, compose: fs.readFileSync(composePath, 'utf8'), daemon: readSandboxFileIfAny(dir, DAEMON), egress: readSandboxFileIfAny(dir, EGRESS_FILE) }
    const files = plan.kind === 'add' ? { own: dir.slice(sandboxesDir().length + 1), stack: await stackOfFiles() } : null
    if (was !== 'none') {
      // Envoy's file the move itself writes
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
        if (hasGateway(load(next))) await applyMode(name)
        // dockerd reads it when the sandbox starts
        const daemon = note.daemon === null ? null : daemonFor(plan.kind, note.daemon, load(next)?.services?.sandbox)
        if (daemon !== null) writeSandboxFileAtomic(dir, DAEMON, daemon, 0o644)
        writeCompose(dir, next)
        forgetGateways()
      })
      await takeDown(name, composePath, was)
      await bringUp(name, composePath, was)
    } catch (err) {
      // Held since its take-down: putting it back would meet the same hold. Its file is the new one, and the note says
      // what it was: the second pass, or a start, makes its containers
      if (!noted || err instanceof GoneMeanwhile || err instanceof HeldError) throw err
      // Its old file has a gateway the Docker filter lets nobody make
      if (plan.kind === 'renew') throw new HalfRenewed(`its containers could not be made anew: ${lastLineOf(err)}`, 'It stays off until they are')
      const back = await undo(name, dir, note, look)
      throw new Error(`${messageOf(err)}. ${back ? 'It is as it was' : "It could not be put back as it was: Purgatorium tries again at its next start"}`)
    }
    removeNote(dir)
  })
}

/**
 * Its gateway, frps and socat made anew one by one, or what an earlier pass left of them (renewContainers); false when
 * that is not the way: its gateway's container is gone, and not by such a pass (its note does not name it), so nothing
 * says what the others were made from: then all of it is made anew, also with frps and socat still to be made. Also of a
 * locked one: its own container goes on running, or stays stopped.
 */
function renew(name: string, dir: string, look?: Look): Promise<boolean> {
  return claimed(name, dir, async () => {
    const prior = readNote(dir), list = await projectContainers(name), gated = hasGateway(load(fs.readFileSync(path.join(dir, COMPOSE), 'utf8')))
    if (!renewsOneByOne(list, prior, gated)) return false
    if (list.length && lockIn(dir)?.asleep) throw new LeftAlone(LOCKED_ASLEEP)
    await renewContainers(name, dir, list, { before: async () => { if (gated) await applyMode(name) }, look })
    return true
  }, { locked: true })
}
const LOCKED_ASLEEP = 'locked and asleep: nothing starts it, and it gets them before it can run again'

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

/** A move a stopped Purgatorium left half done, whose file is already right: all its containers anew, as they were. */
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
  renew: `its gateway on ${EGRESS_IMAGE}`,
}

// From the same three-state value as a create and the view: pending (wanted, not ready) moves nothing either way
const envNow = (): Env => ({ firewall: firewallOn(), active: egressStatus() === 'active' })

/** The runtimes' images this host runs, asked for once per run and only when a sandbox's own is too old. */
function imagesOnce(): (text: string) => Promise<Record<string, string>> {
  let images: Promise<Record<string, string>> | null = null
  return text => needsNewImage(text) ? (images ??= imagesThisHostRuns(runtimeImages())) : Promise.resolve({})
}

/** What a run knows: the firewall, and what is asked for once in it */
interface Run {
  env: Env
  images: (text: string) => Promise<Record<string, string>>
  /** This release's gateway image is here, or NoImage: before any sandbox is touched whose gateway is to be made */
  gatewayImage: () => Promise<void>
  /** gatewayImage was asked for */
  imageAsked: () => boolean
  look?: Look
}

class NoImage extends Error {}

function newRun(look?: Look): Run {
  let image: Promise<void> | null = null
  return {
    env: envNow(), images: imagesOnce(), look, imageAsked: () => image !== null,
    gatewayImage: () => image ??= ensureGatewayImage().catch(err => {
      console.error(`[egress] the gateway's image ${EGRESS_IMAGE} is not to be had (${messageOf(err)}): no sandbox was touched that needs it; tried again at Purgatorium's next start`)
      throw new NoImage(`the gateway's image ${EGRESS_IMAGE} is not to be had: ${messageOf(err)}`)
    }),
  }
}

/** Why a sandbox was left with what an earlier release made, by the last look at it (sayStillOld) */
const why = new Map<string, string>()

/**
 * One sandbox at the start (or once unlocked): moved, finished, healed, or left for later. moved: it was; starting: it
 * is being started now, so it is to be looked at again; image: nothing was done, the gateway's image comes first
 * (inTurn). Never throws: whatever goes wrong with one sandbox is logged, and the next start tries again.
 */
async function migrateOne(name: string, dir: string, run: Run): Promise<'moved' | 'starting' | 'left' | 'image'> {
  const { env, look } = run
  const leave = (reason: string) => { why.set(name, reason); return 'left' as const }
  why.delete(name)
  try {
    if (skipHeld('egress', name, dir)) return leave(`held for a ${holdIn(dir)?.reason ?? 'backup'}: it gets them at its next start after that`)
    if (skipNotMoved('egress', name)) return leave('it is still to be made anew for this version, see its own line above')
    if (await beingMadeOrRemoved(name)) { console.log(`[egress] ${name}: being created or deleted, left as it is`); return leave('it was being created or deleted') }
    const note = readNote(dir)
    const text = fs.readFileSync(path.join(dir, COMPOSE), 'utf8')
    // A locked one is not moved, so the runtimes' images are not asked for
    const locked = lockIn(dir) !== null
    const plan = planOf(text, stateOf(name), env, locked ? {} : await run.images(text))
    // What a renewal left is made whatever keeps a gateway from it (skip): finish() below, for the note of a move, would
    // make the sandbox's own container anew too. Of a renewal it gets only containers that are out of step (renew: false)
    const renews = plan.kind === 'renew' || (!!note?.renew && (plan.kind === 'none' || plan.kind === 'skip'))
    const gated = hasGateway(load(text))
    if (renews && gated && !(env.firewall && env.active)) return leave('the egress firewall is not ready')
    if (renews) {
      if (locked && lockIn(dir)?.asleep && (await projectContainers(name)).length) throw new LeftAlone(LOCKED_ASLEEP)
      if (gated && !run.imageAsked()) return 'image'
      if (gated) await run.gatewayImage()
      if (await renew(name, dir, look)) {
        console.log(`[egress] ${name}: ${gated ? DONE.renew : 'its frps and socat made anew'}`)
        return 'moved'
      }
    }
    if (locked) {
      if (gated && env.firewall && !env.active) return leave('the egress firewall is not ready')
      // Nothing to be done to it: not said at each start. Its image may be all that keeps it from a gateway
      const due = note !== null || (plan.kind === 'skip' ? needsNewImage(text) : plan.kind !== 'none') || outOfStep(await projectContainers(name), gated)
      if (!due) return 'left'
      console.log(`[egress] ${name}: locked, left for when it is unlocked`)
      return leave('locked, and it would have to be stopped for it: unlock it')
    }
    if (plan.kind !== 'none' && plan.kind !== 'skip') {
      if (plan.kind === 'add' && !run.imageAsked()) return 'image'
      if (plan.kind === 'add') await run.gatewayImage()
      await move(name, dir, plan, { look })
      console.log(`[egress] ${name}: ${plan.kind === 'renew' && !gated ? 'its frps and socat made anew' : DONE[plan.kind]}`)
      return 'moved'
    }
    if (plan.kind === 'skip') console.log(`[egress] ${name}: no gateway, ${plan.why}`)
    if (note) {
      await claimed(name, dir, () => finish(name, dir, note, look))
      console.log(`[egress] ${name}: what an earlier start left half done is finished`)
      return 'left'
    }
    // Without egress-net a gateway cannot be made: its containers are left as they are until then
    if (gated && !(env.firewall && env.active)) return leave('the egress firewall is not ready')
    // Envoy's file as this release and the rules make it (a copy, a restore, a new never list while it was off). One
    // that cannot be written leaves the last one written, for the heal below; with none, the heal refuses
    // (assertEnvoyFile: a gateway started without its file would leave a directory at its place)
    if (gated) await applyMode(name).catch(err => console.error(`[egress] ${name}: its gateway's configuration could not be written (${messageOf(err)})`))
    const list = await projectContainers(name)
    if (outOfStep(list, gated)) {
      await heal(name, dir, text, list, look)
      console.log(`[egress] ${name}: its containers were not made from its file (${gated ? 'no gateway among them' : 'a gateway it no longer has'}): made anew from it`)
    }
    return 'left'
  } catch (err) {
    if (err instanceof NoImage) return leave(err.message) // said once for all of them
    if (err instanceof GoneMeanwhile) { console.log(`[egress] ${name}: ${err.message}`); return 'left' }
    if (heldMeanwhile('egress', name, err)) return leave('held meanwhile: it gets them at its next start after that')
    if (err instanceof BeingStarted) { console.log(`[egress] ${name}: being started, looked at again when that is over`); leave('it was being started all the while'); return 'starting' }
    if (err instanceof LeftAlone || err instanceof LockedError) { console.log(`[egress] ${name}: ${err instanceof LeftAlone ? err.message : LOCKED_ASLEEP}`); return leave(err instanceof LeftAlone ? err.message : LOCKED_ASLEEP) }
    if (err instanceof HalfRenewed) {
      lookAgain(name)
      console.error(`[egress] ${name}: ${err.message}. Until then it may be out of reach. Tried again at the end of this start's migrations, then every minute or so while it runs, and at its next start`)
    } else console.error(`[egress] ${name}: left as it is, tried again at the next start (${messageOf(err)})`)
    return leave(err instanceof HalfRenewed ? err.short : lastLineOf(err))
  }
}

/** In the sandbox's queue, but for the pull of the gateway's image: a start or a change of its rules would wait for that */
async function inTurn(name: string, dir: string, run: Run): Promise<'moved' | 'starting' | 'left'> {
  for (;;) {
    const how = await serial(name, () => migrateOne(name, dir, run))
    if (how !== 'image') return how
    await run.gatewayImage().catch(() => {}) // not to be had: migrateOne leaves each that needs it
  }
}

/** How long a run waits in all for the starts it met */
const STARTS_MS = 10 * 60_000

/** Those that were being started, once that is over: outside their queue, which their start waits for. The names moved */
async function onceStarted(names: Array<{ name: string; dir: string }>, run: Run): Promise<string[]> {
  const until = Date.now() + STARTS_MS, moved: string[] = []
  for (const { name, dir } of names) {
    let how: Awaited<ReturnType<typeof inTurn>>
    do {
      while (startInProgress(name) && Date.now() < until) await new Promise(r => setTimeout(r, 1000))
      if (!fs.existsSync(dir)) break // deleted meanwhile
      how = await inTurn(name, dir, run)
      if (how === 'moved') moved.push(name)
    } while (how === 'starting' && Date.now() < until)
  }
  return moved
}

/**
 * Every sandbox, one at a time (each in its rules' queue, so no change of them runs meanwhile): behind its gateway, off
 * it, or its gateway (and frps and socat beside it) as this release makes it. Held ones are left for later, locked ones
 * too but for the last. Returns the names moved.
 */
export async function migrateEgress(): Promise<string[]> {
  const run = newRun(rememberLooks())
  if (run.env.firewall && !run.env.active) {
    console.log(egressStatus() === 'pending'
      ? `[egress] ${egressPendingWhy()}: no sandbox is moved onto or off its gateway`
      : "[egress] Purgatorium is not on egress-net: no sandbox is moved behind a gateway (see check-host.sh)")
  }
  const moved: string[] = [], starting: Array<{ name: string; dir: string }> = []
  for (const { name, dir } of roundEntries()) {
    const how = await inTurn(name, dir, run)
    if (how === 'moved') moved.push(name)
    else if (how === 'starting') starting.push({ name, dir })
  }
  return [...moved, ...await onceStarted(starting, run)]
}

/** One sandbox, as at the start: once it is unlocked (lockActions.ts). */
export async function migrateEgressOf(name: string): Promise<boolean> {
  const dir = sandboxDir(name)
  if (!dir) return false
  const run = newRun()
  const how = await inTurn(name, dir, run)
  return how === 'moved' || (how === 'starting' && (await onceStarted([{ name, dir }], run)).length > 0)
}

/** Whether its gateway, frps or socat is an earlier release's, by its file and note. Not of one without a gateway: this is about the firewall */
function stillOld(name: string, dir: string): boolean {
  if (stateOf(name)?.gateway === false) return false
  try {
    const note = readNote(dir), text = fs.readFileSync(path.join(dir, COMPOSE), 'utf8')
    if (!hasGateway(load(text))) return false
    // A note of another move does not say which containers are made: they may be of the file it began with, or, when the
    // last look at it failed, of one in between
    return toRenew(text, note).length > 0 || (note !== null && !note.renew && (why.has(name) || toRenew(note.compose, null).length > 0))
  } catch { return why.has(name) }
}

/** Begins the one line of each start about what earlier releases made: an admin waits for it (docs/egress.md) */
const CHECK = '[egress] gateway check:'

const REASON_MAX = 200
const shortWhy = (name: string) => {
  const said = (why.get(name) ?? 'not looked at in this start').replace(/\s*\n\s*/g, ' ')
  return said.length > REASON_MAX ? `${said.slice(0, REASON_MAX)}...` : said
}

/**
 * At the end of the migrations at the start: the sandboxes that still have what an earlier release made, or that none
 * has. loose: what this host's Docker makes of frps and socat all the same (looseSources): never `done` then.
 */
export function sayStillOld(loose: string | null = null): void {
  if (!firewallOn()) return
  const old = listSandboxDirs().filter(({ name, dir }) => stillOld(name, dir))
  const DONE_ALL = "every sandbox behind a gateway has this release's gateway, frps and socat"
  if (!old.length) {
    if (loose) console.warn(`${CHECK} WARNING: ${DONE_ALL}, but ${loose}`)
    else console.log(`${CHECK} done, ${DONE_ALL}`)
    return
  }
  console.warn(`${CHECK} WARNING: not finished for ${old.map(({ name }) => `${name} (${shortWhy(name)})`).join(', ')}. Each still has containers of an earlier release, whose firewall may let more through, or none in their place: see its own line above, then stop and start it, or run: docker compose restart p9m-executor. Until then keep one that you do not trust stopped${loose ? `. Also, ${loose}` : ''}`)
}

/** Instead of sayStillOld, when the migrations did not run in this start or could not be looked at */
export function sayNotLookedAt(reason: string): void {
  if (!firewallOn()) return
  console.warn(`${CHECK} WARNING: not done in this start (${reason.replace(/\s*\n\s*/g, ' ')}): sandboxes may still have the gateway, frps or socat of an earlier release, whose firewall may let more through. Put that right, then run: docker compose restart p9m-executor`)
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
    const note = readNote(dir)
    // A renewal is under way, or was cut short: then the next look at the sandbox ends it
    if (note?.renew) throw new EgressError(409, `${name}: ${note.renew.join(', ')} beside it still to be made anew: try again in a moment, and if this comes again, stop and start the sandbox first`)
    if (note) throw new EgressError(409, `${name} is still being moved: try again after Purgatorium's next start`)
    const wanted = { ...state, gateway: on }
    const text = fs.readFileSync(path.join(dir, COMPOSE), 'utf8')
    const plan = planOf(text, wanted, env, await imagesOnce()(text))
    // Written: without a gateway its start needs no image, and a visit is not to be told so any more
    const done = () => { if (!on) forgetNoImage(name) }
    if (plan.kind === 'skip') throw new EgressError(409, `It cannot be put behind a gateway: ${plan.why}`)
    if (plan.kind === 'none') {
      if (state.gateway !== on) writeState(name, wanted)
      done()
      return
    }
    // Before anything of it is taken down
    if (plan.kind !== 'remove') await ensureGatewayImage().catch(err => { throw new EgressError(503, `Nothing was changed: the gateway's image ${EGRESS_IMAGE} is not to be had (${messageOf(err)})`) })
    try {
      if (plan.kind !== 'renew' || !await renew(name, dir)) await move(name, dir, plan, { wanted })
      else if (state.gateway !== on) writeState(name, wanted)
    } catch (err) {
      if (err instanceof HeldError) { done(); throw new EgressError(409, `${err.message}. The change is written: it counts from the sandbox's next start`) }
      throw err
    }
    done()
    console.log(`[egress] ${name}: ${on ? 'put behind its gateway' : 'taken off its gateway'} by an admin`)
  })
}
