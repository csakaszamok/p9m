import path from 'path'
import { claudeCodePrepared } from './claudeCode'
import { executor, systemCaller } from './executor'
import { ExecutorError } from './executor/errors'
import type { Caller } from './executor/types'
import { turns } from './inTurn'
import { LoginDownError } from './login/client'
import { proofFor } from './login/context'
import { login } from './login/index'
import { peek } from './login/seal'
import type { Principal } from './principal'
import { entriesIn, sandboxDir } from './sandboxPaths'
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

/** Sandboxes that a removed key may still open, and the last error said of each: the key watch goes on with them */
const behind = new Map<string, string>()

/** A change of the owner's keys may not have reached this sandbox: the key watch looks at it */
export function lookAtKeysAgain(name: string): void { if (!behind.has(name)) behind.set(name, '') }

/** One write of its authorized_keys; how the last one ended says whether the sandbox is behind */
const writeKeys = (name: string, owner: string, write: (signed: string) => Promise<unknown>): Promise<void> => inTurn(name, async () => {
  try {
    await withOwnerKeys(await ownerKeysOf(owner), owner, ({ signed }) => write(signed))
    behind.delete(name)
  } catch (err) { lookAtKeysAgain(name); throw err }
})

/** The same of the claude-code containers, that a revoked token's key may still open */
const containersBehind = new Map<string, string>()

/** Said once for each message: the key watch tries every minute */
function sayOnce(list: Map<string, string>, name: string, err: unknown, say: (msg: string) => string): void {
  const msg = String(why(err))
  if (list.get(name) === msg) return
  list.set(name, msg)
  console.error(say(msg))
}
const sayBehind = (name: string, err: unknown): void =>
  sayOnce(behind, name, err, msg => `[ssh-keys] ${name}: could not update authorized_keys, a removed key may still open it (tried again every minute): ${msg}`)
const sayContainerBehind = (name: string, err: unknown): void =>
  sayOnce(containersBehind, name, err, msg => `[claude-code] ${name}: its keys were not updated, a revoked token's key may still open its container (tried again every minute): ${msg}`)

/** authorized_keys of one sandbox again, from the owner's keys as they are now */
export const refreshSshKeys = (caller: Caller, name: string, owner: string): Promise<void> =>
  writeKeys(name, owner, signed => executor().call(caller, 'sandbox.setAuthorizedKeys', { name, ownerKeys: signed }))

/** Every sandbox with SSH and whose it is */
const withSsh = () => entriesIn().flatMap(e => {
  const usersDir = path.dirname(e.dir), owner = sandboxHasSsh(e.name, usersDir) ? sandboxOwner(e.name, usersDir) : null
  return owner === null ? [] : [{ name: e.name, owner }]
})

/** The owner's keys changed: into each of their sandboxes with SSH. One that cannot take them must not stop the rest. Those that could not */
export async function refreshOwnerSandboxes(caller: Caller, owner: string): Promise<string[]> {
  const names = withSsh().filter(s => s.owner === owner).map(s => s.name)
  const failed = await Promise.all(names.map(name => refreshSshKeys(caller, name, owner).then(() => [], err => { sayBehind(name, err); return [name] })))
  return failed.flat()
}

const KEY_WATCH = systemCaller('ssh-keys')
const KEY_WATCH_MS = 60_000

/**
 * A key, or a token, leaves the login service's list first and the sandboxes after: the executor may be away then, a disk full, or
 * the web end in between. So a start looks at every sandbox once, and each round at those still behind. It only takes
 * keys away: nobody signed in stands behind it. One that was not added is added with the next change of the list.
 */
export function createKeyWatch() {
  let looked = false, busy = false
  return {
    async runOnce(): Promise<void> {
      if (busy) return
      busy = true
      try {
        if (!looked) {
          for (const { name } of withSsh()) lookAtKeysAgain(name)
          for (const e of entriesIn()) if (claudeCodePrepared(e.name, path.dirname(e.dir)) && !containersBehind.has(e.name)) containersBehind.set(e.name, '')
          looked = true
        }
        for (const name of [...behind.keys()]) {
          const owner = sandboxDir(name) ? sandboxOwner(name) : null
          if (owner === null) { behind.delete(name); continue }
          try { await writeKeys(name, owner, ownerKeys => executor().call(KEY_WATCH, 'sandbox.setAuthorizedKeys', { name, ownerKeys, onlyRemove: true })) } catch (err) { sayBehind(name, err) }
        }
        for (const name of [...containersBehind.keys()]) {
          if (!claudeCodePrepared(name)) { containersBehind.delete(name); continue }
          try { await claudeCodeKeys(KEY_WATCH, name) } catch (err) { sayContainerBehind(name, err) }
        }
      } catch (err) { console.error(`[ssh-keys] the sandboxes could not be looked through for removed keys: ${why(err)}`) } finally { busy = false }
    },
  }
}

export function startKeyWatch(): void {
  const watch = createKeyWatch()
  void watch.runOnce()
  setInterval(() => { void watch.runOnce() }, KEY_WATCH_MS).unref()
}

/** One more key for this sandbox only. */
export const addSandboxKey = (caller: Caller, name: string, owner: string, key: string): Promise<{ added: boolean } | { error: string }> =>
  inTurn(name, async () => withOwnerKeys(await ownerKeysOf(owner), owner, ({ signed }) => executor().call(caller, 'sandbox.addExtraKey', { name, key, ownerKeys: signed })))

const claudeCodeKeys = (caller: Caller, name: string, change: { add?: { tokenId: string; key: string }; move?: { from: string; to: string } } = {}) =>
  inTurn(name, async () => {
    const answer = await executor().call(caller, 'claudeCode.keys', { name, ...change, liveTokens: await login().call('tokens.reach', { sandbox: name }) })
    // Each write leaves only the live tokens' keys, whatever it was for
    if (!('error' in answer)) containersBehind.delete(name)
    return answer
  })

/** The keys of its claude-code container again: a token of it may have expired. */
export async function refreshClaudeCodeKeys(caller: Caller, name: string): Promise<void> {
  await claudeCodeKeys(caller, name)
}

/** A menu item's key into its claude-code container: it counts at once while the token reaches the sandbox. */
export const addClaudeCodeKey = (caller: Caller, name: string, tokenId: string, key: string) => claudeCodeKeys(caller, name, { add: { tokenId, key } })

/** In each of these sandboxes that has a claude-code folder; one failing stops no other. Those that failed */
async function inPrepared(caller: Caller, sandboxes: string[], failed: (name: string, err: unknown) => void, change?: { move: { from: string; to: string } }): Promise<string[]> {
  const names = await Promise.all([...new Set(sandboxes)].map(async name => {
    try {
      if (claudeCodePrepared(name)) await claudeCodeKeys(caller, name, change)
      return []
    } catch (err) { failed(name, err); return [name] }
  }))
  return names.flat()
}

/**
 * The keys of a token that replaced another (the menu item signed in again, the same key) go over to the new one, in
 * these sandboxes. The login service counts the old one as live for another minute, so they never stop working. One
 * that fails is not the key watch's: it could only take away the key of someone who still may come in.
 */
export async function moveClaudeCodeKeys(caller: Caller, from: string, to: string, sandboxes: string[]): Promise<void> {
  await inPrepared(caller, sandboxes, (name, err) => console.error(`[claude-code] ${name}: its keys were not updated: ${why(err)}`), { move: { from, to } })
}

/** Revokes a token this caller may (the admin: anyone's), then its key out of the claude-code containers of the sandboxes on its list, at once. The sandboxes that still have it, tried again every minute; null: no such token of theirs */
export async function revokeTokenAndKeys(caller: Principal, id: string): Promise<string[] | null> {
  const taken = await login().call('tokens.revoke', { proof: await proofFor(caller), id })
  return taken && inPrepared(caller, taken.sandboxes, sayContainerBehind)
}
