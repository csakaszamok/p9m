import type { Principal } from '../../principal'
import { ExecutorError } from '../errors'
import type { Handler } from '../ops'
import type { Caller } from '../types'

/** frpc in the machine reads its include files again (foxglove -sysbox-vm: /run/p9m/frpc.toml, admin API on 127.0.0.1). */
const RELOAD = ['/p9m/bin/frpc', 'reload', '-c', '/run/p9m/frpc.toml']

const setTitle: Handler<'sandbox.setTitle'> = async (_caller, { name, title, onlyIfNone }) => {
  const { cleanTitle, titleIn } = await import('../../title'), { writeTitleTo } = await import('../../titleWrite')
  const { sandboxDir } = await import('../../sandboxPaths')
  const t = cleanTitle(title)
  if ('error' in t) throw new ExecutorError(400, t.error)
  const dir = sandboxDir(name)
  if (!dir) throw new ExecutorError(404, `Sandbox not found: ${name}`)
  const has = titleIn(dir)
  if (onlyIfNone && has) return { title: has }
  writeTitleTo(dir, t.title)
  return { title: t.title }
}

/** Checked and written with nothing awaited in between: two at once each see what the other wrote */
const setAppNames: Handler<'sandbox.setAppNames'> = async (_caller, { name, grants }) => {
  const { grantContextOf, validateGrants, writeGrants } = await import('../../appNames')
  const v = validateGrants(grants, grantContextOf(name))
  if ('error' in v) throw new ExecutorError(400, v.error)
  writeGrants(name, v.ok)
}

const setPorts: Handler<'sandbox.setPorts'> = async (_caller, { name, ports, reload }) => {
  if (ports) (await import('../../declaredPorts')).writePorts(name, ports)
  if (!reload) return { applied: false }
  const { execRun } = await import('../../docker')
  return { applied: await execRun(name, RELOAD).then(r => r.code === 0, () => false) }
}

/** Purgatorium itself locks nothing (checks.ts says so before) */
function person(caller: Caller): Principal {
  if (caller.role === 'system') throw new ExecutorError(403, 'only a person locks and unlocks')
  return caller
}

/** LockedError: over an admin's lock. */
const lock: Handler<'sandbox.lock'> = async (caller, { name }) => {
  const { sub, role } = person(caller)
  const { lockOf } = await import('../../lock'), { setLock } = await import('../../lockWrite')
  const { isBarred, movingStopped } = await import('../moveState'), { dropPaused } = await import('../pausedList')
  const was = lockOf(name)?.at, lock = setLock(name, sub, role)
  // Stopped until its containers may be started: locked since, it stays so. One that was locked before ran locked, and runs again
  // Nor does the server's start wake it: the round may have put it on that list already (startBarred)
  if (lock.at !== was && isBarred(name)) { movingStopped(name); dropPaused(name) }
  return lock
}

/** Starts nothing of it. LockedError when it is an admin's lock and the caller is none. */
const unlock: Handler<'sandbox.unlock'> = async (caller, { name }) => {
  const { role } = person(caller)
  const { LockedError, lockOf } = await import('../../lock')
const { removeLock } = await import('../../lockWrite')
  const was = lockOf(name)
  if (was?.role === 'admin' && role !== 'admin') throw new LockedError(name, was)
  removeLock(name)
  // What the start of Purgatorium left for later because it was locked (its egress gateway): now, in the background
  void import('../../egress/migration').then(m => m.migrateEgressOf(name))
    .catch(err => console.error(`[egress] ${name}: ${err instanceof Error ? err.message : err}`))
}

export const folderOps = { 'sandbox.setTitle': setTitle, 'sandbox.setAppNames': setAppNames, 'sandbox.setPorts': setPorts, 'sandbox.lock': lock, 'sandbox.unlock': unlock }
