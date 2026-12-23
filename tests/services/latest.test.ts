import { expect, it } from 'vitest'
import { latest } from '../../services/latest'

it('one at a time, the last of those that came meanwhile, and an error holds up nobody after it', async () => {
  const ran: number[] = [], done: Array<(err?: Error) => void> = []
  const go = latest((n: number) => { ran.push(n); return new Promise<void>((r, j) => { done.push(err => { if (err) j(err); else r() }) }) })
  const all = [go(1), go(2), go(3)]
  expect(ran).toEqual([1])
  done[0]()
  await new Promise(r => setImmediate(r))
  expect(ran).toEqual([1, 3])
  done[1]()
  await Promise.all(all)
  const bad = go(4)
  done[2](new Error('no'))
  await expect(bad).rejects.toThrow('no')
  const last = go(5)
  done[3]()
  await last
  expect(ran).toEqual([1, 3, 4, 5])
})
