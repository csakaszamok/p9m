import { isRemoving } from '../removing'
import { sandboxDir, sandboxParent } from '../sandboxPaths'
import { clearSleptByHand } from '../sleptByHand'
import { startFrom, startInProgress } from '../startClaim'
import { isPaused } from './pausedList'
import type { Busy } from './types'

/**
 * What is being done with each sandbox just now. These flags are the memory of the process that does it: the
 * executor's, so the web asks for them (sandbox.busy, and busy in the lists and the state) and never reads them here.
 */

/** Sandboxes being created: their directory exists before their containers, which reads as deep sleep */
const creating = new Set<string>()
/** False if it was marked already (another create of the same name, which will fail): that one clears it */
export function markCreating(name: string): boolean { if (creating.has(name)) return false; creating.add(name); return true }
export function creatingDone(name: string): void { creating.delete(name) }
export function isCreating(name: string): boolean { return creating.has(name) }
/** Those being created now */
export const creatingNow = (): string[] => [...creating]
/** Whether any is: what can wait keeps off the CPU meanwhile */
export const creatingAny = (): boolean => creating.size > 0

/** Creates from their request to their answer: also while they draw a name or are given one of the pool's */
let creates = 0
let onceAnswered: (() => void) | null = null
export const createsUnderWay = (): number => creates
/** What is done each time the last one of them is over (the pool's upkeep); null: nothing */
export function whenNoCreate(f: (() => void) | null): void { onceAnswered = f }
export async function asCreate<T>(work: () => Promise<T>): Promise<T> {
  creates++
  try { return await work() } finally {
    creates--
    // After its answer is on its way
    if (!creates && onceAnswered) setTimeout(() => onceAnswered?.(), 0)
  }
}

/** When its last start began, or its containers ran, per sandbox */
const wokenAt = new Map<string, number>()
/** A sandbox p9m just started (any path): for a while its address may still reach us instead of its router. It is no
 * longer asleep by hand. */
export function markWoken(name: string): void { wokenAt.set(name, Date.now()); clearSleptByHand(name) }
export function wokenAtOf(name: string): number | undefined { return wokenAt.get(name) }

/** Whether something is being done with it that a measurement must not meet: asked and answered at once */
export const changing = (name: string): boolean => isCreating(name) || startInProgress(name) || isRemoving(name)

/** Undefined when nothing is being done with it. */
export async function busyOf(name: string): Promise<Busy | undefined> {
  const { startUnderWay } = await import('../compose')
  const busy: Busy = {}
  if (isCreating(name)) busy.creating = true
  if (startInProgress(name)) busy.starting = startFrom(name) ?? true
  if (isRemoving(name)) busy.removing = true
  if (startUnderWay(`${sandboxDir(name) ?? `${sandboxParent(name)}/${name}`}/docker-compose.yml`)) busy.startUnderWay = true
  if (isPaused(name)) busy.paused = true
  const stack = (await import('./starterStack')).stackToCome(name)
  if (stack) busy.stack = stack
  const woken = wokenAtOf(name)
  if (woken !== undefined) busy.wokenAt = woken
  return Object.keys(busy).length ? busy : undefined
}
