import { startsNow } from '../compose'
import { concurrency } from '../concurrency'
import { listManagedContainers, projectContainers } from '../docker'
import { HeldError, holdIn, holdOf, resumingIn } from '../hold'
import { wakeAfterHold } from '../holdWrite'
import { lockOf } from '../lock'
import { isRemoving } from '../removing'
import { isNobodys, listSandboxDirs, sandboxDir } from '../sandboxPaths'
import { sleptByHand } from '../sleptByHand'
import { startsUnderWay } from '../startClaim'
import { creatingNow } from './busy'
import { ExecutorError } from './errors'
import { isBarred, isRoundAhead, moveProblem, readMoving, settled, turnsUnderWay } from './moveState'
import { addPaused, dropPaused, isPaused, listedAreStopped, newLook, quiet, readPaused, removePausedList, stoppedLately, stopOfListed } from './pausedList'
import { stopReady } from './pool/keep'
import { sandboxOps } from './sandboxOps'

export { isPaused } from './pausedList'

/** A stop of the whole server (scripts/pause.mjs): what runs is put to sleep, and its next start wakes the same ones. */

export interface Paused { paused: string[]; failed: string[] }
export interface Resumed { started: string[]; failed: string[] }

const AT_ONCE = 4
/** How long one that is being made or started, or is held, is waited for: whoever stops the server waits too */
const WAIT_MS = 60_000
/** Between two looks at what runs: Sablier starts one again within this, by a request that was on its way */
const LOOK_MS = 1000
/** One that comes back each time is not stopped for ever */
const MOST_STOPS = 3
/** After a pause, until the services are down: compose gives each its time */
const QUIET_AFTER_MS = 2 * 60_000

/** Tests: shorter */
interface Waits { waitMs?: number; lookMs?: number }

const errMsg = (err: unknown): string => err instanceof Error ? err.message : String(err)

/** Raised by each pause: a resume asked for before it wakes no more */
let pauses = 0
let pausingNow: Promise<Paused> | null = null
let resumingNow: { asked: number; done: Promise<Resumed> } | null = null
/** The part of a resume that starts sandboxes, which a pause lets end what it has begun */
let waking: Promise<unknown> | null = null
/** The executor's start, as far as its migrations: they stop and start sandboxes themselves */
let through: Promise<void> = Promise.resolve()

/** Puts every running sandbox to sleep, 4 at a time, and keeps their names in data/executor/paused.json. A second call adds to the list */
export function pauseAll(o: Waits = {}): Promise<Paused> {
  pauses++
  return pausingNow ??= (async () => {
    quiet(Infinity)
    listedAreStopped(true)
    let done = false
    try {
      await waking
      const until = Date.now() + (o.waitMs ?? WAIT_MS)
      const r = await stopThem(until, o.lookMs ?? LOOK_MS)
      done = true
      listedAreStopped(false) // whoever a person starts from here on runs, and has nothing to wake
      // Nobody's, so after everybody's, and none of the answer's business
      await stopReady(Math.max(0, until - Date.now())).catch(err => console.error('[pause] the ready sandboxes could not be stopped:', errMsg(err)))
      return r
    } finally { listedAreStopped(false); quiet(done ? QUIET_AFTER_MS : 0) }
  })().finally(() => { pausingNow = null })
}

/**
 * Those that something else is about to have running: their create or start, or their containers being made anew, by a
 * migration, new settings or their gateway's change. Some of these take no start claim, and some take the old
 * containers down first. One that could not be made anew keeps its note, and waits for its next start; so does one that
 * was stopped until its containers may be started, and that was not started once they could be (startBarred), and
 * whoever the round left, held by a backup for example.
 */
function comingUp(): string[] {
  const moving = !isRoundAhead() ? [] : Object.entries(readMoving()).filter(([n, was]) => was === 'running' && moveProblem(n) === null && !(isBarred(n) && settled.has(n))).map(([n]) => n)
  return [...creatingNow(), ...startsUnderWay(), ...startsNow(), ...turnsUnderWay(), ...moving].filter(n => !isNobodys(n))
}

/** Held for a backup or a restore, also one that slept before it: a stop of the server would cut that short. With what
 * is said of one that is not through in time. A restore that failed holds its own for good */
const heldForNow = (): Map<string, string> => new Map(listSandboxDirs().flatMap(({ name, dir }): [string, string][] => {
  const hold = holdIn(dir) ?? resumingIn(dir)
  if (!hold || hold.failed) return []
  if (hold.reason === 'restore' && !hold.resuming) return [[name, 'is still held for its restore: cut short by a stop of the server, it has to be restored again']]
  return [[name, `is still held for its backup or restore: ${hold.wasRunning || hold.wakeAfter ? "the server's next start starts it again" : 'cut short by a stop of the server, and it sleeps on'}`]]
}))

async function stopThem(until: number, lookMs: number): Promise<Paused> {
  const turn = concurrency(AT_ONCE)
  const stops = new Map<string, number>(), slept = new Set<string>(), failed = new Set<string>()
  /** Every one that was held at some look: once let go it is not started but put on the list (backup/run.ts) */
  const wereHeld = new Set<string>()
  for (;;) {
    newLook()
    const held = heldForNow(), coming = new Set([...comingUp(), ...held.keys()])
    for (const n of held.keys()) wereHeld.add(n)
    const up = (await listManagedContainers({ fresh: true })).filter(c => c.status === 'running').map(c => c.name).filter(n => !isNobodys(n))
    // One held for a backup or a restore is that one's to stop
    const running = up.filter(n => !holdOf(n) && !isRemoving(n) && !failed.has(n))
    const ready = running.filter(n => !coming.has(n) && (stops.get(n) ?? 0) < MOST_STOPS)
    if (ready.length) {
      addPaused(ready) // before the first stop: a stop cut short is made good by the next start
      await Promise.all(ready.map(n => turn(async () => {
        stops.set(n, (stops.get(n) ?? 0) + 1)
        try { if (await sandboxOps.pauseSandbox(n)) slept.add(n) } catch (err) {
          if (sandboxDir(n) === null || isRemoving(n)) return // deleted meanwhile
          failed.add(n)
          console.error(`[pause] ${n} could not be put to sleep: ${errMsg(err)}`)
        }
      })))
    } else if (!coming.size || Date.now() >= until) {
      for (const n of coming) console.error(`[pause] ${n} ${held.get(n) ?? (stopOfListed(n) ? "is still on its way down: the server's next start wakes it" : 'is still being made or started: it was not put to sleep')}`)
      for (const n of [...coming, ...running]) failed.add(n)
      // Those that run on are not asleep with the server: the session watch and their lock hold for them as ever. One
      // whose stop is under way, or was during this look (settle), only counts as running
      for (const n of up) if (!stoppedLately(n)) takeOff(n)
      return { paused: [...new Set([...slept, ...[...wereHeld].filter(isPaused)])].filter(n => !failed.has(n)), failed: [...failed] }
    }
    await new Promise(r => setTimeout(r, lookMs))
  }
}

function takeOff(name: string): void {
  try { dropPaused(name) } catch (err) { console.error(`[pause] ${name}: still listed as put to sleep with the server: ${errMsg(err)}`) }
}

/** Wakes those of the list that are still there and asleep, and drops the list. Nothing listed: does nothing */
export function resumePaused(): Promise<Resumed> { return resume(pauses) }

function resume(asked: number): Promise<Resumed> {
  if (resumingNow?.asked === asked) return resumingNow.done
  const done = (async () => {
    await through
    await pausingNow?.catch(() => {})
    if (pauses !== asked) return { started: [], failed: [] }
    quiet(0)
    const work = wakeThem(asked)
    waking = work.catch(() => {})
    try { return await work } finally { waking = null }
  })()
  const mine = { asked, done }
  resumingNow = mine
  const over = () => { if (resumingNow === mine) resumingNow = null }
  done.then(over, over)
  return done
}

async function wakeThem(asked: number): Promise<Resumed> {
  const out: Resumed = { started: [], failed: [] }
  const names = readPaused()
  if (!names) console.error('[pause] data/executor/paused.json cannot be read: the sandboxes that the stop of the server put to sleep stay asleep until someone wakes them')
  const turn = concurrency(AT_ONCE)
  const wake = (some: string[]) => Promise.all(some.map(name => turn(async () => {
    if (pauses !== asked) return // stopped again: it stays on the list
    // Started, or put into deep sleep, since the list was read. A list that cannot be read now says nothing of it
    if (readPaused()?.includes(name) === false) return
    try {
      const did = await wakeOne(name)
      if (did === 'started') out.started.push(name)
      if (did === 'under_way' && pauses !== asked) return
    } catch (err) {
      // Its backup or restore has it, and wakes it then
      if (err instanceof HeldError) wakeAfterHold(name)
      else {
        out.failed.push(name)
        console.error(`[pause] ${name} was to run again after the stop of the server, and could not be woken: ${errMsg(err)}`)
      }
    }
    // Only now: a start of the server cut short here tries those left again
    takeOff(name)
  })))
  // One that slept before the stop already, until its containers may be started (startBarred), takes no place in its
  // owner's limit from one that ran
  const last = (names ?? []).filter(isBarred)
  await wake((names ?? []).filter(n => !last.includes(n)))
  await wake(last)
  if (pauses === asked) removePausedList()
  return out
}

async function wakeOne(name: string): Promise<string> {
  if (sandboxDir(name) === null || isRemoving(name) || isNobodys(name)) return 'gone'
  if (sleptByHand(name) || lockOf(name)?.asleep) return 'asleep on purpose'
  // Also one that runs: a container of it that does not is started then
  return (await sandboxOps.startSandbox(name, { unlessUnderWay: true })).result
}

/**
 * One of the list that still runs, all of it or in part: the executor was killed during the pause, and Docker goes on
 * with a stop it was asked for. Started now it would count as running, and then go down for good. So that stop ends
 * first, for as long as the sandbox's own grace period takes. One whose turn had not come sleeps for a moment too.
 * Not one that somebody has started since: it is off the list. While its start is under way that is not known yet: Start
 * of one on its way down finds it running, starts nothing, and leaves it on the list.
 */
async function endStop(name: string, { waitMs = WAIT_MS, lookMs = LOOK_MS }: Waits): Promise<void> {
  const until = Date.now() + waitMs
  try {
    while (isPaused(name) && sandboxDir(name) !== null && !isRemoving(name) && !isNobodys(name) && !holdOf(name)) {
      if (!(await projectContainers(name)).some(c => c.state === 'running') || await sandboxOps.pauseSandbox(name)) return
      if (Date.now() >= until) return console.warn(`[pause] ${name}: a start of it is still under way: what may be left of its stop was not waited for`)
      await new Promise(r => setTimeout(r, lookMs))
    }
  } catch (err) { console.warn(`[pause] ${name}: its stop was cut short, and could not be ended before its start: ${errMsg(err)}`) }
}

/**
 * The executor's own start: what is asked for meanwhile waits for go(), which wakes the sandboxes once and does not wait
 * for them; never(why): this start does not get that far, so they stay on the list. settle(): before anything else
 * starts or stops a sandbox. What it stops is on the list, so go() wakes it.
 */
export function resumeAfterStart(): { settle: (o?: Waits) => Promise<void>; go: () => void; never: (why: string) => void } {
  const asked = pauses
  let begin!: () => void, giveUp!: (err: Error) => void, over = false
  through = new Promise((resolve, reject) => { begin = resolve; giveUp = reject })
  through.catch(() => {})
  return {
    settle: async (o = {}) => {
      const turn = concurrency(AT_ONCE)
      await Promise.all((readPaused() ?? []).map(name => turn(() => endStop(name, o))))
    },
    go: () => {
      if (over) return
      over = true
      begin()
      void resume(asked).then(({ started, failed }) => {
        if (started.length || failed.length) console.log(`[pause] woken again after the stop of the server: ${started.length}${failed.length ? `; not woken: ${failed.join(', ')}` : ''}`)
      }).catch(err => console.error('[pause] the sandboxes that were to run again after the stop of the server could not be woken:', errMsg(err)))
    },
    never: why => { over = true; giveUp(new ExecutorError(409, `no sandbox is woken: ${why}`)) },
  }
}

/** Tests: Purgatorium started again */
export function _resetPause(): void {
  pauses = 0; pausingNow = null; resumingNow = null; waking = null; through = Promise.resolve(); quiet(0); listedAreStopped(false)
}
