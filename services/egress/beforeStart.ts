import yaml from 'js-yaml'
import { projectContainers } from '../docker'
import { readSandboxFileIfAny, writeSandboxFileAtomic } from '../sandboxFs'
import { sandboxDir } from '../sandboxPaths'
import { serial } from './actions'
import { GATEWAY_SERVICE, gatewayToCurrent } from './compose'
import { applyMode, egressActive, gatewayOf } from './gateways'
import { EGRESS_IMAGE } from './image'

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
 * Also its gateway's image, when compose is to make the gateway's container (gatewayImageBeforeStart).
 */
export async function envoyBeforeStart(name: string): Promise<void> {
  if (!gatewayOf(name)) return
  await serial(name, async () => {
    await gatewayImageBeforeStart(name)
    if (egressActive()) await applyMode(name)
  })
}

/**
 * A compose file that still names an older gateway image (the start's migration left the sandbox for later: held for a
 * restore, locked, or the firewall pending) and no gateway container: compose would make it from that image, and the
 * Docker filter refuses a gateway on any image but EGRESS_IMAGE (isGateway). The file gets this release's image (and
 * the gateway's sysctls with it, gatewayToCurrent) first.
 * A gateway container that is there is started as it is: the migration at Purgatorium's next start makes it anew.
 */
async function gatewayImageBeforeStart(name: string): Promise<void> {
  const dir = sandboxDir(name)
  const text = dir ? readSandboxFileIfAny(dir, COMPOSE) : null
  if (text === null) return
  const doc = yaml.load(text) as { services?: Record<string, Record<string, unknown> | null> } | null
  const gateway = doc?.services?.[GATEWAY_SERVICE]
  if (!gateway || typeof gateway.image !== 'string' || gateway.image === EGRESS_IMAGE) return
  if ((await projectContainers(name)).some(c => c.service === GATEWAY_SERVICE)) return
  gatewayToCurrent(gateway)
  writeSandboxFileAtomic(dir!, COMPOSE, yaml.dump(doc, { lineWidth: -1 }), 0o644)
  console.log(`[egress] ${name}: its gateway on ${EGRESS_IMAGE} before its start`)
}
