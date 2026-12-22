import { describe, it, expect, afterEach, vi } from 'vitest'
import { DOCKER_SOCKET, NO_EXECUTOR, OLD_COMPOSE_WARNING, RETRIES, selectExecutor, type SelectDeps } from '../../../services/executor/select'
import { executor, initExecutor, serverWarnings, setExecutorForTests } from '../../../services/executor/index'
import { startExecutorServer } from '../../../services/executor/server'
import { createInProcessExecutor } from '../../../services/executor/inProcess'
import { serverWarningsHtml } from '../../../services/ui/layout'
import { testSocket } from '../../helpers/testSocket'

const SOCK = '/run/p9m-executor/executor.sock'
function deps(files: string[], failures = 0): SelectDeps & { sleeps: number[]; logs: string[] } {
  let left = failures
  const sleeps: number[] = [], logs: string[] = []
  return {
    sleeps, logs, socket: SOCK, docker: DOCKER_SOCKET,
    exists: p => files.includes(p),
    connect: async () => { if (left-- > 0) throw new Error('ECONNREFUSED') },
    sleep: async ms => { sleeps.push(ms) },
    log: l => logs.push(l),
  }
}
afterEach(() => setExecutorForTests(null))

describe('which executor the web uses', () => {
  it('a socket file that refuses connections is retried, never a fallback', async () => {
    const d = deps([SOCK, DOCKER_SOCKET], 3)
    expect(await selectExecutor(d)).toEqual({ kind: 'socket', path: SOCK })
    expect(d.sleeps).toEqual([1000, 1000, 1000])
  })

  it('a socket that never answers: thrown after 120 tries (the container restarts), logged every 10th', async () => {
    const d = deps([SOCK, DOCKER_SOCKET], Infinity)
    await expect(selectExecutor(d)).rejects.toThrow(`after ${RETRIES} tries`)
    expect(d.sleeps.length).toBe(RETRIES - 1)
    expect(d.logs.length).toBe(11)
  })

  it('no socket file but a Docker socket: in this process, with the warning', async () => {
    expect(await selectExecutor(deps([DOCKER_SOCKET]))).toEqual({ kind: 'in-process', warning: OLD_COMPOSE_WARNING })
  })

  it('neither: thrown', async () => {
    await expect(selectExecutor(deps([]))).rejects.toThrow(NO_EXECUTOR)
  })

  it('initExecutor: calls made before it settles wait, then go over the socket', async () => {
    const at = testSocket()
    const server = await startExecutorServer({ path: at, exec: createInProcessExecutor({ 'sandbox.busy': async () => ({ starting: true }) }), maxUpload: 1 })
    try {
      let open!: () => void
      const gate = new Promise<void>(r => { open = r })
      const init = initExecutor({ socket: at, exists: () => true, connect: () => gate, sleep: async () => {} })
      const early = executor().call({ sub: 'system', role: 'system', via: 'system', task: 'wake' }, 'sandbox.busy', { name: 'p9m-a' })
      open()
      expect(await init).toBe('socket')
      expect(await early).toEqual({ starting: true })
      expect(serverWarnings()).toEqual([])
    } finally { await server.close() }
  })

  it('initExecutor with an old compose file: in this process, and the warning kept for the admin', async () => {
    expect(await initExecutor(deps([DOCKER_SOCKET]))).toBe('in-process')
    expect(serverWarnings()).toEqual([OLD_COMPOSE_WARNING])
    expect(serverWarningsHtml(serverWarnings())).toContain('has no p9m-executor')
    expect(serverWarningsHtml(['<b>'])).toBe('<div class="server-warning" role="alert">&lt;b&gt;</div>')
  })
})
