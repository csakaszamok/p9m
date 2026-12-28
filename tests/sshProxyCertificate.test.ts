import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { createLoginCore } from '../services/login/core'
import { startTcpGateway } from '../services/tcpGateway'
import { certPair } from './helpers/certPair'

const ANN = 'ann@x.test'
const BANNER = 'SSH-2.0-p9m_trial\r\n'

// Windows' SSH proxy as it is, on certificates that p9m-login really makes, against the real gateway with an SSH server's
// first words behind it. What it reads of Windows' own list comes from files here: nothing goes into this computer's
describe.skipIf(process.platform !== 'win32')('p9m-ssh.ps1: a server that lets nobody in without a client certificate', () => {
  let dir: string, gateway: net.Server, sshd: net.Server
  let ca: string | null, opensFor: string, revoked: string[]
  let shown: string[], heard: string[]
  const subject = (certificate: string) => /CN=(.*)/.exec(new X509Certificate(Buffer.from(certificate, 'base64')).subject)?.[1] ?? ''

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-ssh-'))
    const words: string[] = []
    // 0: Ann's, 1: the admin's, 2: Ann's for a sandbox's visitors; 3: Ann's of the server's earlier CA, of the same address
    const cores = ['now', 'before'].map(d => createLoginCore({ env: { LOGIN_DATA_DIR: path.join(dir, d), ADMIN_TOKEN: 'a', SESSION_SECRET: 's', HOST_DOMAIN: 'x.test', PUBLIC_URL: 'https://x.test', OIDC_ISSUER: 'https://accounts.x.test', OIDC_CLIENT_ID: 'c', OIDC_CLIENT_SECRET: 's', OIDC_ALLOWED_DOMAINS: 'x.test' } }))
    for (const [core, more] of [[cores[0], { owner: ANN }], [cores[0], {}], [cores[0], { owner: ANN, sandbox: 'p9m-shop' }], [cores[1], { owner: ANN }]] as const) {
      const m = await core.call('certificates.make', { proof: core.scriptProof(), name: 'pc', ...more })
      if ('error' in m) throw new Error(m.error)
      fs.writeFileSync(path.join(dir, `${words.length}.p12`), Buffer.from(m.file, 'base64'))
      words.push(m.password)
    }
    const script = fs.readFileSync(path.join(__dirname, '..', 'ui', 'p9m-ssh.ps1'), 'utf8')
    const list = 'in store.Certificates)'
    expect(script.split(list)).toHaveLength(2)
    // One script for each list tried, with those files in the place of Windows' own list
    for (const which of ['', '3', '2-0', '0-1', '0-1-3']) {
      const files = which.split('-').filter(Boolean).map(i => `new X509Certificate2(@"${path.join(dir, `${i}.p12`)}", "${words[Number(i)]}")`)
      fs.writeFileSync(path.join(dir, `proxy${which}.ps1`), script.replace(list, () => `in new X509Certificate2[] { ${files.join(', ')} })`))
    }
    // And one where reading the list fails
    fs.writeFileSync(path.join(dir, 'proxyunreadable.ps1'), script.replace(list, () => `in new X509Certificate2[] { new X509Certificate2(@"${path.join(dir, 'not-there.p12')}") })`))
    ca = JSON.parse(fs.readFileSync(path.join(dir, 'now', 'certificates.json'), 'utf8')).ca.cert
    sshd = net.createServer(s => {
      s.on('error', () => {})
      s.write(BANNER)
      s.once('data', d => { heard.push(d.toString().split('\r\n')[0]); s.end('and goodbye') })
    })
    await new Promise<void>(r => sshd.listen(0, '127.0.0.1', r))
    const { key, cert } = certPair('localhost')
    gateway = await startTcpGateway({
      // Both kinds: Windows tries localhost's IPv6 address first, and two seconds more where nobody listens
      port: 0, host: '::', key, cert, ca: () => ca, log: () => {},
      counts: async c => { shown.push(subject(c)); return !revoked.includes(subject(c)) },
      resolve: async (_sni, _signal, _ip, c) => !c || subject(c) === opensFor ? { host: '127.0.0.1', port: (sshd.address() as net.AddressInfo).port } : null,
    })
  }, 60_000)
  afterAll(() => { gateway?.close(); sshd?.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  let was: string | null
  beforeEach(() => { was ??= ca; ca = was; opensFor = ANN; revoked = []; shown = []; heard = [] })

  const end = (command: string, args: string[], input?: string) => new Promise<{ code: number | null; out: string; err: string }>(resolve => {
    const child = spawn(command, args), said = { out: '', err: '' }
    child.stdout.on('data', d => { said.out += d }); child.stderr.on('data', d => { said.err += d })
    child.on('close', code => resolve({ code, ...said }))
    child.stdin.on('error', () => {})
    // Left open, as ssh leaves it
    if (input) child.stdin.write(input)
  })
  const proxy = (which: string) => ['-NoProfile', '-InputFormat', 'None', '-ExecutionPolicy', 'Bypass', '-File', path.join(dir, `proxy${which}.ps1`), 'localhost', '-Port', String((gateway.address() as net.AddressInfo).port)]
  const go = (which: string) => end('powershell', proxy(which), 'SSH-2.0-me\r\n')

  it('shows the user\'s own; with two accounts on the computer the one that opens it, and nothing of ssh\'s is lost on the way', async () => {
    for (const who of [ANN, 'admin']) {
      opensFor = who
      expect(await go('0-1-3')).toEqual({ code: 0, out: `${BANNER}and goodbye`, err: '' })
    }
    expect(heard).toEqual(['SSH-2.0-me', 'SSH-2.0-me'])
    // One of the two met the other one's first; the one of an earlier CA is never shown
    expect(shown).toHaveLength(3)
  }, 60_000)
  it('without one that the server takes: says what is missing', async () => {
    for (const r of await Promise.all(['', '3'].map(go))) {
      expect(r).toMatchObject({ code: 1, out: '' })
      expect(r.err).toMatch(/^p9m: this server lets nobody in without a client certificate, and Windows' list has none that it takes/)
    }
    expect(shown).toEqual([])
  }, 60_000)
  it('with none that opens it, revoked or for a sandbox\'s visitors: tries each once, then says so', async () => {
    revoked = [ANN]
    const r = await go('2-0')
    expect(r).toMatchObject({ code: 1, out: '' })
    expect(r.err).toMatch(/^p9m: the server closed the connection before the sandbox answered\. Either the client certificate shown does not open it \(.*ann@x\.test.*; .*p9m-shop.*\).*Or the sandbox is not there, or did not start/)
    expect(shown).toHaveLength(2)
    expect(heard).toEqual([])
  }, 60_000)
  it("Windows' list is read only for a server that asks for one; a list that cannot be read is said as such", async () => {
    expect((await go('unreadable')).err).toMatch(/CryptographicException/)
    ca = null
    expect(await go('unreadable')).toEqual({ code: 0, out: `${BANNER}and goodbye`, err: '' })
  }, 60_000)
  it("Windows' own ssh gets through it, past another account's certificate", async () => {
    const ssh = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe')
    for (const who of [ANN, 'admin']) {
      opensFor = who
      const r = await end(ssh, ['-v', '-F', 'none', '-o', 'BatchMode=yes', '-o', `ProxyCommand=powershell ${proxy('0-1').join(' ')}`, 'agent@localhost'])
      expect(r.err).toContain('remote software version p9m_trial')
    }
    expect(heard).toEqual([expect.stringMatching(/^SSH-2\.0-OpenSSH_for_Windows/), expect.stringMatching(/^SSH-2\.0-OpenSSH_for_Windows/)])
  }, 60_000)
})
