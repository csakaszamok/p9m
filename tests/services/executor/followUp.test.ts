import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'

/** The sandboxes that are there: their incarnations */
const there = new Map<string, string>()
vi.mock('../../../services/executor/runs', async orig => ({ ...(await orig<typeof import('../../../services/executor/runs')>()), incarnationOf: (name: string) => there.get(name) ?? null }))
const { checked } = await import('../../../services/executor/checks')
const { CREATED_WITHIN_MS, followUpCaller, openCreate, resetFollowUpsForTests } = await import('../../../services/executor/followUp')
const { failJob, finishJob, newJob, resetJobsForTests } = await import('../../../services/backup/restoreJobs')
import path from 'path'
import type { CheckDeps } from '../../../services/executor/checks'
import type { Executor, OpName } from '../../../services/executor/ops'
import type { Caller } from '../../../services/executor/types'
import type { Principal } from '../../../services/principal'

const ANN: Principal = { sub: 'ann@x.test', role: 'user', via: 'session' }
const BOB: Principal = { sub: 'bob@x.test', role: 'user', via: 'session' }
const ADMIN: Principal = { sub: 'admin', role: 'admin', via: 'admin-token' }
const FOLLOW: Caller = { sub: 'system', role: 'system', via: 'system', task: 'follow-up' }
const SIGNED = '{"owner":"ann@x.test"}.sig'
const G = 2 ** 30

let owners: Record<string, string>
let ran: Array<[string, Caller]>
/** The name the next create draws: a person gives none */
let drawn: string
/** The executor with its checks; its create makes the sandbox */
function setup(more: Partial<CheckDeps> = {}) {
  const inner = {
    call: vi.fn(async (c: Caller, op: OpName, args: { rawName?: string; owner?: string }) => {
      ran.push([op, c])
      if (op !== 'sandbox.create') return null
      const name = `p9m-${args.rawName ?? drawn}`
      owners[name] = args.owner!
      there.set(name, `made-${there.size + 1}`)
      return { name }
    }),
    shell: vi.fn(), download: vi.fn(), upload: vi.fn(), logs: vi.fn(),
  } as unknown as Executor
  return checked(inner, {
    ownerOf: n => owners[n] ?? null, allowedRuntimes: () => ['sysbox'], templates: () => ['starter', 'empty'], hostLimits: async () => ({ cpus: 8, memory: 16 * G }),
    userMax: () => ({ cpus: 4, memory: 8 * G }), defaultLimits: () => ({ cpus: 2, memory: 4 * G }), mountRoots: () => [], mountsNow: () => [], ...more,
  })
}
const create = { innerStack: false, owner: ANN.sub, ownerKeys: SIGNED }
const created = (exec: Executor, name = 'p9m-new', incarnation = there.get(name) ?? 'gone') => exec.call(FOLLOW, 'sandbox.created', { name, ms: 5, incarnation })
const no = (p: Promise<unknown>, rule: RegExp = /^follow-up: /) => expect(p).rejects.toMatchObject({ status: 403, message: expect.stringMatching(rule) })

beforeEach(() => { owners = {}; ran = []; drawn = 'new'; there.clear(); resetFollowUpsForTests(); resetJobsForTests() })
afterEach(() => { vi.useRealTimers() })

describe('follow-up: how long a create took', () => {
  it('once, only for a sandbox just made, as its maker', async () => {
    const exec = setup()
    owners['p9m-old'] = ANN.sub; there.set('p9m-old', 'i')
    await no(created(exec, 'p9m-old'))
    await exec.call(ANN, 'sandbox.create', create)
    await created(exec)
    expect(ran).toEqual([['sandbox.create', ANN], ['sandbox.created', ANN]])
    await no(created(exec))
    expect(ran).toHaveLength(2)
  })

  it('also one the admin made for someone else, and one a creator token made, whose proof does not name it yet', async () => {
    const exec = setup()
    await exec.call(ADMIN, 'sandbox.create', create)
    await created(exec)
    const token: Principal = { sub: ANN.sub, role: 'user', via: 'token', tokenId: 't', creator: ['p9m-a'] }
    drawn = 'two'
    await exec.call(token, 'sandbox.create', create)
    await created(exec, 'p9m-two')
    expect(ran.at(-1)![1]).toMatchObject({ sub: ANN.sub, tokenId: 't', creator: ['p9m-a', 'p9m-two'] })
    expect(token.creator).toEqual(['p9m-a'])
  })

  it('a create that failed, or was refused, opens none', async () => {
    const exec = checked({ call: async () => { throw new Error('no space') } } as unknown as Executor, { ownerOf: () => null, allowedRuntimes: () => [], templates: () => [], hostLimits: async () => ({ cpus: 1, memory: 1 }) })
    await expect(exec.call(ANN, 'sandbox.create', create)).rejects.toThrow('no space')
    await expect(setup().call(BOB, 'sandbox.create', create)).rejects.toMatchObject({ status: 403 })
    there.set('p9m-new', 'x'); owners['p9m-new'] = ANN.sub
    await no(created(setup()))
  })

  it('no longer after 30 minutes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const exec = setup()
    await exec.call(ANN, 'sandbox.create', create)
    drawn = 'two'
    await exec.call(ANN, 'sandbox.create', create)
    vi.setSystemTime(Date.now() + CREATED_WITHIN_MS - 1)
    await created(exec)
    vi.setSystemTime(Date.now() + 2)
    await no(created(exec, 'p9m-two'))
  })

  it("not once it was deleted, nor for another of its name; that one's create opens its own", async () => {
    const exec = setup()
    await exec.call(ANN, 'sandbox.create', create)
    there.delete('p9m-new'); delete owners['p9m-new']
    await no(created(exec))
    await exec.call(ANN, 'sandbox.create', create)
    there.set('p9m-new', 'made-another-way'); owners['p9m-new'] = BOB.sub
    await no(created(exec))
    // Bob's takes the place of Ann's, which was never used
    await exec.call(ANN, 'sandbox.create', create)
    await exec.call(BOB, 'sandbox.create', { ...create, owner: BOB.sub })
    await created(exec)
    expect(ran.at(-1)).toEqual(['sandbox.created', BOB])
    await no(created(exec))
  })

  it("the late word of a deleted sandbox's create does not use up the one of a new sandbox of its name", async () => {
    const exec = setup()
    await exec.call(ANN, 'sandbox.create', create)
    const first = there.get('p9m-new')!
    there.delete('p9m-new')
    there.set('p9m-other', 'x') // the next one's incarnation is another
    await exec.call(ANN, 'sandbox.create', create)
    expect(there.get('p9m-new')).not.toBe(first)
    await no(created(exec, 'p9m-new', first))
    await created(exec)
    expect(ran.at(-1)![0]).toBe('sandbox.created')
  })

  it('none is opened for a sandbox that is not there', () => {
    openCreate('p9m-gone', ANN)
    there.set('p9m-gone', 'later')
    expect(() => followUpCaller('sandbox.created', { name: 'p9m-gone', ms: 1, incarnation: 'later' })).toThrow('follow-up: ')
  })
})

/** Ann's restore as new, looked at: its settings are there */
function prepared(by: Principal | undefined = ANN, settings: Record<string, unknown> = {}) {
  const job = newJob({ owner: ANN.sub, backupId: 'b', entryId: 'e', raw: 'new', name: 'p9m-new', by })
  job.phase = 'prepared'
  job.preparedAt = Date.now()
  job.settings = { name: 'new', create_inner_stack: false, runtime: 'sysbox', template: 'starter', cpus: 1, memory: '2048m', idle_timeout: '2d', deep_sleep_after: 'off', ...settings }
  return job
}
const asTheJob = (restoreJob: string) => ({ rawName: 'new', innerStack: false, owner: ANN.sub, runtime: 'sysbox', template: 'starter', limits: { cpus: 1, memory: 2 * G }, idleTimeout: '48h', deepSleepAfter: 'off', ownerKeys: SIGNED, restoreJob })

describe('follow-up: a restore as new', () => {
  it('each step is done as the person who asked for it, whatever became of their session', async () => {
    const exec = setup(), job = prepared()
    const jobId = job.id
    await exec.call(FOLLOW, 'backup.restoreJob', { jobId })
    await exec.call(FOLLOW, 'sandbox.create', asTheJob(jobId))
    await exec.call(FOLLOW, 'backup.restoreCreated', { jobId, name: 'p9m-new' })
    await exec.call(FOLLOW, 'backup.restoreCommit', { jobId })
    await exec.call(FOLLOW, 'backup.restoreAbandon', { jobId, message: 'x' })
    await created(exec)
    expect(ran.map(r => r[0])).toEqual(['backup.restoreJob', 'sandbox.create', 'backup.restoreCreated', 'backup.restoreCommit', 'backup.restoreAbandon', 'sandbox.created'])
    expect(ran.every(r => r[1] === ANN)).toBe(true)
  })

  it('restoreCommit for an unknown job, and for a done one: 403; how it went may still be asked', async () => {
    const exec = setup(), job = prepared()
    await no(exec.call(FOLLOW, 'backup.restoreCommit', { jobId: '0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f' }))
    await no(exec.call(FOLLOW, 'backup.restoreJob', { jobId: '0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f' }))
    finishJob(job)
    const failed = prepared()
    failJob(failed, 'given up')
    for (const jobId of [job.id, failed.id]) {
      await no(exec.call(FOLLOW, 'backup.restoreCommit', { jobId }))
      await no(exec.call(FOLLOW, 'backup.restoreCreated', { jobId, name: 'p9m-new' }))
      await no(exec.call(FOLLOW, 'backup.restoreAbandon', { jobId, message: 'x' }))
      await no(exec.call(FOLLOW, 'sandbox.create', asTheJob(jobId)))
    }
    expect(ran).toEqual([])
    await exec.call(FOLLOW, 'backup.restoreJob', { jobId: failed.id })
    expect(ran).toEqual([['backup.restoreJob', ANN]])
  })

  it('a job nobody is known to have asked for is gone on with by nobody', async () => {
    const job = prepared()
    delete job.by
    await no(setup().call(FOLLOW, 'backup.restoreJob', { jobId: job.id }))
  })

  it("a create with another owner, name or template than the job's: 403", async () => {
    const exec = setup(), job = prepared()
    const good = asTheJob(job.id)
    const { restoreJob: _, ...noJob } = good, { limits: _l, ...noLimits } = good, { idleTimeout: _i, ...noIdle } = good, { template: _t, ...noTemplate } = good
    for (const [what, args] of Object.entries<Record<string, unknown>>({
      'no job': noJob, 'another job': { ...good, restoreJob: '0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f' },
      owner: { ...good, owner: BOB.sub }, name: { ...good, rawName: 'other' }, template: { ...good, template: 'empty' }, runtime: { ...good, runtime: 'runc' }, 'no template': noTemplate,
      cpus: { ...good, limits: { cpus: 2, memory: 2 * G } }, memory: { ...good, limits: { cpus: 1, memory: 4 * G } }, 'no limits': noLimits,
      idle: { ...good, idleTimeout: '1h' }, 'no idle': noIdle, deep: { ...good, deepSleepAfter: '1d' },
      'an inner stack': { ...good, innerStack: true }, 'a key': { ...good, sshKeys: ['ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA a'] }, 'no keys': { ...good, sshKeys: [] },
      'a host folder': { ...good, mounts: [{ host: '/srv/data', target: '/data', readonly: true }] }, 'no host folders': { ...good, mounts: [] }, 'a disk limit': { ...good, disk: 50 * G },
    })) await expect(exec.call(FOLLOW, 'sandbox.create', args as never), what).rejects.toMatchObject({ status: 403 })
    expect(ran).toEqual([])
    await exec.call(FOLLOW, 'sandbox.create', good)
  })

  it('of a template that was removed since: the empty one, and no other', async () => {
    vi.stubEnv('TEMPLATES_DIR', path.resolve('templates'))
    const exec = setup(), args = asTheJob(prepared(ANN, { template: 'dind-standard' }).id)
    await no(exec.call(FOLLOW, 'sandbox.create', args))
    await no(exec.call(FOLLOW, 'sandbox.create', { ...args, template: 'dind-standard' }))
    await no(exec.call(FOLLOW, 'sandbox.create', { ...args, template: 'empty', innerStack: true }))
    await exec.call(FOLLOW, 'sandbox.create', { ...args, template: 'empty' })
  })

  it('the disk limit is the one the restore has, neither another nor none', async () => {
    const exec = setup(), job = prepared(ANN, { disk: '51200m' }), args = asTheJob(job.id)
    await no(exec.call(FOLLOW, 'sandbox.create', args))
    await no(exec.call(FOLLOW, 'sandbox.create', { ...args, disk: 60 * G }))
    await exec.call(FOLLOW, 'sandbox.create', { ...args, disk: 50 * G })
  })

  it("what the backup does not say is the server's default, at most the host's", async () => {
    const job = prepared(ANN, { cpus: undefined, memory: undefined, idle_timeout: undefined, deep_sleep_after: undefined })
    const { idleTimeout: _i, deepSleepAfter: _d, ...args } = asTheJob(job.id)
    const exec = setup({ hostLimits: async () => ({ cpus: 1, memory: 16 * G }) })
    await no(exec.call(FOLLOW, 'sandbox.create', { ...args, limits: { cpus: 1, memory: 8 * G } }))
    await no(exec.call(FOLLOW, 'sandbox.create', { ...args, limits: { cpus: 1, memory: 4 * G }, idleTimeout: 'off' }))
    await exec.call(FOLLOW, 'sandbox.create', { ...args, limits: { cpus: 1, memory: 4 * G } })
  })

  it('not while it is being looked at, and not again once its sandbox was made', async () => {
    const exec = setup(), job = prepared()
    job.phase = 'preparing'
    await no(exec.call(FOLLOW, 'sandbox.create', asTheJob(job.id)))
    job.phase = 'prepared'
    job.incarnation = 'made'
    await no(exec.call(FOLLOW, 'sandbox.create', asTheJob(job.id)))
    expect(ran).toEqual([])
  })

  it('the usual checks of whoever asked stay: a runtime no longer allowed, a token for one sandbox', async () => {
    await expect(setup({ allowedRuntimes: () => [] }).call(FOLLOW, 'sandbox.create', asTheJob(prepared().id))).rejects.toMatchObject({ status: 403, message: 'runtime not allowed' })
    await expect(setup().call(FOLLOW, 'sandbox.create', asTheJob(prepared({ ...ANN, via: 'token', tokenId: 't', sandbox: 'p9m-a' }).id))).rejects.toMatchObject({ status: 403, message: 'a token for one sandbox makes none' })
  })
})
