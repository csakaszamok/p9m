import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { execFile } from 'node:child_process'
import type { AddressInfo } from 'node:net'

const root = path.join(__dirname, '..')
const script = path.join(root, 'scripts', 'p9m-desktop.ps1')

// Windows only: the script is for Windows PowerShell. Real ssh-keygen; Purgatorium is played by a small server
describe.skipIf(process.platform !== 'win32')('p9m-desktop.ps1', () => {
  let home: string, server: http.Server, url: string
  const file = (...p: string[]) => path.join(home, ...p)
  const port = () => (server.address() as AddressInfo).port
  const settings = () => JSON.parse(fs.readFileSync(file('.claude', 'settings.json'), 'utf8'))
  // What the fake Purgatorium does beyond the basics: true when it answered
  let extra: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => boolean
  const seen: { method?: string; url?: string; body: string; auth?: string }[] = []
  const send = (res: http.ServerResponse, code: number, body: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
  const psWith = (opts: { env?: Record<string, string | undefined>; input?: string }, ...args: string[]) => new Promise<{ code: number; out: string; err: string }>(resolve => {
    const child = execFile('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', ...args],
      { cwd: home, env: { ...process.env, USERPROFILE: home, P9M_TOKEN: 'p9m_good', ...opts.env } },
      (e, out, err) => resolve({ code: e ? Number(e.code) : 0, out, err }))
    child.stdin!.end(opts.input ?? '')
  })
  const ps = (...args: string[]) => psWith({}, ...args)
  const run = (...args: string[]) => ps('-File', script, ...args)
  // The browser sign-in: no P9M_TOKEN, no browser, the code on stdin
  const signIn = (input: string, ...args: string[]) => psWith({ env: { P9M_TOKEN: undefined, P9M_NO_BROWSER: '1' }, input }, '-File', script, ...args)

  beforeEach(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-desktop-'))
    extra = () => false
    seen.length = 0
    server = http.createServer(async (req, res) => {
      let body = ''
      for await (const chunk of req) body += chunk
      seen.push({ method: req.method, url: req.url, body, auth: req.headers.authorization })
      if (extra(req, body, res)) return
      const asset = /^\/(scripts|ui)\/p9m-[a-z]+\.ps1$/.exec(req.url ?? '')
      if (asset) { res.end(fs.readFileSync(path.join(root, asset[0]))); return }
      const ok = req.headers.authorization === 'Bearer p9m_good'
      if (req.url === '/me' && ok) { res.setHeader('content-type', 'application/json'); res.end('{}'); return }
      res.writeHead(409, { 'content-type': 'application/json' }); res.end('{"error":"sandbox limit reached"}')
    })
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
    url = `http://127.0.0.1:${port()}`
  })
  afterEach(() => { server.close(); fs.rmSync(home, { recursive: true, force: true }) })

  it('installs beside what is there, twice the same, and uninstalls only its own', async () => {
    const other = { id: 'x', name: 'X', command: 'C:/x.exe' }
    const before = { model: 'm', a: { b: { c: { d: { e: ['one'] } } } }, empty: [], sshHostCommands: [other] }
    fs.mkdirSync(file('.claude')); fs.mkdirSync(file('.ssh'))
    fs.writeFileSync(file('.claude', 'settings.json'), JSON.stringify(before))
    fs.writeFileSync(file('.ssh', 'config'), 'Host mine\n  User me\n')

    for (let i = 0; i < 2; i++) expect(await run('install', '-Url', url)).toMatchObject({ code: 0, err: '' })
    const id = `p9m-127.0.0.1_${port()}`
    const entry = { id, name: `p9m sbx (127.0.0.1:${port()})`, command: `'${file('.p9m-desktop', id, 'create.cmd')}'`, startDirectory: '~/project' }
    expect(settings()).toEqual({ ...before, sshHostCommands: [other, entry] })
    const config = fs.readFileSync(file('.ssh', 'config'), 'utf8')
    expect(config.match(/Include/g)).toHaveLength(1)
    expect(config.indexOf('Include')).toBeLessThan(config.indexOf('Host mine'))
    expect(fs.readFileSync(file('.p9m-desktop', id, 'token'), 'utf8')).not.toContain('p9m_good')

    // Purgatorium's reason reaches the app as the last line of stderr, and no host is printed
    const made = await run('create', '-Url', url)
    expect(made).toMatchObject({ code: 1, out: '' })
    expect(made.err.trim()).toMatch(/sandbox limit reached \(put one to sleep/)

    expect((await run('uninstall', '-Url', url)).code).toBe(0)
    expect(settings()).toEqual(before)
    expect(fs.readFileSync(file('.ssh', 'config'), 'utf8')).toBe('Host mine\n  User me\n')
    expect(fs.existsSync(file('.p9m-desktop'))).toBe(false)
  }, 120_000)

  it('has an item per address, installed in one line from GitHub, and removes one without the other', async () => {
    // As the docs have it, the local server in GitHub's place
    const oneLine = (args: string) => ps('-Command', `& ([scriptblock]::Create((irm ${url}/scripts/p9m-desktop.ps1))) -Source ${url} ${args}; "still here"`)
    const second = url.replace('127.0.0.1', 'localhost')
    for (const u of [url, second]) expect((await oneLine(`-Url ${u}`)).out).toMatch(/Done: [^]*still here/)
    expect(settings().sshHostCommands.map((c: { name: string }) => c.name)).toEqual([`p9m sbx (127.0.0.1:${port()})`, `p9m sbx (localhost:${port()})`])
    expect(fs.existsSync(file('.p9m-desktop', `p9m-localhost_${port()}`, 'p9m-ssh.ps1'))).toBe(true)
    await oneLine(`-Url ${url} -Action uninstall`)
    expect(settings().sshHostCommands.map((c: { id: string }) => c.id)).toEqual([`p9m-localhost_${port()}`])
    const config = fs.readFileSync(file('.ssh', 'config'), 'utf8')
    expect(config).toContain(`p9m-localhost_${port()}/ssh_config`)
    expect(config).not.toContain('127.0.0.1')
    expect((await oneLine('-Url http://p9m.example.com')).out).toMatch(/Failed: http[^]*still here/)
  }, 120_000)

  it('is for localhost unless told otherwise', () => {
    const text = fs.readFileSync(script, 'utf8')
    expect(text).toContain("$Url = 'http://localhost:8081'")
    // Windows PowerShell reads a file without a BOM in the system code page
    expect(text).toMatch(/^[\t\r\n -~]+$/)
  })

  it('leaves settings it cannot read alone', async () => {
    fs.mkdirSync(file('.claude'))
    fs.writeFileSync(file('.claude', 'settings.json'), '{ broken')
    expect((await run('install', '-Url', url)).code).toBe(1)
    expect(fs.readFileSync(file('.claude', 'settings.json'), 'utf8')).toBe('{ broken')
  }, 120_000)

  it('sends no token over plain http to another machine', async () => {
    expect((await run('install', '-Url', 'http://p9m.example.com')).err).toContain('http:// only for localhost')
  }, 120_000)

  describe('signed in through the browser', () => {
    const SECRET = 'p9m_secret_from_browser'
    const device = (verdicts: object[]) => {
      extra = (req, body, res) => {
        if (req.url === '/device/code') { send(res, 200, { device_code: 'dc', user_code: 'ABCD-EFGH', verification_uri: 'x', verification_uri_complete: `${url}/device?c=ABCD-EFGH`, expires_in: 600 }); return true }
        if (req.url === '/device/token') {
          const v = (verdicts.length > 1 ? verdicts.shift() : verdicts[0]) as { code: number }
          send(res, v.code, v); return true
        }
        return false
      }
    }
    const approved = { code: 200, status: 'approved', token: SECRET, expires_at: 1, name: 'n' }
    const id = () => `p9m-127.0.0.1_${port()}`

    it('signs in through the browser: wrong code asked again, the token stored and never printed', async () => {
      device([{ code: 400, status: 'wrong', tries_left: 4 }, approved])
      const r = await signIn('abcd-efgh\nabcd-efgh\n', 'install', '-Url', url)
      expect(r).toMatchObject({ code: 0, err: '' })
      expect(r.out).toContain('approve the code ABCD-EFGH')
      expect(r.out).toContain('Not that code (4 tries left).')
      expect(r.out + r.err).not.toContain(SECRET)
      const stored = fs.readFileSync(file('.p9m-desktop', id(), 'token'), 'utf8')
      expect(stored.trim()).not.toBe('')
      expect(stored).not.toContain(SECRET)
    }, 120_000)

    it('says to approve first when pending', async () => {
      device([{ code: 409, status: 'pending' }, approved])
      const r = await signIn('abcd-efgh\nabcd-efgh\n', 'install', '-Url', url)
      expect(r.code).toBe(0)
      expect(r.out).toContain('Approve it in the browser first.')
    }, 120_000)

    it('stops on a denied sign-in', async () => {
      device([{ code: 403, status: 'denied' }])
      const r = await signIn('abcd-efgh\n', 'install', '-Url', url)
      expect(r.code).toBe(1)
      expect(r.err.trim()).toMatch(/denied$/)
    }, 120_000)

    it('re-install sends the old token as previous_token', async () => {
      device([approved])
      expect((await signIn('abcd-efgh\n', 'install', '-Url', url)).code).toBe(0)
      expect((await signIn('abcd-efgh\n', 'install', '-Url', url)).code).toBe(0)
      const asked = seen.filter(s => s.url === '/device/token').map(s => JSON.parse(s.body))
      expect(asked).toHaveLength(2)
      expect(asked[0].previous_token).toBeUndefined()
      expect(asked[1]).toMatchObject({ device_code: 'dc', code: 'abcd-efgh', previous_token: SECRET })
    }, 120_000)

    const sandboxes = [
      { name: 'p9m-shop', status: 'running', ssh: true },
      { name: 'p9m-blog', status: 'stopped', ssh: false }
    ]
    const fleet = () => {
      extra = (req, _body, res) => {
        if (req.headers.authorization !== 'Bearer p9m_good') return false
        if (req.method === 'GET' && req.url === '/sandboxes') { send(res, 200, sandboxes); return true }
        if (req.method === 'GET' && req.url === '/sandboxes/p9m-shop') { send(res, 200, { ...sandboxes[0], ssh: { address: 'shop-shell-tcp.p9m.example.com:443' } }); return true }
        if (req.method === 'POST' && /^\/sandboxes\/p9m-shop\/(start|stop)$/.test(req.url!)) { send(res, 200, {}); return true }
        if (req.method === 'DELETE' && req.url === '/sandboxes/p9m-shop') { send(res, 200, {}); return true }
        return false
      }
    }

    it('lists, sleeps, wakes and deletes with -Yes; delete without -Yes asks', async () => {
      expect((await run('install', '-Url', url)).code).toBe(0)
      fleet()
      const listed = await run('list', '-Url', url)
      expect(listed.out.split(/\r?\n/).map(l => l.trimEnd())).toEqual(['shop  running  shop-claude-code.p9m.example.com.invalid', 'p9m-blog  stopped', ''])
      expect((await run('sleep', '-Url', url, '-Sandbox', 'shop')).code).toBe(0)
      expect((await run('wake', '-Url', url, '-Sandbox', 'p9m-shop')).code).toBe(0)
      expect(seen.some(s => s.method === 'POST' && s.url === '/sandboxes/p9m-shop/stop')).toBe(true)
      expect(seen.some(s => s.method === 'POST' && s.url === '/sandboxes/p9m-shop/start')).toBe(true)
      const nope = await run('delete', '-Url', url, '-Sandbox', 'nothere')
      expect(nope.code).toBe(1)
      const asked = await psWith({ input: 'n\n' }, '-File', script, 'delete', '-Url', url, '-Sandbox', 'shop')
      expect(asked.out).toContain("Delete shop? Archive the app's sessions in it first. [y/N]")
      expect(seen.some(s => s.method === 'DELETE')).toBe(false)
      const yes = await run('delete', '-Url', url, '-Sandbox', 'shop', '-Yes')
      expect(yes.code).toBe(0)
      expect(seen.some(s => s.method === 'DELETE' && s.url === '/sandboxes/p9m-shop')).toBe(true)
    }, 180_000)

    it('hostkeys puts the keys Purgatorium has for an SSH address into known_hosts, and prints nothing', async () => {
      expect((await run('install', '-Url', url)).code).toBe(0)
      const dir = file('.p9m-desktop', id())
      expect(fs.readFileSync(path.join(dir, 'server'), 'utf8')).toBe(url)
      const address = 'shop-shell-tcp.p9m.example.com'
      const fresh = ['ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAINEW', 'ecdsa-sha2-nistp256 AAAAE2VjZHNhNEW=']
      let keys: unknown = fresh
      extra = (req, _body, res) => {
        if (req.headers.authorization !== 'Bearer p9m_good') return false
        if (req.url === '/sandboxes/p9m-shop') { send(res, 200, { name: 'p9m-shop', ssh: { address: `${address}:443`, host_keys: keys } }); return true }
        if (req.url === '/sandboxes/other') { send(res, 200, { name: 'other', ssh: { address: 'shop-shell-tcp.elsewhere.example.com:443', host_keys: fresh } }); return true }
        if (req.url?.startsWith('/sandboxes/')) { send(res, 404, { error: 'Sandbox not found' }); return true }
        return false
      }
      const known = path.join(dir, 'known_hosts')
      fs.writeFileSync(known, `blog-shell-tcp.p9m.example.com ssh-ed25519 AAAABLOG\n${address} ssh-ed25519 AAAAOLD\n`)
      const r = await run('hostkeys', '-Url', url, '-SshHost', address)
      expect(r).toMatchObject({ code: 0, out: '', err: '' })
      expect(fs.readFileSync(known, 'utf8')).toBe(`blog-shell-tcp.p9m.example.com ssh-ed25519 AAAABLOG\n${address} ${fresh[0]}\n${address} ${fresh[1]}\n`)

      // Not a key, or the address of no sandbox of this item: known_hosts stays as it is
      const before = fs.readFileSync(known, 'utf8')
      keys = ['ssh-ed25519 AAAA\nevil.example.com ssh-ed25519 AAAAX']
      expect((await run('hostkeys', '-Url', url, '-SshHost', address)).code).toBe(1)
      expect((await run('hostkeys', '-Url', url, '-SshHost', 'nothere-shell-tcp.p9m.example.com')).code).toBe(0)
      expect((await run('hostkeys', '-Url', url, '-SshHost', 'notasandbox.example.com')).code).toBe(1)
      expect(fs.readFileSync(known, 'utf8')).toBe(before)
    }, 180_000)

    it('the SSH proxy in a menu item\'s folder asks for the host keys first, quietly, and still connects when that fails', async () => {
      expect((await run('install', '-Url', url)).code).toBe(0)
      const dir = file('.p9m-desktop', id())
      const address = 'shop-shell-tcp.p9m.example.com'
      extra = (req, _body, res) => {
        if (req.url === '/sandboxes/p9m-shop') { send(res, 200, { ssh: { address: `${address}:443`, host_keys: ['ssh-ed25519 AAAANEW'] } }); return true }
        return false
      }
      // Port 1 answers nothing: the connection fails, after the keys came
      const r = await ps('-InputFormat', 'None', '-File', path.join(dir, 'p9m-ssh.ps1'), address, '-Port', '1')
      expect(r.out).toBe('')
      expect(fs.readFileSync(path.join(dir, 'known_hosts'), 'utf8')).toBe(`${address} ssh-ed25519 AAAANEW\n`)
      // Purgatorium does not answer: the proxy goes on (and fails here only for port 1)
      fs.writeFileSync(path.join(dir, 'server'), 'http://127.0.0.1:1')
      const down = await ps('-InputFormat', 'None', '-File', path.join(dir, 'p9m-ssh.ps1'), address, '-Port', '1')
      expect(down.out).toBe('')
      expect(down.code).not.toBe(0)
    }, 180_000)

    it('attach: the browser approves a sandbox of mine, the item\'s token and key go with it, and it gets a menu item', async () => {
      expect((await run('install', '-Url', url)).code).toBe(0)
      const dir = file('.p9m-desktop', id())
      const pub = fs.readFileSync(path.join(dir, 'id_ed25519.pub'), 'utf8').trim()
      const address = 'shop-shell-tcp.p9m.example.com'
      let state = 'exited'
      extra = (req, body, res) => {
        if (req.url === '/device/code') { seen.push({ body, url: 'code' }); send(res, 200, { device_code: 'dc', user_code: 'ABCD-EFGH', verification_uri: 'x', verification_uri_complete: `${url}/activate?code=ABCD-EFGH`, expires_in: 600 }); return true }
        if (req.url === '/device/token') { send(res, 200, { status: 'approved', token: 'p9m_good', sandbox: 'p9m-shop', name: 'n' }); return true }
        if (req.headers.authorization !== 'Bearer p9m_good') return false
        if (req.method === 'GET' && req.url === '/sandboxes/p9m-shop') { send(res, 200, { name: 'p9m-shop', status: state, ssh: { address: `${address}:443`, host_keys: ['ssh-ed25519 AAAANEW'] } }); return true }
        if (req.method === 'POST' && req.url === '/sandboxes/p9m-shop/start') { state = 'running'; send(res, 200, {}); return true }
        if (req.method === 'GET' && /^\/sandboxes\//.test(req.url!)) { send(res, 404, { error: 'Sandbox not found' }); return true }
        return false
      }
      const r = await psWith({ env: { P9M_NO_BROWSER: '1', P9M_SSH_WAIT: '1' }, input: 'abcd-efgh\n' }, '-File', script, 'attach', '-Url', url, '-Sandbox', 'shop')
      expect(r.code).toBe(0)
      expect(r.out).toContain(`Done: 'p9m: shop (127.0.0.1:${port()})' is in the Claude desktop app's environment menu.`)
      // It asked for this sandbox, with the item's own token and key; and woke it
      expect(JSON.parse(seen.find(s => s.url === 'code')!.body)).toEqual({ desktop: true, sandbox: 'shop' })
      const asked = JSON.parse(seen.find(s => s.url === '/device/token')!.body)
      expect(asked).toMatchObject({ device_code: 'dc', code: 'abcd-efgh', previous_token: 'p9m_good', ssh_key: pub })
      expect(seen.some(s => s.method === 'POST' && s.url === '/sandboxes/p9m-shop/start')).toBe(true)
      // Its menu item, its host keys, and a name no DNS answers in the item's ssh config
      const item = settings().sshHostCommands.find((c: { id: string }) => c.id === `${id()}--shop`)
      expect(item).toEqual({ id: `${id()}--shop`, name: `p9m: shop (127.0.0.1:${port()})`, command: `'${path.join(dir, 'open-shop.cmd')}'`, startDirectory: '~/project' })
      expect(fs.readFileSync(path.join(dir, 'known_hosts'), 'utf8')).toBe(`${address} ssh-ed25519 AAAANEW\n`)
      expect(fs.readFileSync(path.join(dir, 'ssh_config'), 'utf8')).toContain(`Host shop-claude-code.p9m.example.com.invalid ${address}\n  HostName ${address}\n`)
      expect(fs.readFileSync(path.join(dir, 'open-shop.cmd'), 'utf8')).toContain(`open -Sandbox shop -Url ${url}`)

      // The menu item: root@<its name> and nothing else, waking it when asleep
      state = 'exited'
      const opened = await run('open', '-Url', url, '-Sandbox', 'shop')
      expect(opened).toMatchObject({ code: 0, err: '' })
      expect(opened.out.split(/\r?\n/)).toEqual(['root@shop-claude-code.p9m.example.com.invalid', ''])
      expect(state).toBe('running')
      const gone = await run('open', '-Url', url, '-Sandbox', 'nothere')
      expect(gone.code).toBe(1)
      expect(gone.err.trim()).toMatch(/cannot reach nothere/)

      // Uninstall takes its item too
      expect((await run('uninstall', '-Url', url)).code).toBe(0)
      expect(settings().sshHostCommands ?? []).toEqual([])
    }, 240_000)

    it('does not send a $Token of the caller as the sign-in', async () => {
      device([approved])
      const r = await psWith({ env: { P9M_TOKEN: undefined, P9M_NO_BROWSER: '1' }, input: 'abcd-efgh\n' }, '-Command',
        `$global:Token = 'p9m_callers'; & ([scriptblock]::Create((irm ${url}/scripts/p9m-desktop.ps1))) -Source ${url} -Url ${url}`)
      expect(r.out).toContain('Done:')
      const calls = seen.filter(s => s.url?.startsWith('/device/'))
      expect(calls).toHaveLength(2)
      expect(calls.every(s => s.auth === undefined)).toBe(true)
    }, 120_000)

    it('keeps the token when a download fails after the sign-in', async () => {
      device([approved])
      const r = await psWith({ env: { P9M_TOKEN: undefined, P9M_NO_BROWSER: '1' }, input: 'abcd-efgh\n' }, '-Command',
        `& ([scriptblock]::Create((irm ${url}/scripts/p9m-desktop.ps1))) -Source ${url}/nowhere -Url ${url}`)
      expect(r.out).toContain('Failed')
      expect(fs.readFileSync(file('.p9m-desktop', id(), 'token'), 'utf8').trim()).not.toBe('')
    }, 120_000)

    it('uninstall revokes its token, and goes on when it cannot', async () => {
      device([approved])
      expect((await signIn('abcd-efgh\n', 'install', '-Url', url)).code).toBe(0)
      extra = (req, _b, res) => { if (req.method === 'DELETE' && req.url === '/tokens/self') { send(res, 200, { revoked: 1 }); return true } return false }
      const ok = await run('uninstall', '-Url', url)
      expect(ok.code).toBe(0)
      expect(ok.out).not.toContain('could not revoke')
      expect(seen.some(s => s.method === 'DELETE' && s.url === '/tokens/self')).toBe(true)
      expect(fs.existsSync(file('.p9m-desktop'))).toBe(false)

      device([approved])
      expect((await signIn('abcd-efgh\n', 'install', '-Url', url)).code).toBe(0)
      extra = (req, _b, res) => { if (req.url === '/tokens/self') { send(res, 401, { error: 'bad token' }); return true } return false }
      const bad = await run('uninstall', '-Url', url)
      expect(bad.code).toBe(0)
      expect(bad.out).toContain('could not revoke the token: ')
      expect(bad.out).toContain('bad token')
      expect(bad.out).toContain('ask your Purgatorium')
      expect(fs.existsSync(file('.p9m-desktop'))).toBe(false)
    }, 180_000)

    it('uninstall leaves a P9M_TOKEN token alone: only a browser sign-in is revoked', async () => {
      expect((await run('install', '-Url', url)).code).toBe(0)
      expect(fs.existsSync(file('.p9m-desktop', id(), 'signed-in'))).toBe(false)
      const r = await run('uninstall', '-Url', url)
      expect(r.code).toBe(0)
      expect(seen.some(s => s.url === '/tokens/self')).toBe(false)
      expect(r.out).toContain('delete it there')
      expect(fs.existsSync(file('.p9m-desktop'))).toBe(false)
      // A browser sign-in, then a P9M_TOKEN install over it: the marker goes, so nothing is revoked
      device([approved])
      expect((await signIn('abcd-efgh\n', 'install', '-Url', url)).code).toBe(0)
      expect(fs.existsSync(file('.p9m-desktop', id(), 'signed-in'))).toBe(true)
      expect((await run('install', '-Url', url)).code).toBe(0)
      expect(fs.existsSync(file('.p9m-desktop', id(), 'signed-in'))).toBe(false)
    }, 180_000)

    it('one sandbox whose record fails does not block the others', async () => {
      expect((await run('install', '-Url', url)).code).toBe(0)
      extra = (req, _body, res) => {
        if (req.headers.authorization !== 'Bearer p9m_good') return false
        if (req.method === 'GET' && req.url === '/sandboxes') { send(res, 200, sandboxes); return true }
        if (req.method === 'GET' && req.url === '/sandboxes/p9m-shop') { send(res, 500, { error: 'boom' }); return true }
        if (req.method === 'DELETE' && req.url === '/sandboxes/p9m-shop') { send(res, 200, {}); return true }
        return false
      }
      const listed = await run('list', '-Url', url)
      expect(listed.code).toBe(0)
      expect(listed.out.split(/\r?\n/).map(l => l.trimEnd())).toEqual(['p9m-shop  running', 'p9m-blog  stopped', ''])
      const gone = await run('delete', '-Url', url, '-Sandbox', 'p9m-shop', '-Yes')
      expect(gone.code).toBe(0)
      expect(seen.some(s => s.method === 'DELETE' && s.url === '/sandboxes/p9m-shop')).toBe(true)
    }, 180_000)

    it('leaves nothing of a failed attempt in the caller\'s $Error', async () => {
      device([{ code: 400, status: 'wrong', tries_left: 4 }, approved])
      const r = await psWith({ env: { P9M_TOKEN: undefined, P9M_NO_BROWSER: '1' }, input: 'abcd-efgh\nabcd-efgh\n' }, '-Command',
        `$before = $Error.Count; & ([scriptblock]::Create((irm ${url}/scripts/p9m-desktop.ps1))) -Source ${url} -Url ${url}; "errors: $($Error.Count - $before)"`)
      expect(r.out).toContain('Done:')
      expect(r.out).toContain('errors: 0')
    }, 120_000)

    it('create: 401 says to run install again; 409 points at sleep and list', async () => {
      expect((await run('install', '-Url', url)).code).toBe(0)
      extra = (req, _b, res) => { if (req.method === 'POST' && req.url === '/sandboxes') { send(res, 401, { error: 'no' }); return true } return false }
      const gone = await run('create', '-Url', url)
      expect(gone.code).toBe(1)
      expect(gone.err.trim()).toBe('the sign-in for this menu item expired or was revoked: run the install line again')
      extra = () => false
      const cap = await run('create', '-Url', url)
      expect(cap.err.trim()).toBe(`Purgatorium (${url}): sandbox limit reached (put one to sleep: p9m-desktop.ps1 -Action sleep -Sandbox <name>; list them: -Action list)`)
    }, 180_000)
  })
})

// The address-range check on route tables, without Docker: the script's *-P9mNet* functions, taken out of it
describe.skipIf(process.platform !== 'win32')('p9m-desktop.ps1: Docker address ranges against Windows routes', () => {
  type Route = { DestinationPrefix: string; InterfaceAlias: string }
  type Case = { subnet?: string; pools?: string[]; defaultPools?: boolean; routes: Route[] }
  let dir: string
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-net-'))
    fs.writeFileSync(path.join(dir, 'net.ps1'), [
      'param([string]$Script, [string]$Case)',
      '$ErrorActionPreference = "Stop"',
      '$ast = [Management.Automation.Language.Parser]::ParseFile($Script, [ref]$null, [ref]$null)',
      '$code = ($ast.FindAll({ $args[0] -is [Management.Automation.Language.FunctionDefinitionAst] -and $args[0].Name -like "*-P9mNet*" }, $true) | ForEach-Object { $_.Extent.Text }) -join "`n"',
      '. ([scriptblock]::Create($code))',
      '$c = [IO.File]::ReadAllText($Case) | ConvertFrom-Json',
      '$a = @{ Routes = $c.routes }',
      'if ($c.subnet) { $a.Subnet = $c.subnet }',
      'if ($c.pools) { $a.Pools = $c.pools } elseif ($c.defaultPools) { $a.DefaultPools = $true }',
      '[Console]::Out.Write(((Get-P9mNetWarning @a) -join "`n"))',
    ].join('\r\n'))
  })
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))
  let n = 0
  const warn = (c: Case) => new Promise<string>((resolve, reject) => {
    const file = path.join(dir, `case${n++}.json`)
    fs.writeFileSync(file, JSON.stringify(c))
    execFile('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(dir, 'net.ps1'), '-Script', script, '-Case', file],
      (e, out, err) => e || err ? reject(new Error(err || String(e))) : resolve(out))
  })
  const on = (alias: string, ...prefixes: string[]) => prefixes.map(p => ({ DestinationPrefix: p, InterfaceAlias: alias }))
  // What every Windows has besides
  const base = [
    ...on('Wi-Fi', '0.0.0.0/0', '192.168.100.0/24', '192.168.100.7/32', '192.168.100.255/32', '224.0.0.0/4', '255.255.255.255/32'),
    ...on('vEthernet (WSL (Hyper-V firewall))', '172.21.144.0/20', '172.21.144.1/32', '224.0.0.0/4'),
    ...on('vEthernet (Default Switch)', '172.23.16.0/20', '172.23.16.1/32'),
    ...on('Loopback Pseudo-Interface 1', '127.0.0.0/8', '127.0.0.1/32', '255.255.255.255/32'),
  ]

  it('names the clash of a VPN that routes Docker Desktop\'s subnet, and a free range for each (2026-12-09)', async () => {
    // The OpenVPN routes of the laptop where a sandbox could not reach 192.168.65.76
    const thirds = [3, 4, 5, 11, 18, 21, 30, ...Array.from({ length: 8 }, (_, i) => 34 + i), 44, 45, 46, 48, 49, 50, 51, 52, 56, 57, 58, 59, 60, 62,
      ...Array.from({ length: 20 }, (_, i) => 64 + i), 90, 91, 163]
    const vpn = on('OpenVPN TAP-Windows6', ...thirds.map(t => `192.168.${t}.0/24`), '192.168.102.6/32', '192.168.102.100/32')
    expect((await warn({ subnet: '192.168.65.0/24', defaultPools: true, routes: [...base, ...vpn] })).split('\n')).toEqual([
      'Warning: Docker\'s address ranges overlap this computer\'s routes (a VPN\'s, for example):',
      '  Docker subnet 192.168.65.0/24 overlaps 192.168.65.0/24 of OpenVPN TAP-Windows6',
      '  Docker\'s default address pool 192.168.0.0/16 overlaps 192.168.3.0/24, 192.168.4.0/24, 192.168.5.0/24 and 51 more of OpenVPN TAP-Windows6; 192.168.100.0/24 of Wi-Fi',
      'Containers and sandboxes time out on addresses there, though the browser reaches them. Nothing was changed; in Docker Desktop:',
      '  Settings > Resources > Network > Docker subnet: 10.80.0.0/24, for example',
      '  Settings > Docker Engine: "default-address-pools": [{"base": "10.64.0.0/12", "size": 28}] (networks that exist keep their addresses)',
      '  then Apply & restart.',
    ])
  }, 60_000)

  it('says nothing when nothing clashes, and leaves out Docker\'s, WSL\'s and Hyper-V\'s own routes and the default route', async () => {
    const own = [...on('vEthernet (WSL (Hyper-V firewall))', '10.64.0.0/16'), ...on('vEthernet (DockerNAT)', '192.168.65.0/24'), ...on('Loopback Pseudo-Interface 1', '10.70.0.0/16')]
    expect(await warn({ subnet: '192.168.65.0/24', pools: ['10.64.0.0/12'], routes: [...base, ...own] })).toBe('')
    // What could not be read is not checked
    expect(await warn({ routes: [...base, ...on('OpenVPN TAP-Windows6', '192.168.65.0/24')] })).toBe('')
  }, 60_000)

  it('counts any overlap: a wider route, a narrower one, a single address', async () => {
    for (const prefix of ['192.168.64.0/23', '192.168.65.128/25', '192.168.65.76/32', '192.0.0.0/8']) {
      const out = await warn({ subnet: '192.168.65.0/24', pools: ['10.64.0.0/12'], routes: [...base, ...on('Corp VPN', prefix)] })
      expect(out).toContain(`Docker subnet 192.168.65.0/24 overlaps ${prefix} of Corp VPN`)
      expect(out).not.toContain('default-address-pools')
    }
    expect(await warn({ subnet: '192.168.65.0/24', pools: ['10.64.0.0/12'], routes: [...base, ...on('Corp VPN', '192.168.66.0/24', '10.80.0.0/16')] })).toBe('')
  }, 60_000)

  it('suggests ranges that clash with no route, and not with each other', async () => {
    // Routes cover 10.64.0.0 to 10.239.255.255: the pool goes to 10.240.0.0/12, so the subnet goes below 10.64
    const vpn = on('Corp VPN', '192.168.65.0/24', '10.64.0.0/10', '10.128.0.0/10', '10.192.0.0/11', '10.224.0.0/12', '10.0.0.0/24')
    const out = await warn({ subnet: '192.168.65.0/24', pools: ['10.64.0.0/12', '10.96.0.0/12'], routes: [...base, ...vpn] })
    expect(out).toContain('address pool 10.64.0.0/12 overlaps 10.64.0.0/10 of Corp VPN')
    expect(out).toContain('address pool 10.96.0.0/12 overlaps 10.64.0.0/10 of Corp VPN')
    expect(out).toContain('"default-address-pools": [{"base": "10.240.0.0/12", "size": 28}]')
    expect(out).toContain('Docker subnet: 10.0.1.0/24, for example')
    // The subnet alone clashes: its suggestion stays out of the pools that are kept
    const kept = await warn({ subnet: '192.168.65.0/24', pools: ['10.80.0.0/16'], routes: [...base, ...on('Corp VPN', '192.168.65.0/24')] })
    expect(kept).toContain('Docker subnet: 10.81.0.0/24, for example')
    expect(kept).not.toContain('default-address-pools')
    // Never a range in 192.168, however full 10.0.0.0/8 and 172.16.0.0/12 are
    const full = await warn({ subnet: '192.168.65.0/24', pools: ['10.64.0.0/12'], routes: [...base, ...on('Corp VPN', '192.168.65.0/24', '10.0.0.0/8', '172.16.0.0/12')] })
    expect(full).toContain('Docker subnet: a /24 that no route of this computer covers')
    expect(full).not.toMatch(/192\.168\.\d+\.\d+\/24, for example/)
  }, 60_000)
})
