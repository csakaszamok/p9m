import { canAccess } from './canAccess'
import { executor, systemCaller } from './executor'
import { beingCreated } from './finishingCreates'
import type { SandboxMeta } from './docker'
import type { Principal } from './principal'

/**
 * The sandboxes the running limits count (quota.ts), as the web lists them (sandboxView.ts): one being created, or
 * whose create the web still finishes, reads as creating. Apart from sandbox.ts, which the executor must not reach
 * (it reserves a place for a start: reserveWake).
 */
export async function allStates(): Promise<SandboxMeta[]> {
  return (await executor().call(systemCaller('quota'), 'sandboxes.list', {})).map(({ busy, ...s }) => beingCreated(s.name, busy) ? { ...s, status: 'creating' } : s)
}

/** Those the caller sees (access.ts visibleSandboxStates) */
export async function visibleStates(p: Principal, all?: SandboxMeta[]): Promise<SandboxMeta[]> {
  return (all ?? await allStates()).filter(s => canAccess(p, s.owner, s.name))
}
