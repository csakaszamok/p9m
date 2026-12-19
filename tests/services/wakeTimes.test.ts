import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-wake-times-'))
const file = path.join(dir, 'wake-times.json')
vi.stubEnv('WAKE_TIMES_FILE', file)
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))

const { recordWake, wakeTimesOf, timedWake, forgetWakeTimes, reloadWakeTimes } = await import('../../services/wakeTimes')

beforeEach(() => { fs.rmSync(file, { force: true }); reloadWakeTimes() })

describe('wake times', () => {
  it('none measured: nothing', () => {
    expect(wakeTimesOf('p9m-a')).toBeNull()
  })
  it('the mean of the last 5, in whole seconds, apart for sleep and deep sleep', () => {
    recordWake('p9m-a', 'sleep', 4000)
    expect(wakeTimesOf('p9m-a')).toEqual({ sleep: 4 })
    recordWake('p9m-a', 'sleep', 5000)
    expect(wakeTimesOf('p9m-a')).toEqual({ sleep: 5 }) // 4.5, rounded
    for (const ms of [10000, 10000, 10000, 10000, 10000]) recordWake('p9m-a', 'sleep', ms)
    // The first two rolled out
    expect(wakeTimesOf('p9m-a')).toEqual({ sleep: 10 })
    recordWake('p9m-a', 'deep_sleep', 41000)
    recordWake('p9m-a', 'deep_sleep', 50000)
    expect(wakeTimesOf('p9m-a')).toEqual({ sleep: 10, deep_sleep: 46 })
    expect(wakeTimesOf('p9m-b')).toBeNull()
  })
  it('a wake under half a second still reads as 1 s', () => {
    recordWake('p9m-a', 'sleep', 300)
    expect(wakeTimesOf('p9m-a')).toEqual({ sleep: 1 })
  })
  it('kept in a file: still there after a restart of Purgatorium', () => {
    recordWake('p9m-a', 'deep_sleep', 30000)
    reloadWakeTimes()
    expect(wakeTimesOf('p9m-a')).toEqual({ deep_sleep: 30 })
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ 'p9m-a': { deep_sleep: [30000] } })
  })
  it('a damaged or odd file: what is valid of it, and nothing breaks', () => {
    fs.writeFileSync(file, '{not json')
    reloadWakeTimes()
    expect(wakeTimesOf('p9m-a')).toBeNull()
    recordWake('p9m-a', 'sleep', 2000)
    expect(wakeTimesOf('p9m-a')).toEqual({ sleep: 2 })
    fs.writeFileSync(file, JSON.stringify({ 'p9m-a': { sleep: [1000, 'x', -5, 3000, 1, 2, 3, 4, 5, 6], deep_sleep: 'x' }, 'p9m-b': 7 }))
    reloadWakeTimes()
    // Only numbers that can be a duration, the last 5 of them
    expect(wakeTimesOf('p9m-a')).toEqual({ sleep: 1 })
    expect(wakeTimesOf('p9m-b')).toBeNull()
  })
  it('a deleted sandbox is forgotten: a new one of the same name starts with none', () => {
    recordWake('p9m-a', 'sleep', 2000)
    recordWake('p9m-b', 'sleep', 2000)
    forgetWakeTimes('p9m-a')
    reloadWakeTimes()
    expect(wakeTimesOf('p9m-a')).toBeNull()
    expect(wakeTimesOf('p9m-b')).toEqual({ sleep: 2 })
  })
  it('timedWake: measures what it runs, only when that succeeds', async () => {
    let now = 1000
    const clock = () => now
    await expect(timedWake('p9m-a', 'sleep', async () => { now += 7000; return 'ok' }, clock)).resolves.toBe('ok')
    expect(wakeTimesOf('p9m-a')).toEqual({ sleep: 7 })
    await expect(timedWake('p9m-a', 'sleep', async () => { now += 60000; throw new Error('compose failed') }, clock)).rejects.toThrow('compose failed')
    expect(wakeTimesOf('p9m-a')).toEqual({ sleep: 7 })
  })
  it('a file that cannot be written does not fail the wake', async () => {
    vi.stubEnv('WAKE_TIMES_FILE', path.join(file, 'not-a-dir', 'x.json'))
    fs.writeFileSync(file, '{}')
    reloadWakeTimes()
    await expect(timedWake('p9m-a', 'sleep', async () => 'ok')).resolves.toBe('ok')
    vi.stubEnv('WAKE_TIMES_FILE', file)
  })
})
