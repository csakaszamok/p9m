import fs from 'fs'
import path from 'path'
import { composeUpInner } from '../compose'
import { containerRunState, execRun } from '../docker'
import { listSandboxDirs } from '../sandboxPaths'
import { incarnationOf } from './runs'

/**
 * A starter stack that a create did not wait for (stackInBackground). Its images may take minutes to fetch and unpack, on
 * gvisor most of all, and the sandbox can be used meanwhile. What is still to come is in the sandbox's folder, so it goes
 * on when the executor is started again, and when the sandbox, asleep meanwhile, is.
 */
const FILE = 'starter-stack.json'

export interface StackToCome {
  /** When its create asked for it (ms) */
  since: number
  /** Why it did not come up; tried again at the sandbox's next start */
  error?: string
}
interface Known extends StackToCome { dir: string; project: string; incarnation: string }

const known = new Map<string, Known>()
/** The incarnations whose docker compose runs now */
const running = new Set<string>()

const same = (name: string, k: Known) => { try { return incarnationOf(name, k.dir) === k.incarnation } catch { return false } }

/** undefined: it has come up, or there was none to wait for */
export function stackToCome(name: string): StackToCome | undefined {
  const k = known.get(name)
  if (!k) return undefined
  // Deleted, or another one of its name since
  if (!fs.existsSync(k.dir) || !same(name, k)) { known.delete(name); return undefined }
  return { since: k.since, ...(k.error ? { error: k.error } : {}) }
}
/** Its compose runs now: it is not to fall asleep in the middle */
export const stackUnderWay = (name: string): boolean => { const k = known.get(name); return !!k && running.has(k.incarnation) }

/** Kept for a start of the executor; without an error, which a new try is to find out anew */
function write(k: Known): void {
  fs.writeFileSync(path.join(k.dir, FILE), JSON.stringify({ since: k.since, project: k.project }), { mode: 0o640 })
}

/** After a create: returns at once */
export function bringStackUp(name: string, dir: string, project: string, incarnation: string): void {
  const k: Known = { since: Date.now(), dir, project, incarnation }
  known.set(name, k)
  write(k)
  void up(name, k)
}

async function up(name: string, k: Known): Promise<void> {
  if (running.has(k.incarnation)) return
  running.add(k.incarnation)
  delete k.error
  try {
    await composeUpInner(name, k.project, { exec: execRun })
    if (!same(name, k)) return
    fs.rmSync(path.join(k.dir, FILE), { force: true })
    known.delete(name)
    console.log(`[create] ${name}: its starter stack is up, ${((Date.now() - k.since) / 1000).toFixed(1)} s after the create`)
  } catch (err) {
    // Asleep or deleted in the middle: no fault of the stack
    if (!same(name, k) || !(await containerRunState(name))?.running) return
    k.error = (err instanceof Error ? err.message : String(err)).slice(0, 1000)
    console.error(`[create] ${name}: its starter stack did not come up, and is tried again at its next start: ${k.error}`)
  } finally { running.delete(k.incarnation) }
}

/** The sandbox was started: one whose stack has not come up yet goes on */
export function goOnWithStack(name: string): void {
  const k = known.get(name)
  if (k && stackToCome(name)) void up(name, k)
}

/** At the executor's start: what an earlier one left */
export async function goOnWithStacks(): Promise<void> {
  for (const { name, dir } of listSandboxDirs()) {
    if (known.has(name)) continue
    let left: unknown
    try { left = JSON.parse(fs.readFileSync(path.join(dir, FILE), 'utf8')) } catch { continue }
    const { since, project } = (left ?? {}) as Record<string, unknown>
    const incarnation = incarnationOf(name, dir)
    if (typeof since !== 'number' || typeof project !== 'string' || !/^[a-z0-9][a-z0-9_-]*$/.test(project) || !incarnation) continue
    const k: Known = { since, project, dir, incarnation }
    known.set(name, k)
    // Asleep: at its next start
    if ((await containerRunState(name))?.running) void up(name, k)
  }
}

export function resetStacksForTests(): void { known.clear(); running.clear() }
