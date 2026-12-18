import { serial } from './actions'
import { applyMode, egressActive, gatewayOf } from './gateways'

/**
 * Before a sandbox's containers start (a start, a wake, a restart): its gateway's Envoy file as its egress.json says
 * now. That file may have been changed behind Purgatorium's back (a copy unpacked by scripts/clone-sandbox.mjs, a file
 * put back by hand); Envoy would then run another mode's shape than the rules. In the sandbox's rules' queue, so no
 * change of mode runs beside it. Throws when it cannot be written: the start is refused rather than run more open
 * than the rules. Not covered: a start of the gateway's container that does not go through Purgatorium (Sablier's own
 * start of the group, Docker's restart policy, a start by hand): Envoy then runs the file from the last time Purgatorium
 * wrote it; any change of the rules through Purgatorium writes it again and restarts the gateway.
 */
export async function envoyBeforeStart(name: string): Promise<void> {
  if (!egressActive() || !gatewayOf(name)) return
  await serial(name, () => applyMode(name))
}
