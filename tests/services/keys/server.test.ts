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
import { KeyStore } from '../../helpers/keyStore'
import type { Api, WebOps, Which } from '../../../services/keys/wire'

const TOKEN = ['github', 'pat', 'x'.repeat(30)].join('_')
const list = (read: string[], write: string[] = []) => [...read.map(repo => ({ repo, write: false })), ...write.map(repo => ({ repo, write: true }))]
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
async function setUp(o: { github?: http.RequestListener; who?: (args: WebOps['who']['in']) => unknown; note?: () => void; limits?: Limits; lookup?: () => Promise<string> } = {}) {
  const seen: http.IncomingMessage[] = [], asked: Array<WebOps['who']['in']> = [], dialled: unknown[] = [], log: string[] = [], pushes: Array<WebOps['pushed']['in']> = []
  const github = await listen(http.createServer((req, res) => { seen.push(req); (o.github ?? ((_, r) => { r.end('refs') }))(req, res) }))
  const store = new KeyStore()
  const web = { call: async (op: string, args: never) => {
    if (op === 'pushed') { o.note?.(); pushes.push(args); return true }
    asked.push(args); return o.who ? o.who(args) : { ...A, allowed: true }
  } } as unknown as Api<WebOps>
  const port = await listen(keysServer({
    store, web, limits: o.limits, lookup: o.lookup ?? (async () => '192.0.2.7'), log: l => log.push(l),
    connect: opts => { dialled.push({ host: opts.host, port: opts.port, servername: opts.servername }); return http.request({ ...opts, host: '127.0.0.1', port: github }) },
  }))
  const ask = async (url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}${url}`, init)
    return { status: r.status, text: await r.text(), headers: r.headers }
  }
  return { store, seen, asked, dialled, log, pushes, port, ask }
}
const REFS = '/github/Alice/Shop/info/refs?service=git-upload-pack'

describe('keys.p9m', () => {
  it('asks by the address GitHub has now, goes to that very one, and puts the token on for a listed repository', async () => {
    const t = await setUp()
    t.store.setGithub(A, TOKEN, list(['alice/shop']))
    expect(await t.ask(REFS)).toMatchObject({ status: 200, text: 'refs' })
    expect(t.asked).toEqual([{ ip: '127.0.0.1', reach: { host: 'github.com', port: 443, address: '192.0.2.7' } }])
    expect(t.dialled).toEqual([{ host: '192.0.2.7', port: 443, servername: 'github.com' }])
    expect(t.seen.map(r => [r.url, r.headers.host, r.headers.authorization])).toEqual([['/alice/shop.git/info/refs?service=git-upload-pack', 'github.com', BASIC]])
    expect(t.log).toEqual(['p9m-a github alice/shop read with its token: 200'])
  })
  it('another repository goes on without the token, also one whose name begins the same', async () => {
    const t = await setUp()
    t.store.setGithub(A, TOKEN, list(['alice/shop']))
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
    t.store.setGithub(A, TOKEN, list(['alice/shop']))
    const r = await t.ask(REFS)
    expect(r.status).toBe(status)
    expect(r.text).toMatch(text)
    expect(t.seen).toEqual([])
  })
  describe('a push', () => {
    const PUSH = '/github/alice/shop/info/refs?service=git-receive-pack', PACK = '/github/alice/shop/git-receive-pack'
    it.each([['to a repository for reading only', list(['alice/shop']), /reading only/], ['to one that is not on the list', list([], ['alice/other']), /not on the list/]])('%s is refused here, whatever the token could do, and says what to change', async (_, repos, text) => {
      const t = await setUp()
      t.store.setGithub(A, TOKEN, repos)
      const r = await t.ask(PUSH)
      expect([r.status, text.test(r.text), /under Keys/.test(r.text)]).toEqual([403, true, true])
      expect((await t.ask(PACK, { method: 'POST', body: 'x'.repeat(100) })).status).toBe(403)
      expect(t.seen).toEqual([])
      expect(t.pushes.map(p => [p.repo, p.result])).toEqual([['alice/shop', 'refused'], ['alice/shop', 'refused']])
    })
    it('goes on with the token when it is for writing, and is told to the web with its result', async () => {
      const t = await setUp()
      t.store.setGithub(A, TOKEN, list([], ['alice/shop']))
      expect((await t.ask(PUSH)).status).toBe(200)
      // git asks with an empty one first when the real one is large
      expect((await t.ask(PACK, { method: 'POST', body: '0000' })).status).toBe(200)
      expect(t.pushes).toEqual([])
      expect((await t.ask(PACK, { method: 'POST', body: 'x'.repeat(100) })).status).toBe(200)
      expect(t.pushes).toEqual([{ name: 'p9m-a', owner: 'alice', created: A.created, repo: 'alice/shop', result: 'sent' }])
      expect(t.seen.map(r => r.headers.authorization)).toEqual([BASIC, BASIC, BASIC])
      expect(t.log.join() + JSON.stringify(t.pushes)).not.toContain('pat_')
    })
    it('asks the firewall as reading does', async () => {
      const t = await setUp({ who: () => ({ ...A, allowed: false }) })
      t.store.setGithub(A, TOKEN, list([], ['alice/shop']))
      expect((await t.ask(PUSH)).text).toMatch(/firewall/)
      expect(t.seen).toEqual([])
    })
    it.each([403, 404])('GitHub answers %i: says which permission the token needs', async status => {
      const t = await setUp({ github: (_, res) => { res.writeHead(status).end('Permission denied to alice') } })
      t.store.setGithub(A, TOKEN, list([], ['alice/shop']))
      const r = await t.ask(PUSH)
      expect([r.status, /Contents: Read and write/.test(r.text)]).toEqual([403, true])
      expect(t.pushes.map(p => p.result)).toEqual([`GitHub ${status}`])
    })
    it('streams: GitHub has the first bytes while the sandbox still sends; one broken off is told as that', async () => {
      let got = 0
      const t = await setUp({ github: req => { req.on('data', c => { got += c.length }); req.on('error', () => {}) } })
      t.store.setGithub(A, TOKEN, list([], ['alice/shop']))
      const req = http.request({ host: '127.0.0.1', port: t.port, method: 'POST', path: PACK })
      req.on('error', () => {})
      // More than is ever taken of a question to read
      for (let i = 0; i < 70; i++) if (!req.write(Buffer.alloc(1024 * 1024))) await new Promise(r => req.once('drain', r))
      await expect.poll(() => got).toBe(70 * 1024 * 1024)
      req.destroy()
      await expect.poll(() => t.pushes.map(p => p.result)).toEqual(['broken off'])
    })
    it('a web that does not take the note: the push is done all the same, and the log has it', async () => {
      const t = await setUp({ note: () => { throw new Error('down') } })
      t.store.setGithub(A, TOKEN, list([], ['alice/shop']))
      expect((await t.ask(PACK, { method: 'POST', body: 'x'.repeat(100) })).status).toBe(200)
      await expect.poll(() => t.log.join('\n')).toMatch(/alice\/shop push with its token: 200[^]*not in the audit log/)
    })
  })
  it('does not follow a redirect, and sends the token nowhere else', async () => {
    const t = await setUp({ github: (_, res) => { res.writeHead(301, { location: 'https://elsewhere.example/' }).end() } })
    t.store.setGithub(A, TOKEN, list(['alice/shop']))
    expect((await t.ask(REFS)).status).toBe(502)
    expect(t.seen).toHaveLength(1)
  })
  it("GitHub's 401: says what the owner has to do, and never asks git for a password", async () => {
    const t = await setUp({ github: (_, res) => { res.writeHead(401, { 'www-authenticate': 'Basic realm="GitHub"' }).end() } })
    const none = await t.ask(REFS)
    t.store.setGithub(A, TOKEN, list(['alice/shop']))
    const old = await t.ask(REFS)
    expect([none.status, old.status, none.headers.get('www-authenticate')]).toEqual([403, 502, null])
    expect(none.text).toMatch(/under Keys/)
    expect(old.text).toMatch(/new one/)
  })
  it("GitHub's other answers: the number, not their text", async () => {
    const t = await setUp({ github: (req, res) => { res.writeHead(404).end(JSON.stringify(req.headers)) } })
    t.store.setGithub(A, TOKEN, list(['alice/shop']))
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
  it('clients that leave before GitHub is asked: GitHub is not asked, and they keep their place until that is clear', async () => {
    const waiting: Array<() => void> = []
    let held = true
    const t = await setUp({ limits: { all: 99, each: 20 }, who: () => held ? new Promise(r => waiting.push(() => r({ ...A, allowed: true }))) : { ...A, allowed: true } })
    t.store.setGithub(A, TOKEN, list([], ['alice/shop']))
    const reqs = Array.from({ length: 20 }, () => {
      const r = http.request({ host: '127.0.0.1', port: t.port, method: 'POST', path: '/github/alice/shop/git-receive-pack', agent: false })
      r.on('error', () => {})
      r.write('x'.repeat(100))
      return r
    })
    await expect.poll(() => waiting.length, { timeout: 4000 }).toBe(20)
    reqs.forEach(r => r.destroy())
    await new Promise(r => setTimeout(r, 100))
    expect((await t.ask(REFS)).status).toBe(429)
    held = false
    waiting.forEach(go => go())
    // Their places are free again
    await expect.poll(async () => (await t.ask('/')).status).toBe(200)
    expect([t.dialled, t.pushes]).toEqual([[], []])
  })
  it('a body with a GET stays here, its headers too', async () => {
    let body = ''
    const t = await setUp({ github: (req, res) => { req.on('data', c => { body += c }); req.on('end', () => res.end('refs')) } })
    for (const headers of [{ 'transfer-encoding': 'chunked' }, { 'content-length': '5', 'content-type': 'text/plain' }] as Array<Record<string, string>>) {
      const status = await new Promise((resolve, reject) => {
        const r = http.request({ host: '127.0.0.1', port: t.port, path: REFS, headers, agent: false }, res => { res.resume(); resolve(res.statusCode) })
        r.on('error', reject)
        r.end('GET /')
      })
      expect(status).toBe(200)
    }
    expect([body, ...t.seen.flatMap(r => [r.headers['content-length'], r.headers['content-type'], r.headers['transfer-encoding']])]).toEqual(['', ...Array(6).fill(undefined)])
  })
  describe('what the owner takes away ends what is under way', () => {
    const OTHER = `${TOKEN}y`
    const gone: Array<[string, (s: KeyStore) => unknown]> = [
      ['removed', s => s.removeGithub(A)],
      ['another token', s => s.setGithub(A, OTHER, list([], ['alice/shop']))],
      ['off the list', s => s.setGithub(A, null, list(['alice/other']))],
    ]
    /** A push half sent: what GitHub has of it, whether its connection is over, and the answer */
    async function half(t: Awaited<ReturnType<typeof setUp>>) {
      const push = { answer: null as null | { status?: number; text: string }, req: http.request({ host: '127.0.0.1', port: t.port, method: 'POST', path: '/github/alice/shop/git-receive-pack', agent: false }) }
      push.req.on('error', () => {})
      push.req.on('response', r => { let text = ''; r.on('data', c => { text += c }); r.on('end', () => { push.answer = { status: r.statusCode, text } }) })
      push.req.write('x'.repeat(100))
      await expect.poll(() => t.seen.length).toBe(1)
      return push
    }
    it.each([...gone, ['for reading only now', (s: KeyStore) => s.setGithub(A, null, list(['alice/shop']))] as (typeof gone)[0]])('a push: %s', async (_, take) => {
      let over = false
      const t = await setUp({ github: (req, res) => { req.resume(); req.on('error', () => {}); res.on('close', () => { over = true }) } })
      t.store.setGithub(A, TOKEN, list([], ['alice/shop']))
      const push = await half(t)
      take(t.store)
      await expect.poll(() => over).toBe(true)
      await expect.poll(() => push.answer).toMatchObject({ status: 403, text: expect.stringMatching(/see Keys/) })
      await expect.poll(() => t.pushes.map(p => p.result)).toEqual(['broken off'])
      push.req.destroy()
    })
    it.each(gone)('an answer that is being read: %s', async (_, take) => {
      let over = false
      const t = await setUp({ github: (_, res) => { res.write('a'); res.on('close', () => { over = true }) } })
      t.store.setGithub(A, TOKEN, list(['alice/shop']))
      const r = await fetch(`http://127.0.0.1:${t.port}${REFS}`)
      take(t.store)
      await expect(r.text()).rejects.toThrow()
      await expect.poll(() => over).toBe(true)
    })
    it('a save that takes nothing away leaves it alone', async () => {
      const t = await setUp({ github: (req, res) => { req.resume(); req.on('end', () => res.end('done')) } })
      t.store.setGithub(A, TOKEN, list([], ['alice/shop']))
      const push = await half(t)
      t.store.setGithub(A, null, list(['alice/new'], ['alice/shop']))
      t.store.setGithub(A, TOKEN, list([], ['alice/shop']))
      t.store.setGithub({ ...A, name: 'p9m-b' }, TOKEN, list(['alice/shop']))
      t.store.removeGithub({ ...A, name: 'p9m-b' })
      push.req.end()
      await expect.poll(() => push.answer).toEqual({ status: 200, text: 'done' })
      expect(t.pushes.map(p => p.result)).toEqual(['sent'])
    })
    it('what goes on without a token is not touched', async () => {
      let end = () => {}
      const t = await setUp({ github: (_, res) => { res.write('a'); end = () => res.end('b') } })
      t.store.setGithub(A, TOKEN, list(['alice/other']))
      const r = await fetch(`http://127.0.0.1:${t.port}${REFS}`)
      t.store.removeGithub(A)
      end()
      expect(await r.text()).toBe('ab')
    })
    it('removed while the web is still being asked: the token does not go out', async () => {
      const t = await setUp({ who: () => { t.store.removeGithub(A); return { ...A, allowed: true } } })
      t.store.setGithub(A, TOKEN, list(['alice/shop']))
      await t.ask(REFS)
      expect(t.seen.map(r => r.headers.authorization)).toEqual([undefined])
    })
  })
  it('its front page says how to set git up, and the repositories, never the token', async () => {
    const t = await setUp()
    t.store.setGithub(A, TOKEN, list(['alice/shop']))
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
    await git('-C', 'alice/shop.git', 'config', 'http.receivepack', 'true')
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
    t.store.setGithub(A, TOKEN, list(['alice/shop']))
    await git('clone', '-q', 'https://github.com/alice/shop')
    expect(fs.readFileSync(path.join(dir, 'shop', 'file'), 'utf8')).toHaveLength(400_000)
    await commit('second')
    await git('-C', 'shop', 'pull', '-q')
    expect(fs.readFileSync(path.join(dir, 'shop', 'file'), 'utf8')).toBe('second')
    expect(await git('-C', 'shop', 'config', '--list')).not.toContain('pat_')

    const head = () => git('-C', 'alice/shop.git', 'rev-parse', 'main'), before = await head()
    // Over git's buffer: an empty question first, then the pack in pieces
    fs.writeFileSync(path.join(dir, 'shop', 'large'), crypto.randomBytes(3_000_000))
    await git('-C', 'shop', 'add', '.'); await git('-C', 'shop', 'commit', '-qm', 'large')
    await expect(git('-C', 'shop', 'push', '-q', 'origin', 'main')).rejects.toThrow(/reading only[^]*under Keys[^]*403/)
    expect(await head()).toBe(before)
    t.store.setGithub(A, null, list([], ['alice/shop']))
    await git('-C', 'shop', 'push', '-q', 'origin', 'main')
    expect(await head()).toBe(await git('-C', 'shop', 'rev-parse', 'HEAD'))
    await git('-C', 'shop', 'push', '-q', 'origin', 'HEAD:side')
    expect(t.pushes.map(p => p.result)).toEqual(['refused', 'sent', 'sent'])
  }, 30_000)
})
