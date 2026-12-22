import { describe, it, expect, beforeEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** What the web does with the login service's lists around the executor's calls. The core is the tests' own (tests/setup.ts) */
vi.stubEnv('ADMIN_TOKEN', 'admin-secret')
vi.mock('../../services/claudeCode', async orig => ({ ...(await orig<object>()), claudeCodePrepared: () => true }))

const { ownerKeysOf, refreshClaudeCodeKeys, refreshSshKeys, revokeTokenAndKeys } = await import('../../services/sandboxKeys')
const { sandboxService } = await import('../../services/sandbox')
const { setExecutorForTests, systemCaller } = await import('../../services/executor')
const { withLogin, proofFor, provedOf } = await import('../../services/login/context')
const { login, proverForTests, setLoginForTests } = await import('../../services/login/index')
const { LoginDownError } = await import('../../services/login/client')
const { peek } = await import('../../services/login/seal')
const { createCreatorToken, createToken, listTokens } = await import('../../services/tokens')
const { addSshKey } = await import('../../services/sshKeys')
import type { Principal } from '../../services/principal'

const ANN = 'ann@example.com'
const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILQbLq+klAOn7bvdZ+bf7t83dWYc3AfKM/YVFsjF6tLa'
const MADE = { docker_host: '', ca_cert: '', client_cert: '', client_key: '', extras: {}, expected: [], tunnel: false, run: { incarnation: 'i1', revision: 'r1' } }
const calls: Array<[string, Record<string, unknown>]> = []
/** As the request of someone with this token */
const as = <T>(token: string, work: (p: Principal) => Promise<T>) => withLogin({ authorization: `Bearer ${token}` }, () =>
  work(provedOf(new Request('http://p9m.lvh.me/', { headers: { authorization: `Bearer ${token}` } }))!.principal))

let usual: Parameters<typeof setLoginForTests>[0]
beforeEach(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-keys-'))
  vi.stubEnv('ACCESS_TOKENS_FILE', path.join(dir, 'tokens.json'))
  vi.stubEnv('SSH_KEYS_FILE', path.join(dir, 'keys.json'))
  calls.length = 0
  setExecutorForTests({ call: async (_c: unknown, op: string, a: Record<string, unknown>) => { calls.push([op, a]); return op === 'sandbox.create' ? { ...MADE, name: `p9m-${a.rawName}` } : {} } } as never)
  usual = { ...login(), proveNow: proverForTests()! }
  return () => setLoginForTests(usual)
})
/** The login service, but for these calls */
const but = (op: string, instead: () => Promise<never>) =>
  setLoginForTests({ ...usual!, call: ((o: string, a: never) => o === op ? instead() : usual!.call(o as never, a)) as never })

describe("the owner's SSH keys", () => {
  it('as the login service signed them, and as lines', async () => {
    addSshKey(ANN, KEY, 'laptop')
    const { signed, lines } = await ownerKeysOf(ANN)
    expect(lines).toEqual([`${KEY} laptop`])
    expect(peek(signed)).toMatchObject({ owner: ANN, lines, for: 'ssh-keys' })
  })
  it('the login service down: nothing is written, never an empty list', async () => {
    but('sshKeys.signed', async () => { throw new LoginDownError() })
    await expect(refreshSshKeys(systemCaller('access'), 'p9m-a', ANN)).rejects.toBeInstanceOf(LoginDownError)
    expect(calls).toEqual([])
  })
})

describe('a creator token', () => {
  const create = (p: Principal) => sandboxService.createSandbox(p, { rawName: 'new', owner: ANN, innerStack: false })

  it("a creator token's new sandbox: the next proof has it", async () => {
    const { token, info } = createCreatorToken(ANN, new Date(), ['p9m-old'])
    await as(token, async p => {
      expect(peek<Principal>(await proofFor(p))!.creator).toEqual(['p9m-old'])
      await create(p)
      expect(peek<Principal>(await proofFor(p))!.creator).toEqual(['p9m-old', 'p9m-new'])
      expect(p.creator).toEqual(['p9m-old', 'p9m-new'])
    })
    expect(listTokens().find(t => t.id === info.id)!.sandboxes).toEqual(['p9m-old', 'p9m-new'])
  })
  it('its list cannot be written: the sandbox is made all the same, asked once only, and the log says so', async () => {
    const add = vi.fn(async () => { throw new LoginDownError() })
    but('tokens.addSandbox', add)
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await as(createCreatorToken(ANN).token, async p => { expect((await create(p)).name).toBe('p9m-new') })
      expect(errors.mock.calls.flat().join(' ')).toContain('p9m-new')
    } finally { errors.mockRestore() }
    expect(add).toHaveBeenCalledTimes(1)
  })
  it("another token's new sandbox is on no list", async () => {
    const add = vi.fn(async () => { throw new Error('not asked') })
    but('tokens.addSandbox', add)
    await as(createToken(ANN, 'laptop', '30d').token, create)
    expect(add).not.toHaveBeenCalled()
  })
  it('the live tokens of a sandbox are those of the login service', async () => {
    const { info } = createCreatorToken(ANN, new Date(), ['p9m-a'])
    createCreatorToken(ANN, new Date(), ['p9m-b'])
    await refreshClaudeCodeKeys(systemCaller('wake'), 'p9m-a')
    expect(calls).toEqual([['claudeCode.keys', { name: 'p9m-a', liveTokens: [info.id] }]])
  })
  it('revoked: its keys go from the sandboxes it had; one of another user is not found', async () => {
    const { info } = createCreatorToken(ANN, new Date(), ['p9m-a', 'p9m-b'])
    expect(await as(createToken('bob@example.com', 'laptop', '30d').token, p => revokeTokenAndKeys(p, info.id))).toBe(false)
    expect(calls).toEqual([])
    expect(await as(createToken(ANN, 'laptop', '30d').token, p => revokeTokenAndKeys(p, info.id))).toBe(true)
    expect(calls.map(c => c[1])).toEqual([{ name: 'p9m-a', liveTokens: [] }, { name: 'p9m-b', liveTokens: [] }])
  })
})
