import fs from 'fs'
import path from 'path'
import yaml from 'js-yaml'
import { composeStop, composeUpService, startUnderWay } from '../compose'
import { assertFilesThere } from '../composeFiles'
import { projectContainers, type ProjectContainer } from '../docker'
import { HeldError } from '../hold'
import { assertNotSealed, LockedError } from '../lock'
import { isRemoving } from '../removing'
import { readSandboxFileIfAny, writeSandboxFileAtomic } from '../sandboxFs'
import type { Look } from '../executor/hostFolders'
import { assertMadeAgain } from '../executor/notMadeAgain'
import { assertMountsAllowed } from '../executor/ownFolders'
import { isDindText } from '../networkMigration'
import { GATEWAY_SERVICE, renewGateway, renewOrder, type ComposeDoc } from './compose'
import { ENVOY_FILE } from './envoyFile'
import { forgetGateways } from './gateways'
import { readNote, removeNote, RUNNING, wasOf, writeNote, type Note } from './moveNote'
import { EgressError } from './rules'
import { EGRESS_FILE } from './state'

/**
 * The gateway of a sandbox, and frps and socat, as this release makes them, one after another (the two of them also in one
 * without a gateway); the sandbox's own container is never touched. Nothing is put back when one of them fails: the Docker filter lets no gateway of an
 * earlier release be made, so that way the sandbox would be lost. Its file stays the new one and the note says what is
 * still to be made: the next pass, or the sandbox's next start, goes on from there.
 */

const COMPOSE = 'docker-compose.yml'
const messageOf = (err: unknown) => err instanceof Error ? err.message : String(err)

/** Its services whose containers are of an earlier release, by its file and the note of a renew cut short; in the order they are made */
export function toRenew(text: string, note: Note | null): string[] {
  const doc = yaml.load(text) as ComposeDoc | null
  if (!doc || typeof doc !== 'object' || !doc.services || isDindText(text)) return [] // dind's cannot be made any more: they start as they are
  const still = (note?.renew ?? []).filter(s => s in (doc.services as object))
  return renewOrder([...new Set([...still, ...renewGateway(doc)])])
}

/** Whether the sandbox itself runs now: one beside it may be half made, or started by itself */
export function sandboxRuns(list: ProjectContainer[]): boolean {
  const own = list.filter(c => c.service === 'sandbox')
  return (own.length ? own : list).some(c => RUNNING.has(c.state))
}

/**
 * Whether they can be made anew one by one: nothing of it is there (only its file changes), its gateway's container is,
 * or it went in such a pass. note: null, or one another kind of move left (then not). gated: its file has a gateway;
 * one without must have no container of it left.
 */
export function renewsOneByOne(list: ProjectContainer[], note: Note | null, gated: boolean): boolean {
  if (note && !note.renew) return false
  if (!gated) return !list.some(c => c.service === GATEWAY_SERVICE)
  return !list.length || list.some(c => c.service === GATEWAY_SERVICE) || !!note?.renew?.includes(GATEWAY_SERVICE)
}

/**
 * A create's or a delete's compose is half way: its containers may look out of step (socat before the gateway, the
 * gateway gone before socat), and a heal would bring back what a delete takes away.
 */
export async function beingMadeOrRemoved(name: string): Promise<boolean> {
  const { isCreating } = await import('../executor/busy')
  return isCreating(name) || isRemoving(name)
}

/** A delete (or a create) that began after its containers were taken down: nothing of it is brought back up. */
export class GoneMeanwhile extends EgressError {
  constructor(name: string) { super(409, `${name} is being deleted or created: its containers were not brought back up`) }
}

/** What Docker said in the end: compose's error is its whole output, with the command before it */
export const lastLineOf = (err: unknown) => messageOf(err).split('\n').map(l => l.trim()).filter(Boolean).at(-1) ?? ''

/** Some of its containers were made anew, the rest is still to be. short: for a line that names many sandboxes */
export class HalfRenewed extends Error {
  constructor(readonly short: string, rest: string) { super(`${short}. ${rest}`) }
}

/** A new run: the web opens its session from its event */
export async function startedAgain(name: string, dir: string): Promise<void> {
  ;(await import('../executor/busy')).markWoken(name)
  ;(await import('../executor/events')).announceStarted(name, dir)
}

/** What is lost by it is not made again: the gateway goes last, once frps and socat take no other network's sources */
async function assertCanBeMade(name: string, composePath: string, look?: Look): Promise<void> {
  // Envoy's file is written before its container is made
  try { assertMadeAgain(name); assertFilesThere(composePath, ENVOY_FILE); await assertMountsAllowed(name, fs.readFileSync(composePath, 'utf8'), { look }) } catch (e) { throw new EgressError(409, messageOf(e)) }
}

/**
 * Within its start's claim. list: its containers; each new one runs when the sandbox does then, else it is made stopped.
 * before: what else is written first, Envoy's file too. The gateway's address is fixed in the file and the sandbox's
 * route goes on to it; its tunnel finds frps again by its name.
 */
export async function renewContainers(name: string, dir: string, list: ProjectContainer[], o: { before?: () => Promise<void>; look?: Look } = {}): Promise<void> {
  const composePath = path.join(dir, COMPOSE)
  if (list.length) { assertNotSealed(composePath); await assertCanBeMade(name, composePath, o.look) }
  await o.before?.()
  const text = fs.readFileSync(composePath, 'utf8'), prior = readNote(dir)
  const services = toRenew(text, prior)
  const doc = yaml.load(text) as ComposeDoc
  const start = sandboxRuns(list)
  // Without frps and socat its address reaches Purgatorium: a waiting page. Their session went with them
  const unreachable = start && services.some(s => s !== GATEWAY_SERVICE)
  if (unreachable) (await import('../executor/busy')).markWoken(name)
  // begun: one was to come up; made: one did. A pass that made none is no new run: it would never fall asleep
  let begun = false, made = false
  const settle = async () => {
    if (!begun) return
    if (sandboxRuns(await projectContainers(name))) { if (unreachable && made) await startedAgain(name, dir) }
    // It fell asleep meanwhile: no session, which would wake it, and what came up beside it since is stopped too. Not
    // while its own container is made anew (its settings), which looks the same for a moment
    else if (!startUnderWay(composePath)) await composeStop(composePath).catch(err => console.error(`[egress] ${name}: put to sleep while its gateway was made anew, and what came up since could not be stopped (${messageOf(err)}): stop it again`))
  }
  const changed = renewGateway(doc).length > 0
  const note: Note = { was: wasOf(list), compose: prior?.compose ?? text, daemon: readSandboxFileIfAny(dir, 'daemon.json'), egress: readSandboxFileIfAny(dir, EGRESS_FILE), renew: services }
  if (list.length) writeNote(dir, note)
  if (changed) { writeSandboxFileAtomic(dir, COMPOSE, yaml.dump(doc, { lineWidth: -1 }), 0o644); forgetGateways() }
  for (const [i, service] of (list.length ? services : []).entries()) {
    const gone = async () => { if (await beingMadeOrRemoved(name)) { removeNote(dir); throw new GoneMeanwhile(name) } }
    await gone()
    try {
      const runs = sandboxRuns(await projectContainers(name)) // a Sleep does not wait for this
      assertNotSealed(composePath) // put to sleep and locked since: the filter would refuse the new one once the old is gone
      begun ||= runs
      await composeUpService(composePath, service, runs)
      made ||= runs
    } catch (err) {
      if (err instanceof HeldError || err instanceof LockedError) throw err
      await settle().catch(() => {})
      throw new HalfRenewed(`its ${service} could not be made anew: ${lastLineOf(err)}`, `Still to be made: ${services.slice(i).join(', ')}; the sandbox's own container was not touched`)
    }
    await gone()
    writeNote(dir, { ...note, renew: services.slice(i + 1) })
  }
  removeNote(dir)
  await settle()
}
