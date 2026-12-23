import { isStackName } from '../dockerFilter/sandboxLabels'
import { rawNameOf } from '../naming'
import { ownHostTaken } from '../uiHost'
import { ExecutorError } from './errors'
import { notMovedWhy } from './moveState'

/**
 * Sandboxes of an earlier release whose containers docker-filter would not let be made again (sandboxLabels.ts): they
 * run, sleep and wake on the containers they have, so nothing of Purgatorium's takes those away.
 */

/** Why this one's could not be made again, or null: its name, or that it is not made anew for 0.26 (subpathMigration.ts) */
export const notMadeAgain = (name: string): string | null => nameNotMadeAgain(name) ?? notMovedWhy(name)

/** The first of the two: for good */
export function nameNotMadeAgain(name: string): string | null {
  if (isStackName(name)) return "it has the name of one of Purgatorium's own services"
  const raw = rawNameOf(name)
  const own = raw === null ? null : ownHostTaken(raw)
  return own === null ? null : `its apps' addresses would take ${own}, one of Purgatorium's own`
}

const SCRIPT = 'docker compose exec p9m-executor node /app/scripts/clone-sandbox.mjs'
const wayOut = (name: string) => `Copy it to a new sandbox under another name: ${SCRIPT} pack ${name}, then ${SCRIPT} unpack <copy> <new name> (docs: Copy a sandbox). Then delete it`

/** Before its containers are taken down to be made anew, or for good */
export function assertMadeAgain(name: string): void {
  const why = nameNotMadeAgain(name)
  if (!why) assertMoved(name)
  if (why) throw new ExecutorError(409, `The containers of ${name} could not be made again: ${why}. ${wayOut(name)}`)
}

/** Before anything of its containers is made again from its file: not while that has paths of the host */
function assertMoved(name: string): void {
  const why = notMovedWhy(name)
  if (why) throw new ExecutorError(409, `Nothing was changed, since the containers of ${name} could not be made again as they are: ${why}`)
}

/** For a migration at the start that makes only what its name does not matter for: whether to leave this one */
export function skipNotMoved(migration: string, name: string): boolean {
  const why = notMovedWhy(name)
  if (why) console.log(`[${migration}] ${name}: left as it is, it is not made anew for this version yet`)
  return why !== null
}

/** For a migration at the start that would make its frps or socat anew: whether to leave this one */
export function skipNotMadeAgain(migration: string, name: string): boolean {
  const why = notMadeAgain(name)
  if (why) console.log(`[${migration}] ${name}: left as it is, its containers could not be made again (${why})`)
  return why !== null
}

/** At every start, until it is gone */
export function notMadeAgainWarnings(names: string[]): string[] {
  return names.flatMap(name => {
    const why = nameNotMadeAgain(name)
    return why ? [`WARNING: ${name} works only as long as its containers are there: once removed they cannot be made again, since ${why}. Purgatorium does not put it into deep sleep. ${wayOut(name)}`] : []
  })
}
