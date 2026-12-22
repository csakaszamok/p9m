import fs from 'fs'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { abandonRestore, acceptCreated, commitRestore, restoreJobView, runRestoreAsNew } from '../../../services/backup/restore'
import { jobToCreate, MAX_UNFINISHED, newJob, PREPARED_FOR_MS, resetJobsForTests, sweepJobs, type RestoreJob } from '../../../services/backup/restoreJobs'
import { holdOf } from '../../../services/hold'
import { holdSandbox, releaseHold } from '../../../services/holdWrite'
import { forgetSandboxDir, newSandboxDir, sandboxDir } from '../../../services/sandboxPaths'
import { newIncarnation } from '../../../services/executor/runs'

const ANN = 'ann@x', BOB = 'bob@x'

/** A sandbox folder of that owner; held for that job when given */
function sandbox(name: string, owner = ANN, restoreJob?: string): void {
  const dir = newSandboxDir(owner, name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'docker-compose.yml'), `services: {}\nx-owner: ${owner}\n`)
  forgetSandboxDir()
  if (restoreJob) {
    holdSandbox(name, 'restore', false, { restoreJob })
    const job = jobOf(restoreJob)
    if (job) job.incarnation = newIncarnation(dir) // as its create binds it (sandboxOps.ts)
  }
}
const made: RestoreJob[] = []
const jobOf = (id: string) => made.find(j => j.id === id)

/** A job of ann's, prepared: the web is to make its sandbox */
function prepared(name = 'p9m-new', owner = ANN): RestoreJob {
  const rj = newJob({ owner, backupId: 'b1', entryId: 'e1', raw: name.replace(/^p9m-/, ''), name })
  made.push(rj)
  rj.phase = 'prepared'
  rj.preparedAt = Date.now()
  rj.settings = { name: rj.raw, create_inner_stack: false }
  return rj
}
const code = (f: () => unknown) => { try { f(); return 'done' } catch (e) { return (e as { code?: string }).code ?? (e as Error).message } }

beforeEach(() => { resetJobsForTests(); fs.rmSync(process.env.SANDBOXES_DIR!, { recursive: true, force: true }); forgetSandboxDir() })
afterEach(() => { vi.useRealTimers() })

describe('a restore as new, step by step', () => {
  it('prepared, created (the sandbox held for it), committed: each once', async () => {
    const rj = prepared()
    expect(restoreJobView(ANN, rj.id)).toEqual({ phase: 'prepared', name: 'p9m-new', settings: { name: 'new', create_inner_stack: false } })
    sandbox('p9m-new', ANN, rj.id)
    acceptCreated(ANN, { jobId: rj.id, name: 'p9m-new' })
    expect(rj.phase).toBe('created')
    await expect(rj.created.promise).resolves.toBeUndefined()
    expect(commitRestore(ANN, rj.id)).toEqual({ phase: 'committed' })
    await expect(rj.committed.promise).resolves.toBeUndefined()
  })
  it("another owner's job is not there, at every step (the admin's too)", () => {
    const rj = prepared()
    sandbox('p9m-new', ANN, rj.id)
    for (const owner of [BOB, 'admin']) {
      expect(code(() => restoreJobView(owner, rj.id))).toBe('NOT_FOUND')
      expect(code(() => acceptCreated(owner, { jobId: rj.id, name: 'p9m-new' }))).toBe('NOT_FOUND')
      expect(code(() => commitRestore(owner, rj.id))).toBe('NOT_FOUND')
      expect(code(() => abandonRestore(owner, rj.id, 'x'))).toBe('NOT_FOUND')
    }
    expect(code(() => restoreJobView(ANN, 'no-such-job'))).toBe('NOT_FOUND')
    expect(rj.phase).toBe('prepared')
  })
  it.each<[string, (id: string) => void]>([
    ['without the job\'s hold', () => sandbox('p9m-new')],
    ['held for another job', () => sandbox('p9m-new', ANN, 'other-job')],
    ['held for a backup', () => { sandbox('p9m-new'); holdSandbox('p9m-new', 'backup', false) }],
    ["of another owner", id => sandbox('p9m-new', BOB, id)],
    ['not there', () => {}],
  ])('created for a sandbox %s: refused, and the job waits on', (_, make) => {
    const rj = prepared()
    make(rj.id)
    expect(code(() => acceptCreated(ANN, { jobId: rj.id, name: 'p9m-new' }))).toBe('INVALID')
    expect(rj.phase).toBe('prepared')
  })
  it('created for another name, or another incarnation: refused', () => {
    const rj = prepared()
    sandbox('p9m-new', ANN, rj.id)
    expect(code(() => acceptCreated(ANN, { jobId: rj.id, name: 'p9m-other' }))).toBe('INVALID')
    expect(code(() => acceptCreated(ANN, { jobId: rj.id, name: 'p9m-new', incarnation: 'not-its-own' }))).toBe('INVALID')
  })
  it('commit before created: refused; asked again after: the first answer, nothing done twice', () => {
    const rj = prepared()
    expect(code(() => commitRestore(ANN, rj.id))).toBe('BUSY')
    sandbox('p9m-new', ANN, rj.id)
    acceptCreated(ANN, { jobId: rj.id, name: 'p9m-new' })
    acceptCreated(ANN, { jobId: rj.id, name: 'p9m-new' }) // told again
    expect(commitRestore(ANN, rj.id)).toEqual({ phase: 'committed' })
    expect(commitRestore(ANN, rj.id)).toEqual({ phase: 'committed' })
    // Its answer lost: the job says where it is, and nothing is made again
    expect(restoreJobView(ANN, rj.id)).toEqual({ phase: 'committed', name: 'p9m-new' })
  })
  it('a job that failed: created for it marks its sandbox held and failed, never removes it', () => {
    const rj = prepared()
    abandonRestore(ANN, rj.id, 'over the quota')
    expect(restoreJobView(ANN, rj.id)).toEqual({ phase: 'failed', name: 'p9m-new', message: 'over the quota' })
    sandbox('p9m-new', ANN, rj.id)
    expect(code(() => acceptCreated(ANN, { jobId: rj.id, name: 'p9m-new' }))).toBe('BUSY')
    expect(holdOf('p9m-new')).toMatchObject({ reason: 'restore', restoreJob: rj.id, failed: 'over the quota' })
    expect(fs.existsSync(newSandboxDir(ANN, 'p9m-new'))).toBe(true)
  })
  it('given up once created: nothing changes (the executor goes on with it)', () => {
    const rj = prepared()
    sandbox('p9m-new', ANN, rj.id)
    acceptCreated(ANN, { jobId: rj.id, name: 'p9m-new' })
    abandonRestore(ANN, rj.id, 'late')
    expect(rj.phase).toBe('created')
  })
})

describe('limits', () => {
  it(`more than ${MAX_UNFINISHED} unfinished jobs: refused; a finished one makes room`, () => {
    const all = Array.from({ length: MAX_UNFINISHED }, (_, i) => prepared(`p9m-n${i}`))
    expect(code(() => newJob({ owner: ANN, backupId: 'b', entryId: 'e', raw: 'more', name: 'p9m-more' }))).toBe('BUSY')
    abandonRestore(ANN, all[0].id, 'gone')
    expect(code(() => newJob({ owner: ANN, backupId: 'b', entryId: 'e', raw: 'more', name: 'p9m-more' }))).toBe('done')
  })
  it('only a prepared job runs out after an hour; one being prepared or created does not', () => {
    vi.useFakeTimers({ now: new Date('2026-12-21T10:00:00Z') })
    const waiting = prepared('p9m-wait')
    const looking = newJob({ owner: ANN, backupId: 'b', entryId: 'e', raw: 'look', name: 'p9m-look' })
    const made = prepared('p9m-made')
    sandbox('p9m-made', ANN, made.id)
    acceptCreated(ANN, { jobId: made.id, name: 'p9m-made' })
    vi.setSystemTime(Date.now() + PREPARED_FOR_MS + 1)
    sweepJobs()
    expect([waiting.phase, looking.phase, made.phase]).toEqual(['failed', 'preparing', 'created'])
    expect(waiting.message).toContain('within an hour')
  })
})

describe('a create that names a job (sandbox.create with restoreJob), checked by the executor', () => {
  it('only a prepared job of that owner, for that name', () => {
    const rj = prepared()
    expect(code(() => jobToCreate(rj.id, BOB, 'p9m-new'))).toBe('NOT_FOUND')
    expect(code(() => jobToCreate('no-such', ANN, 'p9m-new'))).toBe('NOT_FOUND')
    expect(code(() => jobToCreate(rj.id, ANN, 'p9m-other'))).toBe('INVALID')
    expect(jobToCreate(rj.id, ANN, 'p9m-new')).toBe(rj)
    const looking = newJob({ owner: ANN, backupId: 'b', entryId: 'e', raw: 'look', name: 'p9m-look' })
    expect(code(() => jobToCreate(looking.id, ANN, 'p9m-look'))).toBe('BUSY')
    abandonRestore(ANN, rj.id, 'given up')
    expect(code(() => jobToCreate(rj.id, ANN, 'p9m-new'))).toBe('BUSY')
  })
  it('a sandbox of the name made again (another incarnation than its create bound) is not the job\'s', () => {
    const rj = prepared()
    sandbox('p9m-new', ANN, rj.id)
    rj.incarnation = 'an-earlier-one'
    expect(code(() => acceptCreated(ANN, { jobId: rj.id, name: 'p9m-new' }))).toBe('INVALID')
  })
})

describe('a job given up', () => {
  it('while it waited in the queue: nothing is looked at, never prepared', async () => {
    const rj = newJob({ owner: ANN, backupId: 'b1', entryId: 'e1', raw: 'q', name: 'p9m-q' })
    abandonRestore(ANN, rj.id, 'the web gave up')
    await expect(runRestoreAsNew(rj)).rejects.toThrow('the web gave up')
    expect(rj.phase).toBe('failed')
    await expect(rj.prepared.promise).rejects.toThrow()
  })
})

// An executor restart: its jobs are in memory and go; what is on the disk stays
describe('an executor restart during a restore as new', () => {
  it('after its sandbox was made: held and failed, never started, never discarded; the web\'s next step is refused', async () => {
    const { recoverHolds } = await import('../../../services/backup/run')
    const rj = prepared()
    sandbox('p9m-new', ANN, rj.id)
    resetJobsForTests()
    expect(await recoverHolds(['p9m-new'])).toEqual([])
    expect(holdOf('p9m-new')).toMatchObject({ reason: 'restore', restoreJob: rj.id, failed: 'Purgatorium was stopped meanwhile' })
    expect(sandboxDir('p9m-new')).not.toBeNull()
    expect(code(() => acceptCreated(ANN, { jobId: rj.id, name: 'p9m-new' }))).toBe('NOT_FOUND')
    expect(code(() => commitRestore(ANN, rj.id))).toBe('NOT_FOUND')
  })
  it('after its data was in and it was let go: a whole sandbox, left alone', async () => {
    const { recoverHolds } = await import('../../../services/backup/run')
    const rj = prepared()
    sandbox('p9m-new', ANN, rj.id)
    releaseHold('p9m-new')
    resetJobsForTests()
    expect(await recoverHolds(['p9m-new'])).toEqual([])
    expect(holdOf('p9m-new')).toBeNull()
    expect(code(() => commitRestore(ANN, rj.id))).toBe('NOT_FOUND')
  })
})

describe('a job that fails once its sandbox is made (the create bound its incarnation), before the web said so', () => {
  it.each<[string, (rj: RestoreJob) => void]>([
    ['given up by the web', rj => abandonRestore(ANN, rj.id, 'the web gave up')],
    ['run out', rj => { rj.preparedAt = Date.now() - PREPARED_FOR_MS - 1; sweepJobs() }],
  ])('%s: its sandbox is held and failed at once', (_, end) => {
    const rj = prepared()
    sandbox('p9m-new', ANN, rj.id)
    end(rj)
    expect(holdOf('p9m-new')).toMatchObject({ restoreJob: rj.id, failed: expect.any(String) })
  })
  it('a sandbox of the name that is not the bound one is left as it is', () => {
    const rj = prepared()
    sandbox('p9m-new', ANN, rj.id)
    rj.incarnation = 'another'
    abandonRestore(ANN, rj.id, 'the web gave up')
    expect(holdOf('p9m-new')?.failed).toBeUndefined()
  })
})

