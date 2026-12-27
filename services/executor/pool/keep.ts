import { readFileSync } from 'node:fs'
import { runtimeAllowed } from '../../allowedRuntimes'
import { anyJob } from '../../backup/run'
import { vmOverhead } from '../../capacity'
import { composeStart, composeStop } from '../../compose'
import { concurrency } from '../../concurrency'
import { defaultRuntime } from '../../defaultRuntime'
import { dockerDiskFree } from '../../diskFree'
import { diskDefault } from '../../diskUsage'
import { listManagedContainers } from '../../docker'
import { memoryAvailable } from '../../hostLoad'
import { poolSetting } from '../../poolSetting'
import { serverLimit, takesPlace } from '../../quota'
import { removingNow } from '../../removing'
import { allSandboxDirs, isNobodys } from '../../sandboxPaths'
import { NOBODY } from '../../sandboxIdentity'
import { startsUnderWay } from '../../startClaim'
import { createsUnderWay, whenNoCreate } from '../busy'
import { pausing } from '../pausedList'
import { foldersGone, foldersMissing } from '../refusedStarts'
import { addReady, connectPool, readyNow, takeOut } from './give'
import { keyOf, keyParts, poolKey } from './key'
import { claimed, clearLeftFolders, dropPoolSandbox, handing, makeReady, markerUnclear, notReadyWhy, readMarker, removeStrays, untilReady, wasGiven, writeMarker, type Marker } from './marker'
import { POOL_RUNTIMES } from './runtimes'
import { poolSpec } from './spec'

export { poolKey } from './key'
export { POOL_RUNTIMES } from './runtimes'

/**
 * The pool's upkeep, once a minute and some seconds after each create: what is not to be given any more goes, what was stopped is
 * started again, and one at a time is made while nothing of a user's is under way, nor was just now. A user's sandbox
 * comes first.
 */

const MINUTE = 60_000
/** Memory that is left to the server and the users' sandboxes */
const KEPT_FREE = 2 * 1024 ** 3
/** A refill beside a create makes that one slower, and creates come in groups: it begins this long after the last one */
const QUIET = 10_000
/** ... but at the latest this long after the first of them */
const QUIET_AT_MOST = MINUTE
const messageOf = (err: unknown): string => err instanceof Error ? err.message : String(err)

export const poolSize = (env: NodeJS.ProcessEnv = process.env): number => poolSetting(env).size

/** What a refill looks at; null: it could not be asked */
export interface RefillState {
  now: number
  /** Creates, starts and wakes of users under way */
  busy: number
  /** A create ended just now */
  waits: boolean
  /** Sandboxes being removed, archived, backed up or restored */
  jobs: boolean
  /** Running ones of users, and those the pool has */
  running: number; ready: number; limit: number | null
  memoryFree: number | null; oneMemory: number
  diskFree: number | null; oneDisk: number
  /** When the last fills failed, since the last that did not */
  failed: number[]
  foldersMissing: boolean
}

/** Why none is made now, or null. The CPU's load is no reason: a busy server is where a create takes longest. */
export function whyNoRefill(s: RefillState): string | null {
  if (s.foldersMissing) return 'opt/sandboxes is empty, but Docker has sandboxes'
  if (s.busy) return 'a sandbox is being made or started'
  if (s.waits) return 'a sandbox was made just now'
  if (s.jobs) return 'a sandbox is being removed, backed up or restored'
  if (s.limit !== null && s.running + s.ready + 1 > s.limit) return `SANDBOX_MAX_TOTAL (${s.limit}) leaves no room`
  if (s.memoryFree === null) return 'it is not known how much memory is free'
  if (s.memoryFree - s.oneMemory < KEPT_FREE) return 'too little memory is free'
  if (s.diskFree === null) return 'it is not known how much disk is free'
  if (s.diskFree < s.oneDisk) return 'too little disk is free'
  if (s.failed.length >= 3 && s.now - s.failed[s.failed.length - 1] < 10 * MINUTE) return 'the last three could not be made'
  return null
}

let wanted = 0
let filling = false
let why: string | undefined
let failed: number[] = []
let saidOff = ''
/** Starts of a stopped one in vain, in a row */
const vain = new Map<string, number>()
/** When its removal was last tried in this process: at its start each is tried at once */
const triedAt = new Map<string, number>()

/** The creates since the last refill: when the first and the last of them ended, and until when a refill waits for more */
export interface Quiet { first: number; last: number; until: number }
/** One more create ended. A minute without one: the next is a first one again */
export function quietAfter(was: Quiet | null, now: number): Quiet {
  const first = was && now - was.last <= QUIET_AT_MOST ? was.first : now
  return { first, last: now, until: Math.min(now + QUIET, first + QUIET_AT_MOST) }
}
let quiet: Quiet | null = null
let quietTimer: ReturnType<typeof setTimeout> | undefined
function noWait(): void { clearTimeout(quietTimer); quietTimer = undefined; quiet = null }
function createEnded(): void {
  const now = Date.now()
  quiet = quietAfter(quiet, now)
  clearTimeout(quietTimer)
  quietTimer = setTimeout(() => { void poolRound() }, quiet.until - now).unref()
}

const toldGiven = new Set<string>()
/** Somebody's, though its file does not say whose, or its marker cannot be read: left alone, and said once */
function leftAlone(name: string, dir: string): boolean {
  if (!wasGiven(name, dir)) return false
  if (!toldGiven.has(name)) console.warn(markerUnclear(name, dir)
    ? `[pool] ${name}: its pool.json cannot be read, but its docker-compose.yml names an owner: it stays as it is, and nobody sees it. If it is that owner's, remove ${dir}/pool.json; if not, remove the owner's lines (x-p9m) from the docker-compose.yml, and the pool removes it`
    : `[pool] ${name} was given to somebody, but its docker-compose.yml does not say to whom: it stays as it is. Its first lines have to be x-p9m:, and under it owner: and created_at:, each on a line of its own`)
  toldGiven.add(name)
  return true
}
/** Those of the pool, but not one that is being given just now */
const ours = (): Array<{ name: string; dir: string; marker: Marker | null }> =>
  allSandboxDirs().filter(s => s.nobodys && !handing.has(s.name) && !leftAlone(s.name, s.dir)).map(({ name, dir }) => ({ name, dir, marker: readMarker(dir) }))
const isStuck = (m: Marker | null): boolean => m?.state === 'dropping' && (m.failures ?? 0) > 0

export function poolState(): { wanted: number; ready: number; filling: boolean; why?: string; stuck: Array<{ name: string; failures: number; error: string }> } {
  return {
    wanted, ready: readyNow().length, filling, ...(why ? { why } : {}),
    stuck: ours().filter(s => isStuck(s.marker)).map(s => ({ name: s.name, failures: s.marker!.failures!, error: s.marker!.error ?? '' })),
  }
}

/** SANDBOX_POOL, if the pool is for the runtime new sandboxes get */
async function sizeNow(): Promise<number> {
  const size = poolSize()
  if (!size) return 0
  const runtime = await defaultRuntime()
  const off = !runtimeAllowed(runtime) ? `${runtime}, the default runtime, is not in ALLOWED_RUNTIMES` : !POOL_RUNTIMES.includes(runtime) ? `it is not for ${runtime} yet, the runtime new sandboxes get here` : ''
  if (off && off !== saidOff) console.warn(`[pool] SANDBOX_POOL=${size}, but no sandbox is kept ready: ${off}`)
  saidOff = off
  return off ? 0 : size
}

/** Its failures are in its marker (poolState's stuck): tried again after 1, 2, 4 … at most 60 minutes */
async function drop(name: string, reason: string): Promise<void> {
  const s = ours().find(o => o.name === name)
  if (!s) return // given since the round looked
  takeOut(name)
  const m = s.marker, last = triedAt.get(name)
  // A little less, or the round a minute later would find it some milliseconds too early
  if (last !== undefined && isStuck(m) && Date.now() - last < Math.min(60, 2 ** (m!.failures! - 1)) * MINUTE - 5000) return
  triedAt.set(name, Date.now())
  try {
    await dropPoolSandbox(name)
    triedAt.delete(name); vain.delete(name)
    console.log(`[pool] ${name} is removed: ${reason}`)
  } catch (err) { console.error(`[pool] ${name}: not all of it could be removed, it is tried again:`, messageOf(err)) }
}

/** One of this key: in the list once all of it runs. Sablier, Docker or the host may have stopped it: started again */
async function check(name: string, dir: string): Promise<void> {
  // Given meanwhile, or taken away by a hand-out that failed
  const over = () => claimed.has(name) || readMarker(dir)?.state !== 'ready'
  if (await notReadyWhy(name) === null) { vain.delete(name); if (!over()) addReady(name); return }
  if (over()) return
  takeOut(name)
  try {
    await composeStart(`${dir}/docker-compose.yml`)
    await untilReady(name)
    vain.delete(name)
    addReady(name)
    console.log(`[pool] ${name} had stopped, and is started again`)
  } catch (err) {
    const times = (vain.get(name) ?? 0) + 1
    vain.set(name, times)
    if (times < 2) console.warn(`[pool] ${name} had stopped and does not start, it is tried once more:`, messageOf(err))
    else await drop(name, `it did not start twice: ${messageOf(err)}`)
  }
}

async function usersRunning(): Promise<{ running: number; projects: string[] }> {
  const all = await listManagedContainers({ fresh: true, nobodys: true })
  return { running: all.filter(s => s.owner !== NOBODY && takesPlace(s)).length, projects: all.map(s => s.name) }
}

async function refillState(have: number): Promise<RefillState> {
  const { runtime, limits } = await poolSpec(), { running, projects } = await usersRunning()
  const memoryFree = memoryAvailable(p => readFileSync(p, 'utf8')), diskFree = await dockerDiskFree()
  // Last: what a user began while these were asked
  return {
    now: Date.now(), busy: createsUnderWay() + startsUnderWay().filter(n => !isNobodys(n)).length, waits: quiet !== null && Date.now() < quiet.until, jobs: anyJob() || removingNow().some(n => !isNobodys(n)),
    running, ready: have, limit: serverLimit(), memoryFree, oneMemory: limits.memory + vmOverhead(runtime), diskFree, oneDisk: diskDefault().bytes,
    failed, foldersMissing: foldersMissing(projects, allSandboxDirs().map(s => s.name)),
  }
}

async function fill(): Promise<boolean> {
  noWait()
  filling = true
  try {
    const before = await keyParts(), name = await makeReady(keyOf(before))
    if (Object.values(before.images).includes(null)) {
      // Its images came with it: today's key has their IDs, and it was made from them if nothing else changed
      const after = await keyParts(), s = ours().find(o => o.name === name)
      if (s?.marker && after.rest === before.rest && Object.entries(before.images).every(([ref, id]) => id === null || id === after.images[ref])) writeMarker(s.dir, { ...s.marker, key: keyOf(after) })
    }
    addReady(name)
    failed = []
    return true
  } catch (err) {
    failed = [...failed, Date.now()].slice(-3)
    why = `the last one could not be made: ${messageOf(err)}`
    console.error('[pool] no sandbox could be made ready:', messageOf(err))
    return false
  } finally { filling = false }
}

/** What stops this stops nothing else */
const strays = () => removeStrays().catch(err => console.error('[pool] sandboxes without a folder were not looked for:', messageOf(err)))

async function once(): Promise<void> {
  if (pausing()) { why = 'the whole server is being stopped'; return }
  // The disk of the sandboxes is not there: what looks left over may be somebody's
  if (foldersGone()) { why = 'opt/sandboxes was empty when Purgatorium started'; return }
  wanted = await sizeNow()
  connectPool(wanted ? { key: poolKey } : null)
  let key: string | null = null
  if (wanted) {
    // Not known (Docker does not answer): then nothing is taken for an old one
    try { key = await poolKey() } catch (err) { why = messageOf(err) }
  }
  for (const { name, marker } of ours()) {
    if (marker?.state !== 'ready') await drop(name, 'it was not whole')
    else if (!wanted) await drop(name, 'the pool is off')
    else if (key !== null && marker.key !== key) await drop(name, 'another one would be made now')
  }
  const there = new Set(allSandboxDirs().map(s => s.name))
  for (const n of readyNow()) if (!there.has(n)) takeOut(n)
  await strays()
  if (!wanted) {
    why = undefined
    if (!poolSize() && !ours().length) { clearInterval(timer); timer = undefined }
    return
  }
  if (key === null) return
  // The oldest are kept, as they are given first
  const good = ours().filter(s => s.marker?.state === 'ready' && !claimed.has(s.name)).sort((a, b) => a.marker!.madeAt < b.marker!.madeAt ? -1 : 1)
  for (const s of good.splice(wanted)) await drop(s.name, 'SANDBOX_POOL is smaller now')
  for (const s of good) if (!pausing()) await check(s.name, s.dir)
  const have = () => ours().filter(s => s.marker?.state === 'ready' || isStuck(s.marker)).length
  // Users started theirs: they come first
  const limit = serverLimit()
  if (limit !== null && readyNow().length && (await usersRunning()).running + readyNow().length > limit) {
    const last = readyNow().at(-1)
    if (last) await drop(last, `the users' sandboxes need its place (SANDBOX_MAX_TOTAL)`)
    why = `SANDBOX_MAX_TOTAL (${limit}) leaves no room`
    return
  }
  // The memory they hold is worth more to those that run. One a round: what it held is seen in the next one
  const free = memoryAvailable()
  if (free !== null && free < KEPT_FREE && readyNow().length) {
    await drop(readyNow().at(-1)!, 'too little memory is free')
    why = 'too little memory is free'
    return
  }
  if (have() >= wanted) { noWait(); why = undefined; return }
  const no = whyNoRefill(await refillState(have())) ?? (pausing() ? 'the whole server is being stopped' : null)
  if (no) { why = no; return }
  why = undefined
  if (await fill() && have() < wanted) again = true
}

let round: Promise<void> | null = null
let again = false
/** One at a time; a call meanwhile asks for one more after it */
export function poolRound(): Promise<void> {
  if (round) { again = true; return round }
  return round = (async () => {
    do {
      again = false
      try { await once() } catch (err) { why = messageOf(err); console.error('[pool] its upkeep failed:', why) }
    } while (again)
    round = null
  })()
}

/**
 * Before the whole server is stopped (pause.ts): the ready ones stop, or their memory stays taken. On no list: a round
 * starts them again (check), at the server's next start, or once nobody stopped it after all. A round under way ends
 * first, for as long as waitMs; one that is still being made then is let be, and the next start takes it as it finds it.
 */
export async function stopReady(waitMs = MINUTE): Promise<void> {
  let late: ReturnType<typeof setTimeout> | undefined
  await Promise.race([round, new Promise<void>(r => { late = setTimeout(r, waitMs) })])
  clearTimeout(late)
  const turn = concurrency(4)
  const all = ours().filter(s => s.marker?.state === 'ready' && !claimed.has(s.name))
  // At once: none of them is given from here on
  for (const s of all) takeOut(s.name)
  await Promise.all(all.map(s => turn(() => composeStop(`${s.dir}/docker-compose.yml`)
    .catch(err => console.warn(`[pool] ${s.name} was not stopped with the server:`, messageOf(err))))))
}

let timer: ReturnType<typeof setInterval> | undefined
/** Once, at the executor's start, after the migrations. Also with SANDBOX_POOL=0: what is left of the pool goes */
export async function startPool(): Promise<void> {
  const { size, warning } = poolSetting()
  if (warning) console.warn(warning)
  if (foldersGone()) return
  clearLeftFolders()
  // As if there were none: no work each minute, nothing on a create
  if (!size && !ours().length) return strays()
  if (size) whenNoCreate(createEnded)
  timer ??= setInterval(() => { void poolRound() }, MINUTE).unref()
  await poolRound()
}

/** For tests: as a fresh process */
export function resetPool(): void {
  clearInterval(timer); timer = undefined
  whenNoCreate(null); connectPool(null); noWait()
  for (const n of readyNow()) takeOut(n)
  claimed.clear(); handing.clear(); toldGiven.clear(); vain.clear(); triedAt.clear()
  wanted = 0; filling = false; why = undefined; failed = []; saidOff = ''; round = null; again = false
}
