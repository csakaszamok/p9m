import { isDeepSleepDue } from './deepSleepDue'
import { parseDuration } from './duration'
import { executor, systemCaller } from './executor'

const DEFAULT_INTERVAL_MS = 60_000
const CALLER = systemCaller('deep-sleep')

const errMsg = (err: unknown): string => err instanceof Error ? err.message : String(err)

export async function runDeepSleepOnce(now = new Date()): Promise<void> {
  let due: string[] = []
  try {
    for (const { name, status } of await executor().call(CALLER, 'sandboxes.list', {})) {
      if (status !== 'exited' && status !== 'created') continue
      const state = await executor().call(CALLER, 'sandbox.state', { name })
      if (state && isDeepSleepDue(state, now)) due.push(name)
    }
  } catch (err) {
    console.error('[deep-sleep] scan failed:', errMsg(err))
    due = []
  }
  for (const name of due) {
    try {
      await executor().call(CALLER, 'sandbox.deepSleep', { name, ifDue: true })
    } catch (err) {
      console.error(`[deep-sleep] ${name} failed:`, errMsg(err))
    }
  }
}

export function deepSleepIntervalMs(value = process.env.DEEP_SLEEP_CHECK_INTERVAL): number {
  if (value === undefined) return DEFAULT_INTERVAL_MS
  const ms = parseDuration(value, 'smh')
  if (ms === null) {
    console.warn(`[deep-sleep] invalid DEEP_SLEEP_CHECK_INTERVAL "${value}", using 1m`)
    return DEFAULT_INTERVAL_MS
  }
  return ms
}

export function startDeepSleepScheduler(): void {
  const ms = deepSleepIntervalMs()
  console.log(`[deep-sleep] checking every ${ms / 1000}s`)
  setInterval(() => { void runDeepSleepOnce() }, ms)
}
