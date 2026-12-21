import { describe, it, expect } from 'vitest'
import { memoize } from '../../services/memoize'

function slow() {
  let t = 0
  const asked: unknown[][] = []
  const pending: Array<{ resolve: (v: string) => void; reject: (e: Error) => void }> = []
  const fn = (...args: unknown[]) => { asked.push(args); return new Promise<string>((resolve, reject) => pending.push({ resolve, reject })) }
  return { asked, pending, fn, now: () => t, tick: (ms: number) => { t += ms } }
}

describe('memoize', () => {
  it('the calls made while it is being asked share that one asking', async () => {
    const s = slow()
    const m = memoize(s.fn, { keepMs: 2000, now: s.now })
    const a = m(), b = m()
    expect(s.asked).toHaveLength(1)
    s.pending[0].resolve('one')
    expect([await a, await b]).toEqual(['one', 'one'])
  })

  it('kept for keepMs from when the answer came, however long it took; asked again after', async () => {
    const s = slow()
    const m = memoize(s.fn, { keepMs: 2000, now: s.now })
    const a = m()
    s.tick(3000)
    s.pending[0].resolve('one'); await a
    s.tick(1999)
    expect(await m()).toBe('one')
    expect(s.asked).toHaveLength(1)
    s.tick(1)
    const b = m()
    expect(s.asked).toHaveLength(2)
    s.pending[1].resolve('two')
    expect(await b).toBe('two')
  })

  it('an asking that never ends is not waited for by everyone for ever: asked again after waitMs', () => {
    const s = slow()
    const m = memoize(s.fn, { keepMs: 2000, waitMs: 30_000, now: s.now })
    void m()
    s.tick(29_999); void m()
    expect(s.asked).toHaveLength(1)
    s.tick(1); void m()
    expect(s.asked).toHaveLength(2)
  })

  it('told apart by its arguments (their JSON by default, or by key)', async () => {
    const s = slow()
    const m = memoize((name: string, opts: { all: boolean }) => s.fn(name, opts), { keepMs: 2000, now: s.now })
    void m('a', { all: true }); void m('a', { all: true }); void m('a', { all: false }); void m('b', { all: true })
    expect(s.asked).toEqual([['a', { all: true }], ['a', { all: false }], ['b', { all: true }]])
    const byName = memoize((name: string, _opts: { all: boolean }) => s.fn(name), { keepMs: 2000, key: name => name, now: s.now })
    void byName('c', { all: true }); void byName('c', { all: false })
    expect(s.asked).toHaveLength(4)
  })

  it('forget: everything, or the answer for some arguments; the next call asks afresh, also while one is under way', async () => {
    const s = slow()
    const m = memoize((name: string) => s.fn(name), { keepMs: 2000, now: s.now })
    void m('a'); void m('b')
    m.forget('a')
    void m('a'); void m('b')
    expect(s.asked).toEqual([['a'], ['b'], ['a']])
    m.forget()
    void m('b')
    expect(s.asked).toHaveLength(4)
  })

  it('a failed asking is not kept', async () => {
    const s = slow()
    const m = memoize(s.fn, { keepMs: 2000, now: s.now })
    const a = m()
    s.pending[0].reject(new Error('docker says no'))
    await expect(a).rejects.toThrow('docker says no')
    void m()
    expect(s.asked).toHaveLength(2)
  })

  it('keepMs 0: asked every time', () => {
    const s = slow()
    const m = memoize(s.fn, { keepMs: 0, now: s.now })
    void m(); void m()
    expect(s.asked).toHaveLength(2)
  })
})
