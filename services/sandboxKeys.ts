import path from 'path'
import { claudeCodePrepared } from './claudeCode'
import { executor } from './executor'
import { ExecutorError } from './executor/errors'
import type { Caller } from './executor/types'
import { turns } from './inTurn'
import { LoginDownError } from './login/client'
import { proofFor } from './login/context'
import { login } from './login/index'
import { peek } from './login/seal'
import type { Principal } from './principal'
import { entriesIn } from './sandboxPaths'
import { sandboxHasSsh, sandboxOwner } from './sandboxSsh'

/** Who gets into a sandbox with a key, as the web does it: the login service has the users' keys and the tokens, the executor writes them. */

// One at a time per sandbox, the list read when its turn comes: one read before a key or a token was taken away is
// never written after that
const inTurn = turns()

const why = (err: unknown) => err instanceof Error ? err.message : err

/** A user's SSH keys as lines of authorized_keys, each with its name; signed: the same, as the login service signed it */
export interface OwnerKeys { signed: string; lines: string[] }

export async function ownerKeysOf(owner: string): Promise<OwnerKeys> {
  const signed = await login().call('sshKeys.signed', { owner })
  const lines = peek<{ lines?: string[] }>(signed)?.lines
  // Never taken for no keys: that would lock the owner out
  if (!Array.isArray(lines)) throw new Error("the login service's answer has no list of keys")
  return { signed, lines }
}

const notTaken = (err: unknown): boolean => err instanceof ExecutorError && err.status === 403 && /^ownerKeys: (signature|expired)$/.test(err.rule)

/**
 * send with the owner's keys as signed now. A statement the executor does not take (the login service started again
 * since, with another key, or it waited over a minute) is asked for anew, once: the executor looks at it before it does
 * anything, so nothing of the operation was done. Refused again: a login service that is not there just now.
 */
export async function withOwnerKeys<T>(keys: OwnerKeys, owner: string, send: (keys: OwnerKeys) => Promise<T>): Promise<T> {
  try { return await send(keys) } catch (err) { if (!notTaken(err)) throw err }
  const anew = await ownerKeysOf(owner)
  try { return await send(anew) } catch (err) {
    if (!notTaken(err)) throw err
    console.error(`[executor] it does not take the login service's lists of SSH keys (${(err as ExecutorError).rule}): docker compose logs p9m-executor p9m-login`)
    throw new LoginDownError({ cause: err })
  }
}

/** authorized_keys of one sandbox again, from the owner's keys as they are now */
export const refreshSshKeys = (caller: Caller, name: string, owner: string): Promise<unknown> =>
  inTurn(name, async () => withOwnerKeys(await ownerKeysOf(owner), owner, ({ signed }) => executor().call(caller, 'sandbox.setAuthorizedKeys', { name, ownerKeys: signed })))

/** The owner's keys changed: into each of their sandboxes with SSH. One that cannot take them must not stop the rest. */
export async function refreshOwnerSandboxes(caller: Caller, owner: string): Promise<void> {
  const names = entriesIn().filter(e => {
    const usersDir = path.dirname(e.dir)
    return sandboxHasSsh(e.name, usersDir) && sandboxOwner(e.name, usersDir) === owner
  }).map(e => e.name)
  await Promise.all(names.map(name => refreshSshKeys(caller, name, owner).catch(err => console.error(`[ssh-keys] ${name}: could not update authorized_keys: ${why(err)}`))))
}

/** One more key for this sandbox only. */
export const addSandboxKey = (caller: Caller, name: string, owner: string, key: string): Promise<{ added: boolean } | { error: string }> =>
  inTurn(name, async () => withOwnerKeys(await ownerKeysOf(owner), owner, ({ signed }) => executor().call(caller, 'sandbox.addExtraKey', { name, key, ownerKeys: signed })))

const claudeCodeKeys = (caller: Caller, name: string, change: { add?: { tokenId: string; key: string }; move?: { from: string; to: string } } = {}) =>
  inTurn(name, async () => executor().call(caller, 'claudeCode.keys', { name, ...change, liveTokens: await login().call('tokens.reach', { sandbox: name }) }))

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
 * these sandboxes. The login service counts the old one as live for another minute, so they never stop working.
 */
export const moveClaudeCodeKeys = (caller: Caller, from: string, to: string, sandboxes: string[]): Promise<void> => inPrepared(caller, sandboxes, { move: { from, to } })

/** Revokes a token this caller may (the admin: anyone's), then its key out of the claude-code containers of the sandboxes on its list, at once. False: no such token of theirs */
export async function revokeTokenAndKeys(caller: Principal, id: string): Promise<boolean> {
  const taken = await login().call('tokens.revoke', { proof: await proofFor(caller), id })
  if (!taken) return false
  await inPrepared(caller, taken.sandboxes)
  return true
}
