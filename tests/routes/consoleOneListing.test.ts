import { describe, it, expect, vi, beforeEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// What the console asks when it opens a sandbox, through the real routes and executor: Docker lists its containers once
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-one-listing-'))
vi.stubEnv('ADMIN_TOKEN', 'admin-secret')
vi.stubEnv('SANDBOXES_DIR', root)
const listContainers = vi.fn(async () => [{ Id: 'c1', Names: ['/p9m-a'], State: 'running', Status: 'Up 5 minutes', Labels: { 'p9m.managed': 'true', 'p9m.name': 'p9m-a', 'p9m.owner': 'admin' } }])
vi.mock('dockerode', () => ({
  default: vi.fn(function () {
    return {
      listContainers,
      listNetworks: async () => [],
      info: async () => ({ NCPU: 8, MemTotal: 32 * 1024 ** 3 }),
      getContainer: () => ({ inspect: async () => ({ Id: 'c1', Created: '2026-12-01T00:00:00Z', State: { Status: 'running', Running: true, StartedAt: '2026-12-01T00:00:00Z', FinishedAt: '0001-01-01T00:00:00Z' }, Config: { Labels: {} }, NetworkSettings: { Networks: {} } }) }),
    }
  }),
}))

const { default: me } = await import('../../routes/me/GET')
const { default: list } = await import('../../routes/sandboxes/GET')
const { default: details } = await import('../../routes/sandboxes/[name]/GET')
const { setExecutorForTests } = await import('../../services/executor')
const { createInProcessExecutor } = await import('../../services/executor/inProcess')
const { auditOfCall } = await import('../../services/executor/audit')
const { forgetContainerList } = await import('../../services/containerList')
const req = (p: string) => new Request(`http://localhost${p}`, { headers: { Authorization: 'Bearer admin-secret' } })

beforeEach(() => { forgetContainerList(); listContainers.mockClear() })

describe("the console's requests share one container list", () => {
  it('/me, the list and the details, one after another', async () => {
    expect((await (await me(req('/me'))).json()).sub).toBe('admin')
    expect((await (await list(req('/sandboxes'))).json()).map((s: { name: string }) => s.name)).toEqual(['p9m-a'])
    expect((await (await details(req('/sandboxes/p9m-a'))).json()).name).toBe('p9m-a')
    expect(listContainers).toHaveBeenCalledTimes(1)
  })
})

describe('reading the details', () => {
  // An open page asks every few seconds: each of its calls written would be most of the executor's log
  it('10 times writes nothing in the executor\'s audit log', async () => {
    const asked = new Set<string>(), written: string[] = []
    const real = createInProcessExecutor()
    setExecutorForTests({ ...real, call: async (caller, op, args, opts) => {
      asked.add(op)
      const e = auditOfCall({ op, caller, requestId: null, status: 200, ms: 1 })
      if (e) written.push(e.action)
      return real.call(caller, op, args, opts)
    } })
    try {
      for (let i = 0; i < 10; i++) expect((await details(req('/sandboxes/p9m-a'))).status).toBe(200)
    } finally { setExecutorForTests(null) }
    expect([...asked]).toEqual(expect.arrayContaining(['claudeLogin.refresh', 'sandbox.usage']))
    expect(written).toEqual([])
  })
})
