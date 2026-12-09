import { describe, it, expect } from 'vitest'
import { scheduleError, lastSlot, nextSlot, simple, describe as describeSchedule } from '../../../services/backup/schedule'

const at = (cron: string, timeZone = 'Europe/Budapest') => ({ cron, timeZone })
const DAY = 86_400_000

// The slots whose local date (in the schedule's zone) is the given day
function slotsOnLocalDay(s: { cron: string; timeZone: string }, day: string): Date[] {
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: s.timeZone })
  const out: Date[] = []
  let t = new Date(Date.parse(day + 'T00:00:00Z') - 2 * DAY)
  for (let i = 0; i < 10; i++) {
    const n = nextSlot(s, t)
    if (!n) break
    if (fmt.format(n) === day) out.push(n)
    t = n
  }
  return out
}

describe('scheduleError', () => {
  it('accepts a daily schedule against a 24h minimum, also across a 23-hour day', () => {
    expect(scheduleError(at('0 3 * * *'), DAY)).toBeNull()
    // The clocks go forward on 28 March, between two of its times
    const before = new Date('2027-03-26T12:00:00Z')
    expect(scheduleError(at('0 3 * * *'), DAY, before)).toBeNull()
    expect(scheduleError(at('0 3 * * *'), DAY + 1, before)).toContain('apart')
    expect(scheduleError(at('0 3 * * *', 'UTC'), DAY + 3_600_000, before)).toBeNull()
  })

  it('rejects one that never comes', () => {
    for (const never of ['0 0 31 2 *', '0 0 31 4,6 *']) expect(scheduleError(at(never), null)).toBe('This schedule never comes: there is no such day')
    expect(scheduleError(at('0 0 29 2 *'), DAY)).toBeNull()
  })

  it('rejects slots closer than the minimum, unless there is none', () => {
    expect(scheduleError(at('0 */6 * * *'), DAY)).toContain('24h')
    expect(scheduleError(at('0 */6 * * *'), null)).toBeNull()
  })

  it('rejects anything but five fields', () => {
    for (const bad of ['', '* * *', '0 0 3 * * *', '@daily', 'x']) expect(scheduleError(at(bad), null)).toBeTruthy()
  })

  it('rejects an unknown time zone', () => {
    expect(scheduleError(at('0 3 * * *', 'Mars/Base'), null)).toContain('time zone')
  })
})

describe('slots', () => {
  it('lastSlot is the newest time up to now, now included', () => {
    expect(lastSlot(at('0 3 * * *'), new Date('2026-12-08T02:00:00Z'))?.toISOString()).toBe('2026-12-08T02:00:00.000Z')
    expect(lastSlot(at('0 3 * * *'), new Date('2026-12-08T02:00:01Z'))?.toISOString()).toBe('2026-12-08T02:00:00.000Z')
    expect(lastSlot(at('0 3 * * *'), new Date('2026-12-08T01:59:59Z'))?.toISOString()).toBe('2026-12-07T02:00:00.000Z')
  })

  it('nextSlot is after now', () => {
    expect(nextSlot(at('0 3 * * *'), new Date('2026-12-08T02:00:00Z'))?.toISOString()).toBe('2026-12-09T02:00:00.000Z')
  })

  it('has one slot on each local day around clock changes', () => {
    for (const day of ['2027-03-28', '2027-10-31']) expect(slotsOnLocalDay(at('30 2 * * *'), day)).toHaveLength(1)
  })
})

describe('describe', () => {
  it('words the common schedules, else shows the cron', () => {
    expect(describeSchedule(at('0 3 * * *'))).toBe('Every day at 03:00')
    expect(describeSchedule(at('30 14 * * 1'))).toBe('Every Monday at 14:30')
    expect(describeSchedule(at('0 */6 * * *'))).toBe('0 */6 * * *')
  })
  it('tells the time and the day of the common ones', () => {
    expect(simple(at('5 3 * * *'))).toEqual({ time: '03:05', day: null })
    expect(simple(at('30 14 * * 7'))).toEqual({ time: '14:30', day: 0 })
    for (const other of ['0 */6 * * *', '60 3 * * *', '0 24 * * *']) expect(simple(at(other))).toBeNull()
  })
})
