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
