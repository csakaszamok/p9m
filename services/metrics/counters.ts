import { histogram, type Family } from './text'

/**
 * What happened since the web service started, for GET /metrics: counted where it happens, always (it costs nothing),
 * and kept in memory alone. A restart starts from 0, which Prometheus knows how to read. Never whose or which sandbox.
 */

const WAKE_SECONDS = [0.5, 1, 2, 3, 5, 10, 20, 30, 60, 120]
const CREATE_SECONDS = [1, 2, 3, 4, 5, 7.5, 10, 20, 30, 60, 120, 300]
const fresh = () => ({ sleep: histogram(WAKE_SECONDS), deep_sleep: histogram(WAKE_SECONDS), create: histogram(CREATE_SECONDS), wakesFailed: 0, createsFailed: 0, refused: 0 })
let seen = fresh()
export function _resetCounters(): void { seen = fresh() }

/** Refused before anything started (a limit, a lock, a backup's hold, what was asked for): the server works as it should */
const REFUSALS = ['LIMIT', 'HELD', 'LOCKED', 'BAD_SWAP', 'CLEANING_UP', 'NAME_OWNED']
function refusal(err: unknown): boolean {
  const { code, status } = (err ?? {}) as { code?: unknown; status?: unknown }
  return REFUSALS.includes(code as string) || (typeof status === 'number' && status >= 400 && status < 500)
}

export function wakeDone(from: 'sleep' | 'deep_sleep', ms: number): void { seen[from].observe(ms / 1000) }
export function wakeFailed(err?: unknown): void { if (!refusal(err)) seen.wakesFailed++ }
export function createDone(ms: number): void { seen.create.observe(ms / 1000) }
export function createFailed(err?: unknown): void { if (!refusal(err)) seen.createsFailed++ }
export function connectionRefused(): void { seen.refused++ }

export const counterFamilies = (): Family[] => [
  { name: 'p9m_sandbox_wake_duration_seconds', type: 'histogram', help: 'How long starting a sleeping sandbox took until its containers ran, by what it woke from.', samples: [...seen.sleep.samples({ from: 'sleep' }), ...seen.deep_sleep.samples({ from: 'deep_sleep' })] },
  { name: 'p9m_sandbox_wakes_failed_total', type: 'counter', help: 'Sleeping sandboxes that could not be started. One refused by a limit or a lock is not counted.', samples: [{ value: seen.wakesFailed }] },
  { name: 'p9m_sandbox_create_duration_seconds', type: 'histogram', help: 'How long creating a sandbox took until its addresses answered.', samples: seen.create.samples() },
  { name: 'p9m_sandbox_creates_failed_total', type: 'counter', help: 'Sandboxes that could not be created. One refused by a limit is not counted.', samples: [{ value: seen.createsFailed }] },
  { name: 'p9m_egress_refused_connections_total', type: 'counter', help: 'Outgoing connections of the sandboxes that the egress firewall refused.', samples: [{ value: seen.refused }] },
]
