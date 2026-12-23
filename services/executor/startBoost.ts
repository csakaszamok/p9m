import fs from 'node:fs'
import path from 'node:path'
import yaml from 'js-yaml'
import { hasDocker } from '../capabilities'
import { cgroupDirOf, hostCgroupsReadable } from '../cgroupUsage'
import { dockerode } from '../dockerClient'
import { START_SHARES } from '../dockerFilter/p9mRules'
import { listSandboxDirs } from '../sandboxPaths'

/**
 * A new sandbox goes before the other sandboxes while it starts: on a busy host its containers, SSH and Docker are up
 * sooner. Only a weight, which counts while the CPUs are short: no limit changes. It goes back once the sandbox's own
 * Docker answers, or after a minute; what an executor that ended meanwhile left, the next one puts back at its start.
 */

const LONGEST_MS = 60_000, ASK_EVERY_MS = 1000, ANSWER_MS = 5000
/** A Docker too busy to put it back is asked again, for a while; then the executor's next start does it */
const AGAIN_MS = 10_000, TRIES = 30

/** With a weight that is not back yet, by name */
const boosted = new Map<string, string>()

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Its file sets a weight itself, or may do so in another file: that one stays, and it gets no other */
function ownWeight(composePath: string): boolean {
  try {
    const doc = yaml.load(fs.readFileSync(composePath, 'utf8'))
    if (!isObj(doc) || doc.include !== undefined || !isObj(doc.services) || !isObj(doc.services.sandbox)) return true
    return doc.services.sandbox.cpu_shares !== undefined || doc.services.sandbox.extends !== undefined
  } catch { return true }
}

/**
 * The shares that weigh as much as none set. Docker can only set another number, never "none" again, and with cgroup v2
 * the default weight is 100: what 1024 shares become depends on the runtime. The older reckoning, Sysbox's, makes 39 of
 * them, and 157 of START_SHARES; there 2598 shares are the 100. The newer one makes 100 of 1024, and about 300 of
 * START_SHARES. Which one it was shows in the weight it has now; without one (it does not run) its runtime tells.
 */
function defaultShares(id: string, runtime: string | undefined): number {
  if (!hostCgroupsReadable()) return 1024
  const dir = cgroupDirOf(id)
  let weight = NaN
  try { if (dir) weight = Number(fs.readFileSync(path.join(dir, 'cpu.weight'), 'utf8')) } catch { /* it stopped just now */ }
  if (weight > 200) return 1024
  return weight > 120 || runtime === 'sysbox-runc' ? 2598 : 1024
}

const setShares = (id: string, shares: number): Promise<unknown> => dockerode().getContainer(id).update({ CpuShares: shares })
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))
const gone = (err: unknown): boolean => (err as { statusCode?: number }).statusCode === 404
const wait = (ms: number) => new Promise<void>(r => { setTimeout(r, ms).unref() })

async function dockerAnswers(name: string): Promise<boolean> {
  const { askInner } = await import('./innerLink')
  try { (await askInner('containers', { name }, { signal: AbortSignal.timeout(ANSWER_MS) })).destroy(); return true } catch { return false }
}

/** Again until it is done or its container is gone; after a while it is given up, and said */
async function untilDone(name: string, work: () => Promise<unknown>): Promise<void> {
  for (let tried = 1; ; tried++) {
    try { await work(); return } catch (err) {
      if (gone(err)) return
      if (tried >= TRIES) { console.warn(`[boost] ${name}: its CPU weight of a new sandbox may stay until p9m-executor starts again: ${messageOf(err)}`); return }
    }
    await wait(AGAIN_MS)
  }
}

const inspect = (nameOrId: string) => dockerode().getContainer(nameOrId).inspect()

async function putBack(id: string): Promise<void> {
  await setShares(id, defaultShares(id, (await inspect(id)).HostConfig?.Runtime))
}

async function untilUp(name: string, id: string, answers: (name: string) => Promise<boolean>): Promise<void> {
  const end = Date.now() + LONGEST_MS
  const asks = hasDocker(name)
  while (Date.now() < end) {
    await wait(ASK_EVERY_MS)
    if (asks && await answers(name)) break
  }
  await untilDone(name, () => putBack(id))
}

/** For a new sandbox's container (its id), made and not started yet. It never fails: without it the start is as before */
export async function boostStart(name: string, composePath: string, id: string | undefined, answers = dockerAnswers): Promise<void> {
  if (!id || boosted.has(name) || ownWeight(composePath)) return
  // Before Docker is asked: an answer that is lost may still have set it
  boosted.set(name, id)
  try { await setShares(id, START_SHARES) } catch (err) { console.warn(`[boost] ${name}: it starts with the weight of any other: ${messageOf(err)}`) }
  void untilUp(name, id, answers).finally(() => boosted.delete(name))
}

/** At the executor's start: the weights an earlier one did not come to put back */
export async function dropLeftBoosts(): Promise<void> {
  const waiting: Promise<void>[] = []
  for (const { name, dir } of listSandboxDirs()) {
    const look = async () => {
      const { Id, HostConfig } = await inspect(name)
      if (HostConfig?.CpuShares === START_SHARES && !boosted.has(name) && !ownWeight(`${dir}/docker-compose.yml`)) await putBack(Id)
    }
    // One after another; those it failed for wait beside each other
    try { await look() } catch (err) { if (!gone(err)) waiting.push(wait(AGAIN_MS).then(() => untilDone(name, look))) }
  }
  await Promise.all(waiting)
}
