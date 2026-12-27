import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ExecutorError } from '../../services/executor/errors'

vi.stubEnv('ADMIN_TOKEN', 'admin-secret')
const { setExecutorForTests } = await import('../../services/executor/index')
const { withLogin } = await import('../../services/login/context')
const { createSession } = await import('../../services/session')
const { sablierStopping } = await import('../../services/wake')
const { ADMIN } = await import('../helpers/fakeWeb')
const { testProofs } = await import('../helpers/proofs')
const { tempAuditLog } = await import('../helpers/auditLog')
const routes = { pause: (await import('../../routes/pause/POST')).default, resume: (await import('../../routes/resume/POST')).default }

let called: Array<[string, unknown, boolean]>
let answer: () => unknown
let log: ReturnType<typeof tempAuditLog>
beforeEach(() => {
  called = []; log = tempAuditLog()
  setExecutorForTests({ call: async (_c: unknown, op: string, args: unknown) => { called.push([op, args, sablierStopping('p9m-any')]); return answer() } } as never)
})
afterEach(() => { log.close(); setExecutorForTests(null) })
const ask = (what: keyof typeof routes, headers: Record<string, string> = {}) =>
  routes[what](new Request(`http://localhost/${what}`, { method: 'POST', headers: { host: 'localhost', origin: 'http://localhost', ...headers } }))
const asScript = (what: keyof typeof routes) => withLogin({ scriptProof: testProofs().prove(ADMIN) }, () => ask(what))

describe.each(['pause', 'resume'] as const)('POST /%s', what => {
  it('over HTTP nobody may, the admin neither, with the token or signed in; nothing is asked of the executor', async () => {
    expect((await ask(what)).status).toBe(401)
    for (const h of [{ authorization: 'Bearer admin-secret' }, { cookie: `p9m_session=${createSession('admin', 'admin')}` }] as Array<Record<string, string>>) {
      const res = await ask(what, h)
      expect([res.status, await res.json()], Object.keys(h)[0]).toEqual([403, { error: 'Only for the scripts that run beside the server' }])
    }
    expect(called).toEqual([])
    expect((await log.events()).filter(e => e.actor.sub === 'admin').map(e => [e.action, e.outcome])).toEqual([[`server.${what}`, 'denied'], [`server.${what}`, 'denied']])
  })
})

describe('for a script', () => {
  it('pause: in one call, during which no session probe of the web reaches a sandbox; who sleeps and who does not is answered and in the audit log', async () => {
    answer = () => ({ paused: ['p9m-a', 'p9m-b'], failed: ['p9m-c'] })
    const res = await asScript('pause')
    expect([res.status, await res.json()]).toEqual([200, { paused: ['p9m-a', 'p9m-b'], failed: ['p9m-c'] }])
    expect(called).toEqual([['sandboxes.pause', {}, true]])
    expect(sablierStopping('p9m-any')).toBe(false)
    expect((await log.events()).map(e => [e.action, e.outcome, e.detail])).toEqual([['server.pause', 'ok', { paused: 2, failed: 'p9m-c' }]])
  })
  it('resume', async () => {
    answer = () => ({ started: ['p9m-a'], failed: [] })
    const res = await asScript('resume')
    expect([res.status, await res.json()]).toEqual([200, { started: ['p9m-a'], failed: [] }])
    expect(called).toEqual([['sandboxes.resume', {}, false]])
    expect((await log.events()).map(e => [e.action, e.outcome, e.detail])).toEqual([['server.resume', 'ok', { started: 1 }]])
  })
  it('resume while the start of the server did not go through: why', async () => {
    answer = () => { throw new ExecutorError(409, 'the start is not through') }
    const res = await asScript('resume')
    expect([res.status, await res.json()]).toEqual([409, { error: 'the start is not through' }])
  })
})
