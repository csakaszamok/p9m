import { describe, expect, it } from 'vitest'
import { insecureConfigWarnings } from '../../../services/configWarnings'
import { metricsToken, sandboxesNamed } from '../../../services/metrics/settings'

const long = 'm'.repeat(32)

describe('the metrics settings', () => {
  it('off without METRICS_TOKEN, and with one that is too short', () => {
    for (const METRICS_TOKEN of [undefined, '', '   ', 'm'.repeat(31)]) expect(metricsToken({ METRICS_TOKEN }), String(METRICS_TOKEN)).toBeNull()
    expect(metricsToken({ METRICS_TOKEN: ` ${long} ` })).toBe(long)
  })
  it('one with a space or a new line in it can never be sent: off too', () => {
    expect(metricsToken({ METRICS_TOKEN: `${long} ${long}` })).toBeNull()
  })
  it('a token that does not count is named at the start, never shown', () => {
    const [w, ...more] = insecureConfigWarnings({ METRICS_TOKEN: 'short-secret' })
    expect(w).toMatch(/^WARNING: METRICS_TOKEN /)
    expect(w).toContain('32')
    expect(w).not.toContain('short-secret')
    expect(more).toEqual([])
    expect(insecureConfigWarnings({ METRICS_TOKEN: long })).toEqual([])
    expect(insecureConfigWarnings({ METRICS_TOKEN: '' })).toEqual([])
  })
  it('names the sandboxes only when it is asked to', () => {
    for (const METRICS_SANDBOXES of [undefined, '', 'false', '0', 'yes']) expect(sandboxesNamed({ METRICS_SANDBOXES }), String(METRICS_SANDBOXES)).toBe(false)
    for (const METRICS_SANDBOXES of ['true', ' TRUE ']) expect(sandboxesNamed({ METRICS_SANDBOXES })).toBe(true)
  })
})
