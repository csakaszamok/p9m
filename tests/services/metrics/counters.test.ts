import { beforeEach, describe, expect, it } from 'vitest'
import { _resetCounters, connectionRefused, counterFamilies, createDone, createFailed, wakeDone, wakeFailed } from '../../../services/metrics/counters'
import { renderMetrics } from '../../../services/metrics/text'

const text = () => renderMetrics(counterFamilies())
beforeEach(() => _resetCounters())

describe('the counters', () => {
  it('are all there before anything happened, at 0', () => {
    for (const line of ['p9m_sandbox_wake_duration_seconds_count{from="sleep"} 0', 'p9m_sandbox_wake_duration_seconds_count{from="deep_sleep"} 0', 'p9m_sandbox_wakes_failed_total 0',
      'p9m_sandbox_create_duration_seconds_count 0', 'p9m_sandbox_creates_failed_total 0', 'p9m_egress_refused_connections_total 0']) expect(text()).toContain(`\n${line}\n`)
  })
  it('a wake by what it woke from, and a create, in seconds', () => {
    wakeDone('sleep', 1500); wakeDone('deep_sleep', 12_000); createDone(4200)
    expect(text()).toContain('p9m_sandbox_wake_duration_seconds_sum{from="sleep"} 1.5\n')
    expect(text()).toContain('p9m_sandbox_wake_duration_seconds_sum{from="deep_sleep"} 12\n')
    expect(text()).toContain('p9m_sandbox_create_duration_seconds_sum 4.2\n')
  })
  it('a failure counts, a refusal does not: nothing is wrong with the server then', () => {
    wakeFailed(new Error('compose up failed')); createFailed(new Error('no space left'))
    for (const err of [{ code: 'LIMIT' }, { code: 'HELD' }, { code: 'LOCKED' }, { code: 'BAD_SWAP' }, { status: 401 }, { status: 409 }]) { wakeFailed(err); createFailed(err) }
    expect(text()).toContain('p9m_sandbox_wakes_failed_total 1\n')
    expect(text()).toContain('p9m_sandbox_creates_failed_total 1\n')
  })
  it('a 503 is a failure, and so is one without a reason', () => {
    wakeFailed({ status: 503 }); wakeFailed()
    expect(text()).toContain('p9m_sandbox_wakes_failed_total 2\n')
  })
  it('refused connections, in all', () => {
    connectionRefused(); connectionRefused()
    expect(text()).toContain('p9m_egress_refused_connections_total 2\n')
  })
})
