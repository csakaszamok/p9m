import { describe, it, expect, afterEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { NO_EXECUTOR, REFUSED_HOLD_MS, refuseOldCompose, RETRIES, selectExecutor, type SelectDeps } from '../../../services/executor/select'
import { executor, initExecutor, setExecutorForTests } from '../../../services/executor/index'
import { startExecutorServer } from '../../../services/executor/server'
import { createInProcessExecutor } from '../../../services/executor/inProcess'
import { importGraph, parseImports, ROOT } from '../../helpers/importGraph'
import { testProofs } from '../../helpers/proofs'
import { testSocket } from '../../helpers/testSocket'

const SOCK = '/run/p9m-executor/executor.sock'
const DOCKER = '/var/run/docker.sock'
function deps(files: string[], failures = 0): SelectDeps & { sleeps: number[]; logs: string[] } {
  let left = failures
  const sleeps: number[] = [], logs: string[] = []
  return {
    sleeps, logs, socket: SOCK,
    exists: p => files.includes(p),
    connect: async () => { if (left-- > 0) throw new Error('ECONNREFUSED') },
    sleep: async ms => { sleeps.push(ms) },
    log: l => logs.push(l),
  }
}
afterEach(() => setExecutorForTests(null))

describe('which executor the web uses', () => {
  it('a socket file that refuses connections is retried, never a fallback', async () => {
    const d = deps([SOCK, DOCKER], 3)
    expect(await selectExecutor(d)).toBe(SOCK)
    expect(d.sleeps).toEqual([1000, 1000, 1000])
  })

  it('a socket that never answers: thrown after 120 tries (the container restarts), logged every 10th', async () => {
    const d = deps([SOCK, DOCKER], Infinity)
    await expect(selectExecutor(d)).rejects.toThrow(`after ${RETRIES} tries`)
    expect(d.sleeps.length).toBe(RETRIES - 1)
    expect(d.logs.length).toBe(11)
  })

  it("an old docker-compose.yml (Docker's socket, no executor's): thrown at once, with what to do", async () => {
    const d = deps([DOCKER])
    await expect(selectExecutor(d)).rejects.toThrow(NO_EXECUTOR)
    expect(d.sleeps).toEqual([])
    expect(NO_EXECUTOR).toContain('docker-compose.yml')
    expect(NO_EXECUTOR).toContain('docs: Upgrading')
  })

  it('neither: thrown', async () => {
    await expect(selectExecutor(deps([]))).rejects.toThrow(NO_EXECUTOR)
  })

  it("the socket's folder without the socket (after a reboot the web may be first): waited for, not taken for an old file", async () => {
    const d = deps([path.posix.dirname(SOCK)], 2)
    expect(await selectExecutor(d)).toBe(SOCK)
    expect(d.sleeps).toEqual([1000, 1000])
  })

  it('initExecutor: calls made before it settles wait, then go over the socket', async () => {
    const at = testSocket()
    const server = await startExecutorServer({ path: at, exec: createInProcessExecutor({ 'sandbox.busy': async () => ({ starting: true }) }), maxUpload: 1, proofs: testProofs().proofs })
    try {
      let open!: () => void
      const gate = new Promise<void>(r => { open = r })
      const init = initExecutor({ socket: at, exists: () => true, connect: () => gate, sleep: async () => {} })
      const early = executor().call({ sub: 'system', role: 'system', via: 'system', task: 'wake' }, 'sandbox.busy', { name: 'p9m-a' })
      open()
      await init
      expect(await early).toEqual({ starting: true })
    } finally { await server.close() }
  })

  it('initExecutor with an old compose file: thrown, never this process instead', async () => {
    await expect(initExecutor(deps([DOCKER]))).rejects.toThrow(NO_EXECUTOR)
  })
})

describe('an old docker-compose.yml stops the web before anything else', () => {
  const run = (files: string[]) => {
    const did: unknown[] = []
    refuseOldCompose({ socket: SOCK, exists: p => files.includes(p), log: l => did.push(l), hold: ms => did.push(ms), exit: c => did.push(`exit ${c}`) })
    return did
  }
  it('one line, last in the log for a minute (no fast loop of restarts), then exit 1', () => {
    expect(run([DOCKER])).toEqual([`FATAL: ${NO_EXECUTOR}`, REFUSED_HOLD_MS, 'exit 1'])
    expect(NO_EXECUTOR).not.toContain('\n')
    expect(REFUSED_HOLD_MS).toBeGreaterThanOrEqual(60_000)
  })
  it("this release's file, the executor up or not yet: nothing", () => {
    expect(run([SOCK, path.posix.dirname(SOCK)])).toEqual([])
    expect(run([path.posix.dirname(SOCK)])).toEqual([])
  })
  it("it is server.ts's first import and loads nothing of Purgatorium's but select.ts: no module ran before it", () => {
    expect(parseImports(fs.readFileSync(path.join(ROOT, 'server.ts'), 'utf8'))[0]).toEqual({ spec: './services/executor/required', names: [] })
    expect(importGraph(['services/executor/required.ts']).map(e => e.to).filter(t => !t?.startsWith('pkg:'))).toEqual(['services/executor/select.ts'])
  })
})
