import { executor, systemCaller } from './executor'
import type { DrainAnswer, Envelope, Snapshot } from './executor/events'
import type { Cursor } from './executor/journal'
import type { Executor } from './executor/ops'
import { lockWatch } from './lockWatch'
import { primeRun, removeDynamicConfig } from './sleepSession'

/**
 * The web's side of the executor's events (services/executor/events.ts): one worker drains them and does what needs
 * the network after the executor's work. In order within a sandbox, a few sandboxes at once; an apply that fails is
 * tried again, holding up only its own sandbox. At its start, and when it has missed some, it rebuilds from a
 * snapshot; what it must not lose (a pending removal, a hold) the executor keeps until it is told it is done.
 */

const CALLER = systemCaller('events')
/** Sandboxes whose events are applied at once */
const PARALLEL = 8
/** Events waiting to be applied: no drain while there are more */
const QUEUED_MAX = 5000

/** The incarnation the web knows for each name (the latest started, created or snapshot): another's events are old */
const current = new Map<string, string>()

/** Does what an event asks of the web. Throws to have it applied again later. */
export async function applyEvent(e: Envelope): Promise<void> {
  const known = current.get(e.name)
  switch (e.kind) {
    case 'sandbox.started':
      current.set(e.name, e.incarnation)
      if (e.revision) void primeRun(e.name, { incarnation: e.incarnation, revision: e.revision })
      return
    case 'sandbox.stopped':
      if (known && known !== e.incarnation) return // of a sandbox removed since; this one runs on
      removeDynamicConfig(e.name)
      void lockWatch.look(e.name)
      return
  }
}

/** What is true now: the web takes it as it is. Sessions of running sandboxes the session watch opens (sessionWatch.ts) */
export async function applySnapshot(s: Snapshot): Promise<void> {
  for (const r of s.running) current.set(r.name, r.incarnation)
}

/** The incarnation a create of the web made (its answer may come before its event) */
export function knowIncarnation(name: string, incarnation: string): void { current.set(name, incarnation) }

const sleep = (ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
  const t = setTimeout(resolve, ms)
  signal.addEventListener('abort', () => { clearTimeout(t); resolve() }, { once: true })
})

export interface EventWorker { stop(): Promise<void>; idle(): Promise<void> }

/** Starts the worker: drains until stopped. */
export function startExecutorEvents(exec: Executor = executor(), o: { retryMs?: number } = {}): EventWorker {
  const ac = new AbortController()
  const retryMs = o.retryMs ?? 1000
  const chains = new Map<string, Promise<void>>()
  let queued = 0
  let active = 0
  const slots: Array<() => void> = []
  const slot = async () => { if (active >= PARALLEL) await new Promise<void>(r => slots.push(r)); active++ }
  const free = () => { active--; slots.shift()?.() }

  const apply = async (e: Envelope) => {
    for (let attempt = 0; !ac.signal.aborted; attempt++) {
      await slot()
      try { await applyEvent(e); return } catch (err) {
        console.error(`[events] ${e.kind} of ${e.name}: not applied yet:`, err instanceof Error ? err.message : err)
      } finally { free() }
      await sleep(Math.min(60_000, retryMs * 2 ** attempt), ac.signal)
    }
  }
  const enqueue = (e: Envelope) => {
    queued++
    const next = (chains.get(e.name) ?? Promise.resolve()).then(() => apply(e)).finally(() => {
      queued--
      if (chains.get(e.name) === next) chains.delete(e.name)
    })
    chains.set(e.name, next)
  }

  const loop = (async () => {
    let cursor: Cursor | null = null
    let failures = 0
    while (!ac.signal.aborted) {
      try {
        const answer: DrainAnswer = await exec.call(CALLER, 'events.drain', { after: cursor }, { signal: ac.signal })
        if ('resync' in answer) await applySnapshot(answer.resync)
        else for (const e of answer.events) enqueue(e)
        cursor = { boot: answer.boot, seq: answer.seq }
        failures = 0
        while (queued > QUEUED_MAX && !ac.signal.aborted) await sleep(100, ac.signal)
      } catch (err) {
        if (ac.signal.aborted) break
        failures++
        console.error('[events] drain failed:', err instanceof Error ? err.message : err)
        // Jittered, up to 30 s: a restarting executor is not asked by every retry at once
        await sleep(Math.min(30_000, retryMs * 2 ** Math.min(failures, 5)) * (0.5 + Math.random() / 2), ac.signal)
      }
    }
  })()

  return {
    async stop() { ac.abort(); await loop },
    async idle() { while (queued > 0) await Promise.all([...chains.values()]) },
  }
}
