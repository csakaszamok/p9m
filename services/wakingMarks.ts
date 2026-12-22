import { isAdminOwner } from './allowlist'

/**
 * Sandboxes being started per owner: a start takes seconds, and two at once must not both pass the running limit.
 * Kept apart from quota.ts so the executor (a backup that starts a sandbox again) can mark one without reaching the
 * web's sandbox list.
 */
export const waking = new Map<string, Set<string>>()

export function markWaking(owner: string, name: string): () => void {
  const set = waking.get(owner) ?? new Set<string>()
  waking.set(owner, set)
  set.add(name)
  return () => { set.delete(name); if (!set.size && waking.get(owner) === set) waking.delete(owner) }
}

/** A running slot without asking, for a sandbox that is started again after a hold; release() once its start finished. */
export function keepPlace(owner: string, name: string): () => void {
  return isAdminOwner(owner) ? () => {} : markWaking(owner, name)
}
