import fs from 'fs'
import { writeFileDurable } from '../atomicWrite'
import { executorFile } from '../dataPaths'
import { modeOf } from '../dockerFilter/p9mProxy'
import { sandboxDir } from '../sandboxPaths'
import { turns } from '../inTurn'
import { isDindText } from '../networkMigration'
import { hostPathsIn } from '../composeFiles'
import { forgetNoImage } from '../egress/noImage'
import { forgetRefusal } from '../mountRefusal'

/** What is known of the sandboxes that are made anew for 0.26 (services/subpathMigration.ts) */

const turn = turns()
const inTurn = new Map<string, number>()
/**
 * A sandbox's compose file and containers changed by one at a time: while it is made anew, a Stop, a deep sleep, new
 * limits or its delete wait (seconds: the long part, its images, comes before). None of them asks for a turn within one.
 */
export async function fileTurn<T>(name: string, work: () => Promise<T>): Promise<T> {
  inTurn.set(name, (inTurn.get(name) ?? 0) + 1)
  try { return await turn(name, work) } finally {
    const left = inTurn.get(name)! - 1
    if (left) inTurn.set(name, left); else inTurn.delete(name)
  }
}
/** Those with such a change under way: their containers may be gone for a moment */
export const turnsUnderWay = (): string[] => [...inTurn.keys()]

// ---- Under way: on the disk, since a power cut in between leaves no containers that say whether it ran

export type Ran = 'running' | 'stopped'
/** barred: it ran, and was stopped since its containers may not be started as they are (stopBarred in subpathMigration.ts) */
type Noted = Ran | 'barred'
const FILE = 'moving.json'

function read(): Record<string, Noted | undefined> {
  try {
    const all = JSON.parse(fs.readFileSync(executorFile(FILE), 'utf8')) as Record<string, unknown>
    return Object.fromEntries(Object.entries(all).filter((e): e is [string, Noted] => e[1] === 'running' || e[1] === 'stopped' || e[1] === 'barred'))
  } catch { return {} }
}

/** What each was before: a barred one ran */
export const readMoving = (): Record<string, Ran | undefined> => Object.fromEntries(Object.entries(read()).map(([name, was]) => [name, was === 'barred' ? 'running' : was]))

const write = (all: Record<string, Noted | undefined>) => Object.keys(all).length ? writeFileDurable(executorFile(FILE), JSON.stringify(all)) : fs.rmSync(executorFile(FILE), { force: true })

/** Before its containers go */
export const noteMoving = (name: string, ran: Ran): void => write({ ...read(), [name]: ran })

export const noteBarred = (name: string): void => write({ ...read(), [name]: 'barred' })
/** Stopped although it is to run: once its containers may be started, or made anew, the round starts it */
export const isBarred = (name: string): boolean => read()[name] === 'barred'

export function movingDone(name: string): void {
  const { [name]: had, ...rest } = read()
  if (had) write(rest)
}

/** Stopped on purpose: the round leaves it stopped, whatever it noted before */
export function movingStopped(name: string): void { if (readMoving()[name] === 'running') noteMoving(name, 'stopped') }

/** The round of the executor's start is still to come, or under way: it comes to each sandbox that is noted. After it
 * they wait for their own next start, or for the next round */
let ahead = false
export const roundAhead = (is = true): void => { ahead = is }
export const isRoundAhead = (): boolean => ahead

/** Its file when it was last found right: nothing is asked for it again */
export const settled = new Map<string, string>()

// ---- Docker did not answer: that says nothing of the sandbox, and the next try may get the answer

const failedAsks = new WeakSet<object>()
export const isUnanswered = (err: unknown): boolean => typeof err === 'object' && err !== null && failedAsks.has(err)
/** What this fails with is told from what is found of a sandbox (isUnanswered) */
export const asking = <T>(answer: Promise<T>): Promise<T> => answer.catch((err: unknown) => {
  if (typeof err === 'object' && err !== null) failedAsks.add(err)
  throw err
})

// ---- Not moved: found again at every start, so only in memory

/** kept: its old containers are there, and could not be made again; down: they are gone, a start tries again */
export interface Problem { why: string; state: 'kept' | 'down' }
const problems = new Map<string, Problem>()

export const setProblem = (name: string, p: Problem): void => { problems.set(name, p) }
export const clearProblem = (name: string): void => { problems.delete(name) }

/** Deleted, or one of its name is made: nothing of the old one is said of the new */
export function forgetMove(name: string): void { forgetRefusal(name); forgetNoImage(name); problems.delete(name); settled.delete(name); movingDone(name) }

/** Its old containers are there and could not be made again */
export const isKept = (name: string): boolean => problems.get(name)?.state === 'kept'

const DIND = 'it was made with the removed dind runtime, which docker-filter lets no container be made with. It runs on as it is: export its app or archive it to move its work to a new sandbox'

/** One whose containers were gone runs again */
export function startedAgain(name: string): void {
  if (problems.get(name)?.state === 'down') clearProblem(name)
  movingDone(name)
}

/** For the list: what its owner and the admin have to know, or null */
export const moveProblem = (name: string): string | null => problems.get(name)?.why ?? null

/** Why its containers, once gone, could not be made again as its file is now; null: they could */
export function notMovedWhy(name: string): string | null {
  const known = problems.get(name)
  if (known) return known.state === 'kept' ? known.why : null
  if (modeOf(process.env.DOCKER_RULES) !== 'enforce') return null
  const dir = sandboxDir(name)
  let text: string
  try { text = fs.readFileSync(`${dir}/docker-compose.yml`, 'utf8') } catch { return null }
  if (isDindText(text)) return DIND
  return hostPathsIn(text).size ? 'it is still to be made anew for this version of Purgatorium. That is done one sandbox after another: try again in a few minutes, or restart the sandbox to have it done now' : null
}
