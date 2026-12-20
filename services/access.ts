import { sandboxService } from './sandbox'
import type { Principal } from './principal'
import type { SandboxMeta } from './docker'

export function canAccess(p: Principal, owner: string, name?: string): boolean {
  // A token limited to one sandbox sees nothing else, whoever owns it
  if (p.sandbox !== undefined && p.sandbox !== name) return false
  // A creator token reaches only the sandboxes it made, not the owner's others
  if (p.creator && (name === undefined || !p.creator.includes(name))) return false
  return p.role === 'admin' || owner === p.sub
}

/** The caller as their owner, without a token's limits: for counting what the owner has (quota). */
export function ownerView(p: Principal): Principal {
  const { creator: _creator, sandbox: _sandbox, ...rest } = p
  return rest
}

/** A sandbox the caller may see; someone else's is reported exactly like a missing one. */
export async function getOwnedSandbox(p: Principal, name: string) {
  const sandbox = await sandboxService.getSandbox(p, name)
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
