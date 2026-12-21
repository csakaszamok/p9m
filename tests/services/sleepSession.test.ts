import fs from 'fs'
import os from 'os'
import path from 'path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../services/wake', () => ({ primeSablierSession: vi.fn(async () => true), cancelSablierPrime: vi.fn(), sablierStopDone: vi.fn() }))

const { primeSablierSession } = await import('../../services/wake')
const { forgetRunPrime, primeRun, removeDynamicConfig } = await import('../../services/sleepSession')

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
  it('one waiting for a place whose run ended meanwhile (a stop) gives up, and its place goes on', async () => {
    let free!: () => void
    vi.mocked(primeSablierSession).mockImplementation(() => new Promise(r => { free = () => r(true) }))
    const busy = Array.from({ length: 32 }, (_, i) => primeRun(`p9m-b${i}`, { incarnation: 'i', revision: 'r' }))
    const waiting = primeRun('p9m-late', { incarnation: 'i', revision: 'r' })
    const next = primeRun('p9m-next', { incarnation: 'i', revision: 'r' })
    forgetRunPrime('p9m-late')
    vi.mocked(primeSablierSession).mockResolvedValue(true)
    free()
    expect(await waiting).toBe(false)
    expect(await next).toBe(true)
    expect(vi.mocked(primeSablierSession).mock.calls.some(c => c[0] === 'p9m-late')).toBe(false)
    for (let i = 0; i < 32; i++) forgetRunPrime(`p9m-b${i}`)
    void busy
  })
})

describe('the route of a stopped sandbox', () => {
  it('one already gone is fine; another error is thrown, to be tried again', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'route-'))
    vi.stubEnv('TRAEFIK_DYNAMIC_DIR', dir)
    expect(() => removeDynamicConfig('p9m-none')).not.toThrow()
    fs.mkdirSync(path.join(dir, 'sandbox-p9m-dir.yml')) // unlink of a folder fails (EISDIR / EPERM)
    expect(() => removeDynamicConfig('p9m-dir')).toThrow()
    vi.unstubAllEnvs()
  })
})
