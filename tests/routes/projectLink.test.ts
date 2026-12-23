import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Readable } from 'node:stream'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { generateCertBundle } from '../../services/tls'
import { readTarEntries } from '../../services/tarReader'
import { approvalOf } from '../helpers/approval'
import { createdCompose, rewritten, RUNTIMES } from '../helpers/createdCompose'

const good = generateCertBundle('127.0.0.1', 'p9m-shop', 1024, ['shop-docker.lvh.me'])
const other = generateCertBundle('127.0.0.1', 'p9m-x', 1024)

vi.stubEnv('ADMIN_TOKEN', 'admin-secret')
vi.stubEnv('SESSION_SECRET', 'test-secret')
vi.stubEnv('ACCESS_TOKENS_FILE', path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-link-')), 'access-tokens.json'))
const BOXES = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-link-boxes-'))
vi.stubEnv('SANDBOXES_DIR', BOXES)
vi.stubEnv('PUBLIC_URL', 'https://p9m.example.com')
/** Whose sandbox the list says it is */
let listed = 'admin'
vi.mock('../../services/access', () => ({
  getOwnedSandbox: vi.fn(async (_p: unknown, n: string) => { if (n === 'p9m-none') throw new Error('Sandbox not found'); return { name: n, owner: listed } }),
}))
vi.mock('../../services/dockerAccess', () => ({
  dockerAccessState: vi.fn((n: string) => n === 'p9m-off' ? 'needs-certs' : 'ready'),
  dockerHostName: vi.fn((n: string) => `${n.replace(/^p9m-/, '')}-docker.lvh.me`),
}))
vi.mock('../../services/projectLink', async (orig) => ({
  ...(await orig<typeof import('../../services/projectLink')>()),
  readDockerKeys: vi.fn((n: string) => ({ ca_cert: good.caCert, client_cert: good.clientCert, client_key: n === 'p9m-bad' ? other.clientKey : good.clientKey })),
}))
vi.mock('../../services/agentExport', async (orig) => {
  const o = await orig<typeof import('../../services/agentExport')>()
  return { ...o, prepareExport: (n: string, opts = {}) => o.prepareExport(n, { ...opts, readCert: (f: string) => ({ 'ca.pem': good.caCert, 'cert.pem': good.clientCert, 'key.pem': n === 'p9m-bad' ? other.clientKey : good.clientKey })[f]! }) }
})
const { issueProjectLink, readDockerKeys } = await import('../../services/projectLink')
const { forgetSandboxDir } = await import('../../services/sandboxPaths')
const { whichSandbox } = await import('../../services/sandboxSsh')
const { login, proverForTests, setLoginForTests } = await import('../../services/login/index')
const { LoginDownError } = await import('../../services/login/client')
const { listTokens } = await import('../../services/tokens')
const { default: post } = await import('../../routes/sandboxes/[name]/project-link/POST')
const { default: download } = await import('../../routes/project-dir/[token]/GET')
/** A sandbox of this name and owner, in the place of the one there was */
function which(name: string, owner: string, created = '2026-12-22T10:00:00.000Z', text = createdCompose(name, owner, created)) {
  for (const e of fs.readdirSync(BOXES)) fs.rmSync(path.join(BOXES, e, name), { recursive: true, force: true })
  const dir = path.join(BOXES, owner, name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'docker-compose.yml'), text)
  forgetSandboxDir()
  return whichSandbox(name)!
}
beforeEach(() => { listed = 'admin'; vi.mocked(readDockerKeys).mockClear(); which('p9m-shop', 'admin'); which('p9m-bad', 'admin') })
const ask = (n: string) => post(new Request(`http://localhost/sandboxes/${n}/project-link`, { method: 'POST', headers: { Authorization: 'Bearer admin-secret' } }))
const fetchDir = (url: string) => download(new Request(url.replace('https://p9m.example.com', 'http://localhost')))

async function untar(res: Response): Promise<Record<string, { data: string }>> {
  const out: Record<string, { data: string }> = {}
  await readTarEntries(Readable.from([Buffer.from(await res.arrayBuffer())]), async e => { out[e.path] = { data: String(await e.read()) } }, { gzip: false })
  return out
}

describe('project_dir_link', () => {
  it('a link and the command; the answer holds no key', async () => {
    const res = await ask('p9m-shop')
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).not.toMatch(/PRIVATE KEY|BEGIN CERTIFICATE/)
    const body = JSON.parse(text)
    expect(body.url).toMatch(/^https:\/\/p9m\.example\.com\/project-dir\/[A-Za-z0-9_-]{40,}$/)
    expect(body.expires_in).toBe(300)
    expect(body.command).toBe(`curl -sf "${body.url}" | tar -x -C "<project folder>"`)
    expect(body.context_commands[0]).toBe("docker context rm -f p9m-shop")
    expect(body.context_commands[1]).toContain('docker context create p9m-shop --docker "host=tcp://shop-docker.lvh.me:443,ca=<project folder>/.p9m/docker/ca.pem')
  })

  it('the link gives the .p9m folder once; then 410', async () => {
    const { url } = await (await ask('p9m-shop')).json()
    const res = await fetchDir(url)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/x-tar')
    expect(res.headers.get('cache-control')).toBe('no-store')
    const files = await untar(res)
    expect(Object.keys(files).sort()).toEqual(['.p9m/.gitignore', '.p9m/docker/ca.pem', '.p9m/docker/cert.pem', '.p9m/docker/key.pem', '.p9m/p9m.env'])
    expect(files['.p9m/docker/key.pem'].data).toBe(good.clientKey)
    expect(files['.p9m/p9m.env'].data).toBe('P9M_URL=https://p9m.example.com\nP9M_SANDBOX=p9m-shop\nP9M_DOCKER_HOST=tcp://shop-docker.lvh.me:443\n')
    const again = await fetchDir(url)
    expect(again.status).toBe(410)
    expect(await again.text()).toMatch(/expired or was used: ask for a new one/)
  })

  it("a link with a token gives the export's .p9m and makes the token only then", async () => {
    const owner = 'alice@example.com'
    const url = `https://p9m.example.com/project-dir/${issueProjectLink('p9m-shop', which('p9m-shop', owner), Date.now(), await approvalOf(owner, { kind: 'sandbox', sandbox: 'p9m-shop' }))}`
    expect(listTokens(owner).filter(t => t.name.startsWith('Claude Code init'))).toHaveLength(0)
    const res = await fetchDir(url)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/x-tar')
    const files = await untar(res)
    expect(Object.keys(files).sort()).toEqual(['.p9m/.gitignore', '.p9m/README.md', '.p9m/docker/ca.pem', '.p9m/docker/cert.pem', '.p9m/docker/key.pem', '.p9m/p9m.env'])
    expect(files['.p9m/p9m.env'].data).toMatch(/^P9M_TOKEN=p9m_/m)
    expect(files['.p9m/p9m.env'].data).toMatch(/^P9M_SANDBOX=p9m-shop$/m)
    const made = listTokens(owner)
    expect(made).toHaveLength(1)
    expect(made[0]).toMatchObject({ name: `Claude Code init ${new Date().toISOString().slice(0, 10)}`, sandbox: 'p9m-shop' })
    expect((await fetchDir(url)).status).toBe(410)
    expect(listTokens(owner)).toHaveLength(1)
  })

  it('a link with a token and broken keys: 500, no token', async () => {
    const owner = 'bob@example.com'
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const grant = await approvalOf(owner, { kind: 'sandbox', sandbox: 'p9m-bad' })
    const res = await fetchDir(`https://p9m.example.com/project-dir/${issueProjectLink('p9m-bad', which('p9m-bad', owner), Date.now(), grant)}`)
    expect(res.status).toBe(500)
    // Whoever has the link is not signed in: why is for the log only
    expect(await res.text()).toBe("the sandbox's Docker keys cannot be given: ask the administrator, the reason is in Purgatorium's log\n")
    expect(log.mock.calls.flat().join(' ')).toMatch(/p9m-bad.*(private key|certificate)/)
    log.mockRestore()
    expect(listTokens(owner)).toHaveLength(0)
    // What they agreed to is not used up either
    expect(await login().call('grant.use', { code: grant })).toMatchObject({ ok: true })
  })

  describe('the sandbox is another one by the time of the download: 410, no key read, no token', () => {
    const later = '2026-12-22T10:01:00.000Z'
    const changes: Array<[string, () => void]> = [
      ["another user's of that name", () => { which('p9m-shop', 'bob@example.com', later) }],
      ["its owner's new one of that name", () => { which('p9m-shop', 'admin', later) }],
      ['none', () => { fs.rmSync(path.join(BOXES, 'admin', 'p9m-shop'), { recursive: true }); forgetSandboxDir() }],
    ]
    it.each(changes)('project_dir_link: %s', async (_what, change) => {
      const { url } = await (await ask('p9m-shop')).json()
      vi.mocked(readDockerKeys).mockClear()
      change()
      expect((await fetchDir(url)).status).toBe(410)
      expect(readDockerKeys).not.toHaveBeenCalled()
    })
    it.each(changes)('an approval of /p9m:init: %s', async (_what, change) => {
      const before = listTokens().length
      const grant = await approvalOf('admin', { kind: 'sandbox', sandbox: 'p9m-shop' }, { role: 'admin' })
      const url = `https://p9m.example.com/project-dir/${issueProjectLink('p9m-shop', which('p9m-shop', 'admin'), Date.now(), grant)}`
      change()
      expect((await fetchDir(url)).status).toBe(410)
      expect(readDockerKeys).not.toHaveBeenCalled()
      expect(listTokens()).toHaveLength(before)
    })
  })

  describe('the compose file as the create writes it, and as a later change of it does', () => {
    const at = '2026-12-22T10:00:00.000Z'
    it.each(RUNTIMES.flatMap(r => [[r, 'made'], [r, 'rewritten']]))('%s, %s: both links give the folder, and none to a later one of the name', async (runtime, how) => {
      const text = (created: string) => { const t = createdCompose('p9m-shop', 'admin', created, runtime); return how === 'made' ? t : rewritten(t) }
      const links = async () => [
        (await (await ask('p9m-shop')).json()).url,
        `https://p9m.example.com/project-dir/${issueProjectLink('p9m-shop', whichSandbox('p9m-shop')!, Date.now(), await approvalOf('admin', { kind: 'sandbox', sandbox: 'p9m-shop' }, { role: 'admin' }))}`,
      ]
      expect(which('p9m-shop', 'admin', at, text(at))).toEqual({ owner: 'admin', created: at })
      for (const url of await links()) expect((await fetchDir(url)).status).toBe(200)
      const old = await links()
      which('p9m-shop', 'admin', at, text('2026-12-22T10:01:00.000Z'))
      for (const url of old) expect((await fetchDir(url)).status).toBe(410)
    })

    it('rewritten between the link and the download: still the same sandbox', async () => {
      const { url } = await (await ask('p9m-shop')).json()
      which('p9m-shop', 'admin', at, rewritten(createdCompose('p9m-shop', 'admin', at)))
      expect((await fetchDir(url)).status).toBe(200)
    })

    // A $ in the owner's address: projectLinkOwner.test.ts
    it('one from before the creation time was a label: by its owner only', async () => {
      const old = (owner: string) => createdCompose('p9m-shop', owner, at).replace(/^ *p9m\.created_at:.*\n/m, '')
      expect(which('p9m-shop', 'admin', at, old('admin'))).toEqual({ owner: 'admin', created: null })
      expect((await fetchDir((await (await ask('p9m-shop')).json()).url)).status).toBe(200)
      const { url } = await (await ask('p9m-shop')).json()
      which('p9m-shop', 'bob@example.com', at, old('bob@example.com'))
      expect((await fetchDir(url)).status).toBe(410)
    })

    it("another user's by the time the link is made: 404, no link", async () => {
      which('p9m-shop', 'bob@example.com')
      expect((await ask('p9m-shop')).status).toBe(404)
    })
  })

  it('the login service down: thrown on for the 503, nothing given', async () => {
    const usual = { ...login(), proveNow: proverForTests()! }
    const url = `https://p9m.example.com/project-dir/${issueProjectLink('p9m-shop', which('p9m-shop', 'admin'), Date.now(), 'code')}`
    setLoginForTests({ ...usual, call: async () => { throw new LoginDownError() } })
    try { await expect(fetchDir(url)).rejects.toBeInstanceOf(LoginDownError) } finally { setLoginForTests(usual) }
  })

  it('Docker access off: 409; not the caller\'s: 404; keys that do not belong together: 500, no link', async () => {
    expect((await ask('p9m-off')).status).toBe(409)
    expect((await ask('p9m-none')).status).toBe(404)
    const bad = await ask('p9m-bad')
    expect(bad.status).toBe(500)
    expect((await bad.json()).error).toMatch(/does not match/)
  })
})

describe('project_dir_link, the audit log', () => {
  it('the download names the token it made, and whom it is for', async () => {
    const { tempAuditLog } = await import('../helpers/auditLog')
    const log = tempAuditLog()
    try {
      const owner = 'carol@example.com'
      expect((await fetchDir(`https://p9m.example.com/project-dir/${issueProjectLink('p9m-shop', which('p9m-shop', owner), Date.now(), await approvalOf(owner, { kind: 'sandbox', sandbox: 'p9m-shop' }))}`)).status).toBe(200)
      const [made] = listTokens(owner)
      const [ev] = await log.events()
      expect(ev).toMatchObject({
        action: 'sandbox.project_dir.download', outcome: 'ok', actor: { sub: owner, role: 'user', via: 'one-time' },
        target: { kind: 'sandbox', name: 'p9m-shop' }, detail: { token_id: made.id },
      })
    } finally { log.close() }
  })
})
