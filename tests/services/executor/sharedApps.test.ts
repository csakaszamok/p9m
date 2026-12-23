import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSocketExecutor } from '../../../services/executor/client'
import { systemCaller } from '../../../services/executor/index'
import type { Executor, OpName } from '../../../services/executor/ops'
import { startExecutorServer } from '../../../services/executor/server'
import type { Caller, SystemTask } from '../../../services/executor/types'
import { testProofs } from '../../helpers/proofs'
import { testSocket } from '../../helpers/testSocket'

const { proofs, proofFor } = testProofs()
const closers: Array<() => Promise<void>> = []
afterEach(async () => { while (closers.length) await closers.pop()!() })

/** The web's client before an executor whose sandboxes answer when they are let: what is read, is read as a question comes */
async function setup() {
  const s = { level: 'public', asked: [] as string[], most: 0, now: 0, open: [] as Array<(err?: Error) => void>, silent: new Set(['p9m-a']) }
  const call = async (_c: Caller, _op: OpName, a: { name: string }) => {
    s.asked.push(a.name)
    const answer = [{ Names: ['/web'], Labels: { 'p9m.access': s.level }, Ports: [] }]
    if (!s.silent.has(a.name)) return answer
    s.most = Math.max(s.most, ++s.now)
    try { await new Promise<void>((res, rej) => { s.open.push(err => { if (err) rej(err); else res() }) }) } finally { s.now-- }
    return answer
  }
  const path = testSocket()
  const server = await startExecutorServer({ path, exec: { call } as unknown as Executor, proofs, maxUpload: 1 })
  closers.push(() => server.close())
  const exec = createSocketExecutor({ path, proofFor })
  const ask = (task: SystemTask, name = 'p9m-a', signal?: AbortSignal) => exec.call(systemCaller(task), 'inner.apps', { name }, { signal }).then(l => l[0].Labels['p9m.access'])
  /** The one under way is answered, once there is one */
  const next = async (err?: Error) => { await vi.waitFor(() => expect(s.open).toHaveLength(1)); s.open.pop()!(err) }
  return { s, ask, next }
}

describe("a sandbox's apps: one question under way, whoever asks", { timeout: 20_000 }, () => {
  it('200 of the three tasks: one at a time, and only two in all; another sandbox has its answer meanwhile', async () => {
    const { s, ask, next } = await setup()
    const all = Array.from({ length: 200 }, (_, i) => ask((['access', 'tcp', 'hub'] as const)[i % 3]))
    await vi.waitFor(() => expect(s.asked).toEqual(['p9m-a']))
    all.push(...Array.from({ length: 100 }, () => ask('tcp')))
    expect(await ask('access', 'p9m-b')).toBe('public')
    await next(); await next()
    expect(new Set(await Promise.all(all))).toEqual(new Set(['public']))
    expect([s.asked.filter(n => n === 'p9m-a').length, s.most]).toEqual([2, 1])
    // Nothing is kept
    const again = ask('hub'); await next(); await again
    expect(s.asked.filter(n => n === 'p9m-a')).toHaveLength(3)
  })

  it('a level made stricter: who asks after it does not get the answer to a question from before', async () => {
    const { s, ask, next } = await setup()
    const before = ask('tcp')
    await vi.waitFor(() => expect(s.asked).toHaveLength(1))
    s.level = 'owner'
    const after = [ask('access'), ask('hub')]
    await next()
    expect(await before).toBe('public')
    await next()
    expect(await Promise.all(after)).toEqual(['owner', 'owner'])
  })

  it('one that gives up ends its own waiting only; an error goes to those who shared the question, not to the next', async () => {
    const { s, ask, next } = await setup()
    const first = ask('access')
    await vi.waitFor(() => expect(s.asked).toHaveLength(1))
    const over = new AbortController()
    const gone = ask('hub', 'p9m-a', over.signal), stays = ask('tcp')
    over.abort(new Error('gave up'))
    await expect(gone).rejects.toThrow('gave up')
    const failed = expect(first).rejects.toThrow('broken')
    await next(new Error('broken'))
    await failed
    await next()
    expect(await stays).toBe('public')
  })
})
