import yaml from 'js-yaml'
import { projectContainers } from '../docker'
import { readSandboxFileIfAny, writeSandboxFileAtomic } from '../sandboxFs'
import { sandboxDir } from '../sandboxPaths'
import { serial } from '../executor/egress'
import { applyMode } from '../executor/egressFiles'
import { HeldError } from '../hold'
import { LockedError } from '../lock'
import { GATEWAY_SERVICE, hasGateway, renewGateway, type ComposeDoc } from './compose'
import { ensureGatewayImage, PULL_FOR_START_MS } from './gatewayImage'
import { egressActive, forgetGateways, gatewayOf } from './gateways'
import { EGRESS_IMAGE } from './image'
import { readNote, type Note } from './moveNote'
import { NoGatewayImage } from './noImage'
import { renewContainers, renewsOneByOne, toRenew } from './renew'

const COMPOSE = 'docker-compose.yml'

/**
 * Before a sandbox's containers start (a start, a wake, a restart): its gateway's Envoy file as its egress.json says
 * now. That file may have been changed behind Purgatorium's back (a copy unpacked by scripts/clone-sandbox.mjs, a file
 * put back by hand); Envoy would then run another mode's shape than the rules. In the sandbox's rules' queue, so no
 * change of mode runs beside it. Throws when it cannot be written: the start is refused rather than run more open
 * than the rules. Not covered: a start of the gateway's container that does not go through Purgatorium (Sablier's own
 * start of the group, Docker's restart policy, a start by hand): Envoy then runs the file from the last time Purgatorium
 * wrote it; any change of the rules through Purgatorium writes it again and restarts the gateway.
 *
 * Also its gateway, frps and socat as this release makes them, where a migration left them (renewedBeforeStart); the
 * two of them also without a gateway.
 * noImage: imageBeforeStop's answer, not asked for again.
 */
export async function envoyBeforeStart(name: string, noImage: Error | null = null): Promise<void> {
  const gated = gatewayOf(name) !== null
  if (!gated && !oldBeside(name)) return
  await serial(name, async () => {
    if (gated && egressActive()) await applyMode(name)
    await renewedBeforeStart(name, noImage)
  })
}

/** Whether something of it is an earlier release's, by its file and note; what cannot be read is left to the start */
function oldBeside(name: string): boolean {
  const dir = sandboxDir(name)
  try { return dir !== null && toRenew(readSandboxFileIfAny(dir, COMPOSE) ?? '', readNote(dir)).length > 0 } catch { return false }
}

/**
 * For a restart, while the sandbox still runs: the image renewedBeforeStart will need, if any. Why it is not to be had, or
 * null. Throws NoGatewayImage for one made anew only in part: stopped, it could not start again.
 */
export async function imageBeforeStop(name: string): Promise<Error | null> {
  const dir = sandboxDir(name)
  if (!dir || !gatewayOf(name) || !egressActive()) return null
  let note: Note | null
  try {
    note = readNote(dir)
    if (!toRenew(readSandboxFileIfAny(dir, COMPOSE) ?? '', note).length) return null
  } catch { return null } // a note that cannot be read: nothing is made anew
  try { await ensureGatewayImage(PULL_FOR_START_MS); return null } catch (err) {
    if (note?.renew) throw new NoGatewayImage(name, messageOf(err))
    return err as Error
  }
}

/**
 * What the migration at Purgatorium's start left of an earlier release (the sandbox was held or locked, the image was not
 * to be had, a step failed). With no containers, or none of the gateway, only the file is changed: compose makes them from
 * it, and the Docker filter refuses a gateway on any image but EGRESS_IMAGE: with no containers, and without that image, the
 * start ends here (NoGatewayImage), before anything is changed. With the old containers there, they are made
 * anew before they start. When that cannot be done and nothing is changed yet, it starts as it is, and the log says so;
 * once one of them is gone the start fails, and the next one goes on from there.
 */
async function renewedBeforeStart(name: string, noImage: Error | null): Promise<void> {
  const dir = sandboxDir(name)
  const text = dir ? readSandboxFileIfAny(dir, COMPOSE) : null
  if (text === null) return
  let note: Note | null = null, readable = true
  try { note = readNote(dir!) } catch { readable = false }
  const old = toRenew(text, note).length > 0, gated = hasGateway(yaml.load(text) as ComposeDoc)
  const list = await projectContainers(name)
  const image = () => noImage ? Promise.reject(noImage) : ensureGatewayImage(PULL_FOR_START_MS)
  // Deep sleep: compose makes its gateway at this start, whatever its file named so far
  if (gated && !list.length) await image().catch(err => { throw new NoGatewayImage(name, messageOf(err)) })
  if (!old) return
  if (!readable || !renewsOneByOne(list, note, gated)) {
    // Without a gateway: compose.ts writes it when it makes them
    if (gated && !list.some(c => c.service === GATEWAY_SERVICE)) renewFile(name, dir!, text)
    return
  }
  // Its new gateway could not work yet: only one that is missing is made
  if (!egressActive() && list.some(c => c.service === GATEWAY_SERVICE)) return
  const asItIs = (err: unknown) => console.error(`[egress] ${name}: starts with the ${gated ? 'gateway, ' : ''}frps and socat of an earlier release (${messageOf(err)})`)
  if (gated && list.length) {
    try { await image() } catch (err) {
      if (note) throw new NoGatewayImage(name, messageOf(err)) // some of it is gone already
      return asItIs(err)
    }
  }
  try { await renewContainers(name, dir!, list) } catch (err) {
    if (err instanceof HeldError || err instanceof LockedError || !list.length || readNote(dir!)) throw err
    return asItIs(err)
  }
  if (gated) console.log(list.length ? `[egress] ${name}: its gateway on ${EGRESS_IMAGE}` : namedOnly(name))
  else console.log(`[egress] ${name}: its frps and socat are this release's`)
}

const messageOf = (err: unknown) => err instanceof Error ? err.message : String(err)
/** Nothing is made yet: that is the start's */
const namedOnly = (name: string) => `[egress] ${name}: its docker-compose.yml names ${EGRESS_IMAGE} now, for the gateway its start makes`

function renewFile(name: string, dir: string, text: string): void {
  const doc = yaml.load(text) as ComposeDoc | null
  if (!doc || !hasGateway(doc) || !renewGateway(doc).length) return
  writeSandboxFileAtomic(dir, COMPOSE, yaml.dump(doc, { lineWidth: -1 }), 0o644)
  forgetGateways()
  console.log(namedOnly(name))
}
