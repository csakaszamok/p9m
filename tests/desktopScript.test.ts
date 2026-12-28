import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import https from 'node:https'
import { execFile } from 'node:child_process'
import type { AddressInfo } from 'node:net'
import type { TLSSocket } from 'node:tls'
import forge from 'node-forge'
import { createLoginCore } from '../services/login/core'

const root = path.join(__dirname, '..')
const script = path.join(root, 'scripts', 'p9m-desktop.ps1')

// What a saved session of an older install, or of a sandbox that is gone, ends with; and one after uninstall
const OLD_LINE = 'p9m: this saved session is from an older p9m install, or its sandbox is gone: start a new one from the p9m item in the environment menu of the Claude app'
const REMOVED_LINE = 'p9m was removed from this computer: delete this saved session in the Claude app'
const refusal = (line: string) => `powershell -NoProfile -NonInteractive -InputFormat None -Command "[Console]::Error.WriteLine('${line}'); exit 1"`
const closed = (domains: string[]) => domains.map(d => `*-claude-code.${d} *-claude-code.${d}.invalid *-claude.${d}.invalid`).join(' ')
// The end of a menu item's ssh config: any container of its domains over TLS (a session whose own entry is gone), then
// the names older installs saved, which connect nowhere unless an entry of theirs is still there (kept: ssh says its own errors)
const tail = (here: string, domains: string[], kept: string[] = []) => [
  '# p9m: generated, keep last',
  `Host ${domains.map(d => `*-claude-code-tcp.${d}`).join(' ')}`,
  '  User agent',
  `  IdentityFile "${here}/id_ed25519"`,
  '  IdentitiesOnly yes',
  `  UserKnownHostsFile "${here}/known_hosts"`,
  '  StrictHostKeyChecking yes',
  `  ProxyCommand powershell -NoProfile -InputFormat None -ExecutionPolicy Bypass -Command "& '${here}/p9m-ssh.ps1' %h"`,
  '',
  `Host ${[...kept.map(k => `!${k}`), closed(domains)].join(' ')}`,
  '  LogLevel QUIET',
  `  ProxyCommand ${refusal(OLD_LINE)}`,
  '', ''].join('\n')
// Windows' own ssh, as the app runs it: what it makes of a name with this config (-G), and a real attempt
const sshExe = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe')
const sshG = (config: string, host: string) => new Promise<Record<string, string>>((resolve, reject) => {
  execFile(sshExe, ['-G', '-F', config, host], (e, out, err) => {
    if (e) { reject(new Error(`${e.message} ${err}`)); return }
    resolve(Object.fromEntries(out.split(/\r?\n/).filter(Boolean).map(l => [l.slice(0, l.indexOf(' ')), l.slice(l.indexOf(' ') + 1)])))
  })
})
const sshTry = (config: string, host: string) => new Promise<{ code: number; err: string; ms: number }>(resolve => {
  const t0 = Date.now()
  execFile(sshExe, ['-F', config, '-o', 'BatchMode=yes', host, 'true'], { timeout: 60_000 }, (e, _out, err) => resolve({ code: e ? Number(e.code) : 0, err, ms: Date.now() - t0 }))
})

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
      // The install's probe of session requests (no key): a Purgatorium that has them refuses the missing key
      if (req.method === 'POST' && req.url === '/desktop/sessions' && !body.includes('ssh_key')) { send(res, 400, { error: 'ssh_key is required: the public key of the menu item', claude_code_subdomain: 'claude-code' }); return }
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
    const entry = { id, name: `p9m session (127.0.0.1:${port()})`, command: `'${file('.p9m-desktop', id, 'session.cmd')}'`, startDirectory: '~/project' }
    expect(settings()).toEqual({ ...before, sshHostCommands: [other, entry] })
    const config = fs.readFileSync(file('.ssh', 'config'), 'utf8')
    expect(config.match(/Include/g)).toHaveLength(1)
    expect(config.indexOf('Include')).toBeLessThan(config.indexOf('Host mine'))
    expect(fs.readFileSync(file('.p9m-desktop', id, 'token'), 'utf8')).not.toContain('p9m_good')

    // Purgatorium's reason reaches the app as the last line of stderr, and no host is printed. The old action name
    // (create.cmd of an item installed before) runs a session too
    for (const action of ['session', 'create']) {
      const made = await run(action, '-Url', url)
      expect(made).toMatchObject({ code: 1, out: '' })
      expect(made.err.trim().split(/\r?\n/).pop()).toBe(`Purgatorium (${url}): sandbox limit reached`)
    }
    // Two session requests, and before them each install's probe (no key)
    expect(seen.filter(s => s.method === 'POST' && s.url === '/desktop/sessions' && s.body.includes('ssh_key'))).toHaveLength(2)
    expect(seen.filter(s => s.method === 'POST' && s.url === '/desktop/sessions' && !s.body.includes('ssh_key')).map(s => JSON.parse(s.body))).toEqual([{}, {}])

    expect((await run('uninstall', '-Url', url)).code).toBe(0)
    expect(settings()).toEqual(before)
    expect(fs.readFileSync(file('.ssh', 'config'), 'utf8')).toBe('Host mine\n  User me\n')
    expect(fs.existsSync(file('.p9m-desktop'))).toBe(false)
  }, 120_000)

  it('install leaves one item for the address: the old one, its attached sandboxes\' items and their commands go', async () => {
    const id = `p9m-127.0.0.1_${port()}`
    const dir = file('.p9m-desktop', id)
    const other = { id: 'x', name: 'X', command: 'C:/x.exe' }
    const elsewhere = { id: 'p9m-p9m.example.com--blog', name: 'p9m: blog (p9m.example.com)', command: 'C:/b.cmd' }
    fs.mkdirSync(file('.claude')); fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(file('.claude', 'settings.json'), JSON.stringify({ sshHostCommands: [
      other,
      { id, name: `p9m sbx (127.0.0.1:${port()})`, command: `'${path.join(dir, 'create.cmd')}'`, startDirectory: '~/project' },
      { id: `${id}--shop`, name: `p9m: shop (127.0.0.1:${port()})`, command: `'${path.join(dir, 'open-shop.cmd')}'` },
      // The old default name under another id (an item from an older script)
      { id: 'p9m-old', name: `p9m sbx (127.0.0.1:${port()})`, command: 'C:/old.cmd' },
      elsewhere,
    ] }))
    for (const f of ['create.cmd', 'open-shop.cmd', 'open-blog.cmd']) fs.writeFileSync(path.join(dir, f), '@rem old\r\n')
    fs.writeFileSync(path.join(dir, 'ssh_config'), 'Host shop-claude-code.p9m.example.com.invalid shop-shell-tcp.p9m.example.com\n  HostName shop-shell-tcp.p9m.example.com\n\n')

    const r = await run('install', '-Url', url)
    expect(r).toMatchObject({ code: 0, err: '' })
    expect(r.out).toContain(`Done: 'Create p9m session (127.0.0.1:${port()})' is in the Claude desktop app's environment menu.`)
    expect(settings().sshHostCommands).toEqual([other, elsewhere,
      { id, name: `p9m session (127.0.0.1:${port()})`, command: `'${path.join(dir, 'session.cmd')}'`, startDirectory: '~/project' }])
    expect(fs.readFileSync(path.join(dir, 'session.cmd'), 'utf8')).toBe(`@powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0p9m-desktop.ps1" session -Url ${url}\r\n`)
    for (const f of ['create.cmd', 'open-shop.cmd', 'open-blog.cmd']) expect(fs.existsSync(path.join(dir, f))).toBe(false)
    // Sessions on a sandbox's own SSH (before this) still connect through their entries
    expect(fs.readFileSync(path.join(dir, 'ssh_config'), 'utf8')).toContain('Host shop-claude-code.p9m.example.com.invalid shop-shell-tcp.p9m.example.com\n')
  }, 120_000)

  // irm … | iex binds the parameters as variables: a validation attribute on an empty one throws before anything runs
  it('binds its parameters under iex, the install line from the docs', async () => {
    const text = fs.readFileSync(script, 'utf8')
    const params = text.slice(0, text.indexOf('\n)') + 2)
    expect(params).toMatch(/^param\(/m)
    fs.writeFileSync(path.join(home, 'params.ps1'), params + "\n'bound'\n")
    const r = await ps('-Command', `Invoke-Expression (Get-Content -Raw '${path.join(home, 'params.ps1')}')`)
    expect(r.err).toBe('')
    expect(r.out.trim()).toBe('bound')
  })

  it('refuses a -Sandbox or -SshHost that is not a name', async () => {
    const a = await run('-Action', 'wake', '-Sandbox', 'Bad Name', '-Url', url)
    expect(a.code).not.toBe(0)
    expect(a.err).toMatch(/-Sandbox/)
    const b = await run('-Action', 'hostkeys', '-SshHost', 'x;y', '-Sandbox', 'p9m-shop', '-Url', url)
    expect(b.code).not.toBe(0)
    expect(b.err).toMatch(/-SshHost/)
  })

  it('has no attach or open any more', async () => {
    expect((await run('install', '-Url', url)).code).toBe(0)
    seen.length = 0
    for (const action of ['attach', 'open']) expect((await run(action, '-Url', url, '-Sandbox', 'shop')).code).not.toBe(0)
    expect(seen).toEqual([])
    const text = fs.readFileSync(script, 'utf8')
    expect(text).not.toMatch(/open-\$|Add-P9mSandbox|Open-P9mSandbox/)
    // The local one's name
    expect(text).toContain("'p9m session (local)'")
  }, 120_000)

  it('has an item per address, installed in one line from GitHub, and removes one without the other', async () => {
    // As the docs have it, the local server in GitHub's place
    const oneLine = (args: string) => ps('-Command', `& ([scriptblock]::Create((irm ${url}/scripts/p9m-desktop.ps1))) -Source ${url} ${args}; "still here"`)
    const second = url.replace('127.0.0.1', 'localhost')
    for (const u of [url, second]) expect((await oneLine(`-Url ${u}`)).out).toMatch(/Done: [^]*still here/)
    expect(settings().sshHostCommands.map((c: { name: string }) => c.name)).toEqual([`p9m session (127.0.0.1:${port()})`, `p9m session (localhost:${port()})`])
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
        if (req.method === 'GET' && req.url === '/sandboxes/p9m-shop') { send(res, 200, { ...sandboxes[0], ssh: { address: 'shop-shell-tcp.p9m.example.com:443' }, claude_code: { address: 'shop-claude-code-tcp.p9m.example.com:443', user: 'agent', host_keys: [] } }); return true }
        if (req.method === 'POST' && /^\/sandboxes\/p9m-shop\/(start|stop)$/.test(req.url!)) { send(res, 200, {}); return true }
        if (req.method === 'DELETE' && req.url === '/sandboxes/p9m-shop') { send(res, 200, {}); return true }
        return false
      }
    }

    it('lists, sleeps, wakes and deletes with -Yes; delete without -Yes asks', async () => {
      expect((await run('install', '-Url', url)).code).toBe(0)
      fleet()
      const listed = await run('list', '-Url', url)
      expect(listed.out.split(/\r?\n/).map(l => l.trimEnd())).toEqual(['shop  running  shop-claude-code-tcp.p9m.example.com', 'p9m-blog  stopped', ''])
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

    // A session request as Task 4's routes answer it: pending, preparing, then ready with the container's SSH
    const claudeAddress = 'shop-claude-code-tcp.p9m.example.com'
    const ready = { status: 'ready', sandbox: 'p9m-shop', name: 'shop', claude_code: { address: `${claudeAddress}:443`, user: 'agent', host_keys: ['ssh-ed25519 AAAANEW'] } }
    const requests = (answers: { code: number; body: unknown }[]) => {
      extra = (req, _body, res) => {
        if (req.headers.authorization !== 'Bearer p9m_good') return false
        if (req.method === 'POST' && req.url === '/desktop/sessions') { send(res, 201, { id: 'r1', url: `${url}/desktop/choose?id=r1`, expires_in: 600 }); return true }
        if (req.method === 'GET' && req.url === '/desktop/sessions/r1') { const a = answers.length > 1 ? answers.shift()! : answers[0]; send(res, a.code, a.body); return true }
        return false
      }
    }
    const session = (env: Record<string, string> = {}) => psWith({ env: { P9M_NO_BROWSER: '1', ...env } }, '-File', script, 'session', '-Url', url)

    it('session: the browser picks the sandbox; its claude-code container\'s keys and SSH entry, then agent@<its name> alone on stdout', async () => {
      expect((await run('install', '-Url', url)).code).toBe(0)
      const dir = file('.p9m-desktop', id())
      const pub = fs.readFileSync(path.join(dir, 'id_ed25519.pub'), 'utf8').trim()
      // An entry of a session on the sandbox's own SSH, from before: it stays
      const old = 'Host shop-claude-code.p9m.example.com.invalid shop-shell-tcp.p9m.example.com\n  HostName shop-shell-tcp.p9m.example.com\n  User root\n\n'
      fs.writeFileSync(path.join(dir, 'ssh_config'), old)
      requests([{ code: 200, body: { status: 'pending' } }, { code: 200, body: { status: 'preparing' } }, { code: 200, body: ready }])
      const r = await session()
      expect(r.code).toBe(0)
      expect(r.out.split(/\r?\n/)).toEqual([`agent@${claudeAddress}`, ''])
      // Without a browser, where to choose is said (on stderr: stdout is the host the app saves)
      expect(r.err).toContain(`${url}/desktop/choose?id=r1`)
      const posted = seen.filter(s => s.method === 'POST' && s.url === '/desktop/sessions' && s.body.includes('ssh_key'))
      expect(posted.map(s => JSON.parse(s.body))).toEqual([{ ssh_key: pub }])
      expect(posted[0].auth).toBe('Bearer p9m_good')
      expect(seen.filter(s => s.url === '/desktop/sessions/r1').length).toBe(3)
      expect(fs.readFileSync(path.join(dir, 'known_hosts'), 'utf8')).toBe(`${claudeAddress} ssh-ed25519 AAAANEW\n`)
      const here = dir.replace(/\\/g, '/')
      const entry = [
        `Host ${claudeAddress}`,
        `  HostName ${claudeAddress}`,
        '  User agent',
        `  IdentityFile "${here}/id_ed25519"`,
        '  IdentitiesOnly yes',
        `  UserKnownHostsFile "${here}/known_hosts"`,
        '  StrictHostKeyChecking yes',
        // The sandbox's full name rides along: the proxy needs no guess at the server's SANDBOX_PREFIX
        `  ProxyCommand powershell -NoProfile -InputFormat None -ExecutionPolicy Bypass -Command "& '${here}/p9m-ssh.ps1' %h -Sandbox p9m-shop"`,
        '', ''].join('\n')
      expect(fs.readFileSync(path.join(dir, 'ssh_config'), 'utf8')).toBe(old + entry + tail(here, ['p9m.example.com'], ['shop-claude-code.p9m.example.com.invalid']))

      // Again, with the ~/.ssh/config Include gone: one entry still, the Include back on top
      fs.writeFileSync(file('.ssh', 'config'), 'Host mine\n  User me\n')
      requests([{ code: 200, body: ready }])
      const again = await session()
      expect(again.out.split(/\r?\n/)).toEqual([`agent@${claudeAddress}`, ''])
      expect(fs.readFileSync(path.join(dir, 'ssh_config'), 'utf8')).toBe(old + entry + tail(here, ['p9m.example.com'], ['shop-claude-code.p9m.example.com.invalid']))
      const config = fs.readFileSync(file('.ssh', 'config'), 'utf8')
      expect(config.indexOf(`Include ~/.p9m-desktop/${id()}/ssh_config`)).toBeGreaterThan(-1)
      expect(config.indexOf('Include')).toBeLessThan(config.indexOf('Host mine'))
    }, 180_000)

    it("session on a server with another https port: ssh's entries connect to it, the names and the host keys have none", async () => {
      expect((await run('install', '-Url', url)).code).toBe(0)
      const dir = file('.p9m-desktop', id())
      const config = () => fs.readFileSync(path.join(dir, 'ssh_config'), 'utf8')
      requests([{ code: 200, body: { ...ready, claude_code: { ...ready.claude_code, address: `${claudeAddress}:8443` } } }])
      const r = await session()
      expect(r.out.split(/\r?\n/)).toEqual([`agent@${claudeAddress}`, ''])
      expect(fs.readFileSync(path.join(dir, 'known_hosts'), 'utf8')).toBe(`${claudeAddress} ssh-ed25519 AAAANEW\n`)
      const text = config()
      expect(text).toContain(`Host ${claudeAddress}\n  HostName ${claudeAddress}\n`)
      expect(text).toContain("/p9m-ssh.ps1' %h -Port 8443 -Sandbox p9m-shop\"\n")
      // The entry for sessions that lost their own, too; an update of the menu item keeps it
      expect(text).toContain("/p9m-ssh.ps1' %h -Port 8443\"\n")
      expect((await run('install', '-Url', url)).code).toBe(0)
      expect(config()).toBe(text)
      // Its keys are asked for by the name alone
      extra = (req, _body, res) => {
        if (req.url === '/sandboxes/p9m-shop/claude-code') { send(res, 200, { claude_code: { address: `${claudeAddress}:8443`, user: 'agent', host_keys: ['ssh-ed25519 AAAANEWER'] } }); return true }
        return false
      }
      expect(await run('hostkeys', '-Url', url, '-SshHost', claudeAddress, '-Sandbox', 'p9m-shop')).toMatchObject({ code: 0, out: '', err: '' })
      expect(fs.readFileSync(path.join(dir, 'known_hosts'), 'utf8')).toBe(`${claudeAddress} ssh-ed25519 AAAANEWER\n`)
      // Back on 443
      requests([{ code: 200, body: ready }])
      expect((await session()).code).toBe(0)
      expect(config()).not.toContain('-Port')
    }, 180_000)

    it('ssh sends every saved session name where it belongs: none to the server itself, whatever an older install saved', async () => {
      expect((await run('install', '-Url', url)).code).toBe(0)
      const dir = file('.p9m-desktop', id())
      const here = dir.replace(/\\/g, '/')
      const config = path.join(dir, 'ssh_config')
      // An entry of 0.21.19-0.21.20 (the sandbox's own SSH) and one of 0.21.21 (the container under its old address)
      const old = 'Host shop-claude-code.p9m.example.com.invalid shop-shell-tcp.p9m.example.com\n  HostName shop-shell-tcp.p9m.example.com\n  User root\n\n'
      const blog = (name: string) => [
        'Host blog-claude.p9m.example.com.invalid', `  HostName ${name}`, '  User agent', `  IdentityFile "${here}/id_ed25519"`, '  IdentitiesOnly yes',
        `  UserKnownHostsFile "${here}/known_hosts"`, '  StrictHostKeyChecking yes',
        `  ProxyCommand powershell -NoProfile -InputFormat None -ExecutionPolicy Bypass -Command "& '${here}/p9m-ssh.ps1' %h -Sandbox p9m-blog"`, '', ''].join('\n')
      fs.writeFileSync(config, old + blog('blog-claude-tcp.p9m.example.com'))
      // The install puts the 0.21.21 entry on the container's new address, and the end of the file in place
      expect((await run('install', '-Url', url)).code).toBe(0)
      expect(fs.readFileSync(config, 'utf8')).toBe(old + blog('blog-claude-code-tcp.p9m.example.com') + tail(here, ['p9m.example.com'], ['blog-claude.p9m.example.com.invalid', 'shop-claude-code.p9m.example.com.invalid']))
      requests([{ code: 200, body: ready }])
      expect((await session()).code).toBe(0)

      const proxy = (ps1: string, rest: string) => `powershell -NoProfile -InputFormat None -ExecutionPolicy Bypass -Command "& '${ps1}' %h${rest}"`
      const own = await sshG(config, claudeAddress)
      expect(own).toMatchObject({ hostname: claudeAddress, user: 'agent', proxycommand: proxy(`${here}/p9m-ssh.ps1`, ' -Sandbox p9m-shop') })
      // A session whose own entry is gone: still the container, over TLS
      const other = await sshG(config, 'other-claude-code-tcp.p9m.example.com')
      expect(other).toMatchObject({ hostname: 'other-claude-code-tcp.p9m.example.com', user: 'agent', proxycommand: proxy(`${here}/p9m-ssh.ps1`, ''), stricthostkeychecking: 'true' })
      expect(other.userknownhostsfile).toContain(`${here}/known_hosts`)
      // Old names that still have their entry go on as they were
      expect(await sshG(config, 'blog-claude.p9m.example.com.invalid')).toMatchObject({ hostname: 'blog-claude-code-tcp.p9m.example.com', proxycommand: proxy(`${here}/p9m-ssh.ps1`, ' -Sandbox p9m-blog'), loglevel: 'INFO' })
      expect(await sshG(config, 'shop-claude-code.p9m.example.com.invalid')).toMatchObject({ hostname: 'shop-shell-tcp.p9m.example.com', user: 'root', loglevel: 'INFO' })
      // Those without one connect nowhere, the server's port 22 least of all: 0.21.13-0.21.18's real names, the .invalid ones after
      for (const name of ['fykplh-claude-code.p9m.example.com', 'gone-claude-code.p9m.example.com.invalid', 'gone-claude.p9m.example.com.invalid']) {
        expect(await sshG(config, name)).toMatchObject({ proxycommand: refusal(OLD_LINE), loglevel: 'QUIET' })
      }
      const tried = await sshTry(config, 'fykplh-claude-code.p9m.example.com')
      expect(tried.code).toBe(255)
      expect(tried.err.trim().split(/\r?\n/).pop()).toBe(OLD_LINE)
      // Names the item has nothing to do with
      for (const name of ['mine-shell-tcp.p9m.example.com', 'shop.p9m.example.com', 'shop-claude-code.example.org']) {
        expect((await sshG(config, name)).proxycommand ?? '').not.toContain('p9m')
      }
    }, 240_000)

    it('uninstall leaves the saved sessions nowhere to go, and a new install takes that back', async () => {
      fs.mkdirSync(file('.ssh'))
      fs.writeFileSync(file('.ssh', 'config'), 'Host mine\n  User me\n')
      expect((await run('install', '-Url', url)).code).toBe(0)
      requests([{ code: 200, body: ready }])
      expect((await session()).code).toBe(0)
      // Another item (another address of the same server, say), installed before this one
      const otherInclude = '# p9m: sandboxes made from the Claude desktop app\nInclude ~/.p9m-desktop/p9m-other/ssh_config\n\n'
      const own = fs.readFileSync(file('.ssh', 'config'), 'utf8')
      fs.writeFileSync(file('.ssh', 'config'), own.replace('Host mine', `${otherInclude}Host mine`))
      expect((await run('uninstall', '-Url', url)).code).toBe(0)
      expect(fs.existsSync(file('.p9m-desktop'))).toBe(false)
      const removed = file('.ssh', 'p9m-desktop-removed')
      // Below the other item's Include: that item's own entries still come first for its sessions
      expect(fs.readFileSync(file('.ssh', 'config'), 'utf8')).toBe(`${otherInclude}# p9m: sessions saved in the Claude desktop app, once p9m was removed\nInclude ~/.ssh/p9m-desktop-removed\n\nHost mine\n  User me\n`)
      expect(fs.readFileSync(removed, 'utf8')).toBe([
        `# ${id()}`,
        `Host *-claude-code-tcp.p9m.example.com ${closed(['p9m.example.com'])}`,
        '  LogLevel QUIET',
        `  ProxyCommand ${refusal(REMOVED_LINE)}`,
        '', ''].join('\n'))
      for (const name of [claudeAddress, 'fykplh-claude-code.p9m.example.com']) expect(await sshG(removed, name)).toMatchObject({ proxycommand: refusal(REMOVED_LINE) })
      expect((await sshG(removed, 'mine')).proxycommand ?? '').not.toContain('p9m')
      const tried = await sshTry(removed, claudeAddress)
      expect(tried.code).toBe(255)
      expect(tried.err.trim().split(/\r?\n/).pop()).toBe(REMOVED_LINE)

      // Installed again: its own Include on top, the removed one gone with the file
      expect((await run('install', '-Url', url)).code).toBe(0)
      expect(fs.existsSync(removed)).toBe(false)
      expect(fs.readFileSync(file('.ssh', 'config'), 'utf8')).toBe(`# p9m: sandboxes made from the Claude desktop app\nInclude ~/.p9m-desktop/${id()}/ssh_config\n\n${otherInclude}Host mine\n  User me\n`)
    }, 240_000)

    it('session: a failed request\'s reason is the last line of stderr; a request never chosen gives up in time; an expired one says so', async () => {
      expect((await run('install', '-Url', url)).code).toBe(0)
      requests([{ code: 200, body: { status: 'pending' } }, { code: 200, body: { status: 'failed', error: 'You have 3 sandboxes running (your limit is 3): put one to sleep' } }])
      const failed = await session()
      expect(failed).toMatchObject({ code: 1, out: '' })
      expect(failed.err.trim().split(/\r?\n/).pop()).toBe('You have 3 sandboxes running (your limit is 3): put one to sleep')

      requests([{ code: 200, body: { status: 'pending' } }])
      const started = Date.now()
      const late = await session({ P9M_SESSION_WAIT: '3' })
      expect(late).toMatchObject({ code: 1, out: '' })
      expect(late.err.trim().split(/\r?\n/).pop()).toMatch(/no sandbox was chosen in time/)
      expect(Date.now() - started).toBeLessThan(30_000)

      // 410 once expired; 404 when the request is gone (pushed out by newer ones)
      for (const code of [410, 404]) {
        requests([{ code, body: code === 410 ? { status: 'expired' } : { error: 'Session request not found' } }])
        const gone = await session()
        expect(gone).toMatchObject({ code: 1, out: '' })
        expect(gone.err.trim().split(/\r?\n/).pop()).toMatch(/expired.*Create/)
      }

      // A blip of the server while polling is waited out
      requests([{ code: 502, body: { error: 'bad gateway' } }, { code: 200, body: ready }])
      expect((await session()).out.split(/\r?\n/)).toEqual([`agent@${claudeAddress}`, ''])
    }, 240_000)

    it('session: refuses an answer that is not a claude-code address or key, and writes nothing of it', async () => {
      expect((await run('install', '-Url', url)).code).toBe(0)
      const dir = file('.p9m-desktop', id())
      requests([{ code: 200, body: { ...ready, claude_code: { ...ready.claude_code, address: 'shop-shell-tcp.p9m.example.com:443' } } }])
      expect((await session()).code).toBe(1)
      requests([{ code: 200, body: { ...ready, claude_code: { ...ready.claude_code, host_keys: ['ssh-ed25519 AAAA\nevil.example.com ssh-ed25519 AAAAX'] } } }])
      expect((await session()).code).toBe(1)
      requests([{ code: 200, body: { ...ready, claude_code: { ...ready.claude_code, user: 'root\nProxyCommand calc' } } }])
      expect((await session()).code).toBe(1)
      expect(fs.existsSync(path.join(dir, 'known_hosts'))).toBe(false)
      expect(fs.readFileSync(path.join(dir, 'ssh_config'), 'utf8')).toBe('')
    }, 180_000)

    it('the SSH proxy for a claude-code address: Purgatorium brings the container back and says its keys; a refusal does not stop the connection', async () => {
      expect((await run('install', '-Url', url)).code).toBe(0)
      const dir = file('.p9m-desktop', id())
      let answer: { code: number; body: unknown } = { code: 200, body: { claude_code: ready.claude_code } }
      extra = (req, _body, res) => {
        if (req.headers.authorization !== 'Bearer p9m_good') return false
        if (req.method === 'POST' && req.url === '/sandboxes/p9m-shop/claude-code') { send(res, answer.code, answer.body); return true }
        // A sandbox whose name has no p9m- prefix
        if (req.method === 'POST' && req.url === '/sandboxes/blog/claude-code') { send(res, 200, { claude_code: { address: 'blog-claude-code-tcp.p9m.example.com:443', user: 'agent', host_keys: ['ssh-ed25519 AAAABLOG'] } }); return true }
        if (req.url?.startsWith('/sandboxes/')) { send(res, 404, { error: 'Sandbox not found' }); return true }
        return false
      }
      // The name resolves to nothing here: the connection fails, after Purgatorium was asked. That it was tried
      // shows in the error's id, which PowerShell does not translate
      const proxy = () => ps('-InputFormat', 'None', '-File', path.join(dir, 'p9m-ssh.ps1'), claudeAddress, '-Port', '1')
      const r = await proxy()
      expect(r.out).toBe('')
      expect(r.err).toContain('SocketException,p9m-ssh.ps1')
      expect(seen.some(s => s.method === 'POST' && s.url === '/sandboxes/p9m-shop/claude-code')).toBe(true)
      expect(fs.readFileSync(path.join(dir, 'known_hosts'), 'utf8')).toBe(`${claudeAddress} ssh-ed25519 AAAANEW\n`)

      // Refused (the owner's limit): known_hosts stays, the proxy still connects; the reason is on stderr, which ssh shows
      answer = { code: 409, body: { error: 'You have 3 sandboxes running' } }
      const before = seen.length
      const refused = await proxy()
      expect(refused.out).toBe('')
      expect(refused.err).toContain('SocketException,p9m-ssh.ps1')
      expect(refused.err).toContain(`Purgatorium (${url}): You have 3 sandboxes running`)
      expect(seen.slice(before).some(s => s.url === '/sandboxes/p9m-shop/claude-code')).toBe(true)
      expect(fs.readFileSync(path.join(dir, 'known_hosts'), 'utf8')).toBe(`${claudeAddress} ssh-ed25519 AAAANEW\n`)

      // hostkeys itself: the refusal is its error; a sandbox whose own name has no prefix is found too
      const said = await run('hostkeys', '-Url', url, '-SshHost', claudeAddress)
      expect(said).toMatchObject({ code: 1, out: '' })
      expect(said.err.trim()).toBe(`Purgatorium (${url}): You have 3 sandboxes running`)
      expect(await run('hostkeys', '-Url', url, '-SshHost', 'blog-claude-code-tcp.p9m.example.com')).toMatchObject({ code: 0, out: '', err: '' })
      expect(fs.readFileSync(path.join(dir, 'known_hosts'), 'utf8')).toBe(`${claudeAddress} ssh-ed25519 AAAANEW\nblog-claude-code-tcp.p9m.example.com ssh-ed25519 AAAABLOG\n`)
      expect(seen.some(s => s.method === 'POST' && s.url === '/sandboxes/p9m-blog/claude-code')).toBe(true)
    }, 240_000)

    it('the full sandbox name in the entry: hostkeys asks for it first, so a SANDBOX_PREFIX other than p9m- works', async () => {
      expect((await run('install', '-Url', url)).code).toBe(0)
      const dir = file('.p9m-desktop', id())
      extra = (req, _body, res) => {
        if (req.headers.authorization !== 'Bearer p9m_good') return false
        if (req.method === 'POST' && req.url === '/sandboxes/team-shop/claude-code') { send(res, 200, { claude_code: { address: `${claudeAddress}:443`, user: 'agent', host_keys: ['ssh-ed25519 AAAATEAM'] } }); return true }
        // The list, and the records read when neither guess is the sandbox: only team-shop's has this address
        if (req.method === 'GET' && req.url === '/sandboxes') { send(res, 200, [{ name: 'p9m-other' }, { name: 'team-shop' }]); return true }
        if (req.method === 'GET' && req.url === '/sandboxes/p9m-other') { send(res, 200, { name: 'p9m-other', claude_code: { address: 'other-claude-code-tcp.p9m.example.com:443' } }); return true }
        if (req.method === 'GET' && req.url === '/sandboxes/team-shop') { send(res, 200, { name: 'team-shop', claude_code: { address: `${claudeAddress}:443` } }); return true }
        if (req.url?.startsWith('/sandboxes/')) { send(res, 404, { error: 'Sandbox not found' }); return true }
        return false
      }
      expect(await run('hostkeys', '-Url', url, '-SshHost', claudeAddress, '-Sandbox', 'team-shop')).toMatchObject({ code: 0, out: '', err: '' })
      expect(fs.readFileSync(path.join(dir, 'known_hosts'), 'utf8')).toBe(`${claudeAddress} ssh-ed25519 AAAATEAM\n`)
      expect(seen.filter(s => s.url?.endsWith('/claude-code')).map(s => s.url)).toEqual(['/sandboxes/team-shop/claude-code'])
      // The proxy passes it on from its ProxyCommand line
      seen.length = 0
      fs.writeFileSync(path.join(dir, 'known_hosts'), '')
      const r = await ps('-InputFormat', 'None', '-File', path.join(dir, 'p9m-ssh.ps1'), claudeAddress, '-Port', '1', '-Sandbox', 'team-shop')
      expect(r.out).toBe('')
      expect(seen.filter(s => s.url?.endsWith('/claude-code')).map(s => s.url)).toEqual(['/sandboxes/team-shop/claude-code'])
      expect(fs.readFileSync(path.join(dir, 'known_hosts'), 'utf8')).toBe(`${claudeAddress} ssh-ed25519 AAAATEAM\n`)
      // No -Sandbox (the item's catch-all entry, for a session whose own entry is gone): the guesses, p9m-<raw> and the
      // raw name, then the sandbox of the list whose record has this address
      seen.length = 0
      fs.writeFileSync(path.join(dir, 'known_hosts'), '')
      expect(await run('hostkeys', '-Url', url, '-SshHost', claudeAddress)).toMatchObject({ code: 0, out: '', err: '' })
      expect(seen.filter(s => s.url?.endsWith('/claude-code')).map(s => s.url)).toEqual(['/sandboxes/p9m-shop/claude-code', '/sandboxes/shop/claude-code', '/sandboxes/team-shop/claude-code'])
      expect(fs.readFileSync(path.join(dir, 'known_hosts'), 'utf8')).toBe(`${claudeAddress} ssh-ed25519 AAAATEAM\n`)
    }, 180_000)

    it('install against a Purgatorium with the older container address (0.21.21-0.21.22): stops, its sessions untouched', async () => {
      expect((await run('install', '-Url', url)).code).toBe(0)
      const dir = file('.p9m-desktop', id())
      const here = dir.replace(/\\/g, '/')
      const config = `Host blog-claude.p9m.example.com.invalid\n  HostName blog-claude-tcp.p9m.example.com\n  User agent\n  ProxyCommand powershell -NoProfile -InputFormat None -ExecutionPolicy Bypass -Command "& '${here}/p9m-ssh.ps1' %h -Sandbox p9m-blog"\n\n`
      fs.writeFileSync(path.join(dir, 'ssh_config'), config)
      const settingsBefore = fs.readFileSync(file('.claude', 'settings.json'), 'utf8')
      extra = (req, body, res) => {
        // It has session requests, but says nothing of the address its containers have
        if (req.method === 'POST' && req.url === '/desktop/sessions' && !body.includes('ssh_key')) { send(res, 400, { error: 'ssh_key is required: the public key of the menu item' }); return true }
        if (req.url === '/about') { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<p>Purgatorium, version 0.21.22.</p>'); return true }
        return false
      }
      const r = await run('install', '-Url', url)
      expect(r.code).toBe(1)
      expect(r.err.trim().split(/\r?\n/).pop()).toBe(`this Purgatorium (0.21.22) is older than this install line, which needs the claude-code container's address <sandbox>-claude-code-tcp.<domain> on the server: nothing in the Claude desktop app was changed, but the sign-in token was saved for the item you have (-Action uninstall revokes it and takes the item out; otherwise it expires by itself after 90 days). Upgrade it, or use the install line of its own release: & ([scriptblock]::Create((irm https://raw.githubusercontent.com/csakaszamok/p9m/v0.21.22/scripts/p9m-desktop.ps1))) -Url ${url}`)
      expect(fs.readFileSync(path.join(dir, 'ssh_config'), 'utf8')).toBe(config)
      expect(fs.readFileSync(file('.claude', 'settings.json'), 'utf8')).toBe(settingsBefore)
    }, 180_000)

    it('install against an older Purgatorium (no session requests): stops after the sign-in, the item it has untouched', async () => {
      const dir = file('.p9m-desktop', id())
      const oldItem = { id: id(), name: `p9m sbx (127.0.0.1:${port()})`, command: `'${path.join(dir, 'create.cmd')}'`, startDirectory: '~/project' }
      const attached = { id: `${id()}--shop`, name: `p9m: shop (127.0.0.1:${port()})`, command: `'${path.join(dir, 'open-shop.cmd')}'` }
      fs.mkdirSync(file('.claude')); fs.mkdirSync(dir, { recursive: true })
      const before = JSON.stringify({ sshHostCommands: [oldItem, attached] })
      fs.writeFileSync(file('.claude', 'settings.json'), before)
      const files: Record<string, string> = { 'create.cmd': '@rem old create\r\n', 'open-shop.cmd': '@rem old open\r\n', 'p9m-desktop.ps1': '# the old script\r\n', 'p9m-ssh.ps1': '# the old proxy\r\n' }
      for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), text)
      let about = true
      device([approved])
      const old = (req: http.IncomingMessage, body: string, res: http.ServerResponse) => {
        // Unknown to it: Purgatorium's own plain 404
        if (req.method === 'POST' && req.url === '/desktop/sessions') { res.writeHead(404); res.end('Not Found'); return true }
        if (req.url === '/about') {
          if (!about) { res.writeHead(404); res.end('Not Found'); return true }
          res.writeHead(200, { 'content-type': 'text/html' }); res.end('<p><strong>Based on Purgatorium (p9m)</strong>, <a href="x">x</a>, version 0.21.20.</p>'); return true
        }
        return false
      }
      const signedIn = extra
      extra = (req, body, res) => old(req, body, res) || signedIn(req, body, res)
      const r = await signIn('abcd-efgh\n', 'install', '-Url', url)
      expect(r.code).toBe(1)
      const said = r.err.trim().split(/\r?\n/).pop()!
      expect(said).toBe(`this Purgatorium (0.21.20) is older than this install line, which needs Claude desktop sessions on the server: nothing in the Claude desktop app was changed, but the sign-in token was saved for the item you have (-Action uninstall revokes it and takes the item out; otherwise it expires by itself after 90 days). Upgrade it, or use the install line of its own release: & ([scriptblock]::Create((irm https://raw.githubusercontent.com/csakaszamok/p9m/v0.21.20/scripts/p9m-desktop.ps1))) -Url ${url}`)
      expect(r.out + r.err).not.toContain(SECRET)
      // The probe went with the new token
      const probe = seen.find(s => s.method === 'POST' && s.url === '/desktop/sessions')!
      expect(JSON.parse(probe.body)).toEqual({})
      expect(probe.auth).toBe(`Bearer ${SECRET}`)
      // Nothing of the item changed; its token is the new one (the old server revoked the one it had)
      expect(fs.readFileSync(file('.claude', 'settings.json'), 'utf8')).toBe(before)
      for (const [f, text] of Object.entries(files)) expect(fs.readFileSync(path.join(dir, f), 'utf8')).toBe(text)
      expect(fs.existsSync(path.join(dir, 'session.cmd'))).toBe(false)
      expect(fs.existsSync(path.join(dir, 'id_ed25519'))).toBe(false)
      expect(fs.readFileSync(path.join(dir, 'token'), 'utf8').trim()).not.toBe('')
      // Its version not said: the line has a place for it
      about = false
      device([approved])
      extra = (req, body, res) => old(req, body, res) || signedIn(req, body, res)
      const vague = await signIn('abcd-efgh\n', 'install', '-Url', url)
      expect(vague.code).toBe(1)
      expect(vague.err.trim().split(/\r?\n/).pop()).toContain('use the install line of its own release (<its version>: on its About page): & ([scriptblock]::Create((irm https://raw.githubusercontent.com/csakaszamok/p9m/v<its version>/scripts/p9m-desktop.ps1)))')
      expect(fs.readFileSync(file('.claude', 'settings.json'), 'utf8')).toBe(before)
    }, 180_000)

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

    it('session: 401 says to run install again; Purgatorium\'s refusal of the request is the last line', async () => {
      expect((await run('install', '-Url', url)).code).toBe(0)
      extra = (req, _b, res) => { if (req.method === 'POST' && req.url === '/desktop/sessions') { send(res, 401, { error: 'no' }); return true } return false }
      const gone = await run('session', '-Url', url)
      expect(gone).toMatchObject({ code: 1, out: '' })
      expect(gone.err.trim().split(/\r?\n/).pop()).toBe('the sign-in for this menu item expired or was revoked: run the install line again')
      extra = (req, _b, res) => { if (req.method === 'POST' && req.url === '/desktop/sessions') { send(res, 503, { error: 'too many pending session requests, try again in a few minutes' }); return true } return false }
      const busy = await run('session', '-Url', url)
      expect(busy.err.trim().split(/\r?\n/).pop()).toBe(`Purgatorium (${url}): too many pending session requests, try again in a few minutes`)
    }, 180_000)
  })
})

// On a server that asks everyone for a client certificate: the script's own functions, taken out of it, with certificates
// that p9m-login really makes, against a small HTTPS server. Nothing goes into this computer's certificate store
describe.skipIf(process.platform !== 'win32')('p9m-desktop.ps1: client certificates', () => {
  const ANN = 'ann@x.test'
  let dir: string, server: https.Server, strict: https.Server, asked: (string | null)[]
  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-mtls-'))
    const coreIn = (data: string) => createLoginCore({ env: { LOGIN_DATA_DIR: data, ADMIN_TOKEN: 'a', SESSION_SECRET: 's', HOST_DOMAIN: 'x.test', PUBLIC_URL: 'https://127.0.0.1', OIDC_ISSUER: 'https://accounts.x.test', OIDC_CLIENT_ID: 'c', OIDC_CLIENT_SECRET: 's', OIDC_ALLOWED_DOMAINS: 'x.test' } })
    const made: { file: string; password: string }[] = []
    // 3: Ann's of an earlier CA of the server, of the same address: the newest, so the first that is tried
    const core = coreIn(dir), before = coreIn(path.join(dir, 'before'))
    for (const [core_, more] of [[core, { owner: ANN }], [core, {}], [core, { owner: ANN, sandbox: 'p9m-shop' }], [before, { owner: ANN }]] as const) {
      if (core_ === before) await new Promise(r => setTimeout(r, 1100))
      const m = await core_.call('certificates.make', { proof: core_.scriptProof(), name: 'pc', ...more })
      if ('error' in m) throw new Error(m.error)
      made.push(m)
    }
    made.forEach((m, i) => fs.writeFileSync(path.join(dir, `${i}.p12`), Buffer.from(m.file, 'base64')))
    fs.writeFileSync(path.join(dir, 'passwords.json'), JSON.stringify(made.map(m => m.password)))
    const keys = forge.pki.rsa.generateKeyPair(2048), own = forge.pki.createCertificate()
    own.publicKey = keys.publicKey; own.serialNumber = '01'
    own.validity.notAfter = new Date(Date.now() + 86_400_000)
    own.setSubject([{ name: 'commonName', value: '127.0.0.1' }]); own.setIssuer(own.subject.attributes); own.sign(keys.privateKey, forge.md.sha256.create())
    const { ca } = JSON.parse(fs.readFileSync(path.join(dir, 'certificates.json'), 'utf8'))
    const listen = async (rejectUnauthorized: boolean) => {
      const s = https.createServer({ key: forge.pki.privateKeyToPem(keys.privateKey), cert: forge.pki.certificateToPem(own), ca: ca.cert, requestCert: true, rejectUnauthorized }, answer)
      await new Promise<void>(r => s.listen(0, '127.0.0.1', r))
      return s
    }
    const answer = (req: http.IncomingMessage, res: http.ServerResponse) => {
      const who = String((req.socket as TLSSocket).getPeerCertificate()?.subject?.CN ?? '') || null
      asked.push(who)
      const good = who !== null && req.headers.authorization === `Bearer ${who}`
      res.writeHead(good ? 200 : 401, { 'content-type': 'application/json' })
      res.end(JSON.stringify(good ? { sub: who } : { error: 'Unauthorized: this server asks for the certificate of the user the token belongs to' }))
    }
    server = await listen(false)
    // The strict mode: as Traefik, which ends the TLS without one that it takes
    strict = await listen(true)
    fs.writeFileSync(path.join(dir, 'try.ps1'), [
      'param([string]$Script, [string]$Server, [string]$Token, [string]$Which)',
      '$ErrorActionPreference = "Stop"',
      // This server's own certificate is of no authority: only in this trial
      'Add-Type "using System.Net; using System.Security.Cryptography.X509Certificates; public class AnyServer : ICertificatePolicy { public bool CheckValidationResult(ServicePoint s, X509Certificate c, WebRequest r, int p) { return true; } }"',
      '[Net.ServicePointManager]::CertificatePolicy = New-Object AnyServer',
      '[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12',
      '$ast = [Management.Automation.Language.Parser]::ParseFile($Script, [ref]$null, [ref]$null)',
      '$code = ($ast.FindAll({ $args[0] -is [Management.Automation.Language.FunctionDefinitionAst] -and $args[0].Name -in "Get-P9mCertificate", "Invoke-P9m", "Invoke-P9mOnce" }, $true) | ForEach-Object { $_.Extent.Text }) -join "`n"',
      '. ([scriptblock]::Create($code))',
      '$Address = $Server -replace "^https://", ""; $TimeoutSec = 20',
      '$words = @([IO.File]::ReadAllText((Join-Path $PSScriptRoot "passwords.json")) | ConvertFrom-Json | ForEach-Object { $_ })',
      '$store = @($Which -split "," | Where-Object { $_ } | ForEach-Object { New-Object Security.Cryptography.X509Certificates.X509Certificate2 (Join-Path $PSScriptRoot "$_.p12"), $words[[int]$_] })',
      '$Certificates = @{ All = @(Get-P9mCertificate $store); Good = $null }',
      'foreach ($i in 1, 2) { try { [Console]::Out.WriteLine((Invoke-P9m GET "/me").sub) } catch { [Console]::Out.WriteLine("$($_.Exception.Data["status"]): $($_.Exception.Message)") } }',
    ].join('\r\n'))
  }, 60_000)
  afterAll(() => { server.close(); strict.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  beforeEach(() => { asked = [] })
  const go = (token: string, which: string, at = server) => new Promise<string[]>((resolve, reject) => {
    execFile('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(dir, 'try.ps1'), '-Script', script, '-Server', `https://127.0.0.1:${(at.address() as AddressInfo).port}`, '-Token', token, '-Which', which],
      (e, out, err) => e || err ? reject(new Error(err || String(e))) : resolve(out.trim().split(/\r?\n/)))
  })

  it("sends the user's own; with two users' on the computer the one the server takes, and then that one alone", async () => {
    expect(await go(ANN, '0,1,2')).toEqual([ANN, ANN])
    expect(await go('admin', '0,1,2')).toEqual(['admin', 'admin'])
    // One of the two runs met the wrong one first, once; a guest's is never sent
    expect(asked.filter(w => w === ANN)).toHaveLength(asked[0] === ANN ? 3 : 2)
    expect(asked).toHaveLength(5)
    expect(asked).not.toContain('p9m-shop')
  }, 60_000)
  it('without one, or with a guest\'s alone: says what is missing, not that the sign-in is over', async () => {
    for (const which of ['', '2']) expect((await go(ANN, which))[0]).toMatch(/^certificate: Purgatorium .*asks for a client certificate, and this computer has none of yours/)
    expect(asked).toEqual([null, null, null, null])
    expect((await go(ANN, '1'))[0]).toMatch(/^certificate: .*none on this computer is one it takes/)
  }, 60_000)
  it('in the strict mode, where the server ends the connection instead: the next one is tried, and what is missing is said', async () => {
    expect(await go(ANN, '0,3', strict)).toEqual([ANN, ANN])
    expect(asked).toEqual([ANN, ANN])
    // With Windows' own words at the end, in its language: another TLS fault looks the same
    expect((await go(ANN, '3', strict))[0]).toMatch(/^certificate: .*none on this computer is one it takes.*run the install line again \(.*SSL\/TLS.*\)$/)
    expect((await go(ANN, '', strict))[0]).toMatch(/^certificate: .*this computer has none of yours.*install the file \(.*SSL\/TLS.*\)$/)
  }, 60_000)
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
