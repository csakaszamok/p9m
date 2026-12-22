import { describe, it, expect, vi, beforeEach } from 'vitest'
import { runAuditCall } from '../../../services/audit/context'

const calls: string[] = []
const note = (what: string) => vi.fn((n?: string) => { calls.push(n ? `${what} ${n}` : what) })
const ops = vi.hoisted(() => ({ createSandbox: vi.fn(), noteCreatedIn: vi.fn(), archiveSandbox: vi.fn(), discardSandbox: vi.fn(), wakeSandbox: vi.fn() }))
vi.mock('../../../services/executor/sandboxOps', () => ({ sandboxOps: ops }))
vi.mock('../../../services/wake', async orig => ({
  ...(await orig<typeof import('../../../services/wake')>()),
  cancelSablierPrime: vi.fn(async (n: string) => { calls.push(`cancel ${n}`) }), sablierStopDone: note('done'),
  primeSablierSession: vi.fn(async (n: string, tries: number) => { calls.push(`session ${n} ${tries}`); return true }),
}))
const tokens = vi.hoisted(() => ({ forgetSandbox: vi.fn() }))
vi.mock('../../../services/tokens', () => tokens)
vi.mock('../../../services/egress/seen', () => ({ forget: note('seen') }))
vi.mock('../../../services/egress/gateways', () => ({ forgetGateways: note('gateways') }))
vi.mock('../../../services/wakeTimes', () => ({ forgetWakeTimes: note('times'), recordWake: vi.fn() }))
vi.mock('../../../services/lockWatch', () => ({ lockWatch: { look: vi.fn() } }))
// What the web knew of it the event worker forgets (tests/services/executorEvents.test.ts); a delete waits for that
vi.mock('../../../services/executorEvents', () => ({ forgetClock: () => 0, knowIncarnation: vi.fn(), waitForgotten: vi.fn(async (n: string) => { calls.push(`forgotten ${n}`) }) }))
vi.mock('../../../services/docker', () => ({ listManagedContainers: vi.fn(async () => [{ name: 'p9m-shop', status: 'running', owner: 'a@x' }]), getSandboxState: vi.fn(async () => null) }))
vi.mock('../../../services/deepSleeping', () => ({ deepSleepingSandboxes: () => [], deepSleepMeta: () => null }))
let frps: () => Promise<string[]> = async () => ['shop-web.lvh.me']
vi.mock('../../../services/appLinks', () => ({
  frpsDomains: vi.fn(() => frps()), appLinksForView: vi.fn(async () => ({ links: [], stale: false })), rememberedApps: () => null,
  appLinks: vi.fn(async (_n: string, _d: unknown, seen: string[]) => seen.map(url => ({ url, port: 80 }))),
}))

const { sandboxService } = await import('../../../services/sandbox')
const { executor } = await import('../../../services/executor')
const { ownerKeysOf } = await import('../../../services/sandboxKeys')
const admin = { sub: 'admin', role: 'admin', via: 'admin-token' } as const
const ARGS = { rawName: 'shop', owner: 'a@x', innerStack: true, sshKeys: ['ssh-ed25519 AAAA'] }
const MADE = { name: 'p9m-shop', docker_host: '', ca_cert: '', client_cert: '', client_key: '', registry_url: 'r', registry_username: 'shop', registry_password: 'x', extras: {}, expected: ['shop-web.lvh.me'], tunnel: true, run: { incarnation: 'i1', revision: 'r1' } }

beforeEach(() => {
  calls.length = 0
  frps = async () => ['shop-web.lvh.me']
  tokens.forgetSandbox.mockReset().mockImplementation(note('token'))
  // A new run each time: a run's session is primed once (primeRun)
  ops.createSandbox.mockReset().mockImplementation(async () => ({ ...MADE, run: { incarnation: 'i1', revision: `r${Math.random()}` } }))
  ops.noteCreatedIn.mockReset().mockResolvedValue(undefined)
  ops.archiveSandbox.mockReset().mockResolvedValue({ archiveDir: '/opt/archive/a@x/p9m-shop-1', archived: true })
  ops.discardSandbox.mockReset().mockResolvedValue(undefined)
})

describe('create', () => {
  it('the operation gets the arguments as they are; the answer has the addresses that answer, and nothing of the inside', async () => {
    const asked = vi.spyOn(executor(), 'call')
    const r = await sandboxService.createSandbox(admin, ARGS)
    expect(ops.createSandbox).toHaveBeenCalledWith({ ...ARGS, ownerKeys: [] })
    expect(r).toMatchObject({ name: 'p9m-shop', tunnel_urls: ['shop-web.lvh.me'], registry_password: 'x' })
    expect(r).not.toHaveProperty('expected')
    expect(r).not.toHaveProperty('tunnel')
    expect(r).not.toHaveProperty('run')
    expect(calls).toEqual(['gateways', 'session p9m-shop 40'])
    expect(ops.noteCreatedIn).toHaveBeenCalledWith('p9m-shop', expect.any(Number))
    expect(asked.mock.calls.filter(c => c[1] === 'sandbox.created').map(c => c[2])).toEqual([{ name: 'p9m-shop', ms: expect.any(Number), incarnation: 'i1' }])
    asked.mockRestore()
  })
  it("the owner's keys are of that owner and signed, else nothing is made, not even for the admin", async () => {
    const create = (ownerKeys: string) => executor().call(admin, 'sandbox.create', { ...ARGS, ownerKeys })
    const { signed } = await ownerKeysOf('a@x')
    for (const [keys, rule] of [
      [(await ownerKeysOf('mallet@x')).signed, "ownerKeys: another owner's"],
      [JSON.stringify({ owner: 'a@x', lines: ['ssh-ed25519 AAAA'] }), 'ownerKeys: malformed'],
      [signed.replace('"lines":[]', '"lines":["ssh-ed25519 AAAA mallet"]'), 'ownerKeys: signature'],
    ]) await expect(create(keys)).rejects.toMatchObject({ status: 403, rule })
    expect(ops.createSandbox).not.toHaveBeenCalled()
    await create(signed)
    expect(ops.createSandbox).toHaveBeenCalledTimes(1)
  })
  it('its time not kept (a full disk, say): the create answers all the same', async () => {
    ops.noteCreatedIn.mockRejectedValue(new Error('ENOSPC'))
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(sandboxService.createSandbox(admin, ARGS)).resolves.toMatchObject({ name: 'p9m-shop' })
    errors.mockRestore()
  })
  // Its containers run by then: running, it would count beside the create's own reservation, and refuse another create
  it('until its addresses answer it is still being created: in the lists, and for the TCP gateway', async () => {
    const { wakeInProgress } = await vi.importActual<typeof import('../../../services/wake')>('../../../services/wake')
    let up!: () => void
    frps = () => new Promise(r => { up = () => r(['shop-web.lvh.me']) })
    const p = sandboxService.createSandbox(admin, ARGS)
    await vi.waitFor(() => expect(up).toBeTruthy(), { timeout: 3000 })
    expect((await sandboxService.listSandboxStates(admin)).map(s => s.status)).toEqual(['creating'])
    expect((await sandboxService.listSandboxes(admin)).map(s => s.status)).toEqual(['creating'])
    expect(await wakeInProgress('p9m-shop')).toBe(true)
    up(); await p
    expect((await sandboxService.listSandboxStates(admin)).map(s => s.status)).toEqual(['running'])
    expect(await wakeInProgress('p9m-shop')).toBe(false)
  })
})

describe('remove', () => {
  const AFTER = ['forgotten p9m-shop']
  it('a delete answers once the web has forgotten it, and the audit log says it was archived', async () => {
    const scratch = { detail: {} }
    expect(await runAuditCall(scratch, () => sandboxService.archiveSandbox(admin, 'p9m-shop'))).toBe('/opt/archive/a@x/p9m-shop-1')
    expect(calls).toEqual(['cancel p9m-shop', 'done p9m-shop', ...AFTER])
    expect(scratch.detail).toEqual({ archived: true })
  })
  it('nothing to archive: not said', async () => {
    ops.archiveSandbox.mockResolvedValue({ archiveDir: '', archived: false })
    const scratch = { detail: {} }
    await runAuditCall(scratch, () => sandboxService.archiveSandbox(admin, 'p9m-shop'))
    expect(scratch.detail).toEqual({})
  })
  it('one that failed forgets nothing; after the archive was written, the audit log says so', async () => {
    for (const [err, detail] of [[new Error('disk full'), {}], [Object.assign(new Error('volume in use'), { archived: true }), { archived: true }]] as const) {
      ops.archiveSandbox.mockRejectedValue(err)
      const scratch = { detail: {} }
      calls.length = 0
      await expect(runAuditCall(scratch, () => sandboxService.archiveSandbox(admin, 'p9m-shop'))).rejects.toBe(err)
      expect(calls).toEqual(['cancel p9m-shop', 'done p9m-shop'])
      expect(scratch.detail).toEqual(detail)
    }
  })
  it('one made for a restore that failed: gone without an archive, waited for the same', async () => {
    await sandboxService.discardSandbox(admin, 'p9m-shop')
    expect(ops.discardSandbox).toHaveBeenCalledWith('p9m-shop')
    expect(ops.archiveSandbox).not.toHaveBeenCalled()
    expect(calls).toEqual(AFTER)
  })
})
