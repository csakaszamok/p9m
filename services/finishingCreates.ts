import type { Busy } from './executor/types'

/**
 * New sandboxes whose containers run, but whose create is not answered yet: the web waits for their addresses. Until it
 * has, they are shown as being created and counted once, by the create's own reservation (quota.ts).
 */
const finishing = new Set<string>()

export async function whileFinishing<T>(name: string, work: () => Promise<T>): Promise<T> {
  finishing.add(name)
  try { return await work() } finally { finishing.delete(name) }
}

export const isFinishing = (name: string): boolean => finishing.has(name)

/** busy: what the executor says of it */
export const beingCreated = (name: string, busy: Busy | null | undefined): boolean => !!busy?.creating || finishing.has(name)
