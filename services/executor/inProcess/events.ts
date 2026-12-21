import { ExecutorError } from '../errors'
import type { Handler } from '../ops'
import type { Caller } from '../types'

/** What only the web's event worker may ask for: the admin neither */
export function onlyEventWorker(caller: Caller): void {
  if (!('task' in caller) || caller.sub !== 'system' || caller.task !== 'events') throw new ExecutorError(403, 'only the event worker')
}

const drain: Handler<'events.drain'> = async (caller, { after, max }, opts) => {
  onlyEventWorker(caller)
  const { drain } = await import('../events')
  const answer = await drain(after, max ?? 500, opts?.signal)
  if ('busy' in answer) throw new ExecutorError(409, 'one drain at a time')
  return answer
}

const removalDone: Handler<'sandbox.removalDone'> = async (caller, { deletionId }) => {
  onlyEventWorker(caller)
  if (typeof deletionId !== 'string') throw new ExecutorError(400, 'deletionId must be a string')
  const { removalDone } = await import('../removals')
  return { done: removalDone(deletionId) }
}

export const eventOps = { 'events.drain': drain, 'sandbox.removalDone': removalDone }
