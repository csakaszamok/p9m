import { describe, it, expect, vi } from 'vitest'

vi.mock('../../services/sleepSession', () => ({ primeSablierSession: vi.fn(async () => true), openSleepSession: vi.fn() }))
// First renewal still went through Traefik's old (30m) middleware; the second through the new one (40m)
vi.mock('../../services/sleepTimes', () => ({ sleepTimes: vi.fn().mockResolvedValueOnce({ stops_in: 1775 }).mockResolvedValue({ stops_in: 2399 }) }))
const { renewSession } = await import('../../services/sandboxSettings')
const { primeSablierSession } = await import('../../services/sleepSession')

const NAME = 'p9m-a1'

describe('renewing the sleep session after a change', () => {
  // 30m → 40m: a session still at ~30 minutes is the old one, not "short enough"
  it('renews until the countdown is close to the new time, also when the new time is longer', async () => {
    await renewSession(NAME, '40m')
    expect(primeSablierSession).toHaveBeenCalledTimes(2)
  }, 10_000)
})
