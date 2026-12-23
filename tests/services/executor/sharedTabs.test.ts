import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSocketExecutor } from '../../../services/executor/client'
import { setExecutorForTests, systemCaller } from '../../../services/executor/index'
import type { Executor, OpName } from '../../../services/executor/ops'
import { startExecutorServer } from '../../../services/executor/server'
import type { Caller } from '../../../services/executor/types'
import { publicTcpPorts } from '../../../services/tcpNames'
import { testProofs } from '../../helpers/proofs'
import { testSocket } from '../../helpers/testSocket'

const { proofs, proofFor } = testProofs()
const closers: Array<() => unknown> = []
afterEach(async () => { setExecutorForTests(null); vi.restoreAllMocks(); while (closers.length) await closers.pop()!() })

const ann = (tokenId: string): Caller => ({ sub: 'ann@x.test', role: 'user', via: 'token', tokenId })

/** The web's client before an executor whose p9m-slow answers when it is let */
async function setup() {
  const s = { asked: [] as string[], most: 0, now: 0, open: [] as Array<() => void> }
  const call = async (_c: Caller, op: OpName, a: { name: string }) => {
    s.asked.push(a.name)
    if (a.name === 'p9m-slow') {
      s.most = Math.max(s.most, ++s.now)
      await new Promise<void>(r => { s.open.push(r) })
      s.now--
    }
    return op === 'inner.apps' ? [] : { rows: [] }
  }
  const socket = testSocket()
  const server = await startExecutorServer({ path: socket, exec: { call } as unknown as Executor, proofs, maxUpload: 1 })
  closers.push(() => server.close(), () => { for (const go of s.open) go() })
  return { s, exec: createSocketExecutor({ path: socket, proofFor }) }
}

describe("a sandbox's tabs", { timeout: 20_000 }, () => {
  it('100 tokens of one user: two questions at a time about one sandbox, and another sandbox has its answer meanwhile', async () => {
    const { s, exec } = await setup()
    const all = Array.from({ length: 100 }, (_, i) => exec.call(ann(`t${i}`), i % 2 ? 'inner.containers' : 'inner.volumes', { name: 'p9m-slow' }))
    expect(await exec.call(ann('t'), 'inner.containers', { name: 'p9m-b' })).toEqual({ rows: [] })
    await new Promise(r => setTimeout(r, 200))
    expect([s.asked.filter(n => n === 'p9m-slow').length, s.most]).toEqual([2, 2])
    const pump = setInterval(() => { for (const go of s.open.splice(0)) go() }, 1)
    try { expect(await Promise.all(all)).toHaveLength(100) } finally { clearInterval(pump) }
    expect(s.most).toBe(2)
  })

  it('one that gives up ends its own waiting only: who shares its question still has the answer', async () => {
    const { s, exec } = await setup()
    const over = new AbortController()
    const gone = exec.call(ann('t'), 'inner.volumes', { name: 'p9m-slow' }, { signal: over.signal })
    await vi.waitFor(() => expect(s.asked).toHaveLength(1))
    const stays = exec.call(ann('t'), 'inner.volumes', { name: 'p9m-slow' })
    over.abort(new Error('gave up'))
    await expect(gone).rejects.toThrow('gave up')
    s.open.pop()!()
    expect(await stays).toEqual({ rows: [] })
    expect(s.asked).toHaveLength(1)
  })
})

describe("a round's time limit", { timeout: 20_000 }, () => {
  it('starts when its question is sent, not while it waits for the one before', async () => {
    const { s, exec } = await setup()
    setExecutorForTests(exec)
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'round-'))
    closers.push(() => fs.rmSync(dir, { recursive: true, force: true }))
    const first = exec.call(systemCaller('access'), 'inner.apps', { name: 'p9m-slow' })
    await vi.waitFor(() => expect(s.asked).toHaveLength(1))
    const limits = vi.spyOn(AbortSignal, 'timeout')
    const ports = publicTcpPorts('p9m-slow', dir)
    await new Promise(r => setTimeout(r, 100))
    expect(limits).not.toHaveBeenCalled()
    s.open.pop()!()
    await first
    await vi.waitFor(() => expect(s.open).toHaveLength(1))
    expect(limits).toHaveBeenCalledTimes(1)
    s.open.pop()!()
    expect(await ports).toEqual([])
  })
})
