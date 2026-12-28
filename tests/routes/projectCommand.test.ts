import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

vi.stubEnv('ADMIN_TOKEN', 'admin-secret')
vi.stubEnv('SESSION_SECRET', 'test-secret')
vi.stubEnv('HOST_DOMAIN', 'x.test')
vi.stubEnv('PUBLIC_URL', 'https://p9m.x.test')
vi.stubEnv('ACCESS_TOKENS_FILE', path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-command-')), 'access-tokens.json'))
process.env.TRAEFIK_DYNAMIC_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-commanddyn-'))
const BOXES = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-commandboxes-'))
/** Whose sandbox the list says it is */
let listed = 'admin'
vi.mock('../../services/access', () => ({
  getOwnedMeta: vi.fn(async (p: { sub: string; role: string }, name: string) => { if (name === 'p9m-none' || (p.role !== 'admin' && p.sub !== listed)) throw new Error('Sandbox not found'); return { name, owner: listed } }),
}))
const { login, proverForTests, setLoginForTests } = await import('../../services/login/index')
const { createToken } = await import('../../services/tokens')
const { default: post } = await import('../../routes/sandboxes/[name]/project-command/POST')

const CODE = 'c'.repeat(43), ADMIN = { Authorization: 'Bearer admin-secret' }
const ask = (name = 'p9m-shop', headers: Record<string, string> = ADMIN) => post(new Request(`http://localhost/sandboxes/${name}/project-command`, { method: 'POST', headers }))
/** What p9m-login is asked, and what it says */
const asked: unknown[] = []
let says: unknown
let usual: ReturnType<typeof login> & { proveNow: NonNullable<ReturnType<typeof proverForTests>> }
beforeEach(() => {
  listed = 'admin'; asked.length = 0; says = { code: CODE }
  usual = { ...login(), proveNow: proverForTests()! }
  setLoginForTests({ ...usual, call: (async (op: string, a: never) => { if (op !== 'projects.make') return usual.call(op as never, a); const { proof: _, ...rest } = a as { proof: string }; asked.push(rest); return says }) as never })
})
afterEach(() => setLoginForTests(usual))

describe('POST /sandboxes/:name/project-command', () => {
  it('the two commands, which no cache keeps, for the sandbox and its owner', async () => {
    const res = await ask()
    expect([res.status, res.headers.get('cache-control')]).toEqual([201, 'no-store'])
    const get = `curl -sSf -d code=${CODE} https://invite.x.test/project | tar -xf -`
    expect(await res.json()).toEqual({ command: get, windows: `cmd /c "${get}"`, expires_in: 300 })
    listed = 'ann@x.test'
    expect((await ask()).status).toBe(201)
    expect(asked).toEqual([{ sandbox: 'p9m-shop', docker: true }, { sandbox: 'p9m-shop', docker: true, owner: 'ann@x.test' }])
  })
  it("whether it runs a Docker goes by the sandbox's own file", async () => {
    vi.stubEnv('SANDBOXES_DIR', BOXES)
    const dir = path.join(BOXES, 'admin', 'p9m-vm')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'docker-compose.yml'), "services:\n  sandbox:\n    labels: { p9m.docker: 'false', p9m.apps: declared }\n")
    expect((await ask('p9m-vm')).status).toBe(201)
    expect(asked).toEqual([{ sandbox: 'p9m-vm', docker: false }])
  })
  it('never with a personal token, and not for a sandbox one does not have', async () => {
    const { token } = createToken('admin', 'laptop', '90d')
    expect((await ask('p9m-shop', { Authorization: `Bearer ${token}` })).status).toBe(403)
    expect((await ask('p9m-none')).status).toBe(404)
    expect((await ask('p9m-shop', {})).status).toBe(401)
    expect(asked).toEqual([])
  })
  it("p9m-login's no is told as it is", async () => {
    says = { error: 'Only while this server lets nobody in without a client certificate', status: 409 }
    const res = await ask()
    expect([res.status, await res.json()]).toEqual([409, { error: 'Only while this server lets nobody in without a client certificate' }])
  })
})
