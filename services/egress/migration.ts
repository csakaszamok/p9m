import fs from 'fs'
import path from 'path'
import yaml from 'js-yaml'
import { composeCreate, composeDown, composeUp } from '../compose'
import { getSandboxState, resolveHostSandboxesDir, type SandboxState } from '../docker'
import { HeldError, holdIn, skipHeld } from '../hold'
import { foxgloveVersion, imagesThisHostRuns, movedImage, older, withLogRotation } from '../imageMigration'
import { lockIn } from '../lock'
import { imageKind, isDindSandbox, runtimeImages, runtimeLabelOf } from '../networkMigration'
import { isRemoving } from '../removing'
import { loadRuntime, type RuntimeEgress } from '../runtimeLoader'
import { readSandboxFileIfAny, writeSandboxFileAtomic } from '../sandboxFs'
import { listSandboxDirs, sandboxDir, sandboxesDir } from '../sandboxPaths'
import { freeSubnet, subnetLock } from '../sandboxSubnet'
import { keepLastPrune } from '../sleepPrune'
import { startInProgress } from '../startClaim'
import { allocateSubnet } from '../subnetPool'
import { EgressError, NOT_FILTERED, serial } from './actions'
import { GATEWAY_SERVICE, hasGateway, sandboxAddressesIn, withGateway, withoutGateway, type ComposeDoc } from './compose'
import { applyMode, egressActive, egressNet, firewallOn, forgetGateways, freeEgressIp } from './gateways'
import { EGRESS_IMAGE } from './image'
import { EGRESS_FILE, MOVE_FILE, stateOf, writeState, type EgressState } from './state'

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
  try { return loadRuntime(name).egress } catch { return undefined }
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
async function build(plan: Exclude<Plan, { kind: 'none' | 'skip' }>, name: string, hostDir: string): Promise<string> {
  const doc = load(plan.text)
  if (plan.kind === 'remove') withoutGateway(doc, name)
  else if (plan.kind === 'image') (doc.services![GATEWAY_SERVICE] as Service).image = EGRESS_IMAGE
  else {
    const own = sandboxAddressesIn(plan.text)
    const subnet = (doc as { networks?: { default?: { ipam?: { config?: Array<{ subnet?: string }> } } } }).networks?.default?.ipam?.config?.[0]?.subnet
    const block = own && subnet ? allocateSubnet(subnet, [])! : await freeSubnet()
    withGateway(doc, name, { network: plan.network, block, egressIp: freeEgressIp(), via: egressNet().via, sandboxDir: hostDir })
  }
  return dump(doc)
}

type Was = 'running' | 'stopped' | 'none'
/** What it was before it was moved: compose file, daemon.json and egress.json as they were (null: none) */
interface Note { was: Was; compose: string; daemon: string | null; egress: string | null }

const wasOf = (s: SandboxState | null): Was => !s ? 'none' : s.status === 'running' || s.error ? 'running' : 'stopped'

/** null: no note; throws for one that cannot be read (nothing tells what the sandbox was: it is left alone) */
function readNote(dir: string): Note | null {
  if (!fs.existsSync(path.join(dir, MOVE_FILE))) return null
  const n = JSON.parse(readSandboxFileIfAny(dir, MOVE_FILE, 4 * 1024 * 1024) ?? 'null') as Partial<Note> | null
  const text = (v: unknown) => v === null || typeof v === 'string'
  if (!n || !['running', 'stopped', 'none'].includes(n.was as string) || typeof n.compose !== 'string' || !text(n.daemon) || !text(n.egress)) {
    throw new Error(`its ${MOVE_FILE} cannot be read`)
  }
  return n as Note
}
const writeNote = (dir: string, note: Note) => writeSandboxFileAtomic(dir, MOVE_FILE, JSON.stringify(note), 0o600)
const removeNote = (dir: string) => fs.rmSync(path.join(dir, MOVE_FILE), { force: true })

/** Every container of it gone, the file's and those the file no longer names (the gateway on the way back). */
async function takeDown(name: string, composePath: string, was: Was): Promise<void> {
  if (was === 'none') return
  // Its last prune line is in the stopped container's log, which goes with it
  if (was === 'stopped') await keepLastPrune(name)
  await composeDown(composePath, { orphans: true })
}

/** As it was: started (with a Sablier session for its new containers, as after any start), made stopped, or nothing. */
async function bringUp(name: string, composePath: string, was: Was): Promise<void> {
  if (was === 'running') {
    await composeUp(composePath)
    const { markWoken, primeSablierSession } = await import('../wake')
    markWoken(name)
    primeSablierSession(name, 150).catch(() => {})
  } else if (was === 'stopped') await composeCreate(composePath)
}

function putBack(dir: string, file: string, text: string | null, mode: number): void {
  if (text === null) fs.rmSync(path.join(dir, file), { force: true })
  else writeSandboxFileAtomic(dir, file, text, mode)
}

/** Its files as the note has them, its containers from them as they were; true when that worked (the note goes). */
async function undo(name: string, dir: string, note: Note): Promise<boolean> {
  const composePath = path.join(dir, COMPOSE)
  try {
    fs.writeFileSync(composePath, note.compose)
    forgetGateways()
    putBack(dir, DAEMON, note.daemon, 0o644)
    putBack(dir, EGRESS_FILE, note.egress, 0o600)
    await takeDown(name, composePath, note.was)
    await bringUp(name, composePath, note.was)
    removeNote(dir)
    return true
  } catch (err) {
    console.error(`[egress] ${name}: could not be put back as it was (${messageOf(err)}): Purgatorium tries again at its next start`)
    return false
  }
}

/**
 * Moves one sandbox as the plan says. wanted: its new rules (setGateway), written with the new file. Throws when it
 * could not, after putting it back as it was.
 */
async function move(name: string, dir: string, plan: Exclude<Plan, { kind: 'none' | 'skip' }>, wanted?: EgressState): Promise<void> {
  const composePath = path.join(dir, COMPOSE)
  const prior = readNote(dir)
  const was = prior?.was ?? wasOf(await getSandboxState(name))
  const note: Note = prior ?? { was, compose: fs.readFileSync(composePath, 'utf8'), daemon: readSandboxFileIfAny(dir, DAEMON), egress: readSandboxFileIfAny(dir, EGRESS_FILE) }
  const hostDir = plan.kind === 'add' ? `${await resolveHostSandboxesDir()}${dir.slice(sandboxesDir().length)}` : ''
  let noted = false
  try {
    await subnetLock(async () => {
      const next = await build(plan, name, hostDir) // a throw here has changed nothing
      writeNote(dir, note)
      noted = true
      if (wanted) writeState(name, wanted)
      else if (plan.kind === 'add' && !stateOf(name)) writeState(name, MOVED_STATE)
      // Envoy's file before the gateway's container is made (a bind of a file not there would be made a directory)
      if (plan.kind !== 'remove') await applyMode(name)
      // dockerd reads it when the sandbox starts: with the new image, log rotation (as the image migration gives it)
      const rotated = plan.kind === 'add' && note.daemon !== null ? withLogRotation(note.daemon) : null
      if (rotated !== null) fs.writeFileSync(path.join(dir, DAEMON), rotated)
      fs.writeFileSync(composePath, next)
      forgetGateways()
    })
    await takeDown(name, composePath, was)
    await bringUp(name, composePath, was)
  } catch (err) {
    if (!noted) throw err
    const back = await undo(name, dir, note)
    throw new Error(`${messageOf(err)}. ${back ? 'It is as it was' : "It could not be put back as it was: Purgatorium tries again at its next start"}`)
  }
  removeNote(dir)
}

/** A move a stopped Purgatorium left half done, whose file is already right: its containers as they were. */
async function finish(name: string, dir: string, note: Note): Promise<void> {
  const composePath = path.join(dir, COMPOSE)
  await takeDown(name, composePath, note.was)
  await bringUp(name, composePath, note.was)
  removeNote(dir)
}

const DONE: Record<Exclude<Plan, { kind: 'none' | 'skip' }>['kind'], string> = {
  add: 'behind its gateway',
  remove: 'taken off its gateway',
  image: `its gateway on ${EGRESS_IMAGE}`,
}

const envNow = (): Env => ({ firewall: firewallOn(), active: egressActive() })

/** The runtimes' images this host runs, asked for once per run and only when a sandbox's own is too old. */
function imagesOnce(): (text: string) => Promise<Record<string, string>> {
  let images: Promise<Record<string, string>> | null = null
  return text => needsNewImage(text) ? (images ??= imagesThisHostRuns(runtimeImages())) : Promise.resolve({})
}

/** One sandbox at the start (or once unlocked): moved, finished, or left for later. true: it was moved. */
async function migrateOne(name: string, dir: string, env: Env, images: (text: string) => Promise<Record<string, string>>): Promise<boolean> {
  if (skipHeld('egress', name, dir)) return false
  if (lockIn(dir)) { console.log(`[egress] ${name}: locked, left for when it is unlocked`); return false }
  let note: Note | null, text: string
  try {
    note = readNote(dir)
    text = fs.readFileSync(path.join(dir, COMPOSE), 'utf8')
  } catch (err) {
    console.error(`[egress] ${name}: left as it is (${messageOf(err)})`)
    return false
  }
  const plan = planOf(text, stateOf(name), env, await images(text))
  if (plan.kind === 'none' || plan.kind === 'skip') {
    if (plan.kind === 'skip') console.log(`[egress] ${name}: no gateway, ${plan.why}`)
    if (note) {
      try { await finish(name, dir, note); console.log(`[egress] ${name}: what an earlier start left half done is finished`) } catch (err) {
        console.error(`[egress] ${name}: what an earlier start left half done could not be finished (${messageOf(err)}): tried again at the next start`)
      }
    } else if (plan.kind === 'none' && env.firewall && env.active && hasGateway(load(text))) {
      // Envoy's file as this release and the rules make it (a copy, a restore, a new never list while it was off)
      try { await applyMode(name) } catch (err) { console.error(`[egress] ${name}: its gateway's configuration could not be written (${messageOf(err)})`) }
    }
    return false
  }
  try {
    await move(name, dir, plan)
    console.log(`[egress] ${name}: ${DONE[plan.kind]}`)
    return true
  } catch (err) {
    console.error(`[egress] ${name} failed, tried again at the next start: ${messageOf(err)}`)
    return false
  }
}

/**
 * Every sandbox, one at a time (each in its rules' queue, so no change of them runs meanwhile): behind its gateway, off
 * it, or its gateway on the current image. Held and locked ones are left for later. Returns the names moved.
 */
export async function migrateEgress(): Promise<string[]> {
  const env = envNow()
  if (env.firewall && !env.active) console.log("[egress] Purgatorium is not on egress-net: no sandbox is moved behind a gateway (see check-host.sh)")
  const images = imagesOnce()
  const moved: string[] = []
  for (const { name, dir } of listSandboxDirs()) {
    if (await serial(name, () => migrateOne(name, dir, env, images))) moved.push(name)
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
    if (!env.firewall || !env.active) throw new EgressError(409, OFF_HERE)
    const hold = holdIn(dir)
    if (hold) throw new EgressError(409, new HeldError(name, hold).message)
    if (lockIn(dir)) throw new EgressError(409, `${name} is locked: unlock it first`)
    const { isCreating } = await import('../wake')
    if (isCreating(name) || isRemoving(name) || startInProgress(name)) throw new EgressError(409, `${name} is being created, started or deleted: try again when that is done`)
    if (readNote(dir)) throw new EgressError(409, `${name} is still being moved: try again after Purgatorium's next start`)
    const wanted = { ...state, gateway: on }
    const text = fs.readFileSync(path.join(dir, COMPOSE), 'utf8')
    const plan = planOf(text, wanted, env, await imagesOnce()(text))
    if (plan.kind === 'skip') throw new EgressError(409, `It cannot be put behind a gateway: ${plan.why}`)
    if (plan.kind === 'none') {
      if (state.gateway !== on) writeState(name, wanted)
      return
    }
    await move(name, dir, plan, wanted)
    console.log(`[egress] ${name}: ${on ? 'put behind its gateway' : 'taken off its gateway'} by an admin`)
  })
}
