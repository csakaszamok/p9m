import { afterAll, beforeEach, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import { clean, mocks, root } from '../../../helpers/poolDocker'

vi.mock('../../../../services/dockerClient', () => mocks.dockerClient())
vi.mock('../../../../services/docker', orig => mocks.docker(orig))
vi.mock('../../../../services/executor/ownFolders', () => mocks.ownFolders())
vi.mock('../../../../services/egress/gateways', orig => mocks.gateways(orig))
const host = vi.hoisted(() => ({ runtime: '', onDockerDesktop: vi.fn(async () => false) }))
vi.mock('../../../../services/qemuHost', async orig => ({ ...(await orig<object>()), onDockerDesktop: host.onDockerDesktop }))
vi.mock('../../../../services/executor/pool/spec', () => ({ poolSpec: async () => ({ runtime: host.runtime, template: 'empty', limits: { cpus: 1, memory: 2 ** 30 }, idleTimeout: '30m', deepSleepAfter: '7d' }) }))

const { poolKey } = await import('../../../../services/executor/pool/key')

beforeEach(() => { clean(); host.onDockerDesktop.mockReset().mockResolvedValue(false); vi.stubEnv('TEMPLATES_DIR', 'templates'); vi.stubEnv('RUNTIMES_DIR', 'runtimes') })
afterAll(() => { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }) })

it.each(['gvisor', 'kata'])('the key of %s: a hash, without asking what host this is', async runtime => {
  host.runtime = runtime
  expect(await poolKey()).toMatch(/^[0-9a-f]{16}$/)
  expect(host.onDockerDesktop).not.toHaveBeenCalled()
})
