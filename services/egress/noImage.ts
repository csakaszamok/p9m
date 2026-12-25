import { ensureGatewayImage, gatewayImageHere } from './gatewayImage'
import { EGRESS_IMAGE } from './image'

/**
 * A start that has to make the sandbox's gateway, and this release's image of it is not to be had. The Docker filter lets
 * no other one be made, so the sandbox stays closed until the image is there.
 */
export class NoGatewayImage extends Error {
  code = 'NO_IMAGE' as const
  constructor(name: string, why: string) {
    super(`${name}: its egress gateway needs the image ${EGRESS_IMAGE}, which is not on this server and could not be pulled (${why}). Without it neither the gateway is made nor the sandbox started. Let the server reach ghcr.io, or bring the image there: docker pull ${EGRESS_IMAGE}. The sandbox starts at its next visit or Start once the image is there`)
  }
}

/** Sandboxes whose last start ended so, and with what: a visit does not try again each time the page asks */
const waiting = new Map<string, NoGatewayImage>()
export function noteNoImage(name: string, err: NoGatewayImage): void { waiting.set(name, err); pulledAt = Date.now() }
export const forgetNoImage = (name: string): void => { waiting.delete(name) }

/** The page asks every 30 s, but anybody may ask as fast as they like: Docker is asked this often at most */
const LOOK_MS = 1_000
/** Its pull is tried again this often while visits come; nobody waits for it, so it has the time a slow line needs */
const PULL_MS = 30_000
let lookedAt = 0, pulledAt = 0, pulling = false

/** Why it would fail again now; null: nothing known against its start, or the image is there since */
export async function stillNoImage(name: string): Promise<NoGatewayImage | null> {
  const known = waiting.get(name)
  if (!known || Date.now() - lookedAt < LOOK_MS) return known ?? null
  lookedAt = Date.now()
  if (await gatewayImageHere()) { waiting.clear(); return null }
  if (!pulling && Date.now() - pulledAt >= PULL_MS) {
    pulling = true
    void ensureGatewayImage().catch(() => {}).finally(() => { pulling = false; pulledAt = Date.now() })
  }
  return known
}
