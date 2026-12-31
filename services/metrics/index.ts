import { p9mVersion } from '../version'
import { createCollector } from './collect'
import { counterFamilies } from './counters'
import { metricsToken, sandboxesNamed } from './settings'
import { renderMetrics } from './text'

let collector: ReturnType<typeof createCollector> | null = null

/** At the start, once p9m-executor is there. Without METRICS_TOKEN nothing is collected */
export function startMetrics(env: NodeJS.ProcessEnv = process.env): void {
  if (collector || metricsToken(env) === null) return
  collector = createCollector({ named: sandboxesNamed(env) })
  collector.start()
}

/** What a scrape gets: only what is in memory */
export function metricsText(): string {
  return renderMetrics([
    { name: 'p9m_build_info', type: 'gauge', help: "Purgatorium's version.", samples: [{ labels: { version: p9mVersion() ?? 'unknown' }, value: 1 }] },
    ...(collector?.families() ?? []),
    ...counterFamilies(),
  ])
}
