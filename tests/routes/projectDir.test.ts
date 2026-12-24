import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { createdCompose } from '../helpers/createdCompose'
import { approvalOf } from '../helpers/approval'
import { sandboxMeta } from '../helpers/sandboxMeta'
import { testSocket } from '../helpers/testSocket'
import { generateCertBundle } from '../../services/tls'
import { readTarEntries } from '../../services/tarReader'
import type { Executor } from '../../services/executor/ops'
import type { SandboxMeta } from '../../services/docker'

/** A sandbox's Docker keys on their way out: the real login core, and the executor behind its socket with its own checks */
const good = generateCertBundle('127.0.0.1', 'p9m-shop', 1024, ['shop-docker.lvh.me'])
const other = generateCertBundle('127.0.0.1', 'p9m-x', 1024)
const top = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-project-dir-'))
const BOXES = path.join(top, 'boxes')
vi.stubEnv('ADMIN_TOKEN', 'admin-secret')
vi.stubEnv('SESSION_SECRET', 'test-secret')
vi.stubEnv('SANDBOXES_DIR', BOXES)
vi.stubEnv('PUBLIC_URL', 'http://p9m.lvh.me')
vi.stubEnv('HOST_DOMAIN', 'lvh.me')
const ANN = 'ann@x.test', BOB = 'bob@x.test'

let live: SandboxMeta[] = []
vi.mock('../../services/docker', async orig => ({ ...(await orig<object>()), listManagedContainers: vi.fn(async () => live), getSandboxState: vi.fn(async () => null) }))
vi.mock('../../services/dockerAccess', async orig => ({ ...(await orig<object>()), dockerAccessState: () => 'ready' }))

const { checked } = await import('../../services/executor/checks')
const { createSocketExecutor } = await import('../../services/executor/client')
const { createInProcessExecutor } = await import('../../services/executor/inProcess')
const { setExecutorForTests } = await import('../../services/executor')
const { startExecutorServer } = await import('../../services/executor/server')
const { proofCheck } = await import('../../services/executor/proof')
const { ExecutorError } = await import('../../services/executor/errors')
const { createLoginCore } = await import('../../services/login/core')
const { LoginDownError } = await import('../../services/login/client')
const { setLoginForTests } = await import('../../services/login/index')
const { createSession } = await import('../../services/session')
const { forgetSandboxDir } = await import('../../services/sandboxPaths')
const { whichSandbox } = await import('../../services/sandboxSsh')
const { createToken, listTokens, takeToken } = await import('../../services/tokens')
const { issueProjectLink } = await import('../../services/projectLink')
const { default: post } = await import('../../routes/sandboxes/[name]/project-link/POST')
const { default: download } = await import('../../routes/project-dir/[token]/GET')
const { default: details } = await import('../../routes/sandboxes/[name]/GET')

const core = createLoginCore()
const usual = { call: core.call, proveNow: core.proveNow }
let server: Awaited<ReturnType<typeof startExecutorServer>>
let real: Executor
/** What the executor was asked, over its socket */
let asked: string[] = []

beforeAll(async () => {
  const socket = testSocket()
  server = await startExecutorServer({
    path: socket, exec: checked(createInProcessExecutor()), maxUpload: 1000, onCall: c => { asked.push(c.op) },
    proofs: proofCheck({ keyFile: '(a test)', stat: () => 'one', read: () => core.publicPem }),
  })
  real = createSocketExecutor({ path: socket })
})
afterAll(async () => { setExecutorForTests(null); await server.close(); fs.rmSync(top, { recursive: true, force: true }) })

function shop(owner = ANN, keys: { caCert: string; clientCert: string; clientKey: string } = good, name = 'p9m-shop') {
  const dir = path.join(BOXES, owner, name)
  fs.mkdirSync(path.join(dir, 'certs/client'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'docker-compose.yml'), createdCompose(name, owner, '2026-12-22T10:00:00.000Z'))
  for (const [f, v] of [['ca.pem', keys.caCert], ['cert.pem', keys.clientCert], ['key.pem', keys.clientKey]]) fs.writeFileSync(path.join(dir, 'certs/client', f), v)
  forgetSandboxDir()
  live = [sandboxMeta({ name, owner })]
}
beforeEach(() => {
  fs.rmSync(BOXES, { recursive: true, force: true })
  vi.stubEnv('LOGIN_DATA_DIR', fs.mkdtempSync(path.join(top, 'login-')))
  vi.stubEnv('ACCESS_TOKENS_FILE', path.join(process.env.LOGIN_DATA_DIR!, 'tokens.json'))
  setLoginForTests(usual)
  setExecutorForTests(real)
  shop()
  asked = []
})
afterEach(() => { live = [] })

const by = (credential: string) => ({ headers: credential.startsWith('p9m_') || credential === 'admin-secret' ? { Authorization: `Bearer ${credential}` } : { cookie: `p9m_session=${credential}`, origin: 'http://p9m.lvh.me', host: 'p9m.lvh.me' } } as { headers: Record<string, string> })
const ask = (credential: string) => post(new Request('http://p9m.lvh.me/sandboxes/p9m-shop/project-link', { method: 'POST', ...by(credential) }))
const fetchDir = (url: string) => download(new Request(url))
const urlOf = async (credential: string): Promise<string> => { const r = await ask(credential); expect(r.status).toBe(200); return (await r.json()).url }
/** As /p9m:init has it: the user agreed to the keys and to a token */
const initLink = async (owner = ANN) => `http://p9m.lvh.me/project-dir/${issueProjectLink('p9m-shop', whichSandbox('p9m-shop')!, await approvalOf(owner, { kind: 'keys', sandbox: 'p9m-shop' }), Date.now(), await approvalOf(owner, { kind: 'sandbox', sandbox: 'p9m-shop' }))}`

async function untar(res: Response): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  await readTarEntries(Readable.from([Buffer.from(await res.arrayBuffer())]), async e => { out[e.path] = String(await e.read()) }, { gzip: false })
  return out
}
/** For curl on somebody's machine: plain text that says what to do, without our insides */
async function plain(res: Response, status: number): Promise<string> {
  expect(res.status).toBe(status)
  expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8')
  expect(res.headers.get('cache-control')).toBe('no-store')
  const text = await res.text()
  expect(text).toMatch(/new (one|link) \(project_dir_link\)\n$/)
  expect(text).not.toMatch(/[{}]|\bat .*:\d+|\/|Error|proof|executor/)
  return text
}

describe('the link', () => {
  it('gives the keys as they are, to its owner, a token of theirs and the admin', async () => {
    const limited = createToken(ANN, 'agent', '30d', new Date(), 'p9m-shop').token
    for (const who of [createToken(ANN, 'all', '30d').token, limited, 'admin-secret', createSession('admin', 'admin')]) {
      const files = await untar(await fetchDir(await urlOf(who)))
      expect([files['.p9m/docker/ca.pem'], files['.p9m/docker/cert.pem'], files['.p9m/docker/key.pem']]).toEqual([good.caCert, good.clientCert, good.clientKey])
    }
    expect(listTokens()).toHaveLength(2)
  })

  it('keys that do not belong together → no token is made', async () => {
    shop(ANN, { ...good, clientKey: other.clientKey })
    expect(await plain(await fetchDir(await initLink()), 500)).toMatch(/does not match/)
    expect(listTokens()).toEqual([])
    // Nor a link
    expect((await ask(createToken(ANN, 'all', '30d').token)).status).toBe(500)
  })

  it('a token revoked since, everyone signed out since: 410, and no key was read', async () => {
    const { token, info } = createToken(ANN, 'agent', '30d', new Date(), 'p9m-shop')
    const [a, b] = [await urlOf(token), await urlOf(createToken(ANN, 'all', '30d').token)]
    takeToken(info.id)
    asked = []
    await plain(await fetchDir(a), 410)
    const admin = core.proveNow({ session: createSession('admin', 'admin') })
    await core.call('signOutAll', { proof: admin.signedIn ? admin.proof : '' })
    await plain(await fetchDir(b), 410)
    expect(asked).not.toContain('inner.keys')
  })

  it("another's sandbox: no link, whoever asks", async () => {
    for (const who of [createToken(BOB, 't', '30d').token, createToken(ANN, 't', '30d', new Date(), 'p9m-other').token]) expect((await ask(who)).status).toBe(404)
  })

  it('no login service, no executor, a refused proof: plain text, and no token', async () => {
    const url = await initLink()
    setLoginForTests({ ...usual, call: async () => { throw new LoginDownError() } })
    await plain(await fetchDir(url), 503)
    setLoginForTests(usual)
    for (const [err, status] of [[new ExecutorError(401, 'proof: expired'), 500], [new ExecutorError(503, 'the executor does not answer'), 503], [Object.assign(new Error("EACCES: open '/app/sandboxes/x'"), { stack: 'at x.ts:1' }), 500]] as const) {
      const next = await initLink()
      setExecutorForTests({ ...real, call: async () => { throw err } })
      await plain(await fetchDir(next), status)
      setExecutorForTests(real)
    }
    expect(listTokens()).toEqual([])
  })

  it('too many waiting: 503, no link', async () => {
    const who = createToken(ANN, 'all', '30d').token
    const p = core.proveNow({ authorization: `Bearer ${who}` }), proof = p.signedIn ? p.proof : ''
    while (await core.call('grant.make', { proof, for: { kind: 'keys', sandbox: 'p9m-shop' } }));
    expect((await ask(who)).status).toBe(503)
  })
})

describe('the details', () => {
  const get = async (query = '') => (await details(new Request(`http://p9m.lvh.me/sandboxes/p9m-shop${query}`, by(createToken(ANN, 'all', '30d').token)))).json()

  it('the details answer has no key, and the executor was not asked for one', async () => {
    const body = await get()
    expect(body.name).toBe('p9m-shop')
    expect(JSON.stringify(body)).not.toMatch(/BEGIN|ca_cert|client_/)
    expect(asked).toContain('sandboxes.list')
    expect(asked).not.toContain('inner.keys')
  })

  it('include_keys gives the same three texts as before', async () => {
    expect(await get('?include_keys=true')).toMatchObject({ ca_cert: good.caCert, client_cert: good.clientCert, client_key: good.clientKey })
    expect(asked.filter(o => o === 'inner.keys')).toHaveLength(1)
  })
})
