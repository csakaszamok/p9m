import v8 from 'node:v8'
import vm from 'node:vm'

/**
 * Node lets what nobody holds any more lie until its heap is nearly full, and here that is near what the watchdog ends
 * the reader at (watchdog.mjs): then it would end for what is no longer needed. So it is cleared away before.
 */

const MIB = 1024 * 1024
/** Before a large answer is read, and at any time */
const HEAP = 128 * MIB, RESIDENT = 320 * MIB
/** A clearing takes a tenth of a second, in which nobody has a turn */
const EVERY_MS = 2_000

v8.setFlagsFromString('--expose-gc')
const clear = vm.runInNewContext('gc') as () => void
let last = -Infinity

/** Called within the turn of whoever's answer is read next: they pay for it */
export function makeRoom(): void {
  const { used_heap_size, external_memory } = v8.getHeapStatistics()
  if (used_heap_size + external_memory > HEAP) { clear(); last = performance.now() }
}
/** Called again and again */
export function tidy(): void {
  if (performance.now() - last < EVERY_MS || process.memoryUsage.rss() < RESIDENT) return
  clear()
  last = performance.now()
}
