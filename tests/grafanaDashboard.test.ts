import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { metricsText } from '../services/metrics'
import { createCollector } from '../services/metrics/collect'
import { renderMetrics } from '../services/metrics/text'

/** docs/grafana/p9m.json asks Prometheus for what services/metrics gives, and for nothing else of Purgatorium's */

interface Panel { id: number; type: string; title: string; collapsed?: boolean; panels?: Panel[]; targets?: Array<{ expr: string }>; datasource?: { uid: string } }
const source = readFileSync('docs/grafana/p9m.json', 'utf8')
const dashboard = JSON.parse(source) as { id: unknown; panels: Panel[]; templating: { list: Array<{ name: string; type: string }> } }
const panels = dashboard.panels.flatMap(p => [p, ...(p.panels ?? [])])
/** Every string of the file: a query is in a panel, a variable or an annotation */
const strings = (v: unknown): string[] => typeof v === 'string' ? [v] : v && typeof v === 'object' ? Object.values(v).flatMap(strings) : []
const metricsIn = (texts: string[]) => new Set(texts.flatMap(s => s.match(/\bp9m_\w+/g) ?? []))

/** name → type, as a scrape of a server with every setting on says it */
async function given(named: boolean): Promise<Map<string, string>> {
  const c = createCollector({
    named, list: async () => [{ name: 'a', status: 'running' }], usage: async () => ({ a: { cpu: 1, memory: 1 } }), disk: async () => ({ a: { used: 1, limit: 1, over: false } }),
    host: async () => ({ cpus: 1, memory: 1 }), limitsOf: () => ({ cpus: 1, memory: 1 }), serverLimit: () => 1, log: () => {},
  })
  await c.sandboxes(); await c.disk()
  return new Map([...(metricsText() + renderMetrics(c.families())).matchAll(/^# TYPE (\S+) (\S+)$/gm)].map(m => [m[1], m[2]]))
}
const family = (metric: string, types: Map<string, string>) => types.has(metric) ? metric : metric.replace(/_(bucket|sum|count)$/, '')

describe('the Grafana dashboard', () => {
  it('asks only for metrics that the exporter gives', async () => {
    const types = await given(true), asked = metricsIn(strings(dashboard))
    expect(asked.size).toBeGreaterThan(15)
    expect([...asked].filter(m => !types.has(family(m, types)))).toEqual([])
  })
  it('shows every metric that the exporter gives', async () => {
    const types = await given(true), asked = new Set([...metricsIn(strings(dashboard))].map(m => family(m, types)))
    expect([...types.keys()].filter(m => !asked.has(m))).toEqual([])
  })
  it('asks for the sandboxes by name only in the row that is closed at first', async () => {
    const without = await given(false)
    const open = metricsIn(dashboard.panels.filter(p => !p.collapsed).flatMap(strings))
    expect([...open].filter(m => !without.has(family(m, without)))).toEqual([])
    expect(dashboard.panels.filter(p => p.collapsed)).toHaveLength(1)
  })
  it('reads a counter and a histogram only as what was added, as they start from 0 with p9m', async () => {
    const types = await given(true)
    for (const expr of panels.flatMap(p => p.targets ?? []).map(t => t.expr)) {
      for (const m of expr.matchAll(/(\w+)\((p9m_\w+)/g)) if (types.get(family(m[2], types)) !== 'gauge') expect(`${m[1]} of ${m[2]}`).toMatch(/^(increase|rate) of /)
      for (const m of metricsIn([expr])) if (types.get(family(m, types)) !== 'gauge') expect(expr).toMatch(new RegExp(`(increase|rate)\\(${m}\\b`))
    }
  })
  it("takes the reader's own data source, and panels that come with Grafana", () => {
    expect(dashboard.id).toBeNull()
    expect(dashboard.templating.list[0]).toMatchObject({ name: 'datasource', type: 'datasource' })
    expect(new Set([...source.matchAll(/"uid": "([^"]*)"/g)].map(m => m[1]))).toEqual(new Set(['${datasource}', '-- Grafana --', 'p9m']))
    const own = ['row', 'stat', 'gauge', 'bargauge', 'timeseries', 'heatmap', 'state-timeline', 'table', 'text']
    expect(panels.filter(p => !own.includes(p.type)).map(p => `${p.title}: ${p.type}`)).toEqual([])
  })
})
