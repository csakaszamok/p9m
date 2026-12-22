// How fast the executor's events reach the web, and that none is lost or doubled (from code01's review of stage 1).
// Run from the checkout: node scripts/measure-events.mjs [seconds-per-size=60]
// Real in-process announce -> segmented journal -> drain -> worker -> applyEvent.
// End timestamp = dispatch to primeRun. Does not measure Docker, HTTP or Sablier.
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const seconds = Number(process.argv[2] ?? 60)
if (!Number.isFinite(seconds) || seconds < 1) throw Error('seconds must be >= 1')
const root = process.cwd()
const require = createRequire(join(root, 'package.json'))
const { createServer } = await import(pathToFileURL(require.resolve('vite')).href)
const tmp = mkdtempSync(join(tmpdir(), 's6-bench-'))
process.env.EXECUTOR_DATA_DIR = join(tmp, 'data')
process.env.EXECUTOR_APPLIED_FILE = join(tmp, 'applied.json')
process.env.SANDBOXES_DIR = join(tmp, 'boxes')
let server, events, worker
const clock = () => performance.now()
const ms = n => Number(n.toFixed(3))
const fake = {
  docker: 'export const listManagedContainers = async () => []',
  sleepSession: 'export const primeRun = (n,r) => globalThis.__s6Applied(n,r.revision); export function forgetRunPrime(){}; export function removeDynamicConfig(){}',
  wake: 'export function cancelSablierPrime(){}; export function sablierStopDone(){}; export async function quietForHold(){}; export function holdQuietEnded(){}; export const quietHolds = () => []',
  wakeTimes: 'export function forgetWakeTimes(){}',
  tokens: 'export function forgetSandbox(){}',
  'egress/gateways': 'export function forgetGateways(){}',
  'egress/seen': 'export function forget(){}',
  lockWatch: 'export const lockWatch = { look(){} }',
}
async function run(count, web, exec) {
  const lag = monitorEventLoopDelay({ resolution: 1 })
  const pending = new Map(), times = []
  let sent = 0, duplicates = 0, peak = 0, highWater = 0
  const oldest = now => pending.size ? now - pending.values().next().value.at : 0
  globalThis.__s6Applied = (name, id) => {
    const item = pending.get(id)
    if (!item || item.name !== name) { duplicates++; return }
    const now = clock()
    peak = Math.max(peak, oldest(now))
    times.push(now - item.at)
    pending.delete(id)
  }
  // Await the initial snapshot before generating events.
  let ready = false
  worker = web.startExecutorEvents({ call: async (...args) => {
    const reply = await exec.call(...args)
    if (args[1] === 'events.drain' && reply.resync) ready = true
    return reply
  } })
  const limit = clock() + 15000
  while (!ready && clock() < limit) await delay(5)
  if (!ready) throw Error('snapshot timed out')
  lag.enable()
  const start = clock()
  // One burst per second. No waiting for a previous batch to finish.
  for (let batch = 0; batch < seconds; batch++) {
    await delay(Math.max(0, start + batch * 1000 - clock()))
    for (let i = 0; i < count; i++) {
      const name = 'p9m-bench-' + i
      const revision = String(++sent)
      pending.set(revision, { at: clock(), name })
      events.announce({ kind: 'sandbox.started', name, incarnation: name, revision })
    }
    highWater = Math.max(highWater, pending.size)
  }
  await delay(Math.max(0, start + seconds * 1000 - clock()))
  const deadline = clock() + 10000
  while (pending.size && clock() < deadline) await delay(5)
  lag.disable()
  peak = Math.max(peak, oldest(clock()))
  await worker.stop()
  await worker.idle()
  worker = null
  times.sort((a,b) => a-b)
  const p = q => times.length ? ms(times[Math.ceil(q * times.length) - 1]) : null
  console.log(JSON.stringify({ sandboxes: count, seconds, sent, applied: times.length,
    missing: pending.size, duplicates, highWater, latencyMs: { p95: p(.95), p99: p(.99) },
    loopLagMs: { p95: ms(lag.percentile(95)/1e6), p99: ms(lag.percentile(99)/1e6) },
    peakOldestUnprocessedMs: ms(peak), oldestAtEndMs: ms(oldest(clock())) }))
  if (pending.size || duplicates || sent !== times.length) process.exitCode = 1
}
try {
  server = await createServer({ root, configFile: false, envDir: false, cacheDir: join(tmp, 'vite'),
    server: { middlewareMode: true, hmr: false, ws: false, watch: null }, optimizeDeps: { noDiscovery: true },
    plugins: [{ name: 's6-local-fixtures', enforce: 'pre', load(id) {
      const key = id.split('/services/').at(-1).replace(/\.ts$/, '')
      return Object.hasOwn(fake, key) ? fake[key] : null
    } }] })
  events = await server.ssrLoadModule('/services/executor/events.ts')
  const web = await server.ssrLoadModule('/services/executorEvents.ts')
  const { createInProcessExecutor } = await server.ssrLoadModule('/services/executor/inProcess.ts')
  for (const n of [1,100,500]) await run(n, web, createInProcessExecutor())
} finally {
  await worker?.stop()
  await events?.resetEventsForTests()
  await server?.close()
  delete globalThis.__s6Applied
  rmSync(tmp, { recursive: true, force: true })
}
