import { describe, it, expect, beforeEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** What the web does with the login service's lists around the executor's calls. The core is the tests' own (tests/setup.ts) */
vi.stubEnv('ADMIN_TOKEN', 'admin-secret')
vi.mock('../../services/claudeCode', async orig => ({ ...(await orig<object>()), claudeCodePrepared: () => true }))

const { addSandboxKey, ownerKeysOf, refreshClaudeCodeKeys, refreshSshKeys, revokeTokenAndKeys, createKeyWatch } = await import('../../services/sandboxKeys')
const { sandboxService } = await import('../../services/sandbox')
const { setExecutorForTests, systemCaller } = await import('../../services/executor')
const { withLogin, proofFor, provedOf } = await import('../../services/login/context')
const { login, proverForTests, setLoginForTests } = await import('../../services/login/index')
const { LoginDownError } = await import('../../services/login/client')
const { createLoginCore } = await import('../../services/login/core')
const { ExecutorError } = await import('../../services/executor/errors')
const { peek } = await import('../../services/login/seal')
const { createToken, listTokens } = await import('../../services/tokens')
const { createCreatorToken } = await import('../helpers/creatorToken')
const { addSshKey } = await import('../../services/sshKeys')
import type { Principal } from '../../services/principal'

const ANN = 'ann@example.com'
const ADMIN = { sub: 'admin', role: 'admin', via: 'admin-token' } as const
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

describe("the keys' statement the executor does not take", () => {
  const doing: Record<string, () => Promise<unknown>> = {
    'sandbox.create': () => sandboxService.createSandbox(ADMIN, { rawName: 'new', owner: ANN, innerStack: false }),
    'sandbox.setAuthorizedKeys': () => refreshSshKeys(ADMIN, 'p9m-a', ANN),
    'sandbox.addExtraKey': () => addSandboxKey(ADMIN, 'p9m-a', ANN, KEY),
  }
  /** Refuses the operation this often; each statement it was given */
  function refusing(op: string, times: number, rule: string): string[] {
    const given: string[] = []
    setExecutorForTests({ call: async (_c: unknown, o: string, a: Record<string, string>) => {
      if (o === op && given.push(a.ownerKeys) <= times) throw new ExecutorError(403, rule)
      return o === 'sandbox.create' ? { ...MADE, name: `p9m-${a.rawName}` } : {}
    } } as never)
    return given
  }
  /** Each statement another text */
  const numbered = () => {
    let n = 0
    setLoginForTests({ ...usual!, call: (async (o: string, a: never) => o === 'sshKeys.signed' ? `{"lines":[],"n":${++n}}.${'A'.repeat(86)}` : usual!.call(o as never, a)) as never })
  }

  for (const [op, run] of Object.entries(doing)) {
    it(`${op}: is asked for anew, once (p9m-login started again meanwhile, or it waited too long)`, async () => {
      for (const rule of ['ownerKeys: signature', 'ownerKeys: expired']) {
        numbered()
        const given = refusing(op, 1, rule)
        await run()
        expect(given, rule).toHaveLength(2)
        expect(given[0]).not.toBe(given[1])
      }
    })
    it(`${op}: refused again, sign-in is not available now (503)`, async () => {
      numbered()
      const given = refusing(op, 9, 'ownerKeys: signature')
      await expect(run()).rejects.toBeInstanceOf(LoginDownError)
      expect(given).toHaveLength(2)
    })
    it(`${op}: another refusal is not asked again`, async () => {
      numbered()
      const given = refusing(op, 9, "ownerKeys: another owner's")
      await expect(run()).rejects.toMatchObject({ status: 403 })
      expect(given).toHaveLength(1)
    })
  }
})

it('a create sent again, and its key taken away meanwhile: the sandbox gets the keys as they are now', async () => {
  const lists = [[], [KEY], []]
  setLoginForTests({ ...usual!, call: (async (o: string, a: never) => o === 'sshKeys.signed' ? `${JSON.stringify({ lines: lists.shift() ?? [] })}.${'A'.repeat(86)}` : usual!.call(o as never, a)) as never })
  const given: string[] = []
  setExecutorForTests({ call: async (_c: unknown, o: string, a: Record<string, string>) => {
    if (a.ownerKeys) given.push(`${o} ${JSON.parse(a.ownerKeys.slice(0, -87)).lines.length}`)
    if (o === 'sandbox.create' && given.length === 1) throw new ExecutorError(403, 'ownerKeys: expired')
    return o === 'sandbox.create' ? { ...MADE, name: 'p9m-new' } : {}
  } } as never)
  await sandboxService.createSandbox(ADMIN, { rawName: 'new', owner: ANN, innerStack: false })
  expect(given).toEqual(['sandbox.create 0', 'sandbox.create 1', 'sandbox.setAuthorizedKeys 0'])
})

it("a create whose owner's keys cannot be asked for again after it: the key watch looks at it", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-keys-late-')), dir = path.join(root, ANN, 'p9m-late')
  vi.stubEnv('SANDBOXES_DIR', root)
  const watch = createKeyWatch()
  await watch.runOnce() // its look at every sandbox is over
  let asked = 0
  setLoginForTests({ ...usual!, call: (async (o: string, a: never) => { if (o === 'sshKeys.signed' && ++asked === 2) throw new Error('away'); return usual!.call(o as never, a) }) as never })
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'docker-compose.yml'), `services:\n  sandbox:\n    labels:\n      p9m.ssh: "true"\n      p9m.owner: "${ANN}"\n`)
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  try { await sandboxService.createSandbox(ADMIN, { rawName: 'late', owner: ANN, innerStack: false }) } finally { errors.mockRestore() }
  await watch.runOnce()
  expect(calls.filter(c => c[0] === 'sandbox.setAuthorizedKeys').map(c => [c[1].name, c[1].onlyRemove])).toEqual([['p9m-late', true]])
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
  it('its list cannot be written: tried a few times, then the sandbox is made all the same, and the log says so', async () => {
    const add = vi.fn(async () => { throw new LoginDownError() })
    but('tokens.addSandbox', add)
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.useFakeTimers({ toFake: ['setTimeout'] })
    try {
      const made = as(createCreatorToken(ANN).token, create)
      await vi.runAllTimersAsync()
      expect((await made).name).toBe('p9m-new')
      expect(errors.mock.calls.flat().join(' ')).toContain('p9m-new')
    } finally { errors.mockRestore(); vi.useRealTimers() }
    expect(add).toHaveBeenCalledTimes(4)
  })
  it('refused for another reason: not tried again', async () => {
    const add = vi.fn(async () => { throw new Error('no') })
    but('tokens.addSandbox', add)
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    try { await as(createCreatorToken(ANN).token, create) } finally { errors.mockRestore() }
    expect(add).toHaveBeenCalledTimes(1)
  })
  // Its key is new then: it takes no proof from before
  it('p9m-login started again during the create, and away for a moment: the sandbox is on the list', async () => {
    let running: { call: (o: never, a: never) => Promise<unknown> } = createLoginCore(), away = 1
    setLoginForTests({ ...usual!, call: (async (o: string, a: never) => {
      if (o === 'tokens.addSandbox' && away-- > 0) throw new LoginDownError()
      return running.call(o as never, a)
    }) as never })
    setExecutorForTests({ call: async (_c: unknown, op: string, a: Record<string, unknown>) => { if (op !== 'sandbox.create') return {}; running = createLoginCore(); return { ...MADE, name: `p9m-${a.rawName}` } } } as never)
    const { token, info } = createCreatorToken(ANN)
    vi.useFakeTimers({ toFake: ['setTimeout'] })
    try {
      const made = as(token, create)
      await vi.runAllTimersAsync()
      await made
    } finally { vi.useRealTimers() }
    expect(listTokens().find(t => t.id === info.id)!.sandboxes).toEqual(['p9m-new'])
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
