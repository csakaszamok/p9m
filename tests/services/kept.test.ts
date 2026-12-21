import { describe, it, expect } from 'vitest'
import { kept } from '../../services/kept'

function counter() {
  let t = 0
  const asked: string[] = []
  const pending: Array<{ key: string; resolve: (v: string) => void; reject: (e: Error) => void }> = []
  const ask = (key: string) => { asked.push(key); return new Promise<string>((resolve, reject) => pending.push({ key, resolve, reject })) }
  return { asked, pending, ask, now: () => t, tick: (ms: number) => { t += ms } }
}

describe('kept', () => {
  it('the calls made while it is being asked share that one asking', async () => {
    const c = counter()
    const list = kept(c.ask, { keepMs: 2000, now: c.now })
    const a = list(), b = list()
    expect(c.asked).toEqual([''])
    c.pending[0].resolve('one')
    expect(await a).toBe('one')
    expect(await b).toBe('one')
  })

  it('kept for keepMs from when it was asked, asked again after', async () => {
    const c = counter()
    const list = kept(c.ask, { keepMs: 2000, now: c.now })
    const a = list(); c.pending[0].resolve('one'); await a
    c.tick(1999)
    expect(await list()).toBe('one')
    c.tick(1)
    const b = list()
    expect(c.asked).toHaveLength(2)
    c.pending[1].resolve('two')
    expect(await b).toBe('two')
  })

  it('forget: the next call asks afresh, also while an asking is under way', async () => {
    const c = counter()
    const list = kept(c.ask, { keepMs: 2000, now: c.now })
    const a = list()
    list.forget()
    const b = list()
    expect(c.asked).toHaveLength(2)
    c.pending[0].resolve('old'); c.pending[1].resolve('new')
    expect(await a).toBe('old')
    expect(await b).toBe('new')
    expect(await list()).toBe('new')
  })

  it('a failed asking is not kept', async () => {
    const c = counter()
    const list = kept(c.ask, { keepMs: 2000, now: c.now })
    const a = list()
    c.pending[0].reject(new Error('docker says no'))
    await expect(a).rejects.toThrow('docker says no')
    const b = list()
    expect(c.asked).toHaveLength(2)
    c.pending[1].resolve('ok')
    expect(await b).toBe('ok')
  })

  it('kept per key; forget(key) drops that one only', async () => {
    const c = counter()
    const get = kept(c.ask, { keepMs: 2000, now: c.now })
    const a = get('a'), b = get('b')
    c.pending[0].resolve('A'); c.pending[1].resolve('B')
    await Promise.all([a, b])
    get.forget('a')
    void get('a'); void get('b')
    expect(c.asked).toEqual(['a', 'b', 'a'])
  })

  it('keepMs 0: asked every time', () => {
    const c = counter()
    const list = kept(c.ask, { keepMs: 0, now: c.now })
    void list(); void list()
    expect(c.asked).toHaveLength(2)
  })
})
