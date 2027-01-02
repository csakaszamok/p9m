import { randomUUID } from 'crypto'
import { forgetContainerList } from '../containerList'
import { forgetNoImage } from '../egress/noImage'
import { forgetRefusal } from '../mountRefusal'
import { executorFile } from './data'
import { createJournal, type Cursor, type Journal } from './journal'
import type { Removal } from './removals'
import { isNobodys } from '../sandboxPaths'
import { newRun, runOf, type Run } from './runs'
import { startedAnyway } from './pausedList'

/**
 * What the executor has done that the web must follow up (its Sablier session, its own route, what it knew of a
 * sandbox): facts, announced once they are true, in a journal the web drains (events.drain). Each names the sandbox
 * of its name it is about (incarnation), and a start the run: the web never applies one to a newer sandbox.
 */
export type EventKind = 'sandbox.started' | 'sandbox.stopped' | 'sandbox.removed' | 'sandbox.holding' | 'sandbox.holdEnded'

export interface Envelope {
  v: 1
  kind: EventKind
  eventId: string
  boot: string
  seq: number
  at: string
  name: string
  incarnation: string
  revision?: string
  /** sandbox.removed: what the web names when it is done with it (sandbox.removalDone) */
  deletionId?: string
  /** sandbox.holding, sandbox.holdEnded: the hold (its since), and until when a quiet for it counts */
  holdId?: string
  deadline?: string
  requestId?: string
  opId?: string
}

/** What the web rebuilds from when it has missed events (its start, a gap): what is true now */
export interface Snapshot {
  /** startedHere: a run this executor started and announced. A web whose cursor is of an earlier one has missed that event */
  running: Array<{ name: string; startedHere?: true } & Run>
  /** Removed, and the web not done with them yet: it forgets each as on its sandbox.removed */
  pendingRemovals: Removal[]
  /** Holds waiting for the web's quiet (services/backup/quiet.ts): a web that resyncs goes quiet for them too */
  activeHolds: Array<{ name: string; holdId: string; deadline: string }>
  /** Every hold there is (its holdId): the web's pauses for holds that are over end at a resync */
  holds: Array<{ name: string; holdId: string }>
}

export type DrainAnswer = Cursor & ({ events: Envelope[] } | { resync: Snapshot })

/** How long a drain waits for an event, at most */
export const DRAIN_WAIT_MS = 25_000
export const DRAIN_MAX = 500
export const DRAIN_MAX_BYTES = 1024 * 1024

let journal: Journal<Omit<Envelope, 'boot' | 'seq'>> | null = null
const theJournal = () => journal ??= createJournal({ dir: executorFile('events'), segmentBytes: 1024 * 1024, segments: 16 })

/** Adds what has happened to the journal. The shared container list is from before it: a job in the background (a backup's
 * stop) is no operation of its own, which would forget it (inProcess.ts) */
export function announce(e: Omit<Envelope, 'v' | 'eventId' | 'boot' | 'seq' | 'at'>): Cursor {
  forgetContainerList()
  return theJournal().append({ v: 1, eventId: randomUUID(), at: new Date().toISOString(), ...e })
}

/** Sandbox → the revision of its latest announced start */
const startedHere = new Map<string, string>()

/** A start that worked: a new run, and its event. Never in the way of the start (nothing for a sandbox that is gone, or
 * is nobody's yet: the web learns of that one when it is given) */
export function announceStarted(name: string, dir: string): Run | null {
  forgetRefusal(name); forgetNoImage(name)
  if (isNobodys(name)) return null
  // Whoever started it: the server's next start has nothing to wake here
  try { startedAnyway(name) } catch (err) { console.error(`[pause] ${name}: still listed as put to sleep with the server:`, err instanceof Error ? err.message : err) }
  try {
    const run = newRun(name, dir)
    if (run) {
      startedHere.set(name, run.revision)
      announce({ kind: 'sandbox.started', name, ...run })
      void import('./starterStack').then(s => s.goOnWithStack(name)).catch(err => console.error(`[create] ${name}: its starter stack does not go on:`, err))
    }
    return run
  } catch (err) { console.error(`[events] ${name}: its start not announced:`, err instanceof Error ? err.message : err); return null }
}

export function announceStopped(name: string, dir: string): void {
  if (isNobodys(name)) return
  try {
    const run = runOf(name, dir)
    if (run) announce({ kind: 'sandbox.stopped', name, incarnation: run.incarnation })
  } catch (err) { console.error(`[events] ${name}: its stop not announced:`, err instanceof Error ? err.message : err) }
}

const parts: Array<(s: Snapshot) => Promise<void>> = [async s => {
  const { listManagedContainers } = await import('../docker')
  const { deepSleepingSandboxes } = await import('../deepSleeping')
  const { holdOf } = await import('../hold')
  const live = await listManagedContainers({ fresh: true })
  for (const c of [...live, ...deepSleepingSandboxes(live)]) {
    const hold = holdOf(c.name)
    if (hold) s.holds.push({ name: c.name, holdId: hold.since })
    if (c.status !== 'running') continue
    const run = runOf(c.name)
    if (run) s.running.push({ name: c.name, ...run, ...(startedHere.get(c.name) === run.revision ? { startedHere: true as const } : {}) })
  }
}]

/** A part of what the snapshot holds, from the module that keeps it */
export function snapshotPart(add: (s: Snapshot) => Promise<void>): void { parts.push(add) }

export async function snapshot(): Promise<Snapshot> {
  const s: Snapshot = { running: [], pendingRemovals: (await import('./removals')).pendingGone(), activeHolds: (await import('../backup/quiet')).activeHolds(), holds: [] }
  for (const add of parts) await add(s)
  return s
}

let draining = false
let lastDrain = 0

/** Whether the web's event worker drains (its last drain ended, or one waits now, within the time) */
export function workerLive(withinMs: number): boolean {
  return draining || Date.now() - lastDrain < withinMs
}

/** The web's drain: what came after its cursor, waiting up to DRAIN_WAIT_MS for it; a snapshot when it has none or
 * has missed some. One at a time: a second is refused (busy: true). */
export async function drain(after: Cursor | null, max: number, signal?: AbortSignal, waitMs = DRAIN_WAIT_MS): Promise<DrainAnswer | { busy: true }> {
  if (draining) return { busy: true }
  draining = true
  try {
    const j = theJournal()
    const resync = async (): Promise<DrainAnswer> => { const head = j.head(); return { ...head, resync: await snapshot() } }
    if (!after) return await resync()
    await j.waitFor(after, waitMs, signal)
    const read = await j.read(after, Math.min(Math.max(1, max), DRAIN_MAX), DRAIN_MAX_BYTES)
    if ('gap' in read) return await resync()
    const events = read.events as Envelope[]
    return { boot: j.boot, seq: events.at(-1)?.seq ?? after.seq, events }
  } finally { draining = false; lastDrain = Date.now() }
}

/** Tests: what was announced after a cursor of this start (all of it for another start's) */
export async function announcedForTests(after: Cursor | null): Promise<Envelope[]> {
  const j = theJournal()
  const read = await j.read(after?.boot === j.boot ? after : null, 1e6, 1e9)
  return 'gap' in read ? [] : read.events as Envelope[]
}

/** Tests: a new journal (a new start of the executor) */
export async function resetEventsForTests(): Promise<void> {
  await journal?.close()
  journal = null
  startedHere.clear()
  draining = false
  lastDrain = 0
}
