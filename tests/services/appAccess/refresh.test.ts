import { describe, it, expect, vi } from 'vitest'

const calls: string[] = []
vi.mock('../../../services/appLinks', () => ({
  rememberedAllow: vi.fn(() => null),
  appLinks: vi.fn(async (n: string) => { calls.push(`read ${n}`); return [] }),
  forgetAppLinks: vi.fn((n: string) => { calls.push(`forget ${n}`) }),
  carrierAway: () => false,
  linksUnread: () => false,
  rememberedApps: vi.fn(() => null),
  rememberedAccess: vi.fn(() => null),
  freshAccess: vi.fn(async () => null),
}))
vi.mock('../../../services/docker', () => ({ listManagedContainers: vi.fn(async () => [{ name: 'p9m-a', status: 'running' }, { name: 'p9m-b', status: 'exited' }]) }))

describe('refreshRunningLinks', () => {
  // Review Focus 1: not the 10 s cached answer, or a new label could wait ~20 s instead of ~10
  it('reads every running sandbox afresh, past the 10 s cache of the app links', async () => {
    const { refreshRunningLinks } = await import('../../../services/appAccess/traefik')
    await refreshRunningLinks()
    expect(calls).toEqual(['forget p9m-a', 'read p9m-a'])
  })
})
