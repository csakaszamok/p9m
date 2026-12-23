import { describe, it, expect, vi } from 'vitest'
import { ACCESS, checked, SYSTEM_OPS, type CheckDeps } from '../../../services/executor/checks'
import { ExecutorError } from '../../../services/executor/errors'
import type { Executor, OpName } from '../../../services/executor/ops'
import type { Caller, SystemTask } from '../../../services/executor/types'

/** Ann has p9m-a and p9m-b; Bob has p9m-c */
const OWNERS: Record<string, string> = { 'p9m-a': 'ann@x.test', 'p9m-b': 'ann@x.test', 'p9m-c': 'bob@x.test', 'p9m-a-frps': 'ann@x.test' }
const HOST = { cpus: 8, memory: 16 * 2 ** 30 }
const deps = (more: Partial<CheckDeps> = {}): Partial<CheckDeps> => ({
  ownerOf: n => OWNERS[n] ?? null,
  allowedRuntimes: () => ['sysbox', 'qemu'],
  templates: () => ['starter'],
  hostLimits: async () => HOST,
  userMax: () => ({ cpus: 4, memory: 8 * 2 ** 30 }),
  defaultLimits: () => ({ cpus: 2, memory: 4 * 2 ** 30 }),
  mountRoots: () => ['/srv'],
  mountsNow: () => [],
  ...more,
})

function fakeInner() {
  const calls: string[] = []
  const inner: Executor = {
    call: vi.fn(async (_c: Caller, op: OpName) => {
      calls.push(op)
      return op === 'sandboxes.list' ? Object.entries(OWNERS).filter(([n]) => !n.endsWith('-frps')).map(([name, owner]) => ({ name, owner })) : null
    }) as never,
    shell: vi.fn(async () => ({}) as never),
    innerShell: vi.fn(async () => ({}) as never),
    download: vi.fn(async () => ({}) as never),
    upload: vi.fn(async () => undefined),
    logs: vi.fn(async () => ({}) as never),
  }
  return { inner, calls }
}

const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA a'
/** Its shape only: whose keys they are is the handler's to check (keys.test.ts) */
const SIGNED = '{"owner":"ann@x.test"}.sig'
const ID = '0123456789abcdef'.repeat(4)
/** Arguments of the right shape for each operation, about p9m-a where one is named */
const SAMPLE: Record<OpName, unknown> = {
  'host.info': {}, 'host.webNetworks': {},
  'sandboxes.list': {}, 'sandbox.state': { name: 'p9m-a' }, 'sandbox.busy': { name: 'p9m-a' }, 'sandbox.stats': { name: 'p9m-a' },
  'sandbox.usage': { names: ['p9m-a'] }, 'sandbox.disk': { names: ['p9m-a'] }, 'sandbox.lastPrune': { name: 'p9m-a' }, 'sandbox.remember': { name: 'p9m-a', what: 'apps', value: [] },
  'sandbox.start': { name: 'p9m-a' }, 'sandbox.wake': { name: 'p9m-a' }, 'sandbox.wakeEnded': { name: 'p9m-a' }, 'sandbox.stop': { name: 'p9m-a' },
  'sandbox.restart': { name: 'p9m-a' }, 'sandbox.resume': { name: 'p9m-a' }, 'sandbox.deepSleep': { name: 'p9m-a', ifDue: true },
  'sandbox.create': { rawName: 'n', innerStack: false, owner: 'ann@x.test', ownerKeys: SIGNED },
  'sandbox.created': { name: 'p9m-a', ms: 10, incarnation: 'i1' }, 'sandbox.remove': { name: 'p9m-a', archive: true },
  'timers.enforceLock': { name: 'p9m-a' }, 'timers.restartCompanions': { name: 'p9m-a' }, 'timers.keepPrune': { name: 'p9m-a' },
  'sandbox.setLimits': { name: 'p9m-a', limits: { cpus: 1 } }, 'sandbox.setSleep': { name: 'p9m-a', changes: { idle_timeout: '1h' } },
  'sandbox.setDiskLimit': { name: 'p9m-a', bytes: 2 ** 30 }, 'sandbox.setMounts': { name: 'p9m-a', mounts: [{ host: '/srv/data', target: '/data', readonly: true }] },
  'sandbox.setAuthorizedKeys': { name: 'p9m-a', ownerKeys: SIGNED }, 'sandbox.addExtraKey': { name: 'p9m-a', key: KEY, ownerKeys: SIGNED },
  'sandbox.createGeneratedKey': { name: 'p9m-a' }, 'sandbox.generatedKey': { name: 'p9m-a' }, 'claudeCode.keys': { name: 'p9m-a', liveTokens: [] }, 'dockerKeys.rotate': { name: 'p9m-a', restart: false },
  'copyConsent.set': { name: 'p9m-a', grant: true }, 'copyConsent.take': { name: 'p9m-a' },
  'claudeLogin.forget': { name: 'p9m-a' }, 'claudeLogin.refresh': { name: 'p9m-a' },
  'sandbox.setAppNames': { name: 'p9m-a', grants: [] }, 'sandbox.setPorts': { name: 'p9m-a', reload: false },
  'sandbox.lock': { name: 'p9m-a' }, 'sandbox.unlock': { name: 'p9m-a' },
  'files.list': { name: 'p9m-a', path: '/root' }, 'files.readText': { name: 'p9m-a', path: '/root/a' }, 'files.mkdir': { name: 'p9m-a', path: '/root/d' },
  'files.remove': { name: 'p9m-a', path: '/root/a' }, 'claudeCode.up': { name: 'p9m-a' }, 'inner.apps': { name: 'p9m-a' }, 'inner.containers': { name: 'p9m-a' }, 'inner.volumes': { name: 'p9m-a' }, 'inner.keys': { name: 'p9m-a' },
  'egress.change': { name: 'p9m-a', change: { expire: true } }, 'egress.dropped': { name: 'p9m-a' }, 'egress.ping': { name: 'p9m-a', set: { flush: true } },
  'egress.gatewayStarted': { name: 'p9m-a' }, 'egress.ready': { status: 'off' },
  'egress.setRanges': { never: [], hostRanges: [], closed: false, newMode: 'block', ownersMayMonitor: false }, 'egress.applyAll': {},
  'backup.config': {}, 'backup.view': { name: 'p9m-a' }, 'backup.brief': { name: 'p9m-a' }, 'backup.overview': {}, 'backup.page': {},
  'backup.setSchedule': { name: 'p9m-a', schedule: null }, 'backup.run': { name: 'p9m-a' },
  'backup.restore': { of: { sandbox: 'p9m-a' }, entryId: ID, way: { how: 'restore_in_place', typed: null } },
  'backup.restoreJob': { jobId: 'j1' }, 'backup.restoreCreated': { jobId: 'j1', name: 'p9m-a' }, 'backup.restoreCommit': { jobId: 'j1' },
  'backup.restoreAbandon': { jobId: 'j1', message: 'x' },
  'events.drain': { after: null }, 'sandbox.removalDone': { deletionId: 'd1' }, 'sandbox.removalPending': { deletionId: 'd1' },
  'sandbox.quiet': { name: 'p9m-a', holdId: 'h1' },
  'registry.token': { want: [{ repo: 'a/web', actions: ['pull'] }] },
  'names.removed': {}, 'names.clear': { raw: 'gone' }, 'names.forget': { raw: 'gone' },
  'audit.drain': { after: { boot: 'b', seq: 0 } },
  'audit.event': { event: { action: 'x.y', outcome: 'ok', channel: 'script', actor: { sub: 'admin' } } },
}

const CALLERS = {
  admin: { sub: 'admin', role: 'admin', via: 'admin-token' },
  adminSession: { sub: 'boss@x.test', role: 'admin', via: 'session' },
  owner: { sub: 'ann@x.test', role: 'user', via: 'session' },
  other: { sub: 'bob@x.test', role: 'user', via: 'session' },
  tokenForOther: { sub: 'ann@x.test', role: 'user', via: 'token', tokenId: 't1', sandbox: 'p9m-b' },
  creatorMadeIt: { sub: 'ann@x.test', role: 'user', via: 'token', tokenId: 't2', creator: ['p9m-a'] },
  creatorDidNot: { sub: 'ann@x.test', role: 'user', via: 'token', tokenId: 't3', creator: ['p9m-b'] },
} as const satisfies Record<string, Caller>
type Who = keyof typeof CALLERS
type Outcome = 'ok' | 403 | 404

// Who may do what, said again here: a change of services/executor/checks.ts's ACCESS must be made here too
const NAMED: Record<Who, Outcome> = { admin: 'ok', adminSession: 'ok', owner: 'ok', other: 404, tokenForOther: 404, creatorMadeIt: 'ok', creatorDidNot: 404 }
// Only someone signed in: neither ADMIN_TOKEN nor a token
const SESSION: Record<Who, Outcome> = { ...NAMED, admin: 403, adminSession: 'ok', creatorMadeIt: 403 }
const OPEN: Record<Who, Outcome> = { admin: 'ok', adminSession: 'ok', owner: 'ok', other: 'ok', tokenForOther: 'ok', creatorMadeIt: 'ok', creatorDidNot: 'ok' }
const ADMIN: Record<Who, Outcome> = { admin: 'ok', adminSession: 'ok', owner: 403, other: 403, tokenForOther: 403, creatorMadeIt: 403, creatorDidNot: 403 }
const SYSTEM: Record<Who, Outcome> = { admin: 403, adminSession: 403, owner: 403, other: 403, tokenForOther: 403, creatorMadeIt: 403, creatorDidNot: 403 }
// Ann's sandbox made by each: Bob may not make one for her, a token for one sandbox makes none
const CREATE: Record<Who, Outcome> = { admin: 'ok', adminSession: 'ok', owner: 'ok', other: 403, tokenForOther: 403, creatorMadeIt: 'ok', creatorDidNot: 'ok' }
const KIND: Record<OpName, Record<Who, Outcome>> = {
  'host.info': OPEN, 'host.webNetworks': ADMIN,
  'sandboxes.list': OPEN, 'sandbox.state': NAMED, 'sandbox.busy': NAMED, 'sandbox.stats': NAMED, 'sandbox.usage': NAMED, 'sandbox.disk': NAMED, 'sandbox.lastPrune': NAMED, 'sandbox.remember': SYSTEM,
  'sandbox.start': NAMED, 'sandbox.wake': SYSTEM, 'sandbox.wakeEnded': SYSTEM, 'sandbox.stop': NAMED, 'sandbox.restart': NAMED, 'sandbox.resume': NAMED,
  'sandbox.deepSleep': NAMED, 'sandbox.create': CREATE, 'sandbox.created': NAMED, 'sandbox.remove': NAMED,
  'timers.enforceLock': SYSTEM, 'timers.restartCompanions': SYSTEM, 'timers.keepPrune': SYSTEM,
  'sandbox.setLimits': NAMED, 'sandbox.setSleep': NAMED, 'sandbox.setDiskLimit': NAMED, 'sandbox.setMounts': ADMIN,
  'sandbox.setAuthorizedKeys': NAMED, 'sandbox.addExtraKey': NAMED, 'sandbox.createGeneratedKey': NAMED, 'sandbox.generatedKey': NAMED, 'claudeCode.keys': NAMED, 'dockerKeys.rotate': NAMED,
  'copyConsent.set': SESSION, 'copyConsent.take': ADMIN, 'claudeLogin.forget': NAMED, 'claudeLogin.refresh': NAMED,
  'sandbox.setAppNames': NAMED, 'sandbox.setPorts': NAMED, 'sandbox.lock': SESSION, 'sandbox.unlock': SESSION,
  'files.list': NAMED, 'files.readText': NAMED, 'files.mkdir': NAMED, 'files.remove': NAMED, 'claudeCode.up': NAMED, 'inner.apps': NAMED, 'inner.containers': NAMED, 'inner.volumes': NAMED, 'inner.keys': NAMED,
  'egress.change': NAMED, 'egress.dropped': NAMED, 'egress.ping': SYSTEM, 'egress.gatewayStarted': SYSTEM, 'egress.ready': SYSTEM, 'egress.setRanges': ADMIN, 'egress.applyAll': ADMIN,
  'backup.config': OPEN, 'backup.view': OPEN, 'backup.brief': NAMED, 'backup.overview': OPEN, 'backup.page': OPEN, 'backup.setSchedule': OPEN, 'backup.run': OPEN,
  'backup.restore': OPEN, 'backup.restoreJob': OPEN, 'backup.restoreCreated': OPEN, 'backup.restoreCommit': OPEN, 'backup.restoreAbandon': OPEN,
  'events.drain': SYSTEM, 'sandbox.removalDone': SYSTEM, 'sandbox.removalPending': SYSTEM, 'sandbox.quiet': SYSTEM,
  'registry.token': OPEN, 'names.removed': ADMIN, 'names.clear': ADMIN, 'names.forget': ADMIN, 'audit.drain': SYSTEM, 'audit.event': ADMIN,
}

async function outcome(exec: Executor, caller: Caller, op: OpName, args: unknown): Promise<Outcome | 400 | string> {
  try { await exec.call(caller, op, args as never); return 'ok' } catch (err) {
    const e = err as { status?: number; message: string }
    if (e.status === 403 || e.status === 400) return e.status
    if (/^Sandbox not found: /.test(e.message)) return 404
    return e.message
  }
}

const TASKS = Object.keys(SYSTEM_OPS) as SystemTask[]
const sys = (task: SystemTask): Caller => ({ sub: 'system', role: 'system', via: 'system', task })

describe('who may do what', () => {
  const table = (Object.keys(SAMPLE) as OpName[]).flatMap(op => [
    ...(Object.keys(CALLERS) as Who[]).map(who => ({ op, who: who as string, caller: CALLERS[who] as Caller, want: KIND[op][who] as Outcome })),
    // The system tasks: those that may (a follow-up only while one is open: followUp.test.ts), and every other
    ...TASKS.filter(t => t !== 'follow-up' && SYSTEM_OPS[t].includes(op)).map(t => ({ op, who: `system:${t}`, caller: sys(t), want: 'ok' as Outcome })),
    ...TASKS.filter(t => t === 'follow-up' || !SYSTEM_OPS[t].includes(op)).map(t => ({ op, who: `system:${t}`, caller: sys(t), want: 403 as Outcome })),
  ])

  it('every operation is in the table, for every caller', () => {
    expect(Object.keys(ACCESS).sort()).toEqual(Object.keys(SAMPLE).sort())
    expect((Object.keys(ACCESS) as OpName[]).every(op => table.some(r => r.op === op))).toBe(true)
  })

  it('each caller gets what the table says', async () => {
    const wrong: string[] = []
    const { inner, calls } = fakeInner()
    const exec = checked(inner, deps())
    for (const r of table) {
      calls.length = 0
      const got = await outcome(exec, r.caller, r.op, SAMPLE[r.op])
      if (got !== r.want) wrong.push(`${r.op} as ${r.who}: ${got}, not ${r.want}`)
      // Nothing refused reaches the executor's handlers
      if (got !== 'ok' && calls.length) wrong.push(`${r.op} as ${r.who}: refused, yet called`)
    }
    expect(wrong).toEqual([])
  })

  it('a list has only what the caller reaches', async () => {
    const { inner } = fakeInner()
    const list = async (c: Caller) => (await checked(inner, deps()).call(c, 'sandboxes.list', {})).map(s => s.name).sort()
    expect(await list(CALLERS.owner)).toEqual(['p9m-a', 'p9m-b'])
    expect(await list(CALLERS.other)).toEqual(['p9m-c'])
    expect(await list(CALLERS.tokenForOther)).toEqual(['p9m-b'])
    expect(await list(CALLERS.creatorMadeIt)).toEqual(['p9m-a'])
    expect(await list(CALLERS.admin)).toEqual(['p9m-a', 'p9m-b', 'p9m-c'])
    expect(await list(sys('quota'))).toEqual(['p9m-a', 'p9m-b', 'p9m-c'])
  })

  it('a sandbox that is not there is not found, for anyone but Purgatorium', async () => {
    const { inner } = fakeInner()
    const exec = checked(inner, deps())
    expect(await outcome(exec, CALLERS.admin, 'sandbox.stop', { name: 'p9m-gone' })).toBe(404)
    expect(await outcome(exec, sys('wake'), 'sandbox.wake', { name: 'p9m-gone' })).toBe('ok')
  })

  it('names the system task and what it may not do', async () => {
    const { inner } = fakeInner()
    await expect(checked(inner, deps()).call(sys('summary'), 'sandbox.remove', { name: 'p9m-a', archive: true })).rejects.toMatchObject({ status: 403, message: 'system: summary may not sandbox.remove' })
  })
})

describe('what a system task may give', () => {
  it.each<[SystemTask, OpName | 'shell', Record<string, unknown>?]>([
    ['tcp', 'shell'], ['wake', 'claudeCode.keys', { add: { tokenId: 't', key: KEY } }], ['wake', 'claudeCode.keys', { move: { from: 'a', to: 'b' } }],
    ['wake', 'egress.change'], ['access', 'sandbox.setAuthorizedKeys'], ['access', 'claudeCode.keys'], ['deep-sleep', 'sandbox.deepSleep', { ifDue: undefined }], ['deep-sleep', 'sandbox.deepSleep', { ifDue: false }],
    ['backup', 'backup.run'], ['backup', 'sandbox.resume'], ['wake', 'sandbox.start', { sleep: 'p9m-other' }], ['tcp', 'sandbox.start', { sleep: 'p9m-other' }], ['session-watch', 'sandbox.start', { sleep: 'p9m-other' }],
    ['egress', 'egress.change', { change: { mode: {} } }], ['egress', 'egress.change', { change: { gateway: {} } }], ['audit', 'audit.event'],
    ['registry', 'registry.token', { want: [{ repo: 'a/web', actions: ['pull', 'push'] }] }], ['registry', 'registry.token', { want: [{ repo: 'a/web', actions: ['delete'] }] }], ['registry', 'registry.token', { catalog: true }], ['access', 'registry.token'], ['registry', 'sandboxes.list'],
  ])('system %s may not %s %j', async (task, op, more = {}) => {
    const { inner, calls } = fakeInner()
    const exec = checked(inner, deps())
    const asked = op === 'shell' ? exec.shell(sys(task), 'p9m-a', { cols: 80, rows: 24 }) : exec.call(sys(task), op, { ...SAMPLE[op] as object, ...more } as never)
    const err = await asked.then(() => null, (e: unknown) => e)
    expect(err).toBeInstanceOf(ExecutorError)
    expect(err).toMatchObject({ status: 403 })
    expect(calls).toEqual([])
    expect(inner.shell).not.toHaveBeenCalled()
  })

  it('wake still takes keys away: claudeCode.keys with liveTokens only', async () => {
    const { inner, calls } = fakeInner()
    await checked(inner, deps()).call(sys('wake'), 'claudeCode.keys', { name: 'p9m-a', liveTokens: ['t1'] })
    expect(calls).toEqual(['claudeCode.keys'])
  })

  // What a task may do is what someone who holds the web may do without any user: a longer list is a decision
  it('is exactly this', () => {
    expect(SYSTEM_OPS).toEqual({
      'deep-sleep': ['sandboxes.list', 'sandbox.state', 'sandbox.deepSleep'],
      'session-watch': ['sandboxes.list', 'sandbox.state', 'sandbox.start', 'timers.keepPrune', 'timers.restartCompanions'],
      'lock-watch': ['sandboxes.list', 'timers.enforceLock'],
      wake: ['sandboxes.list', 'sandbox.state', 'sandbox.busy', 'sandbox.start', 'sandbox.wake', 'sandbox.wakeEnded', 'claudeCode.keys', 'claudeCode.up'],
      tcp: ['sandbox.state', 'sandbox.busy', 'sandbox.start', 'inner.apps'],
      egress: ['host.info', 'egress.change', 'egress.ping', 'egress.gatewayStarted', 'egress.ready', 'egress.setRanges', 'egress.applyAll'],
      access: ['sandboxes.list', 'sandbox.state', 'inner.apps'],
      audit: ['audit.drain'],
      backup: ['backup.config'],
      disk: [],
      hub: ['sandboxes.list', 'inner.apps'],
      quota: ['sandboxes.list'],
      summary: ['host.info', 'sandboxes.list', 'sandbox.state', 'sandbox.usage', 'sandbox.disk'],
      'web-start': ['host.info', 'host.webNetworks'],
      events: ['events.drain', 'sandbox.quiet', 'sandbox.removalDone', 'sandbox.removalPending'],
      'last-seen': ['sandbox.remember'],
      'follow-up': ['sandbox.created', 'backup.restoreJob', 'backup.restoreCreated', 'backup.restoreCommit', 'backup.restoreAbandon', 'sandbox.create'],
      registry: ['registry.token'],
    })
  })
})

describe("the whole server's use (host.info: load)", () => {
  it('for the admin only: no other user, no system task gets it, asked for by name', async () => {
    const { inner, calls } = fakeInner()
    const exec = checked(inner, deps())
    for (const want of [['load'], ['resources', 'load']]) {
      for (const who of Object.keys(CALLERS) as Who[]) expect([who, await outcome(exec, CALLERS[who], 'host.info', { want })]).toEqual([who, CALLERS[who].role === 'admin' ? 'ok' : 403])
      calls.length = 0
      for (const t of TASKS) expect([t, await outcome(exec, sys(t), 'host.info', { want })]).toEqual([t, 403])
      expect(calls).toEqual([])
    }
  })
})

describe('the shape comes first', () => {
  it('what is not of its shape is refused (400) before anything else, also for the admin', async () => {
    const { inner, calls } = fakeInner()
    await expect(checked(inner, deps()).call(CALLERS.admin, 'sandbox.start', { name: 'p9m-a', cmd: ['sh'] } as never)).rejects.toMatchObject({ status: 400, message: 'args: an unknown key' })
    expect(calls).toEqual([])
  })
})

// What grant.use gives when an admin agreed: the admin's role, for one sandbox or for what a creator token made
describe("an admin's limited token is not the admin", () => {
  const BOSS = { sub: 'boss@x.test', role: 'admin', via: 'token', tokenId: 't9' } as const
  const LIMITED: Array<[string, Caller]> = [
    ['for one sandbox', { ...BOSS, sandbox: 'p9m-a' }],
    ['for what it made', { ...BOSS, creator: ['p9m-a'] }],
    ['a creator that made none yet', { ...BOSS, creator: [] }],
  ]
  const reachesA = LIMITED.slice(0, 2)
  const run = (c: Caller, op: OpName, args: unknown, own = false) => checked(fakeInner().inner, deps(own ? { ownerOf: () => BOSS.sub } : {})).call(c, op as never, args as never)

  it.each(LIMITED)("%s: none of the admin's operations", async (_, c) => {
    for (const op of (Object.keys(ACCESS) as OpName[]).filter(o => ACCESS[o] === 'admin')) await expect(run(c, op, SAMPLE[op]), op).rejects.toMatchObject({ status: 403, message: `the admin's only: ${op}` })
  })
  it.each(LIMITED)("%s: not the whole server's use", async (_, c) => {
    await expect(run(c, 'host.info', { want: ['load'] })).rejects.toMatchObject({ status: 403, message: "the admin's only: host.info load" })
  })
  it.each(LIMITED)('%s: no sandbox for someone else', async (_, c) => {
    await expect(run(c, 'sandbox.create', SAMPLE['sandbox.create'])).rejects.toMatchObject({ status: 403 })
  })
  it.each(reachesA)('%s: limits as a user has them', async (_, c) => {
    await expect(run(c, 'sandbox.setLimits', { name: 'p9m-a', limits: { cpus: 5 } }, true)).rejects.toMatchObject({ status: 400, message: 'limits.cpus: over what a user may set' })
    await expect(run(c, 'sandbox.setLimits', { name: 'p9m-a', limits: { memory: 9 * 2 ** 30 } }, true)).rejects.toMatchObject({ status: 400, message: 'limits.memory: over what a user may set' })
    await expect(run(c, 'sandbox.setLimits', { name: 'p9m-a', limits: { cpus: 4 } }, true)).resolves.toBeNull()
  })
  // Deleted, and made again by another user while the proof still counts
  it("for one sandbox: not one of its name that is another user's now", async () => {
    const c = LIMITED[0][1]
    await expect(run(c, 'sandbox.state', { name: 'p9m-a' })).rejects.toMatchObject({ message: 'Sandbox not found: p9m-a' })
    await expect(checked(fakeInner().inner, deps()).shell(c, 'p9m-a', { cols: 80, rows: 24 })).rejects.toMatchObject({ message: 'Sandbox not found: p9m-a' })
    expect(await run(c, 'sandboxes.list', {})).toEqual([])
    await expect(run(c, 'sandbox.state', { name: 'p9m-a' }, true)).resolves.toBeNull()
  })
  // The admin's desktop app opens a user's sandbox: the token is the admin's own, and its key goes in with this proof
  it("a creator token reaches another user's sandbox that the admin agreed to", async () => {
    await expect(run(LIMITED[1][1], 'sandbox.addExtraKey', SAMPLE['sandbox.addExtraKey'])).resolves.toBeNull()
  })
  it('a creator token still makes its own sandboxes', async () => {
    await expect(run(LIMITED[2][1], 'sandbox.create', { ...SAMPLE['sandbox.create'] as object, owner: BOSS.sub })).resolves.toBeNull()
  })
})

describe('what may never be done to the host', () => {
  it('a runtime that is not allowed, or a template not there, is refused even to the admin', async () => {
    const { inner } = fakeInner()
    const exec = checked(inner, deps())
    await expect(exec.call(CALLERS.admin, 'sandbox.create', { ...SAMPLE['sandbox.create'] as object, runtime: 'runc' } as never)).rejects.toMatchObject({ status: 403, message: 'runtime not allowed' })
    await expect(exec.call(CALLERS.admin, 'sandbox.create', { ...SAMPLE['sandbox.create'] as object, template: '../etc' } as never)).rejects.toMatchObject({ status: 403, message: 'template not known' })
    expect(await outcome(exec, CALLERS.admin, 'sandbox.create', { ...SAMPLE['sandbox.create'] as object, runtime: 'qemu', template: 'starter' })).toBe('ok')
  })

  it("limits: a user up to SANDBOX_MAX_*, the admin up to the host's", async () => {
    const { inner } = fakeInner()
    const exec = checked(inner, deps())
    await expect(exec.call(CALLERS.admin, 'sandbox.setLimits', { name: 'p9m-a', limits: { cpus: HOST.cpus + 1 } })).rejects.toMatchObject({ status: 400 })
    expect(await outcome(exec, CALLERS.admin, 'sandbox.setLimits', { name: 'p9m-a', limits: { cpus: HOST.cpus } })).toBe('ok')
    await expect(exec.call(CALLERS.owner, 'sandbox.setLimits', { name: 'p9m-a', limits: { cpus: 5 } })).rejects.toMatchObject({ status: 400 })
    await expect(exec.call(CALLERS.owner, 'sandbox.setLimits', { name: 'p9m-a', limits: { memory: 9 * 2 ** 30 } })).rejects.toMatchObject({ status: 400 })
    await expect(exec.call(CALLERS.owner, 'sandbox.create', { ...SAMPLE['sandbox.create'] as object, limits: { cpus: 5, memory: 2 ** 30 } } as never)).rejects.toMatchObject({ status: 400 })
  })

  it('mounts: only a folder under HOST_MOUNT_ROOTS', async () => {
    const { inner } = fakeInner()
    const mount = (host: string) => checked(inner, deps()).call(CALLERS.admin, 'sandbox.setMounts', { name: 'p9m-a', mounts: [{ host, target: '/data', readonly: false }] })
    await expect(mount('/')).rejects.toMatchObject({ status: 403 })
    await expect(mount('/etc')).rejects.toMatchObject({ status: 403 })
    await expect(mount('/srv/../etc')).rejects.toMatchObject({ status: 403 })
    // Docker says whether it is there: the executor has none of the host's folders
    await expect(mount('/srv/not-here')).resolves.toBeNull()
  })

  it('mounts: one it has already is not asked about again, so another can be taken away; changed, it is a new one', async () => {
    const { inner } = fakeInner()
    const has = { host: '/old', target: '/old', readonly: true }
    const exec = checked(inner, deps({ mountsNow: () => [has] }))
    const set = (m: typeof has) => exec.call(CALLERS.admin, 'sandbox.setMounts', { name: 'p9m-a', mounts: [m] })
    await expect(set(has)).resolves.toBeNull()
    await expect(set({ ...has, readonly: false })).rejects.toMatchObject({ status: 403 })
    await expect(set({ ...has, target: '/new' })).rejects.toMatchObject({ status: 403 })
  })

  it("a shell: only a sandbox's own container, and only for a person: no system task", async () => {
    const { inner } = fakeInner()
    const exec = checked(inner, deps())
    const size = { cols: 80, rows: 24 }
    await expect(exec.shell(CALLERS.owner, 'p9m-a-frps', size)).rejects.toThrow(/^Sandbox not found: /)
    await expect(exec.shell(CALLERS.admin, 'p9m-a-egress', size)).rejects.toThrow(/^Sandbox not found: /)
    await expect(exec.shell(CALLERS.other, 'p9m-a', size)).rejects.toThrow(/^Sandbox not found: /)
    for (const t of TASKS) await expect(exec.shell(sys(t), 'p9m-a', size), t).rejects.toMatchObject({ status: 403 })
    await exec.shell(CALLERS.owner, 'p9m-a', size)
    expect(inner.shell).toHaveBeenCalledTimes(1)
  })

  it('a shell in a container: the same, and both only from a browser session', async () => {
    const { inner } = fakeInner()
    const exec = checked(inner, deps()), o = { container: 'web', cols: 80, rows: 24 }
    await expect(exec.innerShell(CALLERS.owner, 'p9m-a-frps', o)).rejects.toThrow(/^Sandbox not found: /)
    await expect(exec.innerShell(CALLERS.other, 'p9m-a', o)).rejects.toThrow(/^Sandbox not found: /)
    for (const t of TASKS) await expect(exec.innerShell(sys(t), 'p9m-a', o), t).rejects.toMatchObject({ status: 403 })
    for (const via of ['token', 'admin-token', 'one-time'] as const) {
      const c = { ...CALLERS.owner, via } as Caller
      await expect(exec.innerShell(c, 'p9m-a', o), via).rejects.toMatchObject({ status: 403 })
      await expect(exec.shell(c, 'p9m-a', o), via).rejects.toMatchObject({ status: 403 })
    }
    expect([inner.shell, inner.innerShell].map(f => vi.mocked(f as () => unknown).mock.calls.length)).toEqual([0, 0])
    await exec.innerShell(CALLERS.owner, 'p9m-a', o)
    expect(inner.innerShell).toHaveBeenCalledExactlyOnceWith(CALLERS.owner, 'p9m-a', o)
  })

  it("a sandbox's logs: whoever reaches it; no system task", async () => {
    const { inner } = fakeInner()
    const exec = checked(inner, deps())
    const ask = (c: Caller, name = 'p9m-a') => exec.logs(c, name, { tail: 1, follow: true }, new AbortController().signal)
    await expect(ask(CALLERS.other)).rejects.toThrow(/^Sandbox not found: /)
    await expect(ask(CALLERS.owner, 'p9m-a-frps')).rejects.toThrow(/^Sandbox not found: /)
    for (const t of TASKS) await expect(ask(sys(t)), t).rejects.toMatchObject({ status: 403 })
    expect(inner.logs).not.toHaveBeenCalled()
    await ask(CALLERS.owner)
    expect(inner.logs).toHaveBeenCalledTimes(1)
  })

  it('files: whoever reaches the sandbox; no system task', async () => {
    const { inner } = fakeInner()
    const exec = checked(inner, deps())
    await expect(exec.download(CALLERS.other, 'p9m-a', '/root/x')).rejects.toThrow(/^Sandbox not found: /)
    for (const t of TASKS) {
      await expect(exec.upload(sys(t), 'p9m-a', '/root/x', Buffer.from('x')), t).rejects.toMatchObject({ status: 403 })
      await expect(exec.download(sys(t), 'p9m-a', '/root/x'), t).rejects.toMatchObject({ status: 403 })
    }
    await exec.upload(CALLERS.owner, 'p9m-a', '/root/x', Buffer.from('x'))
    expect(inner.upload).toHaveBeenCalledTimes(1)
  })
})

describe('the session watch through the checks', () => {
  it('starts a never-sleep sandbox stopped by something else, after two sightings, once; nothing else it was not given', async () => {
    const { setExecutorForTests } = await import('../../../services/executor/index')
    const { createSessionWatch } = await import('../../../services/sessionWatch')
    const seen: string[] = []
    const inner: Executor = {
      call: vi.fn(async (_c: Caller, op: OpName) => {
        seen.push(op)
        return op === 'sandbox.start' ? { result: 'started', from: 'sleep', ms: 1 } : null
      }) as never,
      shell: vi.fn() as never, innerShell: vi.fn() as never, download: vi.fn() as never, upload: vi.fn() as never, logs: vi.fn() as never,
    }
    setExecutorForTests(checked(inner, deps()))
    try {
      const woke: boolean[] = []
      const watch = createSessionWatch({
        running: async () => [], sessions: async () => new Map(), stoppedNeverSleep: async () => [{ name: 'p9m-a', since: 't1' }],
        woke: (_n, ok) => { woke.push(ok) }, log: () => {},
      })
      await watch.runOnce()
      await watch.runOnce()
      expect(seen.filter(op => op === 'sandbox.start')).toEqual(['sandbox.start'])
      expect(woke).toEqual([true])
      await expect(checked(inner, deps()).call({ sub: 'system', role: 'system', via: 'system', task: 'session-watch' }, 'sandbox.stop', { name: 'p9m-a' })).rejects.toMatchObject({ status: 403 })
    } finally { setExecutorForTests(null) }
  })
})
