import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import http from 'node:http'
import { createSocketExecutor } from '../../../services/executor/client'
import { ExecutorError } from '../../../services/executor/errors'
import { systemCaller } from '../../../services/executor/index'
import type { Executor } from '../../../services/executor/ops'
import { proofCheck, type ProofCheck } from '../../../services/executor/proof'
import { createRegistryToken } from '../../../services/executor/registryToken'
import { startExecutorServer, type CallRecord } from '../../../services/executor/server'
import type { Caller } from '../../../services/executor/types'
import { LoginDownError } from '../../../services/login/client'
import { withLogin } from '../../../services/login/context'
import { setLoginForTests } from '../../../services/login/index'
import type { LoginOps } from '../../../services/login/ops'
import { newKeyPair, signKeys, signProof } from '../../../services/login/seal'
import { ownerKeysOf, refreshSshKeys } from '../../../services/sandboxKeys'
import { setExecutorForTests } from '../../../services/executor/index'
import { testSocket } from '../../helpers/testSocket'

/** The web's client, the executor's server, and between them a login service whose clock and key a test turns */
const ANN: Caller = { sub: 'ann@x.test', role: 'user', via: 'session' }
let key = newKeyPair(), seen: ReturnType<typeof newKeyPair> | null = null
let ends = false, sshKeys: string[] = []
const asked: string[] = []
const closers: Array<() => Promise<void>> = []
let errors: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  key = newKeyPair(); seen = null; ends = false; sshKeys = []; asked.length = 0
  errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  setLoginForTests({
    call: async (op: string, a: unknown) => {
      asked.push(op)
      if (op === 'sshKeys.signed') return signKeys((a as { owner: string }).owner, sshKeys, key.privateKey)
      if (op !== 'prove') throw new Error(`not in this test: ${op}`)
      if (ends) return { signedIn: false }
      return { signedIn: true, proof: signProof(ANN as never, key.privateKey), principal: { ...ANN }, session: { exp: 0, idleLeft: null } } as LoginOps['prove']['out']
    },
  } as never)
})
afterEach(async () => { vi.useRealTimers(); errors.mockRestore(); setLoginForTests(null); setExecutorForTests(null); while (closers.length) await closers.pop()!() })

async function setup(more: Partial<Executor> = {}, proofs: ProofCheck = proofCheck({ keyFile: 'k', stat: () => (seen ?? key).publicPem, read: () => (seen ?? key).publicPem })) {
  const inner = { call: vi.fn(async () => ({ ok: 1 })), shell: vi.fn(), download: vi.fn(), upload: vi.fn(async () => {}), ...more } as unknown as Executor
  const calls: CallRecord[] = []
  const path = testSocket()
  const server = await startExecutorServer({ path, exec: inner, maxUpload: 1000, proofs, onCall: e => calls.push(e) })
  closers.push(() => server.close())
  return { inner, calls, path, exec: createSocketExecutor({ path }) }
}
const signedIn = <T>(fn: () => Promise<T>) => withLogin({ session: 's' }, fn)

describe('what a call carries', () => {
  it("a user's: their proof and no principal; a system task's: its principal, and the login service is not asked", async () => {
    const heads: http.IncomingHttpHeaders[] = []
    const path = testSocket()
    const server = http.createServer((req, res) => { heads.push(req.headers); req.resume(); res.end('null') })
    await new Promise<void>(r => server.listen(path, r))
    closers.push(() => new Promise(r => { server.close(() => r()); server.closeAllConnections() }))
    const exec = createSocketExecutor({ path })
    await exec.call(systemCaller('wake'), 'sandbox.wake', { name: 'p9m-a' })
    expect(asked).toEqual([])
    await signedIn(() => exec.call(ANN, 'sandbox.stop', { name: 'p9m-a' }))
    expect(heads.map(h => ['x-p9m-principal' in h, 'x-p9m-proof' in h])).toEqual([[true, false], [false, true]])
  })
  it('a user outside a request, or another than who asks: nothing is sent', async () => {
    const { exec, calls } = await setup()
    await expect(signedIn(() => exec.call({ ...ANN, sub: 'bob@x.test' }, 'sandbox.stop', { name: 'p9m-a' }))).rejects.toMatchObject({ status: 401 })
    await expect(exec.call(ANN, 'sandbox.stop', { name: 'p9m-a' })).rejects.toThrow('outside a request')
    expect(calls).toEqual([])
  })
})

describe('its connections', () => {
  it('a call after a pause never meets one the executor is just closing (5 s)', { timeout: 20_000 }, async () => {
    const { path } = await setup()
    const failed: string[] = []
    // Pauses around the 5 s, many calls beside each other after each; all together fewer than wait at a socket (511)
    await Promise.all(Array.from({ length: 10 }, async (_, i) => {
      const exec = createSocketExecutor({ path })
      const many = () => Promise.all(Array.from({ length: 40 }, () => exec.call(systemCaller('wake'), 'sandbox.wake', { name: 'p9m-a' }).catch((err: Error) => { failed.push(err.message) })))
      await many()
      await new Promise(r => setTimeout(r, 4_900 + i * 130))
      await many()
    }))
    expect(failed).toEqual([])
  })
  it('an unused one is gone before the executor would close it, one in use is not', { timeout: 20_000 }, async () => {
    const open = new Set<unknown>()
    const path = testSocket()
    const server = http.createServer((req, res) => { req.resume(); if (req.url === '/v1/sandbox.stop') setTimeout(() => res.end('"late"'), 6_000); else res.end('null') })
    server.keepAliveTimeout = 60_000
    server.on('connection', s => { open.add(s); s.on('close', () => open.delete(s)) })
    await new Promise<void>(r => server.listen(path, r))
    closers.push(() => new Promise(r => { server.close(() => r()); server.closeAllConnections() }))
    const exec = createSocketExecutor({ path })
    // On a connection used before, and nothing comes for longer than an unused one is kept
    await exec.call(systemCaller('wake'), 'sandbox.wake', { name: 'p9m-a' })
    const long = exec.call(systemCaller('wake'), 'sandbox.stop', { name: 'p9m-a' })
    await Promise.all([1, 2, 3].map(() => exec.call(systemCaller('wake'), 'sandbox.wake', { name: 'p9m-a' })))
    expect(open.size).toBe(4)
    await new Promise(r => setTimeout(r, 4_700))
    expect(open.size).toBe(1)
    expect(await long).toBe('late')
  })
})

describe('a proof the executor does not take', () => {
  it('is asked for anew, once: a login service that started again meanwhile is no error of the user', async () => {
    const { exec, calls } = await setup()
    await signedIn(async () => { key = newKeyPair(); expect(await exec.call(ANN, 'sandbox.stop', { name: 'p9m-a' })).toEqual({ ok: 1 }) })
    expect(calls.map(c => [c.status, c.rule])).toEqual([[401, 'proof: signature'], [200, undefined]])
    expect(asked).toEqual(['prove', 'prove'])
  })
  it('an upload and a download too', async () => {
    const { exec, inner } = await setup({ download: vi.fn(async () => ({ kind: 'file' as const, size: 2, body: (async function* () { yield Buffer.from('ok') })() })) })
    await signedIn(async () => { key = newKeyPair(); await exec.upload(ANN, 'p9m-a', '/root/x', Buffer.from('hello')) })
    expect(inner.upload).toHaveBeenCalledWith(ANN, 'p9m-a', '/root/x', Buffer.from('hello'))
    await signedIn(async () => { key = newKeyPair(); expect((await exec.download(ANN, 'p9m-a', '/root/x')).size).toBe(2) })
  })
  it('signed out meanwhile: a 401, not sent again', async () => {
    const { exec, calls } = await setup()
    await expect(signedIn(async () => { key = newKeyPair(); ends = true; await exec.call(ANN, 'sandbox.stop', { name: 'p9m-a' }) })).rejects.toMatchObject({ name: 'ExecutorError', status: 401 })
    expect(calls).toHaveLength(1)
  })
  it('refused again: the user may well be signed in, so sign-in is not available now (503), and the log names the reason, not the proof', async () => {
    seen = newKeyPair()
    const { exec, calls } = await setup()
    await expect(signedIn(() => exec.call(ANN, 'sandbox.stop', { name: 'p9m-a' }))).rejects.toBeInstanceOf(LoginDownError)
    expect(calls.map(c => c.status)).toEqual([401, 401])
    expect(errors.mock.calls.map((c: unknown[]) => c.join(' '))).toEqual([expect.stringContaining('proof: signature')])
    expect(errors.mock.calls.join()).not.toMatch(/ann@|[A-Za-z0-9_-]{86}/)
  })
  it('the executor has no key yet: 503 as well', async () => {
    const { exec } = await setup({}, proofCheck({ keyFile: '/none/public.pem' }))
    await expect(signedIn(() => exec.call(ANN, 'sandbox.stop', { name: 'p9m-a' }))).rejects.toBeInstanceOf(LoginDownError)
    expect(await exec.call(systemCaller('wake'), 'sandbox.wake', { name: 'p9m-a' })).toEqual({ ok: 1 })
  })
  it("another 503 is the operation's own, with its words: it says nothing of the login service", async () => {
    const { exec } = await setup({ call: vi.fn(async () => { throw new ExecutorError(503, 'No free sandbox name was found: give one') }) as never })
    const err = await signedIn(() => exec.call(ANN, 'sandbox.stop', { name: 'p9m-a' })).catch((e: unknown) => e)
    expect(err).not.toBeInstanceOf(LoginDownError)
    expect(err).toMatchObject({ status: 503, message: 'No free sandbox name was found: give one' })
  })
  it("another 401 or 403 is the operation's own: not asked again", async () => {
    const { exec, calls } = await setup({ call: vi.fn(async () => { throw new ExecutorError(403, 'ownerKeys: expired') }) as never })
    await expect(signedIn(() => exec.call(ANN, 'sandbox.stop', { name: 'p9m-a' }))).rejects.toMatchObject({ status: 403 })
    expect(calls).toHaveLength(1)
  })
})

describe('more calls than go at once', () => {
  it("a user's proof is asked for when their call's turn comes, not when it began to wait; a system task does not wait for users", async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    let go!: () => void
    const gate = new Promise<void>(r => { go = r })
    const { exec, calls, inner } = await setup({ call: vi.fn(async (_c: Caller, op: string) => { if (op === 'sandbox.start') await gate; return {} }) as never })
    const long = Array.from({ length: 64 }, (_, i) => signedIn(() => exec.call(ANN, 'sandbox.start', { name: `p9m-${i}` })))
    await vi.waitFor(() => expect(inner.call).toHaveBeenCalledTimes(64), 15_000)
    const waits = signedIn(() => exec.call(ANN, 'sandbox.stop', { name: 'p9m-a' }))
    await vi.waitFor(() => expect(asked).toHaveLength(65), 15_000)
    expect(await exec.call(systemCaller('wake'), 'sandbox.wake', { name: 'p9m-b' })).toEqual({})
    vi.setSystemTime(Date.now() + 90_000)
    expect(calls.map(c => c.op)).toEqual(['sandbox.wake'])
    go()
    await Promise.all([...long, waits])
    expect(calls.filter(c => c.status !== 200)).toEqual([])
    expect(asked).toHaveLength(66)
  }, 30_000)
})

describe('downloads', () => {
  const file = () => ({ kind: 'file' as const, size: 2, body: (async function* () { yield Buffer.from('ok') })() })
  it('have a limit of their own, each until its bytes are read or given up: they hold up no other call', async () => {
    const { exec, inner } = await setup({ download: vi.fn(async () => file()) })
    const open = await signedIn(() => Promise.all(Array.from({ length: 64 }, () => exec.download(ANN, 'p9m-a', '/root/x'))))
    let more = 0
    const waits = [1, 2].map(() => signedIn(() => exec.download(ANN, 'p9m-a', '/root/x')).then(d => { more++; return d }))
    expect(await signedIn(() => exec.call(ANN, 'sandbox.stop', { name: 'p9m-a' }))).toEqual({ ok: 1 })
    expect(more).toBe(0)
    expect(inner.download).toHaveBeenCalledTimes(64)
    // Read to its end
    for await (const c of open[0].body) expect(String(c)).toBe('ok')
    await vi.waitFor(() => expect(more).toBe(1))
    // Given up
    ;(open[1].body as unknown as { destroy(): void }).destroy()
    await vi.waitFor(() => expect(more).toBe(2))
    for (const d of [...open.slice(2), ...await Promise.all(waits)]) (d.body as unknown as { destroy(): void }).destroy()
  }, 30_000)
  it('one that is refused gives its place back', async () => {
    const { exec } = await setup({ download: vi.fn(async () => { throw new ExecutorError(404, 'no such file') }) })
    for (let i = 0; i < 3; i++) {
      const all = await signedIn(() => Promise.allSettled(Array.from({ length: 40 }, () => exec.download(ANN, 'p9m-a', '/root/x'))))
      expect(all.every(r => r.status === 'rejected' && r.reason.status === 404)).toBe(true)
    }
  }, 30_000)
})

describe('a follow-up (a restore\'s create)', () => {
  it("waits among the users' long work: however many there are, a wake goes through", async () => {
    let end!: () => void
    const until = new Promise<void>(r => { end = r })
    const { exec } = await setup({ call: vi.fn(async (_c: Caller, op: string) => { if (op === 'sandbox.created') await until; return { ok: op } }) as never })
    const long = Array.from({ length: 70 }, () => exec.call(systemCaller('follow-up'), 'sandbox.created', { name: 'p9m-a', ms: 1, incarnation: 'i1' }))
    expect(await exec.call(systemCaller('wake'), 'sandbox.wake', { name: 'p9m-a' })).toEqual({ ok: 'sandbox.wake' })
    end()
    await Promise.all(long)
  }, 30_000)
})

describe("what a sandbox's Docker runs (inner.apps)", () => {
  it('many that do not answer hold up no wake, and the kept list stays', async () => {
    let end!: () => void
    const until = new Promise<void>(r => { end = r })
    const { exec, inner } = await setup({ call: vi.fn(async (_c: Caller, op: string) => { if (op === 'inner.apps') await until; return [] }) as never })
    await exec.call(systemCaller('access'), 'sandboxes.list', {})
    const slow = Array.from({ length: 70 }, () => exec.call(systemCaller('hub'), 'inner.apps', { name: 'p9m-a' }))
    await exec.call(systemCaller('access'), 'sandboxes.list', {})
    expect(vi.mocked(inner.call).mock.calls.filter(c => c[1] === 'sandboxes.list')).toHaveLength(1)
    await exec.call(systemCaller('wake'), 'sandbox.wake', { name: 'p9m-a' })
    end()
    await Promise.all(slow)
  }, 30_000)

  it("a user's tabs that wait for one hold up no user's other call, nor the rounds; the kept list stays", async () => {
    let end!: () => void
    const until = new Promise<void>(r => { end = r })
    const { exec, inner } = await setup({ call: vi.fn(async (_c: Caller, op: string) => { if (['inner.containers', 'inner.volumes'].includes(op)) await until; return [] }) as never })
    await signedIn(async () => {
      await exec.call(ANN, 'sandboxes.list', {})
      const slow = Array.from({ length: 140 }, (_, i) => exec.call(ANN, i % 2 ? 'inner.containers' : 'inner.volumes', { name: `p9m-a${i}` }))
      await exec.call(ANN, 'sandboxes.list', {})
      expect(vi.mocked(inner.call).mock.calls.filter(c => c[1] === 'sandboxes.list')).toHaveLength(1)
      await exec.call(ANN, 'sandbox.stats', { name: 'p9m-a' })
      await exec.call(systemCaller('access'), 'inner.apps', { name: 'p9m-a' })
      end()
      await Promise.all(slow)
    })
  }, 30_000)
})

describe("checks of a registry password", () => {
  const check = (user: string) => ({ want: [], password: { user, password: 'x' } })
  it('1200 that do not end hold up no wake; those that do not fit in their line are "too many" at once, and one given up frees its place', async () => {
    const { exec, inner } = await setup({ call: vi.fn((_c: Caller, op: string, a: { password?: unknown }) => op === 'registry.token' && a.password ? new Promise(() => {}) : Promise.resolve({ ok: op })) as never })
    const gone = new AbortController(), refused: unknown[] = []
    let ended = 0
    for (let i = 0; i < 1200; i++) void exec.call(systemCaller('registry'), 'registry.token', check(`s${i}`), { signal: gone.signal }).then(r => { refused.push(r) }, () => { ended++ })
    expect(await exec.call(systemCaller('wake'), 'sandbox.wake', { name: 'p9m-a' })).toEqual({ ok: 'sandbox.wake' })
    // The scans' tokens are no password check
    expect(await exec.call(systemCaller('registry'), 'registry.token', { want: [] })).toEqual({ ok: 'registry.token' })
    expect(refused).toEqual(Array(100).fill({ refused: 'too many' }))
    const sent = () => vi.mocked(inner.call).mock.calls.filter(c => (c[2] as { password?: unknown }).password).length
    await vi.waitFor(() => expect(sent()).toBe(100), 15_000)
    gone.abort()
    await vi.waitFor(() => expect(ended).toBe(1100), 15_000)
    void exec.call(systemCaller('registry'), 'registry.token', check('shop')).catch(() => {})
    await vi.waitFor(() => expect(sent()).toBe(101), 15_000)
  }, 60_000)
})

describe('a flood of wrong registry passwords at real sandboxes', () => {
  it.each([10, 20, 40])('ten different ones at once for each of %i: a password the executor knows is still taken', async names => {
    const handler = createRegistryToken({
      ownerOf: () => 'ann@x.test', hashOf: () => 'is:right', key: () => { throw new Error('not for a refusal') },
      verify: async (password, stored) => { await new Promise(r => setTimeout(r, 20)); return stored === `is:${password}` },
    })
    // Which password was right, not the token
    const { exec } = await setup({ call: vi.fn(async (c: Caller, _op: string, a: never) => handler(c, a).catch(() => 'taken')) as never })
    const login = (user: string, password: string) => exec.call(systemCaller('registry'), 'registry.token', { want: [], password: { user, password } }) as Promise<unknown>
    expect(await login('shop', 'right')).toBe('taken')
    const flood = Array.from({ length: 10 }, (_, i) => Array.from({ length: names }, (_, n) => login(`s${n}`, `no${i}`))).flat()
    const got: unknown[] = []
    for (let i = 0; i < 40; i++) { got.push(await login('shop', 'right')); await new Promise(r => setTimeout(r, 5)) }
    expect(got.filter(g => g !== 'taken')).toEqual([])
    await Promise.all(flood)
  }, 30_000)
})

describe('long work', () => {
  it('a create that takes 5 minutes, then keys changed meanwhile: setAuthorizedKeys carries a proof made after the create', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const start = Date.now()
    const got: Array<[string, number]> = []
    const { exec } = await setup({
      call: vi.fn(async (_c: Caller, op: string) => {
        got.push([op, Math.round((Date.now() - start) / 1000)])
        if (op === 'sandbox.create') vi.setSystemTime(start + 300_000)
        return {}
      }) as never,
    })
    setExecutorForTests(exec)
    await signedIn(async () => {
      const { signed, lines } = await ownerKeysOf(ANN.sub)
      await exec.call(ANN, 'sandbox.create', { rawName: 'a', innerStack: false, owner: ANN.sub, ownerKeys: signed })
      sshKeys = ['ssh-ed25519 AAAA new']
      expect((await ownerKeysOf(ANN.sub)).lines).not.toEqual(lines)
      await refreshSshKeys(ANN, 'p9m-a', ANN.sub)
    })
    expect(got).toEqual([['sandbox.create', 0], ['sandbox.setAuthorizedKeys', 300]])
    expect(asked.filter(a => a === 'prove')).toHaveLength(2)
  })
})

describe('the terminal', () => {
  it('refused once: opened with a new proof; then its id is enough, also when nobody is signed in any more', async () => {
    const { PassThrough, Duplex } = await import('node:stream')
    const resize = vi.fn(async () => {}), kill = vi.fn(async () => {})
    const { exec } = await setup({ shell: vi.fn(async () => ({ stream: Duplex.from({ writable: new PassThrough(), readable: new PassThrough() }), resize, exitCode: async () => 0, kill })) })
    const sh = await signedIn(async () => { key = newKeyPair(); return exec.shell(ANN, 'p9m-a', { cols: 80, rows: 24 }) })
    ends = true
    await sh.resize(100, 30)
    expect(resize).toHaveBeenCalledWith(100, 30)
    expect(await sh.exitCode()).toBeNull()
    await sh.kill()
    expect(kill).toHaveBeenCalled()
  })
})

describe('the list the client keeps for a second', () => {
  it("one request's sign-in that ended is not another's: it asks itself", async () => {
    const { exec, calls } = await setup({ call: vi.fn(async () => []) as never })
    let go!: () => void
    const gate = new Promise<void>(r => { go = r })
    setLoginForTests({
      call: async (_op: string, a: { session?: string }) => {
        if (a.session === 'over' && asked.push('over') > 1) { await gate; return { signedIn: false } }
        return { signedIn: true, proof: signProof(ANN as never, (a.session === 'over' ? newKeyPair() : key).privateKey), principal: { ...ANN }, session: { exp: 0, idleLeft: null } }
      },
    } as never)
    const first = withLogin({ session: 'over' }, () => exec.call(ANN, 'sandboxes.list', {}))
    first.catch(() => {})
    await vi.waitFor(() => expect(asked).toEqual(['over', 'over']))
    const second = withLogin({ session: 'good' }, () => exec.call(ANN, 'sandboxes.list', {}))
    await new Promise(r => setTimeout(r, 10))
    go()
    await expect(first).rejects.toMatchObject({ status: 401 })
    expect(await second).toEqual([])
    expect(calls.map(c => c.status)).toEqual([401, 200])
  })
})
