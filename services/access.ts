import { sandboxService } from './sandbox'
import type { Principal } from './principal'
import type { SandboxMeta } from './docker'

export { canAccess } from './canAccess'
import { canAccess } from './canAccess'

export { ownerView } from './ownerView'

/** A sandbox the caller may see; someone else's is reported exactly like a missing one. */
export async function getOwnedSandbox(p: Principal, name: string) {
  const sandbox = await sandboxService.getSandbox(p, name)
  if (!canAccess(p, sandbox.owner, sandbox.name)) throw new Error(`Sandbox not found: ${name}`)
  return sandbox
}

/** The same, without its apps: for what must not wait for the sandbox's own Docker */
export async function getOwnedMeta(p: Principal, name: string): Promise<SandboxMeta> {
  const sandbox = await sandboxService.sandboxMeta(p, name)
  if (!canAccess(p, sandbox.owner, sandbox.name)) throw new Error(`Sandbox not found: ${name}`)
  return sandbox
}

/** States and owners only (no app links): for counting. `all`: a listing the caller already has. */
export async function visibleSandboxStates(p: Principal, all?: SandboxMeta[]) {
  return (all ?? await sandboxService.listSandboxStates(p)).filter(s => canAccess(p, s.owner, s.name))
}

/** With app links: only the caller's sandboxes are asked for theirs. */
export async function visibleSandboxes(p: Principal) {
  return sandboxService.listSandboxes(p, s => canAccess(p, s.owner, s.name))
}
