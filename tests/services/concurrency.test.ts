import { describe, it, expect } from 'vitest'
import { concurrency } from '../../services/concurrency'

describe('concurrency', () => {
  it('runs at most max at once, the rest in turn, and passes results and failures on', async () => {
    const limit = concurrency(2)
    let now = 0, most = 0
    const order: number[] = []
    const job = (i: number) => limit(async () => {
      now++; most = Math.max(most, now)
      await new Promise(r => setTimeout(r, 5))
      now--; order.push(i)
      if (i === 3) throw new Error('three')
      return i
    })
    const results = await Promise.allSettled([1, 2, 3, 4, 5].map(job))
    expect(most).toBe(2)
    expect(order.sort()).toEqual([1, 2, 3, 4, 5])
    expect(results.map(r => r.status === 'fulfilled' ? r.value : (r.reason as Error).message)).toEqual([1, 2, 'three', 4, 5])
    // Free again: the next one starts at once
    expect(await limit(async () => 'after')).toBe('after')
  })
  it('one that is given up while it waits goes at once, never runs, and takes nobody\'s turn', async () => {
    const limit = concurrency(1)
    let free!: () => void
    const first = limit(() => new Promise<void>(r => { free = r }))
    const gone = new AbortController(), ran: string[] = []
    const second = limit(async () => { ran.push('second') }, gone.signal)
    const third = limit(async () => { ran.push('third') })
    gone.abort(new Error('given up'))
    await expect(second).rejects.toThrow('given up')
    await expect(limit(async () => { ran.push('fourth') }, gone.signal)).rejects.toThrow('given up')
    free()
    await Promise.all([first, third])
    expect(ran).toEqual(['third'])
    expect(await limit(async () => 'after')).toBe('after')
  })
})
