import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-stack-'))
const d = vi.hoisted(() => ({ up: vi.fn(), state: vi.fn(), dirs: [] as Array<{ name: string; dir: string }> }))
vi.mock('../../../services/compose', () => ({ composeUpInner: d.up }))
vi.mock('../../../services/docker', () => ({ containerRunState: d.state, execRun: vi.fn() }))
vi.mock('../../../services/sandboxPaths', () => ({ listSandboxDirs: () => d.dirs, sandboxDir: (name: string) => path.join(root, name) }))
const { bringStackUp, goOnWithStack, goOnWithStacks, resetStacksForTests, stackToCome, stackUnderWay } = await import('../../../services/executor/starterStack')
const { newIncarnation } = await import('../../../services/executor/runs')

const NAME = 'p9m-shop', dir = path.join(root, NAME), file = path.join(dir, 'starter-stack.json')
const settled = () => vi.advanceTimersByTimeAsync(20_000)
/** A docker compose that ends when it is told to */
function held() {
  let done!: () => void, fail!: (e: Error) => void
  d.up.mockImplementationOnce(() => new Promise<number>((res, rej) => { done = () => res(1); fail = rej }))
  return { done: async () => { done(); await settled() }, fail: async (m: string) => { fail(new Error(m)); await settled() } }
}
let id: string
beforeEach(() => {
  vi.useFakeTimers()
  resetStacksForTests(); d.up.mockReset(); d.state.mockReset().mockResolvedValue({ running: true, startedAt: 'first' }); d.dirs = [{ name: NAME, dir }]
  fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir); id = newIncarnation(dir)
  for (const m of ['log', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {})
})
afterEach(() => { vi.useRealTimers() })
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

describe('a starter stack that the create does not wait for', () => {
  it('is on its way until its compose is through, and nothing of it is left then', async () => {
    const compose = held()
    bringStackUp(NAME, dir, 'inner', id); await vi.advanceTimersByTimeAsync(0)
    expect(stackToCome(NAME)).toEqual({ since: expect.any(Number) })
    expect([stackUnderWay(NAME), fs.existsSync(file)]).toEqual([true, true])
    await compose.done()
    expect([stackToCome(NAME), stackUnderWay(NAME), fs.existsSync(file)]).toEqual([undefined, false, false])
  })

  it('one that fails says why, and is tried again at the next start', async () => {
    const first = held()
    bringStackUp(NAME, dir, 'inner', id); await vi.advanceTimersByTimeAsync(0)
    await first.fail('no such image')
    expect(stackToCome(NAME)).toMatchObject({ error: 'no such image' })
    expect(stackUnderWay(NAME)).toBe(false)
    const second = held()
    goOnWithStack(NAME); await vi.advanceTimersByTimeAsync(0)
    expect(stackToCome(NAME)).toEqual({ since: expect.any(Number) })
    await second.done()
    expect([stackToCome(NAME), d.up.mock.calls.length]).toEqual([undefined, 2])
  })

  it('a sandbox that fell asleep in the middle: no failure, and it goes on at the next start', async () => {
    const first = held()
    bringStackUp(NAME, dir, 'inner', id); await vi.advanceTimersByTimeAsync(0)
    d.state.mockResolvedValue({ running: false })
    await first.fail('container is not running')
    expect(stackToCome(NAME)).toEqual({ since: expect.any(Number) })
    d.up.mockResolvedValueOnce(1)
    goOnWithStack(NAME); await settled()
    expect(stackToCome(NAME)).toBeUndefined()
  })

  it('a Docker that ends before its sandbox has: no failure is said', async () => {
    const first = held()
    bringStackUp(NAME, dir, 'inner', id); await vi.advanceTimersByTimeAsync(0)
    setTimeout(() => d.state.mockResolvedValue({ running: false, startedAt: 'first' }), 4000)
    await first.fail('unexpected EOF')
    expect([stackToCome(NAME), stackUnderWay(NAME)]).toEqual([{ since: expect.any(Number) }, false])
  })

  it('awake again before its compose was seen to fail: goes on by itself', async () => {
    const first = held()
    bringStackUp(NAME, dir, 'inner', id); await vi.advanceTimersByTimeAsync(0)
    d.state.mockResolvedValue({ running: true, startedAt: 'second' })
    goOnWithStack(NAME)
    d.up.mockResolvedValueOnce(1)
    await first.fail('unexpected EOF')
    expect([stackToCome(NAME), d.up.mock.calls.length]).toEqual([undefined, 2])
  })

  it('a second start meanwhile starts no second compose', async () => {
    const compose = held()
    bringStackUp(NAME, dir, 'inner', id); await vi.advanceTimersByTimeAsync(0)
    goOnWithStack(NAME); await vi.advanceTimersByTimeAsync(0)
    expect(d.up).toHaveBeenCalledTimes(1)
    await compose.done()
  })

  it('a new executor goes on with it: now in a running sandbox, at the next start in one asleep', async () => {
    held()
    bringStackUp(NAME, dir, 'inner', id); await vi.advanceTimersByTimeAsync(0)
    for (const running of [true, false]) {
      resetStacksForTests(); d.up.mockClear(); held()
      d.state.mockResolvedValue({ running, startedAt: 'first' })
      await goOnWithStacks(); await vi.advanceTimersByTimeAsync(0)
      expect([d.up.mock.calls.length, !!stackToCome(NAME)]).toEqual([running ? 1 : 0, true])
    }
  })

  it.each(['', 'null', '{"since":"x","project":"inner"}', '{"since":1,"project":"--file /etc"}'])('a file it did not write so (%j) is passed over', async text => {
    fs.writeFileSync(file, text)
    await goOnWithStacks()
    expect([stackToCome(NAME), d.up.mock.calls.length]).toEqual([undefined, 0])
  })

  it('is not said of a later sandbox of the same name, whose folder the end of the old one leaves alone', async () => {
    const compose = held()
    bringStackUp(NAME, dir, 'inner', id); await vi.advanceTimersByTimeAsync(0)
    newIncarnation(dir)
    fs.writeFileSync(file, 'the new one\'s')
    expect(stackToCome(NAME)).toBeUndefined()
    await compose.done()
    expect(fs.readFileSync(file, 'utf8')).toBe("the new one's")
  })
})
