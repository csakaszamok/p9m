import path from 'path'
import { claudeCodePrepared } from './claudeCode'
import { executor } from './executor'
import type { Caller } from './executor/types'
import { turns } from './inTurn'
import { entriesIn } from './sandboxPaths'
import { sandboxHasSsh, sandboxOwner } from './sandboxSsh'
import { ownersWithShortKeys, sshKeysOf } from './sshKeys'
import { creatorTokensOf, listTokens, revokeToken } from './tokens'

/** Who gets into a sandbox with a key, as the web does it: it has the users' keys and the tokens, the executor writes them. */

// One at a time per sandbox, the list read when its turn comes: one read before a key or a token was taken away is
// never written after that
const inTurn = turns()

const why = (err: unknown) => err instanceof Error ? err.message : err

/** A user's SSH keys as lines of authorized_keys, each with its name */
export const ownerKeysOf = (owner: string): string[] => sshKeysOf(owner).map(k => `${k.line} ${k.name}`)

/** authorized_keys of one sandbox again, from the owner's keys as they are now */
export const refreshSshKeys = (caller: Caller, name: string, owner: string): Promise<unknown> =>
  inTurn(name, () => executor().call(caller, 'sandbox.setAuthorizedKeys', { name, ownerKeys: ownerKeysOf(owner) }))

/** The owner's keys changed: into each of their sandboxes with SSH. One that cannot take them must not stop the rest. */
export async function refreshOwnerSandboxes(caller: Caller, owner: string): Promise<void> {
  const names = entriesIn().filter(e => {
    const usersDir = path.dirname(e.dir)
    return sandboxHasSsh(e.name, usersDir) && sandboxOwner(e.name, usersDir) === owner
  }).map(e => e.name)
  await Promise.all(names.map(name => refreshSshKeys(caller, name, owner).catch(err => console.error(`[ssh-keys] ${name}: could not update authorized_keys: ${why(err)}`))))
}

/** At the start: RSA keys too short, from before they were refused, out of their owners' sandboxes too. Never throws. */
export async function dropShortKeys(caller: Caller): Promise<void> {
  try { for (const owner of ownersWithShortKeys()) await refreshOwnerSandboxes(caller, owner) } catch (err) { console.error(`[ssh-keys] ${why(err)}`) }
}

/** One more key for this sandbox only. */
export const addSandboxKey = (caller: Caller, name: string, owner: string, key: string): Promise<{ added: boolean } | { error: string }> =>
  inTurn(name, () => executor().call(caller, 'sandbox.addExtraKey', { name, key, ownerKeys: ownerKeysOf(owner) }))

const claudeCodeKeys = (caller: Caller, name: string, change: { add?: { tokenId: string; key: string }; move?: { from: string; to: string } } = {}) =>
  inTurn(name, () => executor().call(caller, 'claudeCode.keys', { name, ...change, liveTokens: [...creatorTokensOf(name)] }))

/** The keys of its claude-code container again: a token of it may have expired. */
export async function refreshClaudeCodeKeys(caller: Caller, name: string): Promise<void> {
  await claudeCodeKeys(caller, name)
}

/** A menu item's key into its claude-code container: it counts at once while the token reaches the sandbox. */
export const addClaudeCodeKey = (caller: Caller, name: string, tokenId: string, key: string) => claudeCodeKeys(caller, name, { add: { tokenId, key } })

/** In each of these sandboxes that has a claude-code folder; one failing stops no other */
async function inPrepared(caller: Caller, sandboxes: string[], change?: { move: { from: string; to: string } }): Promise<void> {
  await Promise.all([...new Set(sandboxes)].map(async name => {
    try {
      if (claudeCodePrepared(name)) await claudeCodeKeys(caller, name, change)
    } catch (err) { console.error(`[claude-code] ${name}: its keys were not updated: ${why(err)}`) }
  }))
}

/**
 * The keys of a token that replaced another (the menu item signed in again, the same key) go over to the new one, in
 * these sandboxes; before the old token is revoked, so they never stop working.
 */
export const moveClaudeCodeKeys = (caller: Caller, from: string, to: string, sandboxes: string[]): Promise<void> => inPrepared(caller, sandboxes, { move: { from, to } })

/** revokeToken, then the token's key out of the claude-code containers of the sandboxes on its list, at once */
export async function revokeTokenAndKeys(caller: Caller, id: string, owner?: string): Promise<boolean> {
  const sandboxes = listTokens().find(t => t.id === id)?.sandboxes ?? []
  if (!revokeToken(id, owner)) return false
  await inPrepared(caller, sandboxes)
  return true
}
