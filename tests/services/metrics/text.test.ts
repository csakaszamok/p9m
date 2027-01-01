import { describe, expect, it } from 'vitest'
import { histogram, renderMetrics } from '../../../services/metrics/text'

describe('renderMetrics', () => {
  it('a family: its help, its type, a line for each sample, and a newline at the end', () => {
    expect(renderMetrics([{ name: 'p9m_sandboxes', type: 'gauge', help: 'Sandboxes by state.', samples: [{ labels: { state: 'running' }, value: 3 }, { labels: { state: 'asleep' }, value: 0 }] }]))
      .toBe('# HELP p9m_sandboxes Sandboxes by state.\n# TYPE p9m_sandboxes gauge\np9m_sandboxes{state="running"} 3\np9m_sandboxes{state="asleep"} 0\n')
  })
  it('without labels no braces, and several labels with commas', () => {
    expect(renderMetrics([{ name: 'a_total', type: 'counter', help: 'A.', samples: [{ value: 1.5 }, { labels: { x: '1', y: '2' }, value: 2 }] }])).toContain('\na_total 1.5\na_total{x="1",y="2"} 2\n')
  })
  it('a quote, a backslash and a new line in a label, and the last two in a help, do not break out of it', () => {
    const text = renderMetrics([{ name: 'a', type: 'gauge', help: 'One\ntwo \\ "three"', samples: [{ labels: { x: 'a"b\\c\nd 1' }, value: 1 }] }])
    expect(text).toBe('# HELP a One\\ntwo \\\\ "three"\n# TYPE a gauge\na{x="a\\"b\\\\c\\nd 1"} 1\n')
  })
  it('a family without a sample, or with one that is no number, is left out', () => {
    expect(renderMetrics([{ name: 'a', type: 'gauge', help: 'A.', samples: [] }, { name: 'b', type: 'gauge', help: 'B.', samples: [{ value: NaN }, { value: Infinity }] }])).toBe('')
  })
  it('a number however large or small in a form Prometheus reads', () => {
    expect(renderMetrics([{ name: 'a', type: 'gauge', help: 'A.', samples: [{ value: 1e21 }, { value: 68719476736 }, { value: 0.01 }] }])).toMatch(/\na 1e\+21\na 68719476736\na 0\.01\n$/)
  })
})

describe('histogram', () => {
  it('counts each value in every bucket it fits, the limit itself too, with the sum and the count', () => {
    const h = histogram([1, 5])
    for (const v of [0.5, 1, 3, 60]) h.observe(v)
    expect(renderMetrics([{ name: 'w_seconds', type: 'histogram', help: 'W.', samples: h.samples({ from: 'sleep' }) }])).toBe([
      '# HELP w_seconds W.', '# TYPE w_seconds histogram',
      'w_seconds_bucket{from="sleep",le="1"} 2', 'w_seconds_bucket{from="sleep",le="5"} 3', 'w_seconds_bucket{from="sleep",le="+Inf"} 4',
      'w_seconds_sum{from="sleep"} 64.5', 'w_seconds_count{from="sleep"} 4', ''].join('\n'))
  })
  it('one that has seen nothing shows zeros: a rate needs the first sample', () => {
    expect(renderMetrics([{ name: 'w_seconds', type: 'histogram', help: 'W.', samples: histogram([1]).samples() }])).toContain('w_seconds_bucket{le="1"} 0\nw_seconds_bucket{le="+Inf"} 0\nw_seconds_sum 0\nw_seconds_count 0\n')
  })
})
