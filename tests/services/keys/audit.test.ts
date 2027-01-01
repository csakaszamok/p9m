import { beforeEach, expect, it, vi } from 'vitest'

const { events } = vi.hoisted(() => ({ events: [] as Array<Record<string, any>> }))
vi.mock('../../../services/audit/index', () => ({ recordEvent: async (e: never) => { events.push(e) } }))
const { notePush } = await import('../../../services/keys/audit')
const A = { name: 'p9m-a', owner: 'alice', created: '2027-01-01T00:00:00Z' }
beforeEach(() => { events.length = 0 })

it('every push that went to GitHub, with its repository and result, as the sandbox of its owner', () => {
  for (let i = 0; i < 3; i++) notePush({ ...A, name: 'p9m-one', repo: 'alice/shop', result: 'sent' })
  expect(events).toHaveLength(3)
  expect(events[0]).toMatchObject({ action: 'keys.github.push', outcome: 'ok', channel: 'system', target: { kind: 'sandbox', name: 'p9m-one', owner: 'alice' }, detail: { repository: 'alice/shop', result: 'sent' } })
})
it('a refusal once a day for each repository, at most 50', () => {
  for (let i = 0; i < 3; i++) notePush({ ...A, name: 'p9m-two', repo: 'alice/shop', result: 'refused' })
  expect(events.map(e => [e.outcome, e.detail.result])).toEqual([['denied', 'refused']])
  for (let i = 0; i < 100; i++) notePush({ ...A, name: 'p9m-two', repo: `alice/r${i}`, result: 'refused' })
  expect(events).toHaveLength(50)
  // Refusals never use up the room of the real ones
  notePush({ ...A, name: 'p9m-two', repo: 'alice/shop', result: 'broken off' })
  expect(events.at(-1)).toMatchObject({ outcome: 'failed', detail: { result: 'broken off' } })
})
it('a program that pushes without end: the last one written says that more are not', () => {
  for (let i = 0; i < 1500; i++) notePush({ ...A, name: 'p9m-three', repo: 'alice/shop', result: 'sent' })
  expect(events).toHaveLength(1000)
  expect(events.at(-1)!.detail.result).toBe('sent; more today are not recorded')
})
