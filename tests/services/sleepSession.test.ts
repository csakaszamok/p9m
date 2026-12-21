import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../services/wake', () => ({ primeSablierSession: vi.fn(async () => true), cancelSablierPrime: vi.fn(), sablierStopDone: vi.fn() }))

const { primeSablierSession } = await import('../../services/wake')
const { forgetRunPrime, primeRun } = await import('../../services/sleepSession')

beforeEach(() => vi.mocked(primeSablierSession).mockReset().mockResolvedValue(true))

describe('one prime per run', () => {
  it('the worker and the create of one run share one prime', async () => {
    const run = { incarnation: 'i', revision: 'r1' }
    const [a, b] = await Promise.all([primeRun('p9m-p1', run), primeRun('p9m-p1', { ...run })])
    expect(a).toBe(true); expect(b).toBe(true)
    expect(primeSablierSession).toHaveBeenCalledTimes(1)
    expect(primeSablierSession).toHaveBeenCalledWith('p9m-p1', 40, 250)
  })
  it('a new run primes anew; quick tries first, slower ones after them', async () => {
    vi.mocked(primeSablierSession).mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    expect(await primeRun('p9m-p2', { incarnation: 'i', revision: 'r1' })).toBe(true)
    expect(vi.mocked(primeSablierSession).mock.calls).toEqual([['p9m-p2', 40, 250], ['p9m-p2', 140, 1000]])
    await primeRun('p9m-p2', { incarnation: 'i', revision: 'r2' })
    expect(primeSablierSession).toHaveBeenCalledTimes(3)
  })
  it('after the sandbox is forgotten, the same run primes again', async () => {
    const run = { incarnation: 'i', revision: 'r' }
    await primeRun('p9m-p3', run)
    forgetRunPrime('p9m-p3')
    await primeRun('p9m-p3', run)
    expect(primeSablierSession).toHaveBeenCalledTimes(2)
  })
})
