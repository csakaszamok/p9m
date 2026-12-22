import { afterEach, beforeEach, expect, it, vi } from 'vitest'

vi.mock('../../services/executor/runs', async orig => ({ ...(await orig<typeof import('../../services/executor/runs')>()), incarnationOf: () => 'i1' }))
vi.stubEnv('RUNTIMES_DIR', './runtimes')
vi.stubEnv('TEMPLATES_DIR', './templates')
const { askRestore } = await import('../../services/restoreAsNew')
const { checked } = await import('../../services/executor/checks')
const { createSocketExecutor } = await import('../../services/executor/client')
const { setExecutorForTests } = await import('../../services/executor/index')
const { startExecutorServer } = await import('../../services/executor/server')
const { finishJob, jobById, newJob, resetJobsForTests } = await import('../../services/backup/restoreJobs')
const { withLogin } = await import('../../services/login/context')
const { setLoginForTests } = await import('../../services/login/index')
import type { Executor, OpName } from '../../services/executor/ops'
import type { Caller } from '../../services/executor/types'
import type { Principal } from '../../services/principal'
import { testProofs } from '../helpers/proofs'
import { testSocket } from '../helpers/testSocket'

/** The web's own code, its socket client, the executor's server and checks: a restore as new whose person is gone right after they asked */
const ANN = { sub: 'ann@x.test', role: 'user', via: 'session' } as const
const G = 2 ** 30
let close: () => Promise<unknown>
let errors: ReturnType<typeof vi.spyOn>
beforeEach(() => { errors = vi.spyOn(console, 'error').mockImplementation(() => {}); vi.spyOn(console, 'log').mockImplementation(() => {}) })
afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); setLoginForTests(null); setExecutorForTests(null); resetJobsForTests(); await close() })

it('goes on to its end, as them, and asks nobody who they are any more', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const l = testProofs()
  let signedIn = true
  const asked: string[] = []
  setLoginForTests({
    call: async (op: string, a: { owner: string }) => {
      asked.push(op)
      if (op === 'sshKeys.signed') return l.keysOf(a.owner, [])
      if (op !== 'prove') throw new Error(`not in this test: ${op}`)
      return signedIn ? { signedIn: true, proof: l.prove(ANN), principal: ANN, session: { exp: 2e9, idleLeft: null } } : { signedIn: false }
    },
  } as never)

  const ran: Array<[string, Caller]> = []
  const inner = {
    call: async (c: Caller, op: OpName, a: { jobId: string; restoreJob: string; want: string[] }) => {
      ran.push([op, c])
      switch (op) {
        case 'host.info': return { resources: { cpus: 8, memory: 16 * G }, runtimeMissing: null, defaultRuntime: 'sysbox' }
        case 'sandboxes.list': return []
        case 'backup.restore': {
          const job = newJob({ owner: c.sub, backupId: 'b', entryId: 'e', raw: 'new', name: 'p9m-new', by: c as Principal })
          Object.assign(job, { phase: 'prepared', preparedAt: Date.now(), settings: { name: 'new', create_inner_stack: false, runtime: 'sysbox', template: 'starter', cpus: 1, memory: '2048m', idle_timeout: '2d' } })
          return { name: job.name, jobId: job.id }
        }
        case 'backup.restoreJob': { const j = jobById(a.jobId)!; return { phase: j.phase, name: j.name, settings: j.settings } }
        case 'sandbox.create':
          // A long one
          vi.setSystemTime(Date.now() + 10 * 60_000)
          jobById(a.restoreJob)!.incarnation = 'i1'
          return { name: 'p9m-new', run: { incarnation: 'i1', revision: 'r' }, expected: [], tunnel: false }
        case 'backup.restoreCreated': jobById(a.jobId)!.phase = 'created'; return null
        case 'backup.restoreCommit': finishJob(jobById(a.jobId)!); return { phase: 'committed' }
        default: return null
      }
    },
  } as unknown as Executor
  const path = testSocket()
  const server = await startExecutorServer({ path, maxUpload: 1, proofs: l.proofs, exec: checked(inner, { ownerOf: () => ANN.sub, allowedRuntimes: () => ['sysbox'], templates: () => ['starter'] }) })
  close = () => server.close()
  setExecutorForTests(createSocketExecutor({ path }))

  await withLogin({ session: 's' }, () => askRestore(ANN, { of: { sandbox: 'p9m-shop' }, entryId: '0123456789abcdef'.repeat(4), way: { how: 'restore_as_new', name: 'new' } }))
  signedIn = false
  await vi.waitFor(() => expect(ran.map(r => r[0])).toContain('backup.restoreCommit'), { timeout: 10_000 })

  const steps = ran.filter(([op]) => op !== 'host.info' && op !== 'sandboxes.list')
  expect(steps.map(s => s[0])).toEqual(['backup.restore', 'backup.restoreJob', 'sandbox.create', 'sandbox.created', 'backup.restoreCreated', 'backup.restoreCommit'])
  expect(steps.every(([, c]) => c.sub === ANN.sub && c.role === 'user')).toBe(true)
  expect(asked.filter(a => a === 'prove')).toHaveLength(1)
  expect(errors).not.toHaveBeenCalled()
}, 20_000)
