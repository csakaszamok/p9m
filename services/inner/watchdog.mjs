// The reader's watchdog: a thread beside the one that reads what the sandboxes' Docker says. That one tells each 250 ms
// that it goes on, whose turn it is, and who holds the most memory (ledger.ts). When it stands still for 5 s this writes
// down whose turn it was; when the process takes too much memory, who held the most of it, whoever's turn it was, and only
// if that explains it: memory grows over many turns, and not all of it is in the book. Then it ends the process; Docker
// starts it again, and that sandbox is not asked for a while. Who sent most in the last seconds is said as a hint.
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

const write = (file, all) => {
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(all), { mode: 0o600 })
  fs.renameSync(`${file}.tmp`, file)
}

/** It is gone: the next one of its name has done nothing */
export function forgive(file, name) {
  const all = readBlamed(file)
  if (!Object.hasOwn(all, name)) return
  delete all[name]
  write(file, all)
}

/** Writes down that the reader had to end because of it. A quiet day, and it begins anew */
export function blame(file, name, now = Date.now()) {
  const all = Object.fromEntries(Object.entries(readBlamed(file)).filter(([, b]) => now - blamedUntil(b) < DAY_MS))
  all[name] = { count: Math.min(100, (all[name]?.count ?? 0) + 1), at: now }
  write(file, all)
}

/** What the two threads share: the beat, the lengths of three texts (whose turn it is, who holds the most, who sent most), how many KiB the second one holds, and the texts */
const TEXTS = [NAME_MAX, NAME_MAX, 400], NUMBERS = 5, HOLDS = 4
const partsOf = shared => ({ numbers: new Int32Array(shared, 0, NUMBERS), texts: TEXTS.map((size, i) => new Uint8Array(shared, NUMBERS * 4 + TEXTS.slice(0, i).reduce((a, b) => a + b, 0), size)) })

/** Starts it. turn(name) before a sandbox's turn, turn(null) after it; most(name, bytes): who holds the most memory, null: nobody much. sent(text): who sent most. tick: called with each beat */
export function startWatchdog({ file, stillMs = STILL_MS, memoryMax = MEMORY_MAX, tick = () => {} }) {
  const shared = new SharedArrayBuffer(NUMBERS * 4 + TEXTS.reduce((a, b) => a + b, 0)), { numbers, texts } = partsOf(shared)
  const put = i => text => { Atomics.store(numbers, 1 + i, text === null ? 0 : new TextEncoder().encodeInto(text, texts[i]).written) }
  const most = put(1)
  const beat = setInterval(() => { Atomics.add(numbers, 0, 1); tick() }, TICK_MS)
  const worker = new Worker(new URL(import.meta.url), { workerData: { watchdog: { shared, file, stillMs, memoryMax } }, execArgv: [], env: {} })
  worker.unref()
  worker.on('error', err => { throw err })
  return {
    turn: put(0),
    most(name, bytes = 0) { Atomics.store(numbers, HOLDS, bytes / 1024); most(name) },
    sent: put(2),
    async stop() { clearInterval(beat); await worker.terminate() },
  }
}

function watch({ shared, file, stillMs, memoryMax }) {
  const { numbers, texts } = partsOf(shared)
  const textAt = i => { const length = Atomics.load(numbers, 1 + i); return length ? Buffer.from(texts[i].slice(0, length)).toString() : null }
  // Before anybody was asked anything: what is above it came with the answers
  const resting = process.memoryUsage.rss()
  let last = Atomics.load(numbers, 0), still = 0, at = performance.now()
  setInterval(() => {
    const now = performance.now(), beat = Atomics.load(numbers, 0), gap = now - at > GAP_MS
    at = now
    still = beat !== last || gap ? 0 : still + 1
    last = beat
    const memory = process.memoryUsage.rss(), stands = still * TICK_MS >= stillMs
    if (!stands && memory <= memoryMax) return
    const explained = Atomics.load(numbers, HOLDS) * 1024 * 2 > memory - resting
    const name = stands || explained ? textAt(stands ? 0 : 1) : null
    const why = stands ? `stood still for ${stillMs / 1000} s ${name ? `in the turn of ${name}` : "in no sandbox's turn"}`
      : `took ${Math.round(memory / 1024 / 1024)} MiB of memory, ${name ? `the most of it for ${name}` : `and what it holds for any one sandbox does not explain that (most sent in the last 10 s, a hint and no verdict: ${textAt(2) ?? 'nobody much'})`}`
    let said = name ? ', which is not asked for a while' : ''
    try { if (name) blame(file, name) } catch (err) { said += ` (that could not be written down: ${err.message})` }
    // Not the console: its lines go by the thread that stands still
    fs.writeSync(2, `[inner] the reader of the sandboxes' Docker ${why}${said}. It ends, and is started again\n`)
    process.kill(process.pid, 'SIGKILL')
  }, TICK_MS)
}

if (!isMainThread && workerData?.watchdog) watch(workerData.watchdog)
