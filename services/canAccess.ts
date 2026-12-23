import type { Principal } from './principal'

/**
 * The admin, with all their rights. An admin's token for one sandbox, or for what it made, has the role too (grant.use),
 * and none of what only the admin may: its proof reaches the web, and must be worth no more than the token
 */
export const isAdmin = (p: { role: string; sandbox?: string; creator?: readonly string[] }): boolean =>
  p.role === 'admin' && p.sandbox === undefined && p.creator === undefined

export function canAccess(p: Principal, owner: string, name?: string): boolean {
  // A token limited to one sandbox sees nothing else, whoever owns it
  if (p.sandbox !== undefined && p.sandbox !== name) return false
  // A creator token reaches only the sandboxes it made, not the owner's others
  if (p.creator && (name === undefined || !p.creator.includes(name))) return false
  // A token for one sandbox is always its owner's (grant.make): one made again by another user under that name is not
  // reached. An admin's creator token may list a user's sandbox, which their desktop app opened
  return (p.role === 'admin' && p.sandbox === undefined) || owner === p.sub
}
