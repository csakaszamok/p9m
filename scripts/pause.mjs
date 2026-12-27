#!/usr/bin/env node
// Puts the sandboxes that run to sleep before the whole server is stopped, wakes the same ones afterwards, and counts
// them. In the p9m-executor container, as the admin:
//   docker compose exec p9m-executor node /app/scripts/pause.mjs stop|start|count
// Its answer is on stdout, as KEY=value lines for a program to read; how far it is, and an error, on stderr.
import { web } from './web-call.mjs'

/** How often it says how far it is, while it waits */
const SAY_MS = 10_000
const what = process.argv[2]
const ends = {
  stop: { path: '/pause', key: 'PAUSED', names: 'paused', far: n => `${n.running} still running` },
  start: { path: '/resume', key: 'RESUMED', names: 'started', far: n => `${n.running} running, ${n.asleep} asleep` },
}
if (process.argv.length !== 3 || !(what in ends || what === 'count')) {
  console.error('Usage: docker compose exec p9m-executor node /app/scripts/pause.mjs stop|start|count')
  process.exit(2)
}

async function ask(method, url, o) {
  const { status, json } = await web(method, url, undefined, o)
  if (status !== 200) throw new Error(json.error ?? `Purgatorium answered ${status}: docker compose logs p9m p9m-executor says why`)
  return json
}

async function count(o) {
  const all = await ask('GET', '/sandboxes', o)
  const running = all.filter(s => s.status === 'running').length
  return { running, asleep: all.filter(s => s.status !== 'creating').length - running }
}

/** Minutes with many sandboxes: whoever waits sees that it goes on */
async function withProgress(work, far) {
  const over = new AbortController()
  const timer = setInterval(() => {
    count({ timeoutMs: SAY_MS, signal: over.signal }).then(n => { if (!over.signal.aborted) console.error(`pause: ${far(n)}`) }, () => {})
  }, SAY_MS)
  try { return await work() } finally { clearInterval(timer); over.abort() }
}

try {
  if (what === 'count') {
    const { running, asleep } = await count()
    console.log(`RUNNING=${running}\nASLEEP=${asleep}`)
  } else {
    const { path, key, names, far } = ends[what]
    const done = await withProgress(() => ask('POST', path), far)
    console.log([`${key}=${done[names].length}`, ...done.failed.map(name => `FAILED=${name}`)].join('\n'))
  }
} catch (err) {
  console.error(`pause: ${err instanceof Error ? err.message : err}`)
  process.exitCode = 1
}
