import { afterAll, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// The real create on a real folder (Docker and compose faked): the modes of the keys it writes, which decide what the
// web can read without root
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-create-'))
for (const [k, v] of Object.entries({ SANDBOXES_DIR: path.join(root, 'sb'), DEFAULT_TEMPLATE: 'empty', DEFAULT_RUNTIME: 'sysbox', HOST_ADDRESS: '127.0.0.1',
  TEMPLATES_DIR: './templates', RUNTIMES_DIR: './runtimes', EGRESS_FIREWALL: 'off', EXECUTOR_DATA_DIR: path.join(root, 'data') })) vi.stubEnv(k, v)
vi.mock('../../../services/docker', () => ({
  listManagedContainers: vi.fn(async () => []), resolveHostSandboxesDir: vi.fn(async () => '/host/opt/sandboxes'), getContainerIdByName: vi.fn(async () => 'c'),
  getContainerStatus: vi.fn(async () => 'running'), engineApiVersion: vi.fn(async () => '1.48'), execRun: vi.fn(), listedSandboxState: vi.fn(async () => null), dockerSubnets: vi.fn(async () => []),
}))
vi.mock('../../../services/compose', () => ({
  composeUp: vi.fn(async () => {}), startUnderWay: vi.fn(() => false), composeUpInner: vi.fn(async () => {}), composeStop: vi.fn(async () => {}), composeStart: vi.fn(async () => {}), composeDown: vi.fn(async () => {}),
}))
vi.mock('../../../services/quota', () => ({ reserveWake: vi.fn(async () => ({ ok: true, release: () => {} })) }))
const { sandboxOps } = await import('../../../services/executor/sandboxOps')
afterAll(() => { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }) })

describe.skipIf(process.getuid?.() !== 0)("a new sandbox's folder", () => {
  it("the web's group reads the folder, and no key in it: the client's is the executor's, the server's the sandbox's too", async () => {
    await sandboxOps.createSandbox({ rawName: 'made', owner: 'admin', innerStack: false, ownerKeys: [] })
    const dir = path.join(root, 'sb', 'admin', 'p9m-made')
    const of = (f: string) => { const s = fs.statSync(path.join(dir, f)); return `${(s.mode & 0o7777).toString(8)} ${s.uid}:${s.gid}` }
    expect(of('')).toBe('750 0:10001')
    expect(of('certs/server/key.pem')).toBe('600 0:0')
    expect(of('certs/client/key.pem')).toBe('600 0:0')
    expect(of('certs/client')).toBe('700 0:0')
    expect(of('certs/server/cert.pem')).toBe('644 0:0')
  }, 60_000)
})
