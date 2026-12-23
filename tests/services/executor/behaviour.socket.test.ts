import { describe, it, expect, vi } from 'vitest'
import { createSocketExecutor, LIST_CACHE_MS } from '../../../services/executor/client'
import { startExecutorServer } from '../../../services/executor/server'
import { testProofs } from '../../helpers/proofs'
import { testSocket } from '../../helpers/testSocket'
import { ANN, BOB, fakeHost, runBehaviourSuite } from './behaviour'

const { proofs, proofFor } = testProofs()

// The executor apart: the web's socket client, the executor's server
runBehaviourSuite('over the socket', async host => {
  const path = testSocket()
  const server = await startExecutorServer({ path, exec: host.executor(), maxUpload: 1024 * 1024, proofs })
  return { exec: createSocketExecutor({ path, proofFor }), close: () => server.close() }
})

describe('the socket client', () => {
  it('answers a list from its cache for a second, per caller; any other call drops it', async () => {
    const host = fakeHost()
    host.boxes.set('p9m-a', { owner: ANN.sub, status: 'running' })
    const path = testSocket()
    const ops: string[] = []
    const server = await startExecutorServer({ path, exec: host.executor(), maxUpload: 1024, proofs, onCall: e => ops.push(`${e.op} ${e.caller?.sub}`) })
    try {
      const exec = createSocketExecutor({ path, proofFor })
      await exec.call(ANN, 'sandboxes.list', {})
      await exec.call(ANN, 'sandboxes.list', {})
      await exec.call(BOB, 'sandboxes.list', {})
      expect(ops).toEqual(['sandboxes.list ann@x.test', 'sandboxes.list bob@x.test'])
      await exec.call(ANN, 'sandbox.stop', { name: 'p9m-a' })
      await exec.call(ANN, 'sandboxes.list', {})
      expect(ops.slice(2)).toEqual(['sandbox.stop ann@x.test', 'sandboxes.list ann@x.test'])
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(Date.now() + LIST_CACHE_MS + 1)
      await exec.call(ANN, 'sandboxes.list', {})
      expect(ops.length).toBe(5)
    } finally { vi.useRealTimers(); await server.close() }
  })

  it('no executor at the socket: the call fails, it never answers by itself', async () => {
    const exec = createSocketExecutor({ path: testSocket(), proofFor })
    await expect(exec.call(ANN, 'host.info', {})).rejects.toThrow()
  })
})
