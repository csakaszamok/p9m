import { beforeEach, describe, expect, it, vi } from 'vitest'

const is = vi.hoisted(() => ({ strict: false }))
vi.mock('../../../services/consoleTls', () => ({ strictNow: () => is.strict }))
vi.mock('../../../services/tcpRoutes', () => ({
  resolveTcpHost: vi.fn(async () => ({ host: 'p9m-a', port: 1 })), resolveDockerHost: vi.fn(async () => ({ host: 'p9m-a', port: 2 })),
  sshSandboxOf: vi.fn((sni: string) => sni.includes('-shell-tcp.') ? 'p9m-ssh' : null),
}))
vi.mock('../../../services/wake', () => ({ findSandboxDirByHost: vi.fn((sni: string) => sni.startsWith('a-') ? 'p9m-a' : null), primeSablierSession: vi.fn(async () => {}) }))
import { gatewayAnswers } from '../../../services/gateway/web'
import { resolveDockerHost, resolveTcpHost } from '../../../services/tcpRoutes'
import { primeSablierSession } from '../../../services/wake'

const web = gatewayAnswers({ pair: { key: 'the key', cert: 'the certificate' } })
const signal = new AbortController().signal
beforeEach(() => { is.strict = false; vi.clearAllMocks() })

describe('what the web tells p9m-gateway', () => {
  it("where a connection goes: a TCP address, or a sandbox's dockerd", async () => {
    expect(await web.call('resolve', { sni: 'a-db-tcp.x.test', ip: '10.0.0.9', through: false }, signal)).toEqual({ host: 'p9m-a', port: 1 })
    expect(resolveTcpHost).toHaveBeenCalledWith('a-db-tcp.x.test', { signal, ip: '10.0.0.9' })
    expect(await web.call('resolve', { sni: 'a-docker.x.test', ip: null, through: true }, signal)).toEqual({ host: 'p9m-a', port: 2 })
    expect(resolveDockerHost).toHaveBeenCalledWith('a-docker.x.test', { signal })
  })
  it('traffic keeps a sandbox awake over its Docker API and its SSH, over no other address', async () => {
    const primed = async (sni: string, through: boolean) => { vi.mocked(primeSablierSession).mockClear(); await web.call('traffic', { sni, through }); return vi.mocked(primeSablierSession).mock.calls }
    expect(await primed('a-docker.x.test', true)).toEqual([['p9m-a', 1]])
    expect(await primed('a-shell-tcp.x.test', false)).toEqual([['p9m-ssh', 1]])
    for (const [sni, through] of [['a-db-tcp.x.test', false], ['b-docker.x.test', true]] as const) expect(await primed(sni, through)).toEqual([])
  })
  it('in strict: closed, and nothing is woken, whatever the gateway asks', async () => {
    expect(await web.call('state', {})).toMatchObject({ closed: false })
    is.strict = true
    expect(await web.call('state', {})).toMatchObject({ closed: true })
    for (const through of [true, false]) {
      expect(await web.call('resolve', { sni: 'a-shell-tcp.x.test', ip: null, through })).toBeNull()
      await web.call('traffic', { sni: 'a-shell-tcp.x.test', through })
    }
    for (const f of [resolveTcpHost, resolveDockerHost, primeSablierSession]) expect(f).not.toHaveBeenCalled()
  })
  it('the certificate, and an id that is another one for another certificate or key', async () => {
    expect(await web.call('pair', {})).toEqual({ key: 'the key', cert: 'the certificate' })
    const id = async (pair: { key: string; cert: string }) => (await gatewayAnswers({ pair }).call('state', {})).pair
    const ids = await Promise.all([{ key: 'k', cert: 'c' }, { key: 'k', cert: 'c' }, { key: 'k2', cert: 'c' }, { key: 'k', cert: 'c2' }].map(id))
    expect(ids[0]).toMatch(/^[0-9a-f]{64}$/)
    expect([ids[0] === ids[1], new Set(ids).size]).toEqual([true, 3])
  })
})
