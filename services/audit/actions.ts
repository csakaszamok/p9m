/** Who the actor is: the request's principal, the handler's setAuditActor (ANONYMOUS without a call), or nobody. */
export type ActorHow = 'principal' | 'handler' | 'anonymous'

export type ActionEntry =
  | { audit: false; why: string }
  | {
    action: string
    /** param: the route's [param] holding the target's name */
    target?: { kind: string; param?: string }
    /** The only detail keys kept */
    detail?: string[]
    actor?: ActorHow
    /** Whether an event is written at all, from the status */
    only?: (status: number) => boolean
  }

/** Every route, keyed 'METHOD route dir' (e.g. 'POST sandboxes/[name]/stop'): an action, or why it is not audited. */
export const ACTIONS: Record<string, ActionEntry> = {}

export function entryFor(route: string): ActionEntry | undefined {
  return Object.hasOwn(ACTIONS, route) ? ACTIONS[route] : undefined
}
