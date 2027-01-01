import { afterEach, describe, expect, it } from 'vitest'
import { execFile, execFileSync, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { keysServer, type Limits } from '../../../services/keys/server'
import { Store } from '../../../services/keys/store'
import type { Api, WebOps, Which } from '../../../services/keys/wire'

const TOKEN = ['github', 'pat', 'x'.repeat(30)].join('_')
const A: Which = { name: 'p9m-a', owner: 'alice', created: '2027-01-01T00:00:00Z' }
const BASIC = `Basic ${Buffer.from(`x-access-token:${TOKEN}`).toString('base64')}`
const closers: Array<() => void> = []
afterEach(() => { while (closers.length) closers.pop()!() })

const listen = async (s: http.Server) => {
  await new Promise<void>(r => s.listen(0, '127.0.0.1', r))
  closers.push(() => { s.closeAllConnections(); s.close() })
  return (s.address() as AddressInfo).port
}
/** The service between a false GitHub and a web that answers as told */
async function setUp(o: { github?: http.RequestListener; who?: (args: WebOps['who']['in']) => unknown; limits?: Limits; lookup?: () => Promise<string> } = {}) {
  const seen: http.IncomingMessage[] = [], asked: Array<WebOps['who']['in']> = [], dialled: unknown[] = [], log: string[] = []
  const github = await listen(http.createServer((req, res) => { seen.push(req); (o.github ?? ((_, r) => { r.end('refs') }))(req, res) }))
  const store = new Store()
  const web = { call: async (_: string, args: WebOps['who']['in']) => { asked.push(args); return o.who ? o.who(args) : { ...A, allowed: true } } } as unknown as Api<WebOps>
  const port = await listen(keysServer({
    store, web, limits: o.limits, lookup: o.lookup ?? (async () => '192.0.2.7'), log: l => log.push(l),
    connect: opts => { dialled.push({ host: opts.host, port: opts.port, servername: opts.servername }); return http.request({ ...opts, host: '127.0.0.1', port: github }) },
  }))
  const ask = async (url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}${url}`, init)
    return { status: r.status, text: await r.text(), headers: r.headers }
  }
  return { store, seen, asked, dialled, log, port, ask }
}
const REFS = '/github/Alice/Shop/info/refs?service=git-upload-pack'

describe('keys.p9m', () => {
  it('asks by the address GitHub has now, goes to that very one, and puts the token on for a listed repository', async () => {
    const t = await setUp()
    t.store.setGithub(A, TOKEN, ['alice/shop'])
    expect(await t.ask(REFS)).toMatchObject({ status: 200, text: 'refs' })
    expect(t.asked).toEqual([{ ip: '127.0.0.1', reach: { host: 'github.com', port: 443, address: '192.0.2.7' } }])
    expect(t.dialled).toEqual([{ host: '192.0.2.7', port: 443, servername: 'github.com' }])
    expect(t.seen.map(r => [r.url, r.headers.host, r.headers.authorization])).toEqual([['/alice/shop.git/info/refs?service=git-upload-pack', 'github.com', BASIC]])
    expect(t.log).toEqual(['p9m-a github alice/shop read with its token: 200'])
  })
  it('another repository goes on without the token, also one whose name begins the same', async () => {
    const t = await setUp()
    t.store.setGithub(A, TOKEN, ['alice/shop'])
    expect((await t.ask('/github/alice/shop-two/info/refs?service=git-upload-pack')).status).toBe(200)
    expect(t.seen[0].headers.authorization).toBeUndefined()
  })
  it('nothing of who asks goes on to GitHub, and no cookie or question for a password comes back', async () => {
    const t = await setUp({ github: (_, res) => { res.writeHead(200, { 'set-cookie': 'a=b', 'www-authenticate': 'Basic', 'x-other': '1', 'content-type': 'application/x-git-upload-pack-advertisement' }).end('ok') } })
    const r = await t.ask(REFS, { headers: { authorization: 'Bearer mine', cookie: 'a=b', 'x-forwarded-for': '203.0.113.9', 'git-protocol': 'version=2' } })
    const sent = t.seen[0].headers
    expect([sent.authorization, sent.cookie, sent['x-forwarded-for'], sent['git-protocol']]).toEqual([undefined, undefined, undefined, 'version=2'])
    expect([r.headers.get('set-cookie'), r.headers.get('www-authenticate'), r.headers.get('x-other'), r.headers.get('content-type')]).toEqual([null, null, null, 'application/x-git-upload-pack-advertisement'])
  })
  it.each<[string, number, RegExp, Parameters<typeof setUp>[0]]>([
    ["an address that is no sandbox's", 403, /Only for a sandbox/, { who: () => null }],
    ['a firewall that refuses GitHub', 403, /firewall/, { who: () => ({ ...A, allowed: false }) }],
    ['a web that does not answer', 503, /try again/, { who: () => { throw new Error('down') } }],
    ['a web that answers something else', 503, /try again/, { who: () => ({ name: 'p9m-a', allowed: true }) }],
    ['a name that cannot be looked up', 502, /looked up/, { lookup: async () => { throw new Error('ENOTFOUND') } }],
  ])('%s: refused, and GitHub hears nothing', async (_, status, text, o) => {
    const t = await setUp(o)
    t.store.setGithub(A, TOKEN, ['alice/shop'])
    const r = await t.ask(REFS)
    expect(r.status).toBe(status)
    expect(r.text).toMatch(text)
    expect(t.seen).toEqual([])
  })
  it('a push is refused before anybody is asked', async () => {
    const t = await setUp()
    expect([(await t.ask('/github/alice/shop/info/refs?service=git-receive-pack')).status, (await t.ask('/github/alice/shop/git-receive-pack', { method: 'POST', body: 'x' })).status]).toEqual([403, 403])
    expect([t.asked, t.seen]).toEqual([[], []])
  })
  it('does not follow a redirect, and sends the token nowhere else', async () => {
    const t = await setUp({ github: (_, res) => { res.writeHead(301, { location: 'https://elsewhere.example/' }).end() } })
    t.store.setGithub(A, TOKEN, ['alice/shop'])
    expect((await t.ask(REFS)).status).toBe(502)
    expect(t.seen).toHaveLength(1)
  })
  it("GitHub's 401: says what the owner has to do, and never asks git for a password", async () => {
    const t = await setUp({ github: (_, res) => { res.writeHead(401, { 'www-authenticate': 'Basic realm="GitHub"' }).end() } })
    const none = await t.ask(REFS)
    t.store.setGithub(A, TOKEN, ['alice/shop'])
    const old = await t.ask(REFS)
    expect([none.status, old.status, none.headers.get('www-authenticate')]).toEqual([403, 502, null])
    expect(none.text).toMatch(/Keys tab/)
    expect(old.text).toMatch(/new one/)
  })
  it("GitHub's other answers: the number, not their text", async () => {
    const t = await setUp({ github: (req, res) => { res.writeHead(404).end(JSON.stringify(req.headers)) } })
    t.store.setGithub(A, TOKEN, ['alice/shop'])
    expect(await t.ask(REFS)).toMatchObject({ status: 404, text: 'GitHub answered 404\n' })
  })
  it('too many at once from one sandbox wait for nobody: 429', async () => {
    const held: http.ServerResponse[] = []
    const t = await setUp({ limits: { all: 9, each: 2 }, github: (_, res) => { held.push(res) } })
    const two = [t.ask(REFS), t.ask(REFS)]
    await expect.poll(() => held.length).toBe(2)
    expect((await t.ask(REFS)).status).toBe(429)
    held.forEach(r => r.end('ok'))
    await Promise.all(two)
    await expect.poll(async () => { const r = t.ask(REFS); await expect.poll(() => held.length).toBeGreaterThan(2); held.at(-1)!.end('ok'); return (await r).status }).toBe(200)
  })
  it('a client that leaves ends the request at GitHub', async () => {
    let gone = false
    const t = await setUp({ github: (_, res) => { res.write('a'); res.on('close', () => { gone = true }) } })
    const c = new AbortController()
    const r = await fetch(`http://127.0.0.1:${t.port}${REFS}`, { signal: c.signal })
    expect(r.status).toBe(200)
    c.abort()
    await expect.poll(() => gone).toBe(true)
  })
  it('its front page says how to set git up, and the repositories, never the token', async () => {
    const t = await setUp()
    t.store.setGithub(A, TOKEN, ['alice/shop'])
    const r = await t.ask('/')
    expect(r.text).toContain('git config --global url."http://keys.p9m/github/".insteadOf https://github.com/')
    expect(r.text).toContain('alice/shop')
    expect(r.text + t.log.join()).not.toContain('pat_')
  })
})

const backend = (() => { try { return path.join(execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(), 'git-http-backend') } catch { return '' } })()
describe.skipIf(!fs.existsSync(backend))('with git itself', () => {
  it('clones and fetches a repository that opens only with the token; the clone holds no token', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-keys-'))
    closers.push(() => fs.rmSync(dir, { recursive: true, force: true }))
    const env = { ...process.env, HOME: dir, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@example.com', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@example.com' }
    // Not execFileSync: GitHub's stand-in and the service run in this process
    const git = async (...args: string[]) => (await promisify(execFile)('git', args, { cwd: dir, env })).stdout
    const commit = async (text: string) => { fs.writeFileSync(path.join(dir, 'work', 'file'), text); await git('-C', 'work', 'add', '.'); await git('-C', 'work', 'commit', '-qm', 'c'); await git('-C', 'work', 'push', '-q', path.join(dir, 'alice', 'shop.git'), 'HEAD:main') }
    await git('init', '-q', '--bare', '-b', 'main', 'alice/shop.git')
    await git('init', '-q', '-b', 'main', 'work')
    // Large enough that git packs its question and GitHub's answer comes in pieces
    await commit(crypto.randomBytes(200_000).toString('hex'))

    const t = await setUp({ github: (req, res) => {
      if (req.headers.authorization !== BASIC) return void res.writeHead(401).end()
      const [p, q = ''] = req.url!.split('?')
      const cgi = spawn(backend, { env: { ...env, GIT_PROJECT_ROOT: dir, GIT_HTTP_EXPORT_ALL: '1', PATH_INFO: p, QUERY_STRING: q, REQUEST_METHOD: req.method, CONTENT_TYPE: req.headers['content-type'] ?? '', HTTP_CONTENT_ENCODING: String(req.headers['content-encoding'] ?? ''), HTTP_GIT_PROTOCOL: String(req.headers['git-protocol'] ?? '') } })
      req.pipe(cgi.stdin)
      let head = Buffer.alloc(0), sent = false
      cgi.stdout.on('data', (c: Buffer) => {
        if (sent) return void res.write(c)
        head = Buffer.concat([head, c])
        const at = head.indexOf('\r\n\r\n')
        if (at < 0) return
        sent = true
        res.writeHead(200, Object.fromEntries(head.subarray(0, at).toString().split('\r\n').map(l => l.split(': ') as [string, string])))
        res.write(head.subarray(at + 4))
      })
      cgi.stdout.on('end', () => res.end())
    } })
    await git('config', '--global', `url.http://127.0.0.1:${t.port}/github/.insteadOf`, 'https://github.com/')
    await expect(git('clone', '-q', 'https://github.com/alice/shop')).rejects.toThrow(/403/)
    t.store.setGithub(A, TOKEN, ['alice/shop'])
    await git('clone', '-q', 'https://github.com/alice/shop')
    expect(fs.readFileSync(path.join(dir, 'shop', 'file'), 'utf8')).toHaveLength(400_000)
    await commit('second')
    await git('-C', 'shop', 'pull', '-q')
    expect(fs.readFileSync(path.join(dir, 'shop', 'file'), 'utf8')).toBe('second')
    expect(await git('-C', 'shop', 'config', '--list')).not.toContain('pat_')
    await expect(git('-C', 'shop', 'push', 'origin', 'main')).rejects.toThrow(/403/)
  }, 30_000)
})
