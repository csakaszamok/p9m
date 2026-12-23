import { afterEach, describe, expect, it, vi } from 'vitest'
import { ALL_END, ALL_MAX, BLAME_MIN, cameFrom, Held, hint, largest, OWNER_END, OWNER_MAX, watchMost, type Kind } from '../../../services/inner/ledger'

const MIB = 1024 * 1024
const open: Held[] = []
/** What a sandbox of an owner holds; ended: how often it was told to end; held: whether it is to wait */
function held(name: string, owner: string, bytes: number, kind: Kind = 'flows') {
  const end = vi.fn(), h = new Held({ name, owner }, end, kind), of = { h, end, held: false }
  open.push(h)
  h.count(bytes)
  h.paced(on => { of.held = on })
  return of
}
const later = () => new Promise(r => setImmediate(r))
const ends = (l: Array<ReturnType<typeof held>>) => l.map(x => x.end.mock.calls.length)
afterEach(async () => { vi.useRealTimers(); for (const h of open.splice(0)) h.close(); await later(); watchMost(() => {}); vi.restoreAllMocks() })

describe('what is held for each sandbox', () => {
  it('an owner past their share: all of theirs waits, nobody else\'s, and nothing is ended; with less there it goes on', async () => {
    const big = held('p9m-a', 'ann', 40 * MIB), bob = held('p9m-c', 'bob', 50 * MIB)
    const last = held('p9m-b', 'ann', 30 * MIB)
    expect(big.held).toBe(false) // never in the middle of somebody's work
    await later()
    expect([big, last, bob].map(x => x.held)).toEqual([true, true, false])
    expect(held('p9m-d', 'ann', 1).held).toBe(true) // one that comes meanwhile
    big.h.count(-10 * MIB)
    await later()
    expect(big.held).toBe(true) // not at once again, or it would go on and off with each piece
    big.h.count(-10 * MIB)
    await later()
    expect([big, last].map(x => x.held)).toEqual([false, false])
    expect(ends([big, last, bob])).toEqual([0, 0, 0])
  })

  it('what still grows while it is held is ended, not what was the largest before', async () => {
    const big = held('p9m-a', 'ann', 50 * MIB), small = held('p9m-b', 'ann', 15 * MIB)
    await later()
    // What a connection may still read is known, and no growth
    big.h.count(10 * MIB, true)
    small.h.count(OWNER_END - 74 * MIB)
    await later()
    expect(ends([big, small])).toEqual([0, 1])
  })

  it('held for ten seconds and no less: the largest goes; many small ones go on instead', async () => {
    vi.useFakeTimers()
    const stuck = held('p9m-a', 'ann', 40 * MIB), other = held('p9m-b', 'ann', 30 * MIB)
    await vi.advanceTimersByTimeAsync(9_500)
    expect(ends([stuck, other])).toEqual([0, 0])
    await vi.advanceTimersByTimeAsync(1_000)
    expect(ends([stuck, other])).toEqual([1, 0])
    other.h.close()
    const many = Array.from({ length: 300 }, (_, i) => held(`p9m-m${i % 10}`, 'bob', OWNER_MAX / 300 + 1))
    await vi.advanceTimersByTimeAsync(0)
    expect(many[0].held).toBe(true)
    await vi.advanceTimersByTimeAsync(1_100)
    expect(many.filter(x => x.held || x.end.mock.calls.length)).toEqual([])
  })

  it('all together too much: whoever has more than an equal part waits, the others do not', async () => {
    const two = ['eve', 'mal'].map(o => held(`p9m-${o}`, o, ALL_MAX / 2 - MIB)), ann = held('p9m-ann', 'ann', 3 * MIB)
    await later()
    expect([...two, ann].map(x => x.held)).toEqual([true, true, false])
    // Nor for a further log
    await ann.h.toOpen(new AbortController().signal)
    expect(ends([...two, ann])).toEqual([0, 0, 0])
  })

  it('and that still grows: everything of the one sandbox that holds most beside its connections', async () => {
    const said = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const honest = held('p9m-ann', 'ann', 5 * MIB), eve = [held('p9m-most', 'eve', 30 * MIB), held('p9m-most', 'eve', 20 * MIB)], less = held('p9m-less', 'eve', 5 * MIB), mal = held('p9m-mal', 'mal', 40 * MIB), zoe = held('p9m-zoe', 'zoe', 40 * MIB)
    honest.h.count(55 * MIB, true)
    await later()
    eve[0].h.count(ALL_END - 130 * MIB)
    await later()
    expect(ends([honest, ...eve, less, mal, zoe])).toEqual([0, 1, 1, 0, 0, 0])
    expect(said.mock.calls.flat().join()).toContain('p9m-most: its logs and terminals are ended')
  })

  it('connections alone, however many, are no reason to end anything, nor is that they are held', async () => {
    const said = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const all = Array.from({ length: 10 }, (_, i) => held(`p9m-${i}`, `o${i}`, MIB))
    for (const x of all) x.h.count(ALL_END / 10, true)
    await later()
    for (const x of all) x.h.count(MIB, true)
    await later()
    expect([ends(all), said.mock.calls]).toEqual([Array(10).fill(0), []])
    // What is closed takes its connection's part along, or the others would have room for ever
    for (const x of all.splice(0, 5)) x.h.close()
    for (const x of all.slice(0, 3)) x.h.count(45 * MIB)
    await later()
    expect(ends(all)).toEqual([1, 0, 0, 0, 0])
  })

  it('lists have a place of their own: they wait for no log, and no log for them', async () => {
    const log = held('p9m-a', 'ann', OWNER_MAX - MIB), list = held('p9m-a', 'ann', 30 * MIB, 'lists')
    await later()
    expect([log.held, list.held]).toEqual([false, false])
    const more = held('p9m-b', 'ann', 5 * MIB, 'lists')
    await later()
    expect(ends([log, list, more])).toEqual([0, 1, 0])
  })

  it('a further log is opened when there is room for what it brings', async () => {
    vi.useFakeTimers()
    const a = held('p9m-a', 'ann', OWNER_MAX - MIB), gone = new AbortController(), opened: number[] = []
    for (let i = 0; i < 10; i++) void a.h.toOpen(gone.signal).then(() => opened.push(i))
    await vi.advanceTimersByTimeAsync(0)
    expect(opened).toEqual([0, 1, 2, 3])
    await vi.advanceTimersByTimeAsync(1_010)
    expect(opened).toHaveLength(8)
    a.h.count(-10 * MIB)
    await vi.advanceTimersByTimeAsync(0)
    expect(opened).toHaveLength(10)
    a.h.count(10 * MIB)
    void a.h.toOpen(gone.signal).then(() => opened.push(10)); for (let i = 0; i < 4; i++) void a.h.toOpen(gone.signal).then(() => opened.push(11))
    gone.abort() // whoever waits is let go
    await vi.advanceTimersByTimeAsync(0)
    expect(opened).toHaveLength(15)
  })

  it('who sent most of late: a hint', () => {
    hint(1e7)
    cameFrom('p9m-a', 3 * MIB); cameFrom('p9m-b', 9 * MIB); cameFrom('p9m-c', 1000)
    expect(hint(1e7 + 1000)).toBe('p9m-b 9 MiB, p9m-a 3 MiB')
    expect(hint(1e7 + 6000)).toBe('p9m-b 9 MiB, p9m-a 3 MiB')
    expect(hint(1e7 + 30_000)).toBe('')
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
    const round = ask(held('p9m-q', 'ann', 0, 'apps').h)
    expect(has([round])).toBe(1)
    for (const a of [...lists, round]) a.free()
  })
})
