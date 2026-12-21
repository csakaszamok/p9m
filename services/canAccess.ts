import type { Principal } from './principal'

export function canAccess(p: Principal, owner: string, name?: string): boolean {
  // A token limited to one sandbox sees nothing else, whoever owns it
  if (p.sandbox !== undefined && p.sandbox !== name) return false
  // A creator token reaches only the sandboxes it made, not the owner's others
  if (p.creator && (name === undefined || !p.creator.includes(name))) return false
  return p.role === 'admin' || owner === p.sub
}
