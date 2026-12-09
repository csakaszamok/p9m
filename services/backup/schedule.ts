import { Cron } from 'croner'
import { formatDuration } from '../duration'

export interface Schedule { cron: string; timeZone: string }

const HOUR = 3_600_000
const SLOTS_CHECKED = 30
export const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

function parse(s: Schedule): Cron {
  return new Cron(s.cron, { timezone: s.timeZone, mode: '5-part' })
}

function validZone(timeZone: string): boolean {
  try { new Intl.DateTimeFormat('en', { timeZone }); return true } catch { return false }
}

/**
 * Why a schedule cannot be used, or null. minIntervalMs: the least time between two slots (the next 30 are
 * compared, each with an hour of tolerance for clock changes); null: no minimum (the admin's own).
 */
export function scheduleError(s: Schedule, minIntervalMs: number | null, now = new Date()): string | null {
  if (!validZone(s.timeZone)) return `Unknown time zone: ${s.timeZone}`
  if (s.cron.trim().split(/\s+/).length !== 5) return 'A schedule is five fields: minute hour day month weekday'
  let slots: Date[]
  try { slots = parse(s).nextRuns(SLOTS_CHECKED, now) } catch { return 'Not a valid schedule (five fields: minute hour day month weekday)' }
  if (!slots.length) return 'This schedule never comes: there is no such day'
  if (minIntervalMs !== null) {
    for (let i = 1; i < slots.length; i++) {
      if (slots[i].getTime() - slots[i - 1].getTime() < minIntervalMs - HOUR) return `Backups may be at least ${formatDuration(minIntervalMs)} apart`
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

/** The time of one that comes every day, or every week on `day` (0: Sunday); null for any other. */
export function simple(s: Schedule): { time: string; day: number | null } | null {
  const m = /^(\d{1,2}) (\d{1,2}) \* \* (\*|[0-7])$/.exec(s.cron.trim())
  if (!m || Number(m[1]) > 59 || Number(m[2]) > 23) return null
  return { time: `${m[2].padStart(2, '0')}:${m[1].padStart(2, '0')}`, day: m[3] === '*' ? null : Number(m[3]) % 7 }
}

/** "Every day at 03:00", "Every Monday at 03:00", else the cron itself. */
export function describe(s: Schedule): string {
  const at = simple(s)
  return at ? `Every ${at.day === null ? 'day' : DAYS[at.day]} at ${at.time}` : s.cron
}
