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

/**
 * A sandbox's compose file and containers changed by one at a time: while it is made anew, a Stop, a deep sleep, new
 * limits or its delete wait (seconds: the long part, its images, comes before). None of them asks for a turn within one.
 */
export const fileTurn = turns()

// ---- Under way: on the disk, since a power cut in between leaves no containers that say whether it ran

export type Ran = 'running' | 'stopped'
const FILE = 'moving.json'

export function readMoving(): Record<string, Ran | undefined> {
  try {
    const all = JSON.parse(fs.readFileSync(executorFile(FILE), 'utf8')) as Record<string, unknown>
    return Object.fromEntries(Object.entries(all).filter((e): e is [string, Ran] => e[1] === 'running' || e[1] === 'stopped'))
  } catch { return {} }
}

const write = (all: Record<string, Ran | undefined>) => Object.keys(all).length ? writeFileDurable(executorFile(FILE), JSON.stringify(all)) : fs.rmSync(executorFile(FILE), { force: true })

/** Before its containers go */
export const noteMoving = (name: string, ran: Ran): void => write({ ...readMoving(), [name]: ran })

export function movingDone(name: string): void {
  const { [name]: had, ...rest } = readMoving()
  if (had) write(rest)
}

/** Stopped on purpose: the round leaves it stopped, whatever it noted before */
export function movingStopped(name: string): void { if (readMoving()[name] === 'running') noteMoving(name, 'stopped') }

/** Its file when it was last found right: nothing is asked for it again */
export const settled = new Map<string, string>()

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
