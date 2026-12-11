import { describe, it, expect, vi, beforeEach } from 'vitest'

let all: Array<{ name: string; owner: string; status: string }> = []
vi.mock('../../services/sandbox', () => ({ sandboxService: { listSandboxStates: vi.fn(async () => all) } }))
vi.mock('../../services/access', () => ({ ownerView: (p: unknown) => p, visibleSandboxStates: vi.fn(async (p: { sub: string }) => all.filter(s => s.owner === p.sub)) }))

const { runningLimit, wakeRefusal, reserveWake, keepPlace, runningStatus } = await import('../../services/quota')
const u = (status: string, name: string, owner = 'u@x') => ({ name, owner, status })

beforeEach(() => {
  vi.stubEnv('SANDBOX_QUOTA', '1'); vi.stubEnv('SANDBOX_MAX_TOTAL', '0')
  all = [u('running', 'p9m-shop'), u('exited', 'p9m-blog'), u('deep_sleep', 'p9m-old')]
})

describe('runningLimit', () => {
  it('is SANDBOX_QUOTA: 3 by default, 0 = none', () => {
    expect(runningLimit({})).toBe(3)
    expect(runningLimit({ SANDBOX_QUOTA: '1' })).toBe(1)
    expect(runningLimit({ SANDBOX_QUOTA: '0' })).toBeNull()
  })
})

describe('wakeRefusal', () => {
  it('an asleep sandbox: refused while the running limit is used, with the running ones', async () => {
    const r = await wakeRefusal('u@x', 'exited')
    expect(r).toEqual({ reason: 'running', title: 'Running limit reached', limit: 1, running: ['p9m-shop'],
      message: 'Running limit reached: 1 running sandbox allowed, running now: shop. Put one to sleep first.' })
    vi.stubEnv('SANDBOX_QUOTA', '2')
    expect(await wakeRefusal('u@x', 'exited')).toBeNull()
  })
  it('a deep-sleeping one: only the running limit, however many sleep; the admin never', async () => {
    all.push(u('exited', 'p9m-four'))
    expect((await wakeRefusal('u@x', 'deep_sleep'))?.reason).toBe('running')
    expect(await wakeRefusal('admin', 'deep_sleep')).toBeNull()
  })
  it('an OIDC_ADMIN_EMAILS address is never refused either', async () => {
    vi.stubEnv('OIDC_ADMIN_EMAILS', 'u@x')
    try { expect(await wakeRefusal('u@x', 'exited')).toBeNull() } finally { vi.stubEnv('OIDC_ADMIN_EMAILS', '') }
  })
  it('counts the sandboxes being woken right now as running', async () => {
    all = [u('exited', 'p9m-a'), u('exited', 'p9m-b')]
    expect(await wakeRefusal('u@x', 'exited', ['p9m-a'])).toMatchObject({ reason: 'running', running: ['p9m-a'] })
  })
})

describe('reserveWake', () => {
  it('two asleep sandboxes woken at once with a limit of 1: one passes', async () => {
    all = [u('exited', 'p9m-a'), u('exited', 'p9m-b')]
    const [a, b] = await Promise.all([reserveWake('u@x', 'p9m-a', 'exited'), reserveWake('u@x', 'p9m-b', 'exited')])
    expect([a.ok, b.ok].filter(Boolean).length).toBe(1)
    for (const r of [a, b]) if (r.ok) r.release()
    const again = await reserveWake('u@x', 'p9m-b', 'exited')
    expect(again.ok).toBe(true)
    if (again.ok) again.release()
  })
})

// Started again after a backup: past the limits, and nobody else gets its place meanwhile
describe('keepPlace', () => {
  it('counts as being woken until it is released, even above the limit', async () => {
    all = [u('running', 'p9m-a'), u('exited', 'p9m-b'), u('exited', 'p9m-c')]
    vi.stubEnv('SANDBOX_QUOTA', '2')
    const release = keepPlace('u@x', 'p9m-b')
    expect(await reserveWake('u@x', 'p9m-c', 'exited')).toMatchObject({ ok: false })
    release()
    const now = await reserveWake('u@x', 'p9m-c', 'exited')
    expect(now.ok).toBe(true)
    if (now.ok) now.release()
  })
})

describe('runningStatus', () => {
  it("a user's running count and limit; none for the admin", async () => {
    expect(await runningStatus({ sub: 'u@x', role: 'user', via: 'session' })).toEqual({ max_running: 1, running: 1 })
    expect((await runningStatus({ sub: 'admin', role: 'admin', via: 'admin-token' })).max_running).toBeNull()
  })
})

describe('reserveSandboxSlot: a new sandbox runs', () => {
  it('refused at the running limit, with scope running', async () => {
    const { reserveSandboxSlot } = await import('../../services/quota')
    all = [u('running', 'p9m-shop')]
    expect(await reserveSandboxSlot({ sub: 'u@x', role: 'user', via: 'session' })).toEqual({ ok: false, limit: 1, scope: 'running' })
    vi.stubEnv('SANDBOX_QUOTA', '2')
    const r = await reserveSandboxSlot({ sub: 'u@x', role: 'user', via: 'session' })
    expect(r.ok).toBe(true)
    if (r.ok) r.release()
  })
})

describe('final review fixes', () => {
  it('a swap: the sandbox to sleep does not count; still over the limit when more run', async () => {
    all = [u('running', 'p9m-a'), u('exited', 'p9m-x')]
    const ok = await reserveWake('u@x', 'p9m-x', 'exited', 'p9m-a')
    expect(ok.ok).toBe(true)
    if (ok.ok) ok.release()
    all = [u('running', 'p9m-a'), u('running', 'p9m-b'), u('exited', 'p9m-x')]
    const r = await reserveWake('u@x', 'p9m-x', 'exited', 'p9m-a')
    expect(r).toMatchObject({ ok: false, refusal: { reason: 'running', limit: 1 } })
  })
  it('a create and a wake at the same moment: one passes', async () => {
    const { reserveSandboxSlot } = await import('../../services/quota')
    all = [u('exited', 'p9m-x')]
    const [create, wake] = await Promise.all([reserveSandboxSlot({ sub: 'u@x', role: 'user', via: 'session' }), reserveWake('u@x', 'p9m-x', 'exited')])
    expect([create.ok, wake.ok].filter(Boolean).length).toBe(1)
    for (const r of [create, wake]) if (r.ok) r.release()
  })
})

describe('a sandbox being woken that already runs is counted once', () => {
  it('a create next to 2 running, one of them still in its wake: allowed with a quota of 3', async () => {
    const { reserveSandboxSlot } = await import('../../services/quota')
    vi.stubEnv('SANDBOX_QUOTA', '3')
    all = [u('running', 'p9m-c03'), u('running', 'p9m-c04')]
    const wake = await reserveWake('u@x', 'p9m-c03', 'exited') // c03's wake is still finishing
    expect(wake.ok).toBe(true)
    const create = await reserveSandboxSlot({ sub: 'u@x', role: 'user', via: 'session' })
    expect(create.ok).toBe(true)
    for (const r of [wake, create]) if (r.ok) r.release()
  })
})
