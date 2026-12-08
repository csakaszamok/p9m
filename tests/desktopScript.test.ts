import { describe, it, expect, beforeEach, afterEach } from 'vitest'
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
  const ps = (...args: string[]) => new Promise<{ code: number; out: string; err: string }>(resolve => {
    execFile('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', ...args],
      { cwd: home, env: { ...process.env, USERPROFILE: home, P9M_TOKEN: 'p9m_good' } },
      (e, out, err) => resolve({ code: e ? Number(e.code) : 0, out, err }))
  })
  const run = (...args: string[]) => ps('-File', script, ...args)

  beforeEach(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-desktop-'))
    server = http.createServer((req, res) => {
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
    expect(made.err.trim()).toMatch(/sandbox limit reached$/)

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

  it('tells the agent in the sandbox the addresses to give the user', async () => {
    // Only the function: the rest of the script needs a sandbox
    const { out, err } = await ps('-Command', `$ast = [Management.Automation.Language.Parser]::ParseFile('${script}', [ref]$null, [ref]$null)
      $f = $ast.Find({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Get-AgentNotes' }, $true)
      . ([scriptblock]::Create($f.Extent.Text))
      [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((Get-AgentNotes 'vg14ez-shell-tcp.apps.example.com' 'https')))`)
    expect(err).toBe('')
    const notes = Buffer.from(out.trim(), 'base64').toString('utf8')
    expect(notes).toContain('https://vg14ez-inner-http-echo-port5678.apps.example.com')
    expect(notes).toContain('# You are in a p9m (Purgatorium) sandbox')
    expect(notes).toContain('never give them a localhost')
    expect(notes).not.toMatch(/SANDBOX|DOMAIN|SCHEME|\r/)
  }, 120_000)

  it('leaves settings it cannot read alone', async () => {
    fs.mkdirSync(file('.claude'))
    fs.writeFileSync(file('.claude', 'settings.json'), '{ broken')
    expect((await run('install', '-Url', url)).code).toBe(1)
    expect(fs.readFileSync(file('.claude', 'settings.json'), 'utf8')).toBe('{ broken')
  }, 120_000)

  it('sends no token over plain http to another machine', async () => {
    expect((await run('install', '-Url', 'http://p9m.example.com')).err).toContain('http:// only for localhost')
  }, 120_000)
})
