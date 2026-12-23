import { getSandboxState } from '../docker'
import { holdOf } from '../hold'
import { lastRunning } from '../lastRunning'
import { isRemoving } from '../removing'
import { sandboxStates } from '../executor/list'
import { listSandboxDirs, sandboxDir } from '../sandboxPaths'
import { isQemu } from './access'
import { backupConfig, type BackupConfig } from './config'
import { GRACE_MS, within } from './limit'
import { restic, type Restic } from './restic'
import { workerLive } from '../executor/events'
import { isBusy, QuietTimeoutError, stoppedBackup, TooLateError, uploadAhead } from './run'
import { lastSlot, nextSlot } from './schedule'
import { backupState, deletedSandboxes, type BackupState } from './state'
import { changeBackupState } from './stateWrite'
import { recordEvent } from '../audit/index'
import { SYSTEM } from '../audit/event'
import type { Detail, Outcome } from '../audit/event'
import { sandboxOwner } from '../audit/owner'
import { expire, expired, hadBackups, measureStorage, noteFirstBackup, noteUpkeep, storageSize, tidy, tidyDue, upkeepDue, upkeepOverdue, type Storage, type Turn } from './upkeep'

/**
 * When sandboxes are backed up. Every minute a round looks at each: what is due waits in one of two queues (uploads,
 * which disturb nobody, and stops), and is looked at again when its turn comes.
 */

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
/** The upload ahead begins this long before the chosen time */
const AHEAD = 2 * HOUR
/** The stop begins at most this long after it */
const STOP_WITHIN = HOUR
/** Missed by more than this, it was not for the queue or the upload: each round would have noticed */
const ROUNDS_LATE = 10 * MINUTE
const AT_ONCE = 2
/** What failed is tried again after this */
const RETRY = 10 * MINUTE
const LOOK_LIMIT = MINUTE
const TIDY_LIMIT = 5 * MINUTE
const UPKEEP_LIMIT = 12 * HOUR
/** restic stats reads the whole index */
const MEASURE_LIMIT = 30 * MINUTE
/** No upkeep with a slot this near */
const UPKEEP_CLEAR = 3 * HOUR
const OVERDUE_CLEAR = 30 * MINUTE

// ---- What is due

/** lastRanAt: when it last ran, as far as its container or last-running.json says; null: they do not */
export interface BoxView { name: string; state: BackupState; running: boolean; lastRanAt: Date | null; held: boolean }

/** slot: the chosen time it is for; null: none, a first upload */
export type Due =
  | { name: string; slot: Date | null; action: 'ahead' | 'stop' | 'nothing_new' }
  | { name: string; slot: Date; action: 'missed'; reason: string }

/** In ms; NaN without one, or more than a day ahead: the clock was wrong then. */
function ms(iso: string | undefined, now: Date): number {
  const t = iso === undefined ? NaN : Date.parse(iso)
  return t - now.getTime() > DAY ? NaN : t
}

/** When it was last backed up; null: never. Not the backup a restore begins with: it goes after a week. */
function lastBackup(s: BackupState, now: Date): number | null {
  const times = s.backups.filter(b => !b.safetyUntil).map(b => ms(b.at, now)).filter(t => !isNaN(t))
  return times.length ? Math.max(...times) : null
}

const ranSince = (backup: number, box: Pick<BoxView, 'running' | 'lastRanAt'>) => box.running || (box.lastRanAt !== null && box.lastRanAt.getTime() > backup)

export function dueActions(now: Date, boxes: BoxView[]): Due[] {
  return boxes.filter(b => b.state.enabled && !b.held).flatMap(b => [...dueForSlot(now, b), ...dueAhead(now, b)])
}

/** What its last slot still asks for. */
function dueForSlot(now: Date, box: BoxView): Due[] {
  const { name, state } = box
  const slot = lastSlot(state.schedule, now)
  const backedUp = lastBackup(state, now)
  if (!slot || [ms(state.enabledAt, now), ms(state.handledSlot, now), backedUp ?? NaN].some(t => slot.getTime() <= t)) return []
  if (!box.running) return [{ name, slot, action: backedUp === null || state.ranSinceBackup || ranSince(backedUp, box) ? 'stop' : 'nothing_new' }]
  const late = now.getTime() - slot.getTime()
  const uploaded = ms(state.aheadAt, now) >= slot.getTime() - AHEAD
  if (late <= STOP_WITHIN) return uploaded ? [{ name, slot, action: 'stop' }] : []
  const reason = late > STOP_WITHIN + ROUNDS_LATE ? 'Purgatorium was not running at the chosen time or in the hour after it, or the sandbox could not be stopped then'
    : uploaded ? 'The queue was too long: its turn did not come within an hour of the chosen time'
    : 'The upload before it was not done within an hour of the chosen time'
  return [{ name, slot, action: 'missed', reason }]
}

function dueAhead(now: Date, { name, state, running }: BoxView): Due[] {
  if (!running) return []
  const ahead = ms(state.aheadAt, now)
  if (lastBackup(state, now) === null && isNaN(ahead)) return [{ name, slot: null, action: 'ahead' }]
  const slot = nextSlot(state.schedule, now)
  if (!slot || slot.getTime() <= ms(state.handledSlot, now)) return []
  const from = slot.getTime() - AHEAD
  return now.getTime() >= from && !(ahead >= from) ? [{ name, slot, action: 'ahead' }] : []
}

// ---- The queues

/** What the scheduler works with; tests replace it. */
export interface SchedulerDeps {
  now: () => Date
  config: () => BackupConfig | null
  restic: (config: BackupConfig) => Restic
  sandboxes: () => Promise<Array<{ name: string; status: string }>>
  /** Its container; null without one, or when Docker fails */
  container: (name: string) => Promise<{ startedAt?: string } | null>
  uploadAhead: (name: string) => Promise<unknown>
  stoppedBackup: (name: string, opts: { slot?: Date; stopBefore?: Date }) => Promise<unknown>
  /** Whether the web follows the executor's events (its worker drained lately): a hold needs its quiet */
  webLive: () => boolean
}

interface Job {
  name: string
  kind: 'upload' | 'stop' | 'restore'
  work: () => unknown
  /** A first upload: nobody waits for it */
  patient?: boolean
}
interface Queue { waiting: Job[]; running: Set<Job> }

/** Something to forget, the weekly upkeep, or measuring the storage. key: whose, for the log; upkeep: it gives way to backups */
interface Chore { key: string; run: (abort: AbortController) => Promise<void>; upkeep?: 'due' | 'overdue' }

type Answer = 'queued' | 'already'

const textOf = (err: unknown) => err instanceof Error ? err.message : String(err)

/** The audit log: Purgatorium's own work on a sandbox. Never awaited, never throws. */
function systemEvent(action: string, outcome: Outcome, name: string, detail?: Detail): void {
  try {
    const owner = sandboxOwner(name)
    void recordEvent({ action, outcome, channel: 'system', actor: SYSTEM, target: { kind: 'sandbox', name, ...(owner ? { owner } : {}) }, ...(detail ? { detail } : {}) })
  } catch { /* never mind */ }
}

/** backup.taken: made is what stoppedBackup gave (its id, when it has one); failed: none */
function backupTaken(name: string, trigger: 'schedule' | 'request', outcome: Outcome, made?: unknown): void {
  const id = (made as { id?: unknown } | null | undefined)?.id
  systemEvent('backup.taken', outcome, name, { ...(typeof id === 'string' ? { backup_id: id } : {}), trigger })
}
const ASLEEP = ['exited', 'created', 'dead', 'deep_sleep']
/** The web's event worker drained within this: it is live */
const WEB_LIVE_MS = 30_000
/** A put-off backup is tried again after this, at the soonest */
const DEFER_MS = 5 * 60_000
const FIRST_PAUSE_MS = 5 * 60_000
const MAX_PAUSE_MS = 60 * 60_000
const GAVE_WAY = new Error('The upkeep gave way to a backup')

export function backupScheduler(over: Partial<SchedulerDeps> = {}) {
  const d: SchedulerDeps = {
    now: () => new Date(),
    config: backupConfig,
    restic,
    sandboxes: sandboxStates,
    container: getSandboxState,
    uploadAhead,
    stoppedBackup,
    webLive: () => workerLive(WEB_LIVE_MS),
    ...over,
  }
  // A web that does not go quiet: after two in a row no hold is taken for a while, longer each time
  let quietTimeouts = 0
  let pauses = 0
  let holdsPausedUntil = 0
  /** Put off: tried again from next on, neither ok nor failed in the audit log */
  const deferred = (name: string, trigger: 'schedule' | 'request', next: number, why: string) => {
    if (trigger === 'schedule') stopsAfter.set(name, next)
    console.warn(`[backup] ${name}: put off until ${new Date(next).toISOString()}: ${why}`)
    systemEvent('backup.deferred', 'ok', name, { trigger, next: new Date(next).toISOString(), reason: why })
  }
  const quietTimedOut = (now: number) => {
    if (++quietTimeouts < 2) return
    holdsPausedUntil = now + Math.min(MAX_PAUSE_MS, FIRST_PAUSE_MS * 2 ** pauses++)
    quietTimeouts = 0
  }
  let open = false
  let timer: NodeJS.Timeout | undefined
  let storage: Storage | null = null

  // Logged once, until it is over or something else
  const said = new Map<string, string>()
  function complain(whose: string, err: unknown): void {
    if (said.get(whose) === textOf(err)) return
    said.set(whose, textOf(err))
    console.error(`[backup] ${whose}: ${textOf(err)}`)
  }

  const uploads: Queue = { waiting: [], running: new Set() }
  const stops: Queue = { waiting: [], running: new Set() }
  /** Asked for with Back up now, and not over */
  const nows = new Set<string>()
  /** The uploads that failed: why, and when to try again */
  const failures = new Map<string, { message: string; until: number }>()
  /** The stops that failed: not again before. Most are dealt with, but for a full disk where that cannot be noted */
  const stopsAfter = new Map<string, number>()

  let chores: Chore[] = []
  let chore: { abort: AbortController; upkeep?: Chore['upkeep'] } | null = null
  let upkeepWanted: Chore['upkeep']
  /** Also when that could not be noted */
  let upkeepEnded = -Infinity
  /** No size of the storage is known: it is measured once, without waiting for the upkeep */
  let measureWanted = false
  let measureTried = -Infinity
  const choreTried = new Map<string, number>()
  let choresAfter = 0
  /** When a chore last had its turn, or there was none */
  let choreTurn = d.now().getTime()

  const waits = (q: Queue, name: string, kind?: Job['kind']) => q.waiting.some(j => j.name === name && (!kind || j.kind === kind))
  const runs = (q: Queue, name: string, kind?: Job['kind']) => [...q.running].some(j => j.name === name && (!kind || j.kind === kind))
  /** One at a time per sandbox. A stop would end the sandbox's upload, so it waits for it; a restore does not. */
  const mayRun = (j: Job) => !runs(stops, j.name) && !(j.kind === 'stop' && runs(uploads, j.name))

  function startNext(q: Queue): boolean {
    const i = q.running.size < AT_ONCE ? q.waiting.findIndex(mayRun) : -1
    if (i < 0) return false
    const [job] = q.waiting.splice(i, 1)
    q.running.add(job)
    const whose = `${job.name}, ${job.kind}`
    void (async () => job.work())().then(() => {
      said.delete(whose)
      if (job.kind === 'restore') systemEvent('backup.restore.finished', 'ok', job.name)
    }, err => {
      if (job.kind === 'restore') said.delete(whose) // each was asked for
      complain(whose, err)
      if (job.kind === 'restore') systemEvent('backup.restore.finished', 'failed', job.name)
    }).finally(() => {
      q.running.delete(job)
      pump()
    })
    return true
  }

  /** Starts what can be started. */
  function pump(): void {
    if (!open) return
    if (chore) {
      // All wait for the one under way: a forget is short, the upkeep is not
      const asked = [...stops.waiting, ...uploads.waiting].some(j => j.kind === 'restore' || nows.has(j.name))
      const due = stops.waiting.length > 0 || uploads.waiting.some(j => !j.patient)
      if (chore.upkeep === 'overdue' ? asked : chore.upkeep && due) chore.abort.abort(GAVE_WAY)
      return
    }
    while (startNext(stops));
    if (startChore()) return
    // After a day without a moment for the chores, they come before the next upload
    if (chores.length && d.now().getTime() - choreTurn > DAY) return
    while (startNext(uploads));
  }

  function addUpload(name: string, patient: boolean): void {
    const waiting = uploads.waiting.find(j => j.name === name)
    if (waiting) waiting.patient &&= patient
    else if (!runs(uploads, name)) uploads.waiting.push({ name, kind: 'upload', patient, work: () => upload(name) })
  }

  function addStop(name: string): void {
    if (!waits(stops, name, 'stop')) stops.waiting.push({ name, kind: 'stop', work: () => stop(name) })
  }

  /** Its backup now: queued, or on its way already. */
  function backUpNow(name: string): Answer {
    if (nows.has(name) || runs(stops, name) || waits(stops, name, 'restore')) return 'already'
    nows.add(name)
    // An upload under way goes on, and its stop follows; a stop that waits is this one
    if (!runs(uploads, name) && !waits(stops, name)) void queueNow(name)
    return 'queued'
  }

  async function queueNow(name: string): Promise<void> {
    try {
      const box = await lookAt(name)
      if (!box) nows.delete(name)
      else if (box.running) addUpload(name, false)
      else addStop(name)
    } catch (err) { nowFailed(name, err) }
    pump()
  }

  /** Back up now did not get as far as the stop. */
  function nowFailed(name: string, err: unknown): void {
    if (!nows.delete(name)) return
    console.warn(`[backup] ${name}: not backed up now: ${textOf(err)}`)
    if (isBusy(name, err)) return
    try {
      const state = backupState(name)
      if (state) changeBackupState(name, state.backupId, s => ({ ...s, last: { at: d.now().toISOString(), result: 'failed', message: textOf(err) } }))
    } catch (e) { complain(name, e) }
  }

  /** A restore, before every backup that waits. job must end: it has one of the two places for stops. */
  function queueRestore(name: string, job: () => Promise<unknown>): Answer {
    if (nows.has(name) || runs(stops, name) || waits(stops, name, 'restore')) return 'already'
    stops.waiting.splice(stops.waiting.filter(j => j.kind === 'restore').length, 0, { name, kind: 'restore', work: job })
    pump()
    return 'queued'
  }

  /** What someone asked for, that waits or is being done. */
  function askedOf(name: string): 'backup' | 'restore' | null {
    if (runs(stops, name, 'restore') || waits(stops, name, 'restore')) return 'restore'
    return nows.has(name) ? 'backup' : null
  }

  // ---- The jobs

  async function upload(name: string): Promise<void> {
    try {
      const box = await lookAt(name)
      if (!box) { nows.delete(name); return }
      if (box.running && (box.state.enabled || nows.has(name))) {
        await d.uploadAhead(name)
        failures.delete(name)
      }
    } catch (err) {
      nowFailed(name, err)
      if (!isBusy(name, err)) {
        failures.set(name, { message: textOf(err), until: d.now().getTime() + RETRY })
        throw err
      }
      return
    }
    if (nows.has(name)) addStop(name)
  }

  async function stop(name: string): Promise<void> {
    if (nows.has(name)) {
      // How it went is noted there
      try { backupTaken(name, 'request', 'ok', await d.stoppedBackup(name, {})) } catch (err) {
        if (err instanceof QuietTimeoutError) deferred(name, 'request', d.now().getTime(), err.message)
        else if (isBusy(name, err)) console.warn(`[backup] ${name}: not backed up now: ${textOf(err)}`)
        else backupTaken(name, 'request', 'failed')
      } finally { nows.delete(name) }
      return
    }
    const box = await lookAt(name)
    if (!box) return
    const now = d.now()
    const due = dueActions(now, [box]).find(x => x.action !== 'ahead')
    if (due?.action === 'stop') await scheduledStop(box, due.slot!)
    else if (due) settle(now, box, due)
  }

  async function scheduledStop({ name, state }: BoxView, slot: Date): Promise<void> {
    const now = d.now().getTime()
    // No hold the web may not answer: it would cost the whole wait
    const why = !d.webLive() ? "the web does not follow the executor's events" : now < holdsPausedUntil ? 'the web did not stop its session probes in time, twice: no hold for a while' : null
    if (why) return deferred(name, 'schedule', Math.max(now + DEFER_MS, holdsPausedUntil), why)
    try {
      backupTaken(name, 'schedule', 'ok', await d.stoppedBackup(name, { slot, stopBefore: new Date(slot.getTime() + STOP_WITHIN) }))
      quietTimeouts = 0; pauses = 0
    } catch (err) {
      if (err instanceof QuietTimeoutError) {
        const at = d.now().getTime()
        quietTimedOut(at)
        deferred(name, 'schedule', Math.max(at + DEFER_MS, holdsPausedUntil), err.message)
      } else if (err instanceof TooLateError) noteSlot(d.now(), name, state, slot, 'missed', err.message)
      // Otherwise noted there
      else if (!isBusy(name, err)) {
        stopsAfter.set(name, d.now().getTime() + RETRY)
        backupTaken(name, 'schedule', 'failed')
      }
    }
  }

  function settle(now: Date, { name, state }: BoxView, due: Due): void {
    if (due.action === 'missed') noteSlot(now, name, state, due.slot, 'missed', [due.reason, failures.get(name)?.message].filter(Boolean).join(': '))
    else if (due.action === 'nothing_new') noteSlot(now, name, state, due.slot!, 'nothing_new')
  }

  function noteSlot(now: Date, name: string, state: BackupState, slot: Date, result: 'missed' | 'nothing_new', message?: string): void {
    changeBackupState(name, state.backupId, s => ({ ...s, handledSlot: slot.toISOString(), last: { at: now.toISOString(), result, message } }))
    if (message) console.warn(`[backup] ${name}: missed: ${message}`)
  }

  // ---- The round

  /** The sandbox as it is now; null: nothing to back up. Throws when that cannot be told. */
  async function look({ name, status }: { name: string; status: string }): Promise<BoxView | null> {
    // A qemu sandbox is not backed up yet, whatever its backup.json says
    if (status === 'creating' || isRemoving(name) || isQemu(name) || !backupState(name)) return null
    const running = !ASLEEP.includes(status)
    let lastRanAt: Date | null = null
    if (!running && status !== 'deep_sleep') {
      const container = await within(d.container(name), LOOK_LIMIT)
      if (!container) throw new Error('Docker does not tell when it last ran')
      lastRanAt = new Date(container.startedAt ?? NaN)
    }
    // Also when no round saw it run, e.g. while backups were off on this server
    const dir = sandboxDir(name)
    const { at, estimated } = dir && !running ? lastRunning(null, dir) : { at: null, estimated: false }
    if (at && !estimated && !(lastRanAt && lastRanAt.getTime() > Date.parse(at))) lastRanAt = new Date(at)
    let state = backupState(name)
    if (!state) return null
    const held = holdOf(name) !== null
    const backedUp = lastBackup(state, d.now())
    if (!held && backedUp !== null && !state.ranSinceBackup && ranSince(backedUp, { running, lastRanAt })) {
      state = changeBackupState(name, state.backupId, s => ({ ...s, ranSinceBackup: true }))
    }
    return { name, state, running, lastRanAt, held }
  }

  async function lookAt(name: string): Promise<BoxView | null> {
    const sandbox = (await within(d.sandboxes(), LOOK_LIMIT)).find(s => s.name === name)
    return sandbox ? look(sandbox) : null
  }

  function act(now: Date, box: BoxView, due: Due): void {
    if (due.action === 'stop') { if (!runs(stops, box.name, 'stop') && !(now.getTime() < (stopsAfter.get(box.name) ?? 0))) addStop(box.name) }
    else if (due.action !== 'ahead') { if (!runs(stops, box.name)) settle(now, box, due) }
    else if (!(now.getTime() < (failures.get(box.name)?.until ?? 0))) addUpload(box.name, due.slot === null)
  }

  let looking = false
  async function round(): Promise<void> {
    if (looking) return
    looking = true
    try {
      const now = d.now()
      const boxes: BoxView[] = []
      for (const sandbox of await within(d.sandboxes(), LOOK_LIMIT)) {
        try {
          const box = await look(sandbox)
          if (!box) continue
          for (const due of dueActions(now, [box])) act(now, box, due)
          boxes.push(box)
          said.delete(sandbox.name)
        } catch (err) { complain(sandbox.name, err) }
      }
      findChores(now, boxes)
      said.delete('looking at the sandboxes')
    } catch (err) { complain('looking at the sandboxes', err) } finally { looking = false }
    pump()
  }

  // ---- Chores: what is to be forgotten, and the weekly upkeep. Only while nothing is uploaded or stopped

  /** Those on disk: what was not done before a restart of Purgatorium is found again. */
  function findChores(now: Date, boxes: BoxView[]): void {
    if (!storage) return
    const s = storage
    const found: Chore[] = []
    const add = (key: string, work: (turn: Turn) => Promise<void>) => found.push({
      key,
      run: abort => within(work({ signal: abort.signal, mayGoOn: () => !stops.waiting.length }), TIDY_LIMIT, abort, GRACE_MS),
    })
    for (const { name } of listSandboxDirs()) {
      let state: BackupState | null = null
      try { state = backupState(name) } catch { /* the round says so */ }
      if (state && tidyDue(name, state, now) && !isRemoving(name)) add(`${name}, forgetting old backups`, turn => tidy(name, now, s, turn))
    }
    let times = boxes.flatMap(b => b.state.backups.map(x => x.at))
    try {
      times = times.concat(deletedSandboxes().flatMap(x => [x.deletedAt, ...x.backups.map(b => b.at)]))
      for (const { backupId, name } of expired(now, s.config)) add(`${name} (deleted, ${backupId}), forgetting its backups`, turn => expire(backupId, now, s, turn))
      said.delete('deleted sandboxes')
    } catch (err) { complain('deleted sandboxes', err) }
    // What was not tried for the longest comes first
    const tried = (c: Chore) => choreTried.get(c.key) ?? 0
    chores = found.sort((a, b) => tried(a) - tried(b))
    if (!chores.length) choreTurn = now.getTime()
    const first = Math.min(...times.map(x => Date.parse(x)).filter(x => !isNaN(x)))
    try { if (isFinite(first)) noteFirstBackup(new Date(first).toISOString()) } catch (err) { complain('the weekly upkeep', err) }
    const overdue = upkeepOverdue(now)
    const clear = overdue ? OVERDUE_CLEAR : UPKEEP_CLEAR
    const near = (b: BoxView) => b.state.enabled && (nextSlot(b.state.schedule, now)?.getTime() ?? Infinity) - now.getTime() <= clear
    // Without a backup there may be no repository yet
    const wanted = upkeepDue(now) && now.getTime() - upkeepEnded >= DAY && (isFinite(first) || hadBackups()) && !boxes.some(near)
    upkeepWanted = !wanted ? undefined : overdue ? 'overdue' : 'due'
    measureWanted = (isFinite(first) || hadBackups()) && storageSize() === null
  }

  /** Starts the next chore, if it is a moment for one. */
  function startChore(): boolean {
    const now = d.now().getTime()
    if (uploads.running.size || stops.running.size) return false
    let next = now < choresAfter ? undefined : chores.shift()
    // Also after one that failed: it may fail for ever
    if (!next && upkeepWanted && !uploads.waiting.length) {
      next = { key: 'the weekly upkeep', run: upkeep, upkeep: upkeepWanted }
      upkeepWanted = undefined
    }
    if (!next && measureWanted && now - measureTried >= DAY && !uploads.waiting.length) {
      next = { key: 'measuring the storage', run: measure, upkeep: 'due' }
      measureWanted = false
    }
    if (!next) return false
    const { key, run } = next
    choreTurn = now
    choreTried.set(key, now)
    const abort = new AbortController()
    chore = { abort, upkeep: next.upkeep }
    void run(abort).then(() => said.delete(key), err => {
      complain(key, err)
      choresAfter = d.now().getTime() + RETRY
    }).finally(() => {
      chore = null
      pump()
    })
    return true
  }

  async function upkeep(abort: AbortController): Promise<void> {
    try { await within(storage!.restic.upkeep(abort.signal), UPKEEP_LIMIT, abort, GRACE_MS) } catch (err) {
      if (abort.signal.reason === GAVE_WAY) return // another time
      upkeepEnded = d.now().getTime()
      noteUpkeep({ at: d.now().toISOString(), result: 'failed', message: textOf(err) })
      throw err
    }
    upkeepEnded = d.now().getTime()
    noteUpkeep({ at: d.now().toISOString(), result: 'ok' })
    await measure(abort)
  }

  /** The storage's size, for the overview. One that fails keeps the last, and fails nothing else. */
  async function measure(abort: AbortController): Promise<void> {
    measureTried = d.now().getTime()
    try { await within(measureStorage(storage!.restic, abort.signal, d.now), MEASURE_LIMIT, abort, GRACE_MS) } catch (err) {
      if (abort.signal.reason === GAVE_WAY) { measureTried = -Infinity; return } // another time
      console.warn(`[backup] the size of the backup storage could not be measured: ${textOf(err)}`)
    }
  }

  /** From now on jobs run; without backupConfig() there are no rounds. */
  function start(): void {
    open = true
    const config = d.config()
    if (config && !timer) {
      storage = { config, restic: d.restic(config) }
      timer = setInterval(() => { void round() }, MINUTE)
      void round()
    }
    pump()
  }

  return { backUpNow, queueRestore, askedOf, round, start, stop: () => clearInterval(timer) }
}

const scheduler = backupScheduler()

/** Uploads and stops a sandbox now, whatever its schedule. */
export const backUpNow = (name: string): Answer => scheduler.backUpNow(name)
/** A restore: it goes before every backup that waits, and has one of the two places for stops until it ends. */
export const queueRestore = (name: string, job: () => Promise<unknown>): Answer => scheduler.queueRestore(name, job)
export const askedOf = (name: string): 'backup' | 'restore' | null => scheduler.askedOf(name)
/** Once recoverBackups is done: until then a backup could be taken for one that an earlier Purgatorium left. */
export const startBackupScheduler = (): void => scheduler.start()
let leftOff = false
/** Never started in this run (executor/background.ts): what is asked for would wait in the queue for ever */
export const leaveBackupsOff = (): void => { leftOff = true }
export const backupsLeftOff = (): boolean => leftOff
