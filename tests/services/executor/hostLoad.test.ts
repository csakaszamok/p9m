import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createViteServer } from 'vitest/node'
import { createInProcessExecutor } from '../../../services/executor/inProcess'
import { checked } from '../../../services/executor/checks'
import { startExecutorServer } from '../../../services/executor/server'
import { sampleHost } from '../../../services/hostLoad'
import type * as Client from '../../../services/executor/client'
import type * as Door from '../../../services/executor/index'
import type * as Summary from '../../../services/summary'
import { ROOT } from '../../helpers/importGraph'
import { testProofs } from '../../helpers/proofs'
import { testSocket } from '../../helpers/testSocket'

/**
 * The Overview's whole-server use with the executor apart: this file is the executor, the only side that samples /proc.
 * The web's modules are loaded a second time, by a loader of their own, so nothing in memory is shared, as between two
 * processes: what the web knows came over the socket, with the admin's proof and through the executor's checks.
 */
vi.mock('../../../services/docker', () => ({ hostResources: async () => ({ cpus: 8, memory: 16e9 }), listManagedContainers: async () => [], listManagedContainersAfresh: async () => [] }))
vi.mock('../../../services/diskFree', () => ({ dockerDiskFree: async () => 5e9 }))
vi.mock('../../../services/defaultRuntime', () => ({ defaultRuntime: async () => 'sysbox', runtimeMissing: async () => null }))

const proc = (busy: number, idle: number) => (file: string) => file === '/proc/stat'
  ? `cpu  ${busy} 0 0 ${idle} 0 0 0 0 0 0\n${Array.from({ length: 8 }, (_, i) => `cpu${i} 1 0 0 1 0 0 0 0 0 0`).join('\n')}\n`
  : 'MemTotal:       16000000 kB\nMemAvailable:   10000000 kB\n'

const closing: Array<() => Promise<unknown>> = []
let resources: () => Promise<Summary.Resources>
let answer: (load: unknown) => void

beforeAll(async () => {
  const path = testSocket()
  const exec = checked(createInProcessExecutor())
  const { proofs, proofFor } = testProofs()
  // As the executor answers, or with another load than its own
  let other: { load: unknown } | null = null
  answer = load => { other = { load } }
  const server = await startExecutorServer({ path, maxUpload: 1024, proofs, exec: { ...exec, call: (async (caller: never, op: never, args: { want?: string[] }) =>
    other && args.want?.[0] === 'load' ? other : await exec.call(caller, op, args as never)) as typeof exec.call } })
  closing.push(() => server.close())
  const loader = await createViteServer({ root: ROOT, configFile: false, logLevel: 'error', appType: 'custom', server: { middlewareMode: true, hmr: false, ws: false, watch: null }, optimizeDeps: { noDiscovery: true } })
  closing.push(() => loader.close())
  const web = <T>(file: string) => loader.ssrLoadModule(`/services/${file}`) as Promise<T>
  const { setExecutorForTests } = await web<typeof Door>('executor/index.ts')
  setExecutorForTests((await web<typeof Client>('executor/client.ts')).createSocketExecutor({ path, proofFor }))
  const { summaryFor } = await web<typeof Summary>('summary.ts')
  resources = async () => (await summaryFor({ sub: 'admin', role: 'admin', via: 'session' })).resources!
}, 120_000)
afterAll(async () => { for (const close of closing.reverse()) await close() })

describe("the whole server's use in the summary, sampled in the executor only", () => {
  it('none before two rounds, then what the executor sampled, none again when /proc cannot be read', { timeout: 60_000 }, async () => {
    sampleHost(proc(100, 100))
    expect(await resources()).toMatchObject({ cpu: { used: 0, host: 8 }, memory: { used: 0, host: 16e9 } })
    expect((await resources()).cpu).not.toHaveProperty('server')
    sampleHost(proc(150, 250))
    expect(await resources()).toMatchObject({ cpu: { server: 2 }, memory: { server: 6000000 * 1024 } })
    sampleHost(() => { throw new Error('ENOENT') })
    expect((await resources()).memory).not.toHaveProperty('server')
  })

  it('an answer that is no load is as none: the rest still shows', { timeout: 60_000 }, async () => {
    for (const load of [undefined, 'x', {}, { cpu: 1 }, { cpu: '1', memory: 1 }, { cpu: -1, memory: 1 }]) {
      answer(load)
      const r = await resources()
      expect(r).toMatchObject({ cpu: { host: 8 }, memory: { host: 16e9 } })
      expect([r.cpu, r.memory].filter(x => 'server' in x), JSON.stringify(load)).toEqual([])
    }
  })
})
