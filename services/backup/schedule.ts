import { Cron } from 'croner'

export interface Schedule { cron: string; timeZone: string }

const HOUR = 3_600_000
const SLOTS_CHECKED = 30
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

function parse(s: Schedule): Cron {
  return new Cron(s.cron, { timezone: s.timeZone, mode: '5-part' })
}

function validZone(timeZone: string): boolean {
  try { new Intl.DateTimeFormat('en', { timeZone }); return true } catch { return false }
}

function formatInterval(ms: number): string {
  return ms % HOUR === 0 ? `${ms / HOUR}h` : `${Math.round(ms / 60_000)}m`
}

/**
 * Why a schedule cannot be used, or null. minIntervalMs: the least time between two slots (the next 30 are
 * compared, each with an hour of tolerance for clock changes); null: no minimum (the admin's own).
 */
export function scheduleError(s: Schedule, minIntervalMs: number | null): string | null {
  if (!validZone(s.timeZone)) return `Unknown time zone: ${s.timeZone}`
  if (s.cron.trim().split(/\s+/).length !== 5) return 'A schedule is five fields: minute hour day month weekday'
  let slots: Date[]
  try { slots = parse(s).nextRuns(SLOTS_CHECKED, new Date()) } catch { return 'Not a valid schedule (five fields: minute hour day month weekday)' }
  if (minIntervalMs !== null) {
    for (let i = 1; i < slots.length; i++) {
      if (slots[i].getTime() - slots[i - 1].getTime() < minIntervalMs - HOUR) return `Backups may be at least ${formatInterval(minIntervalMs)} apart`
    }
  }
  return null
}

/** The newest slot at or before now. */
export function lastSlot(s: Schedule, now: Date): Date | null {
  // previousRuns excludes its reference; a millisecond on makes a slot at exactly now count
  return parse(s).previousRuns(1, new Date(now.getTime() + 1))[0] ?? null
}

/** The first slot after now. */
export function nextSlot(s: Schedule, now: Date): Date | null {
  return parse(s).nextRun(now)
}

/** "Every day at 03:00", "Every Monday at 03:00", else the cron itself. */
export function describe(s: Schedule): string {
  const m = /^(\d{1,2}) (\d{1,2}) \* \* (\*|[0-7])$/.exec(s.cron.trim())
  if (!m || Number(m[1]) > 59 || Number(m[2]) > 23) return s.cron
  const time = `${m[2].padStart(2, '0')}:${m[1].padStart(2, '0')}`
  return m[3] === '*' ? `Every day at ${time}` : `Every ${DAYS[Number(m[3]) % 7]} at ${time}`
}
