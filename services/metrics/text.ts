/** Prometheus' text format, version 0.0.4: what GET /metrics answers with (services/metrics/door.ts) */
export const METRICS_TYPE = 'text/plain; version=0.0.4; charset=utf-8'

export type Labels = Record<string, string>
/** suffix: a histogram's own lines (_bucket, _sum, _count) */
export interface Sample { labels?: Labels; value: number; suffix?: string }
export interface Family { name: string; type: 'gauge' | 'counter' | 'histogram'; help: string; samples: Sample[] }

const escaped = (s: string) => s.replace(/\\/g, '\\\\').replace(/\n/g, '\\n')
// A quote is escaped in a label only: in a help it stands as it is
const quoted = (s: string) => `"${s.replace(/[\\"]/g, '\\$&').replace(/\n/g, '\\n')}"`
const labelled = (labels: Labels = {}) => {
  const all = Object.entries(labels).map(([k, v]) => `${k}=${quoted(v)}`)
  return all.length ? `{${all.join(',')}}` : ''
}

/** A value that is not known is left out, and a family with none of them too */
export function renderMetrics(families: Family[]): string {
  return families.map(({ name, type, help, samples }) => {
    const lines = samples.filter(s => Number.isFinite(s.value)).map(s => `${name}${s.suffix ?? ''}${labelled(s.labels)} ${s.value}\n`)
    return lines.length ? `# HELP ${name} ${escaped(help)}\n# TYPE ${name} ${type}\n${lines.join('')}` : ''
  }).join('')
}

export interface Histogram { observe(value: number): void; samples(labels?: Labels): Sample[] }

/** limits: the buckets' upper ends, rising; the last one, without an end, is added */
export function histogram(limits: number[]): Histogram {
  const within = limits.map(() => 0)
  let sum = 0, count = 0
  return {
    observe(value) {
      limits.forEach((limit, i) => { if (value <= limit) within[i]++ })
      sum += value
      count++
    },
    samples: (labels = {}) => [
      ...limits.map((limit, i) => ({ suffix: '_bucket', labels: { ...labels, le: String(limit) }, value: within[i] })),
      { suffix: '_bucket', labels: { ...labels, le: '+Inf' }, value: count },
      { suffix: '_sum', labels, value: sum },
      { suffix: '_count', labels, value: count },
    ],
  }
}
