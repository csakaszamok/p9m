import { beforeEach, describe, expect, it, vi } from 'vitest'

const is = vi.hoisted(() => ({ strict: false, ca: null as string | null, any: null as string | null, heard: true, shown: {} as Record<string, object> }))
const keys = vi.hoisted(() => vi.fn<(c: unknown, op: string, args: unknown) => Promise<{ sealed: string } | null>>(async () => ({ sealed: 'sealed' })))
vi.mock('../../../services/executor', () => ({ executor: () => ({ call: keys }), systemCaller: (task: string) => ({ system: task }) }))
vi.mock('../../../services/consoleTls', () => ({ strictNow: () => is.strict, strictCa: () => is.ca, clientCa: () => is.any, heard: () => is.heard }))
vi.mock('../../../services/login/index', () => ({ login: () => ({ call: async (op: string, { certificate }: { certificate: string }) => {
  if (op !== 'certificates.check') throw new Error(op)
  return { required: true, strict: true, owner: null, sandbox: null, program: false, ...is.shown[certificate] }
} }) }))
vi.mock('../../../services/sandboxPaths', () => ({ ownerOfSandbox: (name: string) => name === 'p9m-a' ? 'ann@x.test' : null }))
vi.mock('../../../services/tcpRoutes', () => ({
  resolveTcpHost: vi.fn(async () => ({ host: 'p9m-a', port: 1 })), resolveDockerHost: vi.fn(async () => ({ host: 'p9m-a', port: 2 })),
  tcpSandboxOf: vi.fn((sni: string) => sni.startsWith('a-') ? 'p9m-a' : sni.startsWith('pool-') ? 'p9m-pool' : null),
  sshSandboxOf: vi.fn((sni: string) => sni.includes('-shell-tcp.') ? 'p9m-ssh' : null),
  engineSandboxOf: vi.fn((sni: string) => sni === 'a-docker-tcp.x.test' ? 'p9m-a' : null), resolveEngine: vi.fn(async () => ({ host: 'p9m-a-frps', port: 3 })),
}))
vi.mock('../../../services/wake', () => ({ findSandboxDirByHost: vi.fn((sni: string) => sni.startsWith('a-') ? 'p9m-a' : null), primeSablierSession: vi.fn(async () => {}) }))
import { gatewayAnswers } from '../../../services/gateway/web'
import { resolveDockerHost, resolveEngine, resolveTcpHost } from '../../../services/tcpRoutes'
import { primeSablierSession } from '../../../services/wake'

const web = gatewayAnswers({ pair: { key: 'the key', cert: 'the certificate' } })
const signal = new AbortController().signal
beforeEach(() => { Object.assign(is, { strict: false, ca: null, any: null, heard: true, shown: {} }); vi.unstubAllEnvs(); vi.clearAllMocks() })

describe('what the web tells p9m-gateway', () => {
  it("where a connection goes: a TCP address, or a sandbox's dockerd", async () => {
    expect(await web.call('resolve', { sni: 'a-db-tcp.x.test', ip: '10.0.0.9', through: false, certificate: null }, signal)).toEqual({ host: 'p9m-a', port: 1 })
    expect(resolveTcpHost).toHaveBeenCalledWith('a-db-tcp.x.test', { signal, ip: '10.0.0.9' })
    expect(await web.call('resolve', { sni: 'a-docker.x.test', ip: null, through: true, certificate: null }, signal)).toEqual({ host: 'p9m-a', port: 2 })
    expect(resolveDockerHost).toHaveBeenCalledWith('a-docker.x.test', { signal })
  })
  it('traffic keeps a sandbox awake over its Docker API and its SSH, over no other address', async () => {
    const primed = async (sni: string, through: boolean) => { vi.mocked(primeSablierSession).mockClear(); await web.call('traffic', { sni, through }); return vi.mocked(primeSablierSession).mock.calls }
    expect(await primed('a-docker.x.test', true)).toEqual([['p9m-a', 1]])
    expect(await primed('a-shell-tcp.x.test', false)).toEqual([['p9m-ssh', 1]])
    expect(await primed('a-docker-tcp.x.test', false)).toEqual([['p9m-a', 1]])
    for (const [sni, through] of [['a-db-tcp.x.test', false], ['b-docker.x.test', true]] as const) expect(await primed(sni, through)).toEqual([])
  })
  it('in strict: whose certificate the gateway has to demand; closed without that CA; no answer before p9m-login gave one', async () => {
    const state = () => web.call('state', {})
    expect(await state()).toMatchObject({ closed: false, ca: null })
    Object.assign(is, { strict: true, ca: 'the CA' })
    expect(await state()).toMatchObject({ closed: false, ca: 'the CA' })
    is.ca = null
    expect(await state()).toMatchObject({ closed: true, ca: null })
    is.heard = false
    await expect(state()).rejects.toThrow(/login service/)
    is.strict = false
    expect(await state()).toMatchObject({ closed: false, ca: null })
  })
  it("in strict: only for a certificate that opens this sandbox, and nothing is woken for any other; never a sandbox's dockerd", async () => {
    vi.stubEnv('OIDC_ADMIN_EMAILS', 'boss@x.test')
    Object.assign(is, { strict: true, ca: 'the CA', shown: {
      ann: { owner: 'ann@x.test' }, boss: { owner: 'boss@x.test' }, admin: { owner: 'admin' }, program: { sandbox: 'p9m-a', program: true },
      bob: { owner: 'bob@x.test' }, visitor: { sandbox: 'p9m-a' }, elsewhere: { sandbox: 'p9m-b', program: true }, revoked: {},
    } })
    const goes = (certificate: string | null, sni = 'a-shell-tcp.x.test', through = false) => web.call('resolve', { sni, ip: null, through, certificate })
    for (const c of ['bob', 'visitor', 'elsewhere', 'revoked', null]) expect(await goes(c), String(c)).toBeNull()
    // Nobody's sandbox, and none
    for (const c of ['ann', 'admin']) for (const sni of ['pool-shell-tcp.x.test', 'b-shell-tcp.x.test']) expect(await goes(c, sni), sni).toBeNull()
    for (const c of ['ann', 'admin', null]) expect(await goes(c, 'a-docker.x.test', true)).toBeNull()
    for (const f of [resolveTcpHost, resolveDockerHost]) expect(f).not.toHaveBeenCalled()
    for (const c of ['ann', 'boss', 'admin', 'program']) expect(await goes(c), c).toEqual({ host: 'p9m-a', port: 1 })
    // SSH keeps its sandbox awake there too, a Docker connection does not
    await web.call('traffic', { sni: 'a-docker.x.test', through: true })
    expect(primeSablierSession).not.toHaveBeenCalled()
    await web.call('traffic', { sni: 'a-shell-tcp.x.test', through: false })
    expect(primeSablierSession).toHaveBeenCalledWith('p9m-ssh', 1)
  })
  it("a sandbox's Docker by a certificate: the executor says whether, and only then it is looked for; its keys go through sealed", async () => {
    const engine = (sni: string) => web.call('engine', { sni, pass: 'the word' }, signal)
    expect(await engine('a-docker-tcp.x.test')).toEqual({ host: 'p9m-a-frps', port: 3, name: 'p9m-a', sealed: 'sealed' })
    expect(keys).toHaveBeenCalledWith({ system: 'tcp' }, 'dockerKeys.forGateway', { name: 'p9m-a', pass: 'the word' })
    expect(resolveEngine).toHaveBeenCalledWith('p9m-a', { signal })
    vi.mocked(resolveEngine).mockClear()
    keys.mockResolvedValueOnce(null)
    expect(await engine('a-docker-tcp.x.test')).toBeNull()
    keys.mockRejectedValueOnce(new Error('403'))
    await expect(engine('a-docker-tcp.x.test')).rejects.toThrow('403')
    expect(resolveEngine).not.toHaveBeenCalled()
    vi.mocked(resolveEngine).mockResolvedValueOnce(null)
    expect(await engine('a-docker-tcp.x.test')).toBeNull()
    keys.mockClear()
    expect(await engine('a-db-tcp.x.test')).toBeNull()
    expect(keys).not.toHaveBeenCalled()
    // In every mode the gateway hears which CA that takes
    is.any = 'the CA'
    expect(await web.call('state', {})).toMatchObject({ closed: false, ca: null, engineCa: 'the CA' })
  })
  it('the certificate, and an id that is another one for another certificate or key', async () => {
    expect(await web.call('pair', {})).toEqual({ key: 'the key', cert: 'the certificate' })
    const id = async (pair: { key: string; cert: string }) => (await gatewayAnswers({ pair }).call('state', {})).pair
    const ids = await Promise.all([{ key: 'k', cert: 'c' }, { key: 'k', cert: 'c' }, { key: 'k2', cert: 'c' }, { key: 'k', cert: 'c2' }].map(id))
    expect(ids[0]).toMatch(/^[0-9a-f]{64}$/)
    expect([ids[0] === ids[1], new Set(ids).size]).toEqual([true, 3])
  })
})
