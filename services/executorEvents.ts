import fs from 'fs'
import { writeFileAtomic } from './atomicWrite'
import { forgetHosts } from './appAccess/hosts'
import { rebuildAccessIndex } from './appAccess/traefik'
import { forgetGateways } from './egress/gateways'
import { forget as forgetSeen } from './egress/seen'
import { executor, systemCaller } from './executor'
import type { DrainAnswer, Envelope, Snapshot } from './executor/events'
import type { Cursor } from './executor/journal'
import type { Executor } from './executor/ops'
import { keys } from './keys/web'
import { forgetLastSeen } from './lastSeen'
import { lockWatch } from './lockWatch'
import { login } from './login/index'
import { forgetSandboxDir } from './sandboxPaths'
import { forgetRunPrime, primeRun, removeDynamicConfig } from './sleepSession'
import { holdQuietEnded, quietForHold, quietHolds } from './wake'
import { forgetWakeTimes } from './wakeTimes'

/**
 * The web's side of the executor's events (services/executor/events.ts): one worker drains them and does what needs
 * the network after the executor's work. In order within a sandbox, a few sandboxes at once; an apply that fails is
 * tried again, holding up only its own sandbox. At its start, and when it has missed some, it rebuilds from a
 * snapshot; what it must not lose (a pending removal, a hold) the executor keeps until it is told it is done.
 */

const CALLER = systemCaller('events')
/** Sandboxes whose events are applied at once */
const PARALLEL = 8
/** Events waiting to be applied: no drain while there are more */
const QUEUED_MAX = 5000

/** The incarnation the web knows for each name (the latest started, created or snapshot): another's events are old */
const current = new Map<string, string>()

/** Removals the web has forgotten (their deletionId), kept until the executor has been told: a repeat only tells it again */
const appliedFile = () => process.env.EXECUTOR_APPLIED_FILE ?? '/app/data/executor-applied.json'
const APPLIED_KEPT = 1000
let applied: string[] | null = null
function appliedIds(): string[] {
  if (applied) return applied
  // Only spares forgetting twice (which is harmless): one that cannot be read is as none
  try { applied = (JSON.parse(fs.readFileSync(appliedFile(), 'utf8')) as { ids?: string[] }).ids ?? [] } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.error('[events] applied removals unreadable, taken as none:', err instanceof Error ? err.message : err)
    applied = []
  }
  if (!Array.isArray(applied)) applied = []
  return applied
}
function markApplied(id: string): void {
  const ids = [...appliedIds().filter(i => i !== id), id].slice(-APPLIED_KEPT)
  writeFileAtomic(appliedFile(), `${JSON.stringify({ ids })}\n`) // ids only, nothing secret
  applied = ids
}

/** Those waiting for a name's removal to be forgotten (the web's own delete answers after it) */
const forgottenWaiters = new Map<string, Set<() => void>>()

/** When the web last finished forgetting a removal of each name */
const forgottenAt = new Map<string, number>()

/** The time waitForgotten compares: finer than a millisecond, so an earlier forget of the name never counts for a later
 * delete begun in the same millisecond */
export const forgetClock = (): number => performance.timeOrigin + performance.now()

/** Resolves once the web has forgotten a removal of the name finished since `since` (forgetClock(): its sandbox.removed
 * applied and acknowledged), or after ms */
export function waitForgotten(name: string, since: number, ms: number): Promise<void> {
  if ((forgottenAt.get(name) ?? -1) >= since) return Promise.resolve()
  return new Promise(resolve => {
    const set = forgottenWaiters.get(name) ?? new Set()
    forgottenWaiters.set(name, set)
    const done = () => { clearTimeout(t); set.delete(done); if (!set.size) forgottenWaiters.delete(name); resolve() }
    const t = setTimeout(done, ms)
    set.add(done)
  })
}

/**
 * A removed sandbox: what the web knew of it goes, so that a new one of its name starts with nothing of it; then the
 * executor is told, which frees the name. Of an earlier sandbox while a newer one of the name runs (it cannot be, but
 * for a lost record): only what is not the name's.
 */
async function forgetRemoved(name: string, incarnation: string, deletionId: string, exec: Executor): Promise<void> {
  if (!appliedIds().includes(deletionId)) {
    // Another incarnation known: either the web missed an end (this removal still holds the name: forgotten whole), or
    // this is an old removal delivered again after its ACK (lost applied list) while a new sandbox of the name runs:
    // the executor says which. Nothing of the new one is forgotten
    // Unless the web knows this very incarnation, the executor is asked (the web may know none: a stopped one, a restart)
    const known = current.get(name)
    if (known !== incarnation) {
      if (!(await exec.call(CALLER, 'sandbox.removalPending', { deletionId })).pending) {
        console.warn(`[events] ${name}: an old removal (${incarnation}) delivered again; what the web knows of the name is left alone`)
        markApplied(deletionId)
        return
      }
      if (known) console.warn(`[events] ${name}: removed as ${incarnation}, the web knew ${known}: forgotten all the same`)
    }
    removeDynamicConfig(name)
    forgetRunPrime(name)
    // After its directory: a note of its gateway's arriving meanwhile would otherwise keep what it saw
    forgetSeen(name)
    forgetWakeTimes(name)
    // A hold it had never ends with an event now
    holdQuietEnded(name)
    // A creator token's list lets go of it: until the login service has done it, the name is not free for another
    await login().call('tokens.forget', { sandbox: name })
    // Not waited for: nothing could use it, since a new one of the name is another sandbox, and a service that hangs must
    // not hold up a removal
    void keys().call('forget', { name }).catch(() => console.warn(`[keys] ${name}: removed, but p9m-keys does not answer: its owner's keys still name it. No later sandbox of that name can use them`))
    current.delete(name)
    // Whose it was: a new one's folder can be the same one, also another user's (ownerDirName)
    forgetSandboxDir(name)
    forgetLastSeen(name)
    // After those: who may open its apps
    rebuildAccessIndex()
    forgetHosts()
    forgetGateways()
    markApplied(deletionId)
  }
  await exec.call(CALLER, 'sandbox.removalDone', { deletionId })
  forgottenAt.set(name, forgetClock())
  for (const done of [...forgottenWaiters.get(name) ?? []]) done()
}

/** Does what an event asks of the web. Throws to have it applied again later. */
export async function applyEvent(e: Envelope, exec: Executor = executor()): Promise<void> {
  switch (e.kind) {
    // A name's events come in order, and a name is held until its removal is ACKed: another incarnation than the web
    // knows means the web's record is old (an end it missed), never the event. What was queued before a resync is
    // fenced off (startExecutorEvents)
    case 'sandbox.started':
      current.set(e.name, e.incarnation)
      if (e.revision) void primeRun(e.name, { incarnation: e.incarnation, revision: e.revision })
      return
    case 'sandbox.stopped':
      forgetRunPrime(e.name)
      removeDynamicConfig(e.name)
      void lockWatch.look(e.name)
      return
    case 'sandbox.removed':
      if (e.deletionId) await forgetRemoved(e.name, e.incarnation, e.deletionId, exec)
      return
    case 'sandbox.holding':
      // Its probes end (a late one waited for), then the executor may stop it. Past its deadline the quiet counts for nothing
      if (!e.holdId) return
      await quietForHold(e.name, e.holdId)
      await exec.call(CALLER, 'sandbox.quiet', { name: e.name, holdId: e.holdId })
      return
    case 'sandbox.holdEnded':
      // Only that hold's pause: never a newer hold's, nor a stop's own
      if (e.holdId) holdQuietEnded(e.name, e.holdId)
      return
  }
}

/**
 * What is true now: the web takes it as it is, whatever it missed. Pauses for holds that are over end, those for holds
 * there are begin. missed: the web drained before (the executor restarted, or the journal has a gap), so a start since
 * may have had no event: the sessions of those runs are opened as on it. Sablier may still have the session of the run
 * before, whose end is no longer this one's: whole, so the session watch, which opens the missing ones, leaves it
 */
export async function applySnapshot(s: Snapshot, missed = false): Promise<void> {
  for (const r of s.running) {
    current.set(r.name, r.incarnation)
    if (missed && r.startedHere) void primeRun(r.name, { incarnation: r.incarnation, revision: r.revision })
  }
  const holds = new Map((s.holds ?? []).map(h => [h.name, h.holdId]))
  for (const [name, holdId] of quietHolds()) if (holds.get(name) !== holdId) holdQuietEnded(name, holdId)
  for (const [name, holdId] of holds) void quietForHold(name, holdId)
}

/** A pending removal of a snapshot, as its event: applied (and tried again) as any other */
const removalEvent = (r: Snapshot['pendingRemovals'][number], cursor: Cursor): Envelope =>
  ({ v: 1, kind: 'sandbox.removed', eventId: `snapshot-${r.deletionId}`, ...cursor, at: r.at, name: r.name, incarnation: r.incarnation, deletionId: r.deletionId })

/** A hold of a snapshot that waits for the web's quiet, as its event */
const holdingEvent = (h: Snapshot['activeHolds'][number], cursor: Cursor): Envelope =>
  ({ v: 1, kind: 'sandbox.holding', eventId: `snapshot-hold-${h.name}-${h.holdId}`, ...cursor, at: new Date().toISOString(), name: h.name, incarnation: current.get(h.name) ?? 'unknown', holdId: h.holdId, deadline: h.deadline })

/** The incarnation a create of the web made (its answer may come before its event) */
export function knowIncarnation(name: string, incarnation: string): void { current.set(name, incarnation) }

/** Its abort listener goes either way: a long-running worker does not gather one per retry */
const sleep = (ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
  const done = () => { clearTimeout(t); signal.removeEventListener('abort', done); resolve() }
  const t = setTimeout(done, ms)
  signal.addEventListener('abort', done, { once: true })
})

export interface EventWorker { stop(): Promise<void>; idle(): Promise<void> }

/** Starts the worker: drains until stopped. */
export function startExecutorEvents(exec: Executor = executor(), o: { retryMs?: number } = {}): EventWorker {
  const ac = new AbortController()
  const retryMs = o.retryMs ?? 1000
  const chains = new Map<string, Promise<void>>()
  let queued = 0
  let active = 0
  const slots: Array<() => void> = []
  const slot = async () => { if (active >= PARALLEL) await new Promise<void>(r => slots.push(r)); active++ }
  const free = () => { active--; slots.shift()?.() }

  // Every wait (a place, a retry's pause) may cross a resync: what was queued before it is not applied after it
  const apply = async (e: Envelope, mine: number) => {
    for (let attempt = 0; !ac.signal.aborted; attempt++) {
      await slot()
      if (mine !== epoch) { free(); return }
      try { await applyEvent(e, exec); return } catch (err) {
        console.error(`[events] ${e.kind} of ${e.name}: not applied yet:`, err instanceof Error ? err.message : err)
      } finally { free() }
      await sleep(Math.min(60_000, retryMs * 2 ** attempt), ac.signal)
      if (mine !== epoch) return
    }
  }
  // Raised by each resync: what was queued before it is superseded by its snapshot (which brings back what still counts)
  let epoch = 0
  const enqueue = (e: Envelope) => {
    queued++
    const mine = epoch
    const next = (chains.get(e.name) ?? Promise.resolve()).then(() => mine === epoch ? apply(e, mine) : undefined).finally(() => {
      queued--
      if (chains.get(e.name) === next) chains.delete(e.name)
    })
    chains.set(e.name, next)
  }

  const loop = (async () => {
    let cursor: Cursor | null = null
    let failures = 0
    while (!ac.signal.aborted) {
      try {
        const answer: DrainAnswer = await exec.call(CALLER, 'events.drain', { after: cursor }, { signal: ac.signal })
        if ('resync' in answer) {
          epoch++
          await applySnapshot(answer.resync, cursor !== null)
          for (const r of answer.resync.pendingRemovals) enqueue(removalEvent(r, answer))
          for (const h of answer.resync.activeHolds ?? []) enqueue(holdingEvent(h, answer))
        }
        else for (const e of answer.events) enqueue(e)
        cursor = { boot: answer.boot, seq: answer.seq }
        failures = 0
        while (queued > QUEUED_MAX && !ac.signal.aborted) await sleep(100, ac.signal)
      } catch (err) {
        if (ac.signal.aborted) break
        failures++
        console.error('[events] drain failed:', err instanceof Error ? err.message : err)
        // Jittered, up to 30 s: a restarting executor is not asked by every retry at once
        await sleep(Math.min(30_000, retryMs * 2 ** Math.min(failures, 5)) * (0.5 + Math.random() / 2), ac.signal)
      }
    }
  })()

  return {
    async stop() { ac.abort(); await loop },
    async idle() { while (queued > 0) await Promise.all([...chains.values()]) },
  }
}
