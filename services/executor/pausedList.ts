import fs from 'fs'
import { writeFileDurable } from '../atomicWrite'
import { executorFile } from '../dataPaths'
import { SANDBOX_NAME } from '../sandboxPaths'

/**
 * The sandboxes that sleep only because the whole server is being stopped (pause.ts): its next start wakes them. On the
 * disk, since that start is another process.
 */
const FILE = 'paused.json'

/** null: there is a list, and it cannot be read */
export function readPaused(): string[] | null {
  let text: string
  try { text = fs.readFileSync(executorFile(FILE), 'utf8') } catch (err) { return (err as NodeJS.ErrnoException).code === 'ENOENT' ? [] : null }
  try {
    const all = JSON.parse(text) as unknown
    return Array.isArray(all) ? all.filter((n): n is string => typeof n === 'string' && SANDBOX_NAME.test(n)) : null
  } catch { return null }
}

export const removePausedList = (): void => fs.rmSync(executorFile(FILE), { force: true })

/** On the disk before it returns: what is stopped after it is not forgotten by a power cut */
export function addPaused(names: string[]): void {
  writeFileDurable(executorFile(FILE), JSON.stringify([...new Set([...readPaused() ?? [], ...names])]))
}

export function dropPaused(name: string): void {
  const all = readPaused()
  if (!all?.includes(name)) return
  const rest = all.filter(n => n !== name)
  if (rest.length) writeFileDurable(executorFile(FILE), JSON.stringify(rest)); else removePausedList()
}

export function isPaused(name: string): boolean { return readPaused()?.includes(name) ?? false }

/** Until when nothing but a person starts a sandbox: a visit or a watch would start what was just put to sleep */
let quietUntil = 0
export function quiet(forMs: number): void { quietUntil = forMs ? Date.now() + forMs : 0 }
export const pausing = (): boolean => Date.now() < quietUntil

/** While a pause still puts the listed ones to sleep: one that is started is stopped again */
let stoppingListed = false
export function listedAreStopped(now: boolean): void { stoppingListed = now }

/** It was started: the server's next start has nothing to wake. Not while the pause stops what runs: a start announced a
 * moment late would take off the one that was stopped since */
export function startedAnyway(name: string): void { if (!stoppingListed) dropPaused(name) }

/** The stops of listed sandboxes under way (sandboxOps.pauseSandbox). A start waits for its own: one meanwhile would find
 * the sandbox running, or only some of its containers down, and the rest of that stop would take it down again */
const stops = new Map<string, Promise<void>>()
export const stopOfListed = (name: string): Promise<void> | undefined => stops.get(name)
/** Those of which one was under way since the pause's latest look at what runs: that look may still count them as running */
const lately = new Set<string>()
export const stoppedLately = (name: string): boolean => lately.has(name)
export function newLook(): void { for (const n of lately) if (!stops.has(n)) lately.delete(n) }
/** Notes it, until what it returns is called */
export function listedStops(name: string): () => void {
  let over!: () => void
  lately.add(name)
  stops.set(name, new Promise<void>(r => { over = r }))
  return () => { stops.delete(name); over() }
}
