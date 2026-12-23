import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

vi.stubEnv('SESSION_SECRET', 'test-secret')
vi.stubEnv('ADMIN_TOKEN', 'admin-secret')

const sandboxes = [
  { name: 'p9m-mine', owner: 'alice@example.com', status: 'running', template: 't', container_id: '1', created_at: '', tunnel_urls: [] },
  { name: 'p9m-other', owner: 'alice@example.com', status: 'running', template: 't', container_id: '2', created_at: '', tunnel_urls: [] }
]
vi.mock('../../../services/sandbox', () => ({
  sandboxService: {
    getSandbox: vi.fn(async (_caller: unknown, name: string) => {
      const s = sandboxes.find(x => x.name === name)
      if (!s) throw new Error(`Sandbox not found: ${name}`)
      return { ...s, ca_cert: '', client_cert: '', client_key: '', extras: {} }
    }),
    refreshStatus: vi.fn(async (name: string) => ({ name }))
  }
}))
vi.mock('../../../services/resourceSettings', () => ({ limitsOf: vi.fn(() => ({ cpus: 2, memory: 4 * 1024 ** 3 })) }))
vi.mock('../../../services/usageSampler', () => ({ usageOf: vi.fn(() => ({ cpu: 0.5, memory: 1024, memory_limit: 4096 })) }))
vi.mock('../../../services/sandboxSsh', () => ({ sshKeyCount: vi.fn(() => 0), hasGeneratedKey: vi.fn(() => false), sshHostKeys: vi.fn(() => []) }))
vi.mock('../../../services/tcpNames', () => ({ publicTcpPorts: vi.fn(async () => []) }))
vi.mock('../../../services/composeView', () => ({ starterStack: vi.fn(() => '') }))
vi.mock('../../../services/sleepTimes', () => ({ sleepTimes: vi.fn(async () => ({ stops_at: null, deep_sleep_at: null, deep_sleep_after: '7d' })) }))

// The real token store: the creator token's list is what decides
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-creator-'))
vi.stubEnv('ACCESS_TOKENS_FILE', path.join(dir, 'tokens.json'))
const { addCreatedSandbox } = await import('../../../services/tokens')
const { createCreatorToken } = await import('../../helpers/creatorToken')
const get = (await import('../../../routes/sandboxes/[name]/GET')).default

describe('a creator token on a sandbox route', () => {
  beforeEach(() => { fs.rmSync(path.join(dir, 'tokens.json'), { force: true }) })
  afterEach(() => { fs.rmSync(path.join(dir, 'tokens.json'), { force: true }) })

  it('reaches the sandbox it made, and gets 404 for another of the same owner', async () => {
    const { token, info } = createCreatorToken('alice@example.com')
    addCreatedSandbox(info.id, 'p9m-mine')
    const call = (name: string) => get(new Request(`http://p9m.lvh.me/sandboxes/${name}`, { headers: { authorization: `Bearer ${token}`, host: 'p9m.lvh.me' } }))
    expect((await call('p9m-mine')).status).toBe(200)
    expect((await call('p9m-other')).status).toBe(404)
  })
})
