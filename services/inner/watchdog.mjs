// The reader's watchdog: a thread beside the one that reads what the sandboxes' Docker says. That one tells each 250 ms
// that it goes on, and whose turn it is. When it stands still for 5 s, or the process takes too much memory, this writes
// down whose turn it was and ends the process; Docker starts it again, and that sandbox is not asked for a while.
// Plain JavaScript and nothing but Node: a thread does not get tsx.
import fs from 'node:fs'
import { isMainThread, Worker, workerData } from 'node:worker_threads'

const TICK_MS = 250
/** A longer pause between two of its own ticks: the whole machine or container stood still, not the other thread */
const GAP_MS = 1_000
export const STILL_MS = 5_000, MEMORY_MAX = 440 * 1024 * 1024
const DAY_MS = 86_400_000, MINUTE_MS = 60_000
const NAME_MAX = 80

/** What the file says of each sandbox: how often it was blamed in a row, and when last. Anything else in it is left out */
export function readBlamed(file) {
  const out = {}
  try {
    for (const [name, v] of Object.entries(JSON.parse(fs.readFileSync(file, 'utf8')))) {
      if (Number.isInteger(v?.count) && v.count > 0 && Number.isFinite(v.at)) out[name] = { count: v.count, at: v.at }
    }
  } catch { /* none yet, or it was cut off: nobody is blamed */ }
  return out
}

/** Until when it is not asked: a minute, then twice as long each time, at most 30 */
export const blamedUntil = b => b.at + Math.min(30, 2 ** (b.count - 1)) * MINUTE_MS

/** Writes down that the reader had to end in its turn. A quiet day, and it begins anew */
export function blame(file, name, now = Date.now()) {
  const all = Object.fromEntries(Object.entries(readBlamed(file)).filter(([, b]) => now - blamedUntil(b) < DAY_MS))
  all[name] = { count: Math.min(100, (all[name]?.count ?? 0) + 1), at: now }
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(all), { mode: 0o600 })
  fs.renameSync(`${file}.tmp`, file)
}

/** Starts it. turn(name) before a sandbox's turn, turn(null) after it */
export function startWatchdog({ file, stillMs = STILL_MS, memoryMax = MEMORY_MAX }) {
  const shared = new SharedArrayBuffer(8 + NAME_MAX)
  const numbers = new Int32Array(shared, 0, 2), text = new Uint8Array(shared, 8)
  const beat = setInterval(() => { Atomics.add(numbers, 0, 1) }, TICK_MS)
  const worker = new Worker(new URL(import.meta.url), { workerData: { watchdog: { shared, file, stillMs, memoryMax } }, execArgv: [], env: {} })
  worker.unref()
  worker.on('error', err => { throw err })
  return {
    turn(name) {
      if (name === null) return void Atomics.store(numbers, 1, 0)
      const { written } = new TextEncoder().encodeInto(name, text)
      Atomics.store(numbers, 1, written)
    },
    async stop() { clearInterval(beat); await worker.terminate() },
  }
}

function watch({ shared, file, stillMs, memoryMax }) {
  const numbers = new Int32Array(shared, 0, 2), text = new Uint8Array(shared, 8)
  let last = Atomics.load(numbers, 0), still = 0, at = performance.now()
  setInterval(() => {
    const now = performance.now(), beat = Atomics.load(numbers, 0), gap = now - at > GAP_MS
    at = now
    still = beat !== last || gap ? 0 : still + 1
    last = beat
    const memory = process.memoryUsage.rss()
    const why = still * TICK_MS >= stillMs ? `stood still for ${stillMs / 1000} s` : memory > memoryMax ? `took ${Math.round(memory / 1024 / 1024)} MiB of memory` : null
    if (!why) return
    const length = Atomics.load(numbers, 1), name = length ? Buffer.from(text.slice(0, length)).toString() : null
    let said = name ? `in the turn of ${name}, which is not asked for a while` : 'in no sandbox\'s turn'
    try { if (name) blame(file, name) } catch (err) { said += ` (that could not be written down: ${err.message})` }
    // Not the console: its lines go by the thread that stands still
    fs.writeSync(2, `[inner] the reader of the sandboxes' Docker ${why} ${said}. It ends, and is started again\n`)
    process.kill(process.pid, 'SIGKILL')
  }, TICK_MS)
}

if (!isMainThread && workerData?.watchdog) watch(workerData.watchdog)
