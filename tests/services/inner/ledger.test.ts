import { afterEach, describe, expect, it, vi } from 'vitest'
import { ALL_MAX, BLAME_MIN, Held, largest, OWNER_MAX, watchMost } from '../../../services/inner/ledger'

const MIB = 1024 * 1024
const open: Held[] = []
/** What a sandbox of an owner holds; ended: how often it was told to end */
function held(name: string, owner: string, bytes: number, apart = false) {
  const end = vi.fn(), h = new Held({ name, owner }, end, apart)
  open.push(h)
  h.count(bytes)
  return { h, end }
}
const later = () => new Promise(r => setImmediate(r))
afterEach(() => { for (const h of open.splice(0)) h.close(); watchMost(() => {}); vi.restoreAllMocks() })

describe('what is held for each sandbox', () => {
  it('an owner past their share: the largest thing of theirs is ended, whichever sandbox has it; nobody else\'s', async () => {
    const big = held('p9m-a', 'ann', 40 * MIB), small = held('p9m-b', 'ann', 10 * MIB), bob = held('p9m-c', 'bob', 50 * MIB)
    const last = held('p9m-b', 'ann', 20 * MIB)
    expect(big.end).not.toHaveBeenCalled() // never in the middle of somebody's work
    await later()
    expect([big, small, last, bob].map(x => x.end.mock.calls.length)).toEqual([1, 0, 0, 0])
    expect(40 + 10 + 20).toBeGreaterThan(OWNER_MAX / MIB)
  })

  it('all together too much: everything of the one sandbox with the most, of the owner with the most', async () => {
    const said = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const each = 0.9 * OWNER_MAX, n = Math.floor(ALL_MAX / each)
    const others = Array.from({ length: n }, (_, i) => held(`p9m-o${i}`, `o${i}`, each - i))
    const [most, too] = [held('p9m-most', 'eve', each * 0.7), held('p9m-most', 'eve', each * 0.2)], less = held('p9m-less', 'eve', each * 0.105)
    await later()
    expect([most, too, less].map(x => x.end.mock.calls.length)).toEqual([1, 1, 0])
    expect(others.filter(x => x.end.mock.calls.length)).toEqual([])
    expect(said.mock.calls.flat().join()).toContain('p9m-most: all that is open for it is ended')
  })

  it('an unknown owner is each sandbox its own', async () => {
    const a = held('p9m-a', '', 40 * MIB), b = held('p9m-b', '', 40 * MIB)
    await later()
    expect([a.end, b.end].map(e => e.mock.calls.length)).toEqual([0, 0])
  })

  it('who has the most is told as it changes, and nobody is while nobody has much', () => {
    const told: Array<string | null> = []
    watchMost(n => told.push(n))
    const a = held('p9m-a', 'ann', BLAME_MIN - 1)
    expect([told, largest()]).toEqual([[null], null])
    a.h.count(2)
    held('p9m-b', 'bob', BLAME_MIN + 5)
    expect(told).toEqual([null, 'p9m-a', 'p9m-b'])
    open.at(-1)!.close()
    expect(largest()).toEqual({ name: 'p9m-a', size: BLAME_MIN + 1 })
  })

  it('a buffer handed out is counted as large as it is, and no more once it is empty', () => {
    const { h } = held('p9m-a', 'ann', BLAME_MIN)
    const f = h.flat(), size = () => largest()!.size - BLAME_MIN
    for (let i = 0; i < 1000; i++) f.add(Buffer.from([i & 255]))
    expect(f.length).toBe(1000)
    expect(size()).toBeGreaterThanOrEqual(1000)
    expect(size()).toBeLessThan(2500)
    expect(f.take(3)).toEqual(Buffer.from([0, 1, 2]))
    f.drop(996)
    expect(f.peek()).toEqual(Buffer.from([999 & 255]))
    f.drop()
    expect(size()).toBe(0)
  })
})

describe('room for long answers', () => {
  const ask = (h: Held) => { const go = vi.fn(), free = h.room(2 * MIB, go); return { go, free } }
  const has = (l: Array<ReturnType<typeof ask>>) => l.filter(a => a.go.mock.calls.length).length

  it('whole or not at all: an owner has four at once, whoever waits behind them has theirs; given back, the next one goes', () => {
    const eve = ['a', 'b', 'c'].map(n => held(`p9m-${n}`, 'eve', 0).h)
    const hers = Array.from({ length: 12 }, (_, i) => ask(eve[i % 3]))
    const bob = ask(held('p9m-q', 'bob', 0).h)
    expect([has(hers), has([bob])]).toEqual([4, 1])
    hers[5].free() // one that still waited
    hers[0].free(); hers[0].free()
    expect(has(hers)).toBe(5)
    expect(hers[4].go).toHaveBeenCalled()
    for (const a of [...hers, bob]) a.free()
    expect(largest()).toBeNull()
  })

  it('when others have it all, the rounds over the apps have room of their own', () => {
    const lists = Array.from({ length: 40 }, (_, i) => ask(held(`p9m-l${i}`, `o${i}`, 0).h))
    expect(has(lists)).toBe(24)
    const round = ask(held('p9m-q', 'ann', 0, true).h)
    expect(has([round])).toBe(1)
    for (const a of [...lists, round]) a.free()
  })
})
