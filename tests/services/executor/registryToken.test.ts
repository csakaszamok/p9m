import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { recordTokens } from '../../../services/executor/audit'
import { checked } from '../../../services/executor/checks'
import { createInProcessExecutor } from '../../../services/executor/inProcess'
import type { OpIn, RegistryUsage } from '../../../services/executor/ops'
import { ensureRegistryKey } from '../../../services/executor/registryKey'
import { createRegistryToken, issueToken } from '../../../services/executor/registryToken'
import type { Caller } from '../../../services/executor/types'
import { hashPassword, verifyPassword } from '../../../services/passwordHash'
import { tempAuditLog } from '../../helpers/auditLog'
import { appFiles, importGraph, ROOT } from '../../helpers/importGraph'

/** Ann has shop and blog, Bob has bobs */
const OWNERS: Record<string, string> = { 'p9m-shop': 'ann@x.test', 'p9m-blog': 'ann@x.test', 'p9m-bobs': 'bob@x.test', 'p9m-boss': 'admin' }
const ownerOf = (n: string) => OWNERS[n] ?? null
const SYSTEM: Caller = { sub: 'system', role: 'system', via: 'system', task: 'registry' }
const ADMIN: Caller = { sub: 'admin', role: 'admin', via: 'admin-token' }
const ANN: Caller = { sub: 'ann@x.test', role: 'user', via: 'token', tokenId: 't1' }
const FOR_SHOP: Caller = { ...ANN, tokenId: 't2', sandbox: 'p9m-shop' }
const CREATOR: Caller = { ...ANN, tokenId: 't3', creator: ['p9m-shop'] }
type Ask = OpIn<'registry.token'>
type Action = Ask['want'][number]['actions'][number]
const ALL: Action[] = ['pull', 'push', 'delete']
const want = (repo: string, ...actions: Action[]) => [{ repo, actions }]
const given = (repo: string, ...actions: Action[]) => [{ type: 'repository', name: repo, actions }]

const ROOM: RegistryUsage = { used: 5, loose: 0, limit: 10, full: null }
const FULL: RegistryUsage = { used: 12, loose: 3, limit: 10, full: 'images' }

/** hashes: a user's stored hash; clock: ms. verify: right when the password is the hash's text after `is:` */
function setup(over: Partial<Parameters<typeof createRegistryToken>[0]> = {}) {
  const hashes: Record<string, string> = { shop: 'is:right', bobs: 'is:bobs-own' }
  const clock = { ms: 1000 }
  const verify = vi.fn(async (password: string, stored: string) => stored === `is:${password}`)
  const handler = createRegistryToken({ ownerOf, hashOf: u => hashes[u] ?? null, verify, now: () => clock.ms, usage: async () => ROOM, ...over })
  const exec = checked(createInProcessExecutor({ 'registry.token': handler }), { ownerOf })
  const ask = (caller: Caller, args: Ask) => exec.call(caller, 'registry.token', args)
  const access = async (caller: Caller, args: Ask) => { const out = await ask(caller, args); return 'refused' in out ? out.refused : out.access }
  /** docker login with a sandbox's password: what comes of it */
  const login = async (user: string, password: string) => { const out = await ask(SYSTEM, { want: [], password: { user, password } }); return 'refused' in out ? out.refused : out.who }
  return { hashes, clock, verify, handler, ask, access, login }
}
const payloadOf = (token: string) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()) as Record<string, unknown>

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs() })

describe('registry.token: who gets what', () => {
  it.each(['push', 'delete'] as const)('a system call without a password does not get %s', async action => {
    const s = setup()
    await expect(s.ask(SYSTEM, { want: want('shop/todo', 'pull', action) })).rejects.toMatchObject({ status: 403, message: expect.stringContaining('without a password it may only pull') })
    // Nor from the operation itself, should the checks before it ever let that through
    expect(await s.handler(SYSTEM, { want: want('shop/todo', 'pull', action), public: ['shop/todo'] })).toMatchObject({ who: 'system', access: given('shop/todo', 'pull') })
    expect(await s.handler(SYSTEM, { want: want('shop/todo', action) })).toMatchObject({ access: [] })
  })
  it("nor the catalog; the admin's proof does", async () => {
    const s = setup()
    await expect(s.ask(SYSTEM, { want: [], catalog: true })).rejects.toMatchObject({ status: 403 })
    expect(await s.handler(SYSTEM, { want: [], catalog: true })).toMatchObject({ access: [] })
    const catalog = [{ type: 'registry', name: 'catalog', actions: ['*'] }]
    expect(await s.access(ADMIN, { want: [], catalog: true })).toEqual(catalog)
    expect(await s.access({ sub: 'boss@x.test', role: 'admin', via: 'session' }, { want: [], catalog: true })).toEqual(catalog)
    for (const c of [ANN, FOR_SHOP]) expect(await s.access(c, { want: [], catalog: true })).toEqual([])
    expect(await s.access(SYSTEM, { want: [], catalog: true, password: { user: 'shop', password: 'right' } })).toEqual([])
  })
  it('a system call may pull: the scan of a pushed image, a stranger from what the web calls public', async () => {
    expect(await setup().access(SYSTEM, { want: want('shop/todo', 'pull') })).toEqual(given('shop/todo', 'pull'))
  })
  it("a right password: push into its own namespace, not into another's, never delete", async () => {
    const s = setup(), password = { user: 'shop', password: 'right' }
    expect(await s.ask(SYSTEM, { want: want('shop/todo', ...ALL), password })).toMatchObject({ who: 'sandbox', access: given('shop/todo', 'pull', 'push') })
    for (const repo of ['bobs/x', 'blog/x', 'shopping/x', 'shop-x/y', 'nobody/x']) expect(await s.access(SYSTEM, { want: want(repo, ...ALL), password }), repo).toEqual([])
    expect(await s.access(SYSTEM, { want: want('shop/todo', ...ALL), password: { user: 'shop', password: 'wrong' } })).toBe('password')
  })
  it('a repository named public gives a stranger pull, never push', async () => {
    const s = setup(), isPublic = { public: ['bobs/site'] }
    for (const [caller, more] of [[ANN, {}], [FOR_SHOP, {}], [SYSTEM, { password: { user: 'shop', password: 'right' } }]] as const) {
      expect(await s.access(caller, { want: want('bobs/site', ...ALL), ...isPublic, ...more })).toEqual(given('bobs/site', 'pull'))
      expect(await s.access(caller, { want: want('bobs/other', ...ALL), ...isPublic, ...more })).toEqual([])
    }
  })
  it("a user's proof: everything of their own sandboxes, nothing of another's or of no sandbox's", async () => {
    const s = setup()
    expect(await s.ask(ANN, { want: [...want('shop/a', ...ALL), ...want('blog/b', 'push'), ...want('bobs/c', ...ALL), ...want('nobody/d', ...ALL)] }))
      .toMatchObject({ who: 'owner', access: [...given('shop/a', ...ALL), ...given('blog/b', 'push')] })
    expect(await s.ask(ADMIN, { want: [...want('bobs/c', ...ALL), ...want('nobody/d', 'pull')] })).toMatchObject({ who: 'admin', access: [...given('bobs/c', ...ALL), ...given('nobody/d', 'pull')] })
  })
  it('a token for one sandbox pushes to that one only; a creator token gets nothing', async () => {
    const s = setup()
    expect(await s.ask(FOR_SHOP, { want: [...want('shop/a', 'push'), ...want('blog/b', ...ALL)] })).toMatchObject({ who: 'sandbox', access: given('shop/a', 'push') })
    await expect(s.ask(CREATOR, { want: want('shop/a', 'pull') })).rejects.toMatchObject({ status: 403, message: expect.stringContaining('no registry credential') })
  })
  it("an admin's limited token has the admin's role in its proof, and none of their rights", async () => {
    const s = setup(), limited: Caller = { sub: 'admin', role: 'admin', via: 'token', tokenId: 't4', sandbox: 'p9m-boss' }
    expect(await s.ask(limited, { want: [...want('boss/a', 'push'), ...want('bobs/b', ...ALL)], catalog: true })).toMatchObject({ who: 'sandbox', access: given('boss/a', 'push') })
    await expect(s.ask({ ...limited, sandbox: undefined, creator: ['p9m-boss'] }, { want: want('boss/a', 'pull'), catalog: true })).rejects.toMatchObject({ status: 403 })
  })
  it('a password beside a proof is refused: whose call would it be', async () => {
    await expect(setup().ask(ANN, { want: [], password: { user: 'shop', password: 'right' } })).rejects.toMatchObject({ status: 400 })
  })
  it('the shape: a repository, twenty at most, a user name and a password of a size', async () => {
    const s = setup()
    const bad: unknown[] = [
      { want: want('Shop/x', 'pull') }, { want: want('/x', 'pull') }, { want: want('shop/', 'pull') }, { want: want(`shop/${'x'.repeat(251)}`, 'pull') }, { want: want('shop/x:1', 'pull') },
      { want: Array(21).fill(want('shop/x', 'pull')[0]) }, { want: [{ repo: 'shop/x', actions: ['*'] }] }, { want: [], catalog: false }, { want: [], subject: 'admin' },
      { want: [], password: { user: 'Shop', password: 'x' } }, { want: [], password: { user: 'shop', password: 'x'.repeat(201) } }, { want: [], public: ['*'] }, {},
    ]
    for (const args of bad) await expect(s.ask(SYSTEM, args as Ask), JSON.stringify(args).slice(0, 80)).rejects.toMatchObject({ status: 400 })
    expect(await s.access(SYSTEM, { want: want('shop/team.x/a__b/c--d', 'pull') })).toHaveLength(1)
  })
})

describe('registry.token: wrong passwords', () => {
  const wrong = async (s: ReturnType<typeof setup>, n: number, user = 'shop') => { for (let i = 0; i < n; i++) expect(await s.login(user, `no${i}`)).toBe('password') }

  it('the 11th wrong password in a minute is "too many", also a right one never seen; another sandbox is not touched', async () => {
    const s = setup()
    await wrong(s, 10)
    expect(await s.login('shop', 'no')).toBe('too many')
    expect(await s.login('shop', 'right')).toBe('too many')
    expect(s.verify).toHaveBeenCalledTimes(10)
    expect(await s.login('bobs', 'bobs-own')).toBe('sandbox')
    s.clock.ms += 59_000
    expect(await s.login('shop', 'right')).toBe('too many')
    s.clock.ms += 1_000
    expect(await s.login('shop', 'right')).toBe('sandbox')
  })
  it('a right one does not count', async () => {
    const s = setup()
    await wrong(s, 5)
    for (let i = 0; i < 20; i++) expect(await s.login('shop', 'right')).toBe('sandbox')
    await wrong(s, 5)
    expect(await s.login('shop', 'no')).toBe('too many')
  })
  it('one that was right before passes also while it is "too many", without a hash comparison: nobody outside can keep an owner from pushing', async () => {
    const s = setup()
    expect(await s.login('shop', 'right')).toBe('sandbox')
    await wrong(s, 10)
    s.verify.mockClear()
    expect(await s.access(SYSTEM, { want: want('shop/todo', 'push'), password: { user: 'shop', password: 'right' } })).toEqual(given('shop/todo', 'push'))
    expect(s.verify).not.toHaveBeenCalled()
    // Its sandbox's only, and not a word more or less
    for (const [user, password] of [['shop', 'right '], ['shop', 'righ']]) expect(await s.login(user, password)).toBe('too many')
    expect(await s.login('bobs', 'right')).toBe('password')
  })
  it('a password that was changed or removed since is forgotten', async () => {
    const s = setup()
    expect(await s.login('shop', 'right')).toBe('sandbox')
    s.hashes.shop = 'is:new'
    expect(await s.login('shop', 'right')).toBe('password')
    expect(await s.login('shop', 'new')).toBe('sandbox')
    await wrong(s, 9)
    delete s.hashes.shop
    expect(await s.login('shop', 'new')).toBe('too many')
    // The hash of before again (a folder put back): what was forgotten stays so
    s.hashes.shop = 'is:new'
    expect(await s.login('shop', 'new')).toBe('too many')
  })
  it('a password changed while its hash was compared is not kept as a right one', async () => {
    const s = setup()
    s.verify.mockImplementationOnce(async () => { s.hashes.shop = 'is:new'; return true })
    await s.login('shop', 'right')
    expect(await s.login('shop', 'right')).toBe('password')
  })
  it('an unknown user answers as a wrong password does: the same work, the same count', async () => {
    const s = setup()
    await wrong(s, 10, 'nobody')
    expect(s.verify).toHaveBeenCalledTimes(10)
    expect(await s.login('nobody', 'x')).toBe('too many')
    // With the real comparison: nothing passes for a user who has none
    expect(await createRegistryToken({ ownerOf, hashOf: () => null, verify: verifyPassword })(SYSTEM, { want: [], password: { user: 'nobody', password: '' } })).toEqual({ refused: 'password' })
  })
  it('names that are no sandbox\'s have a lane of their own: a flood of them keeps no owner out', async () => {
    const running = { real: 0, nobody: 0 }, most = { real: 0, nobody: 0 }
    const s = setup({ verify: async (password, stored) => {
      const kind = stored.startsWith('is:') ? 'real' : 'nobody'
      most[kind] = Math.max(most[kind], ++running[kind])
      await new Promise(r => setTimeout(r, 10))
      running[kind]--
      return stored === `is:${password}`
    } })
    const flood = Array.from({ length: 300 }, (_, i) => s.login(`made-up-${i}`, 'x'))
    expect(await Promise.all([s.login('shop', 'right'), s.login('bobs', 'bobs-own')])).toEqual(['sandbox', 'sandbox'])
    // Every name's first wrong password has the answer a sandbox's has, also with no place left for a comparison
    expect(new Set(await Promise.all(flood))).toEqual(new Set(['password']))
    expect(most.nobody).toBe(1)
    expect(most.real).toBeLessThanOrEqual(3)
  })
  it('a full queue of real names answers a made-up one as it answers a real one', async () => {
    let go = () => {}
    const gate = new Promise<void>(r => { go = r })
    const s = setup({ hashOf: u => u.startsWith('made-up') ? null : 'is:right', verify: async () => { await gate; return false } })
    const waiting = Array.from({ length: 40 }, (_, i) => s.login(`real${i}`, 'x'))
    await new Promise(r => setTimeout(r, 20))
    expect(await Promise.all([s.login('real40', 'x'), s.login('made-up', 'x')])).toEqual(['too many', 'too many'])
    go()
    expect(new Set(await Promise.all(waiting))).toEqual(new Set(['password']))
  })
  it('30 right logins at once for one sandbox: one comparison, and all are in', async () => {
    const s = setup({}), many = await Promise.all(Array.from({ length: 30 }, () => s.login('shop', 'right')))
    expect(new Set(many)).toEqual(new Set(['sandbox']))
    expect(s.verify).toHaveBeenCalledTimes(1)
    // 30 times the same wrong one is one wrong password; nine more are tried
    expect(new Set(await Promise.all(Array.from({ length: 30 }, () => s.login('bobs', 'x'))))).toEqual(new Set(['password']))
    await wrong(s, 9, 'bobs')
    expect(await s.login('bobs', 'bobs-own')).toBe('too many')
  })
  it('the minute is not the wall clock\'s, which may be set back or forward', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
    const handler = createRegistryToken({ ownerOf, hashOf: () => 'is:right', verify: async (p, s) => s === `is:${p}` })
    const login = (password: string) => handler(SYSTEM, { want: [], password: { user: 'shop', password } })
    for (let i = 0; i < 10; i++) await login(`no${i}`)
    vi.mocked(Date.now).mockReturnValue(9_000_000)
    expect(await login('right')).toEqual({ refused: 'too many' })
  })
  it('one comparison at a time for a sandbox, four in all; those who wait are not more than the limit allows', async () => {
    let now = 0, most = 0
    const perUser = new Map<string, number>()
    const s = setup({ verify: async (_p, _stored) => { now++; most = Math.max(most, now); await new Promise(r => setTimeout(r, 5)); now--; return false }, hashOf: u => u.startsWith('u') ? null : 'is:right' })
    const users = ['shop', 'bobs', 'blog', 'boss', 'u1', 'u2']
    const all = await Promise.all(users.flatMap(u => Array.from({ length: 12 }, async (_, i) => { const r = await s.login(u, `no${i}`); if (r === 'password') perUser.set(u, (perUser.get(u) ?? 0) + 1); return r })))
    expect(most).toBe(4)
    // All asked at once: not all are compared because none had failed yet
    expect([...perUser.values()].every(n => n <= 10)).toBe(true)
    expect(all.filter(r => r === 'too many').length).toBeGreaterThanOrEqual(12)
    let one = 0, oneMost = 0
    const t = setup({ verify: async () => { one++; oneMost = Math.max(oneMost, one); await new Promise(r => setTimeout(r, 2)); one--; return false } })
    await Promise.all(Array.from({ length: 8 }, (_, i) => t.login('shop', `no${i}`)))
    expect(oneMost).toBe(1)
  })
  it('a push asks for several tokens at once: one comparison is enough for all', async () => {
    const s = setup({})
    expect(new Set(await Promise.all(Array.from({ length: 8 }, () => s.login('shop', 'right'))))).toEqual(new Set(['sandbox']))
    expect(s.verify).toHaveBeenCalledTimes(1)
  })
  it('a flood of one sandbox\'s wrong passwords does not queue without end', async () => {
    const s = setup({ verify: async () => { await new Promise(r => setTimeout(r, 2)); return false } })
    const before = Date.now()
    const all = await Promise.all(Array.from({ length: 500 }, (_, i) => s.login('shop', `no${i}`)))
    expect(all.filter(r => r === 'password').length).toBeLessThanOrEqual(10)
    expect(Date.now() - before).toBeLessThan(3000)
    expect(await s.login('bobs', 'x')).toBe('password')
  })
})

describe('the token', () => {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-registry-token-'))
  afterAll(() => fs.rmSync(top, { recursive: true, force: true }))

  it("the token's signature is right by the certificate the executor wrote, and it says what docker-compose.yml has the registry ask for (Node's crypto; tests/registry.sh has the registry)", async () => {
    vi.stubEnv('HOST_DOMAIN', 'p9m.test')
    const dirs = { key: path.join(top, 'key'), cert: path.join(top, 'cert') }
    const { kid } = ensureRegistryKey(dirs)
    const s = setup({ key: () => ensureRegistryKey(dirs) })
    const out = await s.ask(ANN, { want: want('shop/todo', 'pull', 'push') })
    if ('refused' in out) throw new Error(out.refused)
    const [head, body, signature] = out.token.split('.')
    const cert = new crypto.X509Certificate(fs.readFileSync(path.join(dirs.cert, 'registry-auth.crt')))
    // As docker-compose.yml sets the registry up: the certificate, the issuer, the service
    expect(crypto.verify('RSA-SHA256', Buffer.from(`${head}.${body}`), cert.publicKey, Buffer.from(signature, 'base64url'))).toBe(true)
    expect(JSON.parse(Buffer.from(head, 'base64url').toString())).toEqual({ typ: 'JWT', alg: 'RS256', kid })
    const p = payloadOf(out.token), now = Date.now() / 1000
    expect(p).toMatchObject({ iss: 'p9m', aud: 'registry.p9m.test', sub: 'ann@x.test', access: given('shop/todo', 'pull', 'push') })
    expect((p.exp as number) - (p.iat as number)).toBe(300)
    expect(Math.abs((p.iat as number) - now)).toBeLessThan(60)
    expect(p.nbf as number).toBeLessThan(now)
  })
  it('its subject, which the registry tells with a push, is who asked', async () => {
    const s = setup()
    const sub = async (c: Caller, more: Partial<Ask> = {}) => { const out = await s.ask(c, { want: [], ...more }); return 'token' in out ? payloadOf(out.token).sub : out.refused }
    expect([await sub(ADMIN), await sub(ANN), await sub(FOR_SHOP), await sub(SYSTEM), await sub(SYSTEM, { password: { user: 'shop', password: 'right' } })]).toEqual(['admin', 'ann@x.test', 'shop', 'p9m', 'shop'])
  })
  it('says for which sandbox it was given: its password, or a token limited to it; no other one does', async () => {
    const s = setup()
    const of = async (c: Caller, more: Partial<Ask> = {}) => { const out = await s.ask(c, { want: [], ...more }); return 'token' in out ? payloadOf(out.token).p9m_sandbox : out.refused }
    expect([await of(SYSTEM, { password: { user: 'shop', password: 'right' } }), await of(FOR_SHOP)]).toEqual(['p9m-shop', 'p9m-shop'])
    expect([await of(ADMIN), await of(ANN), await of(SYSTEM)]).toEqual([undefined, undefined, undefined])
  })
  it('holds for five minutes from when it was made', () => {
    expect(payloadOf(issueToken('x', [], 1_000_000_000))).toMatchObject({ iat: 1_000_000, exp: 1_000_300 })
  })
})

describe('a sandbox that has as much in the registry as it may', () => {
  const full = () => { const usage = vi.fn(async (raw: string) => raw === 'shop' ? FULL : ROOM); return { ...setup({ usage }), usage } }
  const password = { user: 'shop', password: 'right' }
  it('pushes nothing more, whoever asks: its owner, a token, its password, the admin', async () => {
    const s = full(), refused = { refused: 'full', repo: 'shop/todo', ...FULL }
    for (const c of [ANN, FOR_SHOP, ADMIN]) expect(await s.ask(c, { want: want('shop/todo', 'pull', 'push') }), c.role).toEqual(refused)
    expect(await s.ask(SYSTEM, { want: want('shop/todo', 'pull', 'push'), password })).toEqual(refused)
    // With another image that may be pushed, too
    expect(await s.ask(ANN, { want: [...want('blog/a', 'push'), ...want('shop/todo', 'push')] })).toEqual(refused)
  })
  it('pulls and deletes go on, and its owner signs in and pushes to the others', async () => {
    const s = full()
    expect(await s.access(ANN, { want: want('shop/todo', 'pull', 'delete') })).toEqual(given('shop/todo', 'pull', 'delete'))
    expect(await s.access(SYSTEM, { want: want('shop/todo', 'pull'), password })).toEqual(given('shop/todo', 'pull'))
    expect(await s.login('shop', 'right')).toBe('sandbox')
    expect(s.usage).not.toHaveBeenCalled()
    expect(await s.access(ANN, { want: want('blog/a', 'push') })).toEqual(given('blog/a', 'push'))
  })
  it('is counted only for who may push there, once for all of its images', async () => {
    const s = full()
    expect(await s.access({ ...ANN, sub: 'bob@x.test' }, { want: want('shop/todo', 'pull', 'push') })).toEqual([])
    expect(await s.access(SYSTEM, { want: want('shop/todo', 'push'), password: { user: 'shop', password: 'wrong' } })).toBe('password')
    expect(s.usage).not.toHaveBeenCalled()
    await s.ask(ANN, { want: [...want('blog/a', 'push'), ...want('blog/b', 'push')] })
    expect(s.usage.mock.calls).toEqual([['blog']])
  })
  it('a name that is no sandbox (any more): only the admin may push there, without a limit', async () => {
    const s = full()
    expect(await s.access(ADMIN, { want: want('gone/a', 'push') })).toEqual(given('gone/a', 'push'))
    expect(s.usage).not.toHaveBeenCalled()
  })
  it('still being counted: not refused, the web asks again; nothing for the audit log', async () => {
    const log = tempAuditLog()
    try {
      const handler = recordTokens(setup({ usage: async () => null }).handler, { ownerOf })
      for (const [c, p] of [[ANN, {}], [SYSTEM, { password }]] as const) expect(await handler(c, { want: want('shop/todo', 'push'), ...p })).toEqual({ refused: 'counting', repo: 'shop/todo' })
      expect(await log.events()).toEqual([])
    } finally { log.close() }
  })
  it('one that cannot be counted: no push; without a limit nothing is counted', async () => {
    vi.stubEnv('REGISTRY_DATA_DIR', path.join(os.tmpdir(), 'p9m-no-registry-here'))
    const handler = createRegistryToken({ ownerOf })
    await expect(handler(ANN, { want: want('shop/todo', 'push') })).rejects.toThrow("the registry's storage cannot be read")
    vi.stubEnv('SANDBOX_REGISTRY', '0')
    expect(await handler(ANN, { want: want('shop/todo', 'push') })).toMatchObject({ access: given('shop/todo', 'push') })
  })
})

describe("the executor's audit log", () => {
  let log: ReturnType<typeof tempAuditLog>
  beforeEach(() => { log = tempAuditLog() })
  afterEach(() => log.close())

  it('push and delete tokens and refusals; no pull token, and no password', async () => {
    const s = setup(), handler = recordTokens(s.handler, { ownerOf })
    await handler(SYSTEM, { want: want('shop/todo', 'pull') })
    await handler(ANN, { want: want('shop/todo', 'pull') })
    await handler(ANN, { want: [] })
    await handler(ANN, { want: [...want('shop/todo', ...ALL), ...want('shop/b', 'pull')] }, { requestId: 'r1' })
    await handler(SYSTEM, { want: want('shop/todo', 'push'), password: { user: 'shop', password: 'right' } })
    await handler(SYSTEM, { want: want('shop/todo', 'push'), password: { user: 'shop', password: 'hunter2' } })
    await handler(SYSTEM, { want: [], password: { user: 'secret-as-user', password: 'hunter2' } })
    const evs = await log.events()
    expect(evs.map(e => [e.action, e.outcome, e.status, e.actor, e.detail])).toEqual([
      ['executor.registry.token', 'ok', 200, { sub: 'ann@x.test', role: 'user', via: 'token', token_id: 't1' }, { repository: 'shop/todo', actions: 'pull,push,delete' }],
      ['executor.registry.token', 'ok', 200, { sub: 'ann@x.test', via: 'registry-password', scope: 'p9m-shop' }, { repository: 'shop/todo', actions: 'push' }],
      ['executor.registry.token', 'denied', 401, { sub: 'shop', via: 'registry-password' }, { refused: 'password' }],
      ['executor.registry.token', 'denied', 401, { sub: 'anonymous' }, { refused: 'password' }],
    ])
    expect(evs[0].request).toBe('r1')
    expect(await log.text()).not.toMatch(/hunter2|secret-as-user/)
  })
  it('a push refused because the sandbox is full: failed, with who asked', async () => {
    const handler = recordTokens(setup({ usage: async () => FULL }).handler, { ownerOf })
    await handler(ANN, { want: want('shop/todo', 'pull', 'push') })
    await handler(SYSTEM, { want: want('shop/todo', 'push'), password: { user: 'shop', password: 'right' } })
    const detail = { refused: 'full', repository: 'shop/todo' }
    expect((await log.events()).map(e => [e.action, e.outcome, e.status, e.actor, e.detail])).toEqual([
      ['executor.registry.token', 'failed', 413, { sub: 'ann@x.test', role: 'user', via: 'token', token_id: 't1' }, detail],
      ['executor.registry.token', 'failed', 413, { sub: 'ann@x.test', via: 'registry-password', scope: 'p9m-shop' }, detail],
    ])
  })
  it('wrong passwords do not fill it: counted, not written one by one', async () => {
    const asked = vi.fn(ownerOf), s = setup(), handler = recordTokens(s.handler, { ownerOf: asked })
    for (let i = 0; i < 40; i++) await handler(SYSTEM, { want: [], password: { user: `made-up-${i}`, password: 'x' } })
    expect(await log.events()).toHaveLength(30)
    // Whose it is takes a look through all folders for a name that is no sandbox's: only for what is written
    expect(asked).toHaveBeenCalledTimes(30)
  })
})

it('no file of the web reads registry.hash or signs a token', { timeout: 60_000 }, () => {
  const OWN = ['services/executor/registryKey.ts', 'services/executor/registryToken.ts', 'services/registryPasswords.ts', 'services/passwordHash.ts']
  const web = importGraph(['server.ts', 'routes/**'], { cut: ['services/executor/**'] })
  expect(web.filter(e => e.to !== null && OWN.includes(e.to)).map(e => `${e.from} -> ${e.to}`)).toEqual([])
  const text = (f: string) => fs.readFileSync(path.join(ROOT, f), 'utf8')
  // Who names the file: what makes it, what gets it on the disk, what reads it, and what closes it to the web
  expect(appFiles().filter(f => text(f).includes('registry.hash')).sort()).toEqual(['services/executor/pool/give.ts', 'services/executor/sandboxOps.ts', 'services/registryPasswords.ts', 'services/webUser.ts'])
  expect(appFiles().filter(f => /RS256|registry-auth\.key/.test(text(f))).sort()).toEqual(['services/executor/registryKey.ts', 'services/executor/registryToken.ts', 'services/webData.ts'])
})

it('with the real hash: a right password, and a wrong one', async () => {
  const stored = await hashPassword('s3cret')
  const handler = createRegistryToken({ ownerOf, hashOf: u => u === 'shop' ? stored : null, usage: async () => ROOM })
  expect(await handler(SYSTEM, { want: want('shop/a', 'push'), password: { user: 'shop', password: 's3cret' } })).toMatchObject({ who: 'sandbox', access: given('shop/a', 'push') })
  expect(await handler(SYSTEM, { want: [], password: { user: 'shop', password: 's3cret!' } })).toEqual({ refused: 'password' })
})
