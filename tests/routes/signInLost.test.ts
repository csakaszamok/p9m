import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

vi.stubEnv('ADMIN_TOKEN', 'admin-secret')
vi.stubEnv('PUBLIC_URL', 'http://p9m.lvh.me')
vi.stubEnv('HOST_MOUNT_ROOTS', '/srv')
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-lost-'))
vi.stubEnv('SANDBOXES_DIR', root)

import { setExecutorForTests } from '../../services/executor'
import { ExecutorError } from '../../services/executor/errors'
import type { Caller } from '../../services/executor/types'
import { LoginDownError } from '../../services/login/client'
import { createSession } from '../../services/session'

/**
 * A user's call finds out late that they are signed out, or that nobody can tell (services/executor/client.ts). That
 * says nothing about the sandbox: no route may answer that there is none (404), or that something broke (500, 502).
 */
const NAME = 'p9m-lost'
const DIR = path.resolve('routes/sandboxes/[name]')
let lost: () => Error

const files = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? files(path.join(d, e.name)) : /^[A-Z]+\.ts$/.test(e.name) ? [path.join(d, e.name)] : [])
const routes = files(DIR).map(f => path.relative(DIR, f).split(path.sep).join('/')).sort()

/** What a route wants before it asks for the sandbox */
const BODY: Record<string, object> = {
  'PATCH.ts': { idle_timeout: '1h' }, 'app-names/PUT.ts': { names: ['shop'] }, 'ports/PUT.ts': { ports: [] },
  'mounts/POST.ts': { host: '/srv/data', target: '/data' }, 'files/mkdir/POST.ts': { path: '/root/x' }, 'app-ticket/POST.ts': { app: 'https://a.example.com/' },
}
const QUERY: Record<string, string> = { 'mounts/DELETE.ts': '?target=/data', 'files/content/GET.ts': '?path=/root/x', 'files/content/PUT.ts': '?path=/root/x', 'files/text/GET.ts': '?path=/root/x', 'files/DELETE.ts': '?path=/root/x' }

beforeAll(() => {
  const dir = path.join(root, 'admin', NAME)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'docker-compose.yml'), 'services:\n  sandbox:\n    labels:\n      p9m.owner: "admin"\n      p9m.ssh: "true"\n')
})
beforeEach(() => {
  const refuse = async (c: Caller) => { if (c.role !== 'system') throw lost(); return null }
  // Purgatorium's own calls go on: the pages look for the sandbox as such
  const call = async (c: Caller, op: string) => { await refuse(c); return op === 'sandbox.state' ? { name: NAME, status: 'running' } : op === 'backup.config' ? { keepDeletedMs: 1 } : [{ name: NAME, owner: 'admin', status: 'running' }] }
  setExecutorForTests({ call, shell: refuse, download: refuse, upload: refuse } as never)
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterAll(() => { setExecutorForTests(null); fs.rmSync(root, { recursive: true, force: true }) })

type Answer = number | 'thrown on'
async function answers(route: string): Promise<Answer[]> {
  const method = path.basename(route, '.ts')
  const parts = route.split('/').slice(0, -1).map(p => p.startsWith('[') ? 'a'.repeat(64) : p)
  const url = `http://p9m.lvh.me/${['sandboxes', NAME, ...parts].join('/')}${QUERY[route] ?? ''}`
  const handler = (await import(path.join(DIR, route))).default as (r: Request) => Promise<Response>
  const out: Answer[] = []
  const ways: Array<[Record<string, string>, string | URLSearchParams]> = [
    [{ authorization: 'Bearer admin-secret', 'content-type': 'application/json' }, JSON.stringify(BODY[route] ?? {})],
    [{ cookie: `p9m_session=${createSession('admin', 'admin')}`, origin: 'http://p9m.lvh.me', host: 'p9m.lvh.me', 'content-type': 'application/json' }, JSON.stringify(BODY[route] ?? {})],
    [{ cookie: `p9m_session=${createSession('admin', 'admin')}`, origin: 'http://p9m.lvh.me', host: 'p9m.lvh.me' }, new URLSearchParams({ decision: 'allow' })],
  ]
  for (const [headers, body] of ways) {
    try { out.push((await handler(new Request(url, { method, headers, ...(method === 'GET' ? {} : { body }) }))).status) } catch (err) {
      out.push(err instanceof LoginDownError || (err instanceof ExecutorError && err.status === 401) ? 'thrown on' : `other error: ${err}` as never)
    }
  }
  return out
}

/** They ask nothing of the executor as the user: what they show comes from files, with the sandbox looked up as Purgatorium */
const ASKS_NOTHING = ['copy-consent/GET.ts', 'egress-page/GET.ts', 'lock-page/GET.ts', 'audit/GET.ts']

describe.each([['signed out meanwhile', () => new ExecutorError(401, 'proof: not signed in any more')], ['the login service is down', () => new LoginDownError()]] as const)('%s', (_what, make) => {
  it.each(routes)('%s', async route => {
    lost = make
    const got = await answers(route)
    expect(got.filter(a => a === 404 || (typeof a === 'number' && a >= 500) || (typeof a === 'string' && a !== 'thrown on')), `${got}`).toEqual([])
    if (!ASKS_NOTHING.includes(route)) expect(got, 'it asked as the user').toEqual(expect.arrayContaining([expect.toSatisfy((a: Answer) => a === 'thrown on' || a === 401 || a === 303)]))
  })
})

describe('elsewhere', () => {
  const page = () => ({ cookie: `p9m_session=${createSession('admin', 'admin')}`, origin: 'http://p9m.lvh.me', host: 'p9m.lvh.me' })
  const thrown = async (work: Promise<unknown>) => work.then(r => r instanceof Response ? r.status : r, err => err)

  it('a terminal: 401 when signed out, LoginDownError (a 503) when nobody can tell', async () => {
    const { checkTerminalUpgrade } = await import('../../services/terminalGate')
    lost = () => new ExecutorError(401, 'proof: expired')
    expect(await checkTerminalUpgrade(`/sandboxes/${NAME}/terminal`, page())).toEqual({ ok: false, status: 401, reason: 'Sign in first' })
    lost = () => new LoginDownError()
    await expect(checkTerminalUpgrade(`/sandboxes/${NAME}/terminal`, page())).rejects.toBeInstanceOf(LoginDownError)
  })

  it('a new token for a sandbox', async () => {
    const post = (await import('../../routes/tokens/POST')).default as (r: Request) => Promise<Response>
    for (const make of [() => new ExecutorError(401, 'proof: expired'), () => new LoginDownError()]) {
      lost = make
      expect(await thrown(post(new Request('http://p9m.lvh.me/tokens', { method: 'POST', headers: { authorization: 'Bearer admin-secret', 'content-type': 'application/json' }, body: JSON.stringify({ name: 'ci', sandbox: NAME }) })))).toEqual(make())
    }
  })

  it('/activate for a sandbox: neither refused nor used up, so the same code can be approved after it', async () => {
    const { startDevice, deviceByUserCode } = await import('../../services/deviceAuth')
    const get = (await import('../../routes/activate/GET')).default as (r: Request) => Promise<Response>
    const post = (await import('../../routes/activate/POST')).default as (r: Request) => Promise<Response>
    const { user_code } = startDevice({ sandbox: NAME, template: null, desktop: false, ip: '10.0.0.1' })
    const approve = () => post(new Request('http://p9m.lvh.me/activate', { method: 'POST', headers: page(), body: new URLSearchParams({ code: user_code, decision: 'approve' }) }))
    lost = () => new LoginDownError()
    expect(await thrown(get(new Request(`http://p9m.lvh.me/activate?code=${user_code}`, { headers: page() })))).toBeInstanceOf(LoginDownError)
    expect(await thrown(approve())).toBeInstanceOf(LoginDownError)
    expect(deviceByUserCode(user_code)?.status).toBe('pending')
    lost = () => new ExecutorError(401, 'proof: expired')
    expect(await thrown(approve())).toBe(303)
    expect(deviceByUserCode(user_code)?.status).toBe('pending')
  })

  it('/backups: no note about a failure', async () => {
    vi.stubEnv('BACKUP_REPOSITORY', '/backup')
    const post = (await import('../../routes/backups/POST')).default as (r: Request) => Promise<Response>
    for (const make of [() => new ExecutorError(401, 'proof: expired'), () => new LoginDownError()]) {
      lost = make
      expect(await thrown(post(new Request('http://p9m.lvh.me/backups', { method: 'POST', headers: page(), body: new URLSearchParams({ do: 'now', sandbox: NAME }) })))).toEqual(make())
    }
  })
})
