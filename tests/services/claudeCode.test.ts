import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import yaml from 'js-yaml'
import type { Principal } from '../../services/principal'
import { passageOf } from '../helpers/passage'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-claudecode-'))
// The sandboxes' folders as Purgatorium finds them (<SANDBOXES_DIR>/<owner>/<name>): a revoke looks a sandbox up by name
const users = path.join(root, 'sb', 'admin')
process.env.SANDBOXES_DIR = path.join(root, 'sb')
process.env.ACCESS_TOKENS_FILE = path.join(root, 'access-tokens.json')
process.env.ADMIN_TOKEN = 'admin-secret'
process.env.APPS_DOMAIN = 'p9m.example.com'
process.env.PUBLIC_URL = 'https://p9m.example.com'
process.env.P9M_PACKAGE_JSON = path.resolve('package.json')
delete process.env.P9M_CLAUDE_CODE_IMAGE
const { claudeCodeInfo } = await import('../../services/claudeCode')
const { ensureClaudeCode, prepareClaudeCode } = await import('../../services/executor/claudeCode')
const { systemCaller } = await import('../../services/executor')
const { addClaudeCodeKey, moveClaudeCodeKeys, refreshClaudeCodeKeys, revokeTokenAndKeys } = await import('../../services/sandboxKeys')
const { withLogin } = await import('../../services/login/context')
const { createToken, takeToken } = await import('../../services/tokens')
const { createCreatorToken } = await import('../helpers/creatorToken')
const SELF = systemCaller('wake')
const BOSS: Principal = { sub: 'admin', role: 'admin', via: 'admin-token' }
/** As this token's request */
const revokeAs = (token: string, id: string, p: Principal) => withLogin({ authorization: `Bearer ${token}` }, () => revokeTokenAndKeys(p, id))
const revoke = (id: string) => revokeAs('admin-secret', id, BOSS)
/** As claudeCodeUp does it: the keys of the tokens that live now, then the files */
const prepare = async () => { await refreshClaudeCodeKeys(SELF, 'p9m-shop'); prepareClaudeCode('p9m-shop', users) }
const addKey = (tokenId: string, key: string) => addClaudeCodeKey(SELF, 'p9m-shop', tokenId, key)

const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILQbLq+klAOn7bvdZ+bf7t83dWYc3AfKM/YVFsjF6tLa laptop'
const KEY_OTHER_COMMENT = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILQbLq+klAOn7bvdZ+bf7t83dWYc3AfKM/YVFsjF6tLa phone'
const dir = path.join(users, 'p9m-shop', 'inner', 'claude-code')
const KEY2 = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJ desktop2'
const read = (f: string) => fs.readFileSync(path.join(dir, f), 'utf8')
const keyLines = () => read('authorized_keys').split('\n').filter(Boolean)
const RECORD = path.join(users, 'p9m-shop', 'claude-code-keys.json')
/** A creator token of the owner's that reaches p9m-shop (the chooser put it on its list) */
const item = (now = new Date(), sandboxes = ['p9m-shop']) => createCreatorToken('admin', now, sandboxes).info.id

describe('claude-code container files', () => {
  beforeEach(() => {
    fs.rmSync(users, { recursive: true, force: true })
    fs.mkdirSync(path.join(users, 'p9m-shop'), { recursive: true })
    fs.rmSync(process.env.ACCESS_TOKENS_FILE!, { force: true })
  })
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

  it('writes the compose project and keeps the host key across runs', async () => {
    await prepare()
    const key = read('ssh_host_ed25519_key')
    const pub = read('ssh_host_ed25519_key.pub')
    await prepare()
    expect(read('ssh_host_ed25519_key')).toBe(key)
    expect(read('ssh_host_ed25519_key.pub')).toBe(pub)
    expect(read('authorized_keys')).toBe('')
    if (process.platform !== 'win32') {
      expect(fs.statSync(path.join(dir, 'ssh_host_ed25519_key')).mode & 0o777).toBe(0o600)
      expect(fs.statSync(path.join(dir, 'ssh_host_ed25519_key.pub')).mode & 0o777).toBe(0o644)
      expect(fs.statSync(path.join(dir, 'authorized_keys')).mode & 0o777).toBe(0o644)
      expect(fs.statSync(dir).mode & 0o777).toBe(0o755)
    }
    const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8')) as { version: string }
    const c = yaml.load(read('compose.yml')) as { services: Record<string, Record<string, unknown>> }
    expect(Object.keys(c.services)).toEqual(['p9m-claude-code'])
    const s = c.services['p9m-claude-code']
    expect(s.image).toBe(`ghcr.io/csakaszamok/p9m-claude-code-ssh:${pkg.version.endsWith('-preview') ? pkg.version : pkg.version.replace(/\.\d+$/, '')}`)
    expect(s.container_name).toBe('p9m-claude-code')
    expect(s.init).toBe(true)
    expect(s.ports).toEqual(['22122:22'])
    expect(s.labels).toEqual({ 'p9m.subdomain': 'claude-code', 'p9m.tcp': 'true', 'p9m.access': 'owner', 'p9m.hidden': 'true' })
    expect(s.volumes).toEqual(['/var/run/docker.sock:/var/run/docker.sock', '/root/project:/home/agent/project', 'home:/home/agent', '/inner/claude-code:/p9m:ro'])
  })

  it('takes the image from P9M_CLAUDE_CODE_IMAGE when set', async () => {
    process.env.P9M_CLAUDE_CODE_IMAGE = 'registry.local/x:1'
    try { await prepare() } finally { delete process.env.P9M_CLAUDE_CODE_IMAGE }
    expect(read('compose.yml')).toContain('image: registry.local/x:1')
  })

  it("writes a CLAUDE.md with the sandbox's raw name and domain", async () => {
    await prepare()
    const t = read('CLAUDE.md')
    expect(t).toContain('shop')
    expect(t).toContain('https://shop-<subdomain>.p9m.example.com')
    expect(t).toContain('-p')
    expect(t).toContain('localhost')
  })

  it('puts in CLAUDE.md the passage the docs have about refused outgoing connections', async () => {
    await prepare()
    const docs = passageOf(fs.readFileSync(path.resolve('docs/agent-guide.md'), 'utf8'))
    expect(docs).not.toBe('')
    expect(passageOf(read('CLAUDE.md'))).toBe(docs)
  })

  it('adds a key per token, once by type and data, and refuses what is not one public key', async () => {
    await prepare()
    const t = item()
    expect(await addKey(t, KEY)).toEqual({ added: true, count: 1 })
    expect(await addKey(t, KEY_OTHER_COMMENT)).toEqual({ added: false, count: 1 })
    const before = read('authorized_keys')
    expect(before).toBe(`${KEY}\n`)
    for (const bad of ['-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----', `${KEY}\n${KEY}`, 'garbage']) {
      expect(await addKey(t, bad)).toHaveProperty('error')
    }
    expect(read('authorized_keys')).toBe(before)
    // The same key from two menu items (two tokens): one line
    expect(await addKey(item(), KEY)).toEqual({ added: true, count: 1 })
    expect(keyLines()).toEqual([KEY])
  })

  it('keeps the record in the sandbox\'s own folder, outside its /inner, and no key of a token that does not reach it', async () => {
    await prepare()
    const t = item()
    await addKey(t, KEY)
    expect(JSON.parse(fs.readFileSync(RECORD, 'utf8'))).toEqual({ [t]: KEY })
    expect(fs.readdirSync(dir)).not.toContain('claude-code-keys.json')
    // A token for another sandbox, or none at all
    await addKey(item(new Date(), ['p9m-other']), KEY2)
    await addKey('no-such-token', KEY2)
    expect(keyLines()).toEqual([KEY])
  })

  it('a revoked token: its key is gone from authorized_keys at once', async () => {
    await prepare()
    const t = item()
    await addKey(t, KEY)
    expect(keyLines()).toEqual([KEY])
    expect(await revoke(t)).toEqual([])
    expect(read('authorized_keys')).toBe('')
    expect(fs.existsSync(path.join(dir, 'authorized_keys.tmp'))).toBe(false)
    // Its entry goes from the record too
    expect(JSON.parse(fs.readFileSync(RECORD, 'utf8'))).toEqual({})
  })

  it('two tokens, one revoked: the other one\'s key stays; another owner cannot revoke it', async () => {
    await prepare()
    const a = item(), b = item()
    await addKey(a, KEY)
    await addKey(b, KEY2)
    expect(keyLines()).toEqual([KEY, KEY2])
    const bobs = createToken('bob@example.com', 'laptop', '30d')
    expect(await revokeAs(bobs.token, b, { sub: 'bob@example.com', role: 'user', via: 'token', tokenId: bobs.info.id })).toBeNull()
    expect(keyLines()).toEqual([KEY, KEY2])
    expect(await revoke(b)).toEqual([])
    expect(keyLines()).toEqual([KEY])
  })

  it('an expired token: its key is gone after the next ensure (prepareClaudeCode), with no timer', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const t0 = new Date('2026-12-13T10:00:00Z')
      vi.setSystemTime(t0)
      await prepare()
      await addKey(item(t0), KEY)
      await addKey(item(new Date(t0.getTime() + 30 * 86_400_000)), KEY2)
      expect(keyLines()).toEqual([KEY, KEY2])
      // The first expires after 90 days, the second 30 days later
      vi.setSystemTime(new Date(t0.getTime() + 91 * 86_400_000))
      await prepare()
      expect(keyLines()).toEqual([KEY2])
    } finally { vi.useRealTimers() }
  })

  it('a token revoked by hand in the store (not through the API): gone at the next ensure', async () => {
    await prepare()
    const t = item()
    await addKey(t, KEY)
    takeToken(t)
    expect(keyLines()).toEqual([KEY])
    await prepare()
    expect(read('authorized_keys')).toBe('')
  })

  it('a menu item signing in again: its keys go over to the new token, and outlive the old one', async () => {
    await prepare()
    const old = item(), fresh = item()
    await addKey(old, KEY)
    await moveClaudeCodeKeys(SELF, old, fresh, ['p9m-shop', 'p9m-never-prepared'])
    expect(await revoke(old)).toEqual([])
    expect(keyLines()).toEqual([KEY])
    expect(JSON.parse(fs.readFileSync(RECORD, 'utf8'))).toEqual({ [fresh]: KEY })
  })

  it('an unreadable record or token store is never taken for empty: refused, authorized_keys unchanged', async () => {
    await prepare()
    await addKey(item(), KEY)
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      for (const bad of ['{not json', '["a"]', '{"t": 5}']) {
        fs.writeFileSync(RECORD, bad)
        await expect(prepare(), bad).rejects.toThrow(/key record/)
        await expect(addKey(item(), KEY2), bad).rejects.toThrow(/key record/)
        expect(keyLines()).toEqual([KEY])
        expect(fs.readFileSync(RECORD, 'utf8')).toBe(bad)
      }
      fs.rmSync(RECORD)
      fs.mkdirSync(RECORD)
      await expect(prepare()).rejects.toThrow(/key record/)
      expect(keyLines()).toEqual([KEY])
      fs.rmSync(RECORD, { recursive: true })
      fs.writeFileSync(RECORD, '{}')
      fs.writeFileSync(process.env.ACCESS_TOKENS_FILE!, '{corrupt')
      await expect(prepare()).rejects.toThrow()
      expect(keyLines()).toEqual([KEY])
      // A revoke throws as revokeToken does (the route answers 500)
      await expect(revoke('x')).rejects.toThrow()
    } finally { errors.mockRestore() }
  })

  it('says its address and host keys once prepared', async () => {
    expect(claudeCodeInfo('p9m-shop', users)).toBeNull()
    await prepare()
    const info = claudeCodeInfo('p9m-shop', users)!
    expect(info.address).toBe('shop-claude-code-tcp.p9m.example.com:443')
    expect(info.user).toBe('agent')
    expect(info.host_keys).toHaveLength(1)
    expect(info.host_keys[0]).toMatch(/^ssh-ed25519 \S+$/)
  })

  it('with other public ports: its address and the addresses in CLAUDE.md have them', async () => {
    vi.stubEnv('HTTP_PORT', '8080'); vi.stubEnv('HTTPS_PORT', '8443')
    try {
      await prepare()
      expect(claudeCodeInfo('p9m-shop', users)!.address).toBe('shop-claude-code-tcp.p9m.example.com:8443')
      expect(read('CLAUDE.md')).toContain('`https://shop-<subdomain>.p9m.example.com:8443`')
      expect(read('CLAUDE.md')).toContain('-port<host port>.p9m.example.com:8443`')
    } finally { vi.unstubAllEnvs() }
  })

  it('starts its compose project in the sandbox', async () => {
    const calls: Array<[string, string[]]> = []
    const prev = process.env.SANDBOXES_DIR
    process.env.SANDBOXES_DIR = path.join(root, 'sb')
    fs.mkdirSync(path.join(root, 'sb', 'admin', 'p9m-shop'), { recursive: true })
    try {
      await ensureClaudeCode('p9m-shop', { exec: async (n, cmd) => { calls.push([n, cmd]); return { code: 0, stdout: '', stderr: '' } } })
    } finally { if (prev === undefined) delete process.env.SANDBOXES_DIR; else process.env.SANDBOXES_DIR = prev }
    expect(calls).toHaveLength(1)
    const cmd = calls[0][1]
    expect(cmd.slice(0, 2)).toEqual(['env', '-i'])
    expect(cmd.slice(cmd.indexOf('docker'))).toEqual(['docker', 'compose', '-f', '/inner/claude-code/compose.yml', '--project-name', 'p9m-claude', 'up', '-d', '--pull', 'missing'])
    expect(fs.existsSync(path.join(root, 'sb', 'admin', 'p9m-shop', 'inner', 'claude-code', 'compose.yml'))).toBe(true)
  })

  describe('its image cannot be pulled (a new minor release, a firewall that refuses the registry)', () => {
    const IMAGE = 'ghcr.io/csakaszamok/p9m-claude-code-ssh:9.9'
    const HOUR = 60 * 60_000
    let has: { image: boolean; running: boolean; pull: boolean; upFails?: string; inspectFails?: string }
    let ran: string[]
    let warned: ReturnType<typeof vi.spyOn>
    /** The sandbox's Docker: compose pulls a missing image before it touches a container */
    const exec = async (_name: string, cmd: string[]) => {
      const args = cmd.slice(cmd.indexOf('docker') + 1), line = args.join(' ')
      const answer = (code: number, stdout = '', stderr = '') => ({ code, stdout, stderr })
      if (args[0] === 'compose') {
        ran.push('up')
        if (has.upFails) return answer(1, '', has.upFails)
        if (!has.image && !has.pull) return answer(1, '', ' p9m-claude-code Pulling \nError response from daemon: Get "https://ghcr.io/v2/": EOF\n')
        has.image = has.running = true
        return answer(0)
      }
      if (line.startsWith('image inspect')) { ran.push('image'); expect(args.at(-1)).toBe(process.env.P9M_CLAUDE_CODE_IMAGE); if (has.inspectFails) return answer(1, '', has.inspectFails); return has.image ? answer(0, 'sha256:1\n') : answer(1, '\n', `Error response from daemon: No such image: ${args.at(-1)}\n`) }
      if (args[0] === 'ps') { ran.push('ps'); expect(line).toContain('status=running'); return answer(0, has.running ? '3f2a00000000\n' : '') }
      throw new Error(`not a command of ours: ${line}`)
    }
    const ensure = (at = 0, name = 'p9m-shop') => { ran = []; return ensureClaudeCode(name, { exec, now: () => at }) }
    beforeEach(async () => {
      process.env.P9M_CLAUDE_CODE_IMAGE = IMAGE
      warned = vi.spyOn(console, 'warn').mockImplementation(() => {})
      // What an earlier test left is over once an up works
      has = { image: true, running: false, pull: true }
      await ensure()
      has = { image: false, running: true, pull: false }
    })
    afterEach(() => { delete process.env.P9M_CLAUDE_CODE_IMAGE; warned.mockRestore() })

    it('the container that runs goes on: the note, one line in the log, no pull again for an hour', async () => {
      const { note } = await ensure(0)
      expect(ran).toEqual(['up', 'image', 'ps'])
      for (const s of [IMAGE, 'ghcr.io and pkg-containers.githubusercontent.com', 'Outgoing']) expect(note).toContain(s)
      expect(await ensure(HOUR - 1)).toEqual({ note })
      expect(ran).toEqual(['ps'])
      expect(await ensure(HOUR)).toEqual({ note })
      expect(ran).toEqual(['up', 'image', 'ps'])
      // The hour counts from the last try
      await ensure(HOUR + 1)
      expect(ran).toEqual(['ps'])
      expect(warned).toHaveBeenCalledTimes(1)
      expect(warned.mock.calls[0].join(' ')).toContain(IMAGE)
      expect(warned.mock.calls[0].join(' ')).toContain('p9m-shop')
    })

    it('the note and the log say why, in one line without control characters; the hosts are only a likely cause', async () => {
      has.upFails = 'layer 1\nfailed to extract layer: \u001b[31mwrite /var/lib/docker/tmp:\u001b[0m no space\u0007 left on device: "overlay2"\r\n'
      const { note } = await ensure(0)
      expect(note).toContain('could not be pulled in the sandbox. Docker said: "failed to extract layer: write /var/lib/docker/tmp: no space left on device: \'overlay2\'". Often ')
      expect(note).toMatch(/Often .*firewall.* then allow ghcr\.io and pkg-containers\.githubusercontent\.com/)
      expect(note).not.toMatch(/\p{C}|layer 1/u)
      expect(warned.mock.calls).toEqual([[expect.stringContaining(note!)]])
      // The reason stays with it for the hour
      expect(await ensure(1)).toEqual({ note })
    })

    it('a long reason is cut at 300 characters', async () => {
      has.upFails = `x${'y'.repeat(5000)}`
      expect(/Docker said: "(xy*)"/.exec((await ensure(0)).note!)![1]).toHaveLength(300)
    })

    it('whether the image is there cannot be told: the first error, and nothing remembered', async () => {
      Object.assign(has, { upFails: 'Error response from daemon: something broke', inspectFails: 'Error response from daemon: context deadline exceeded' })
      for (const at of [0, 1]) {
        await expect(ensure(at)).rejects.toThrow(/^Error response from daemon: something broke$/)
        expect(ran).toEqual(['up', 'image'])
      }
      expect(warned).not.toHaveBeenCalled()
    })

    it('once it can be pulled: the new container, no note, and a later failure is said again', async () => {
      await ensure(0)
      has.pull = true
      expect(await ensure(HOUR)).toEqual({})
      has = { image: false, running: true, pull: false }
      expect((await ensure(HOUR + 1)).note).toBeTruthy()
      expect(warned).toHaveBeenCalledTimes(2)
    })

    it('another image, or another sandbox: tried at once', async () => {
      await ensure(0)
      process.env.P9M_CLAUDE_CODE_IMAGE = 'registry.example.com:5000/x:1'
      const { note } = await ensure(1)
      expect(ran).toEqual(['up', 'image', 'ps'])
      expect(note).toContain('allow registry.example.com:5000 ')
      expect(note).not.toContain('githubusercontent')
      process.env.P9M_CLAUDE_CODE_IMAGE = IMAGE
      fs.mkdirSync(path.join(users, 'p9m-other'), { recursive: true })
      await ensure(1, 'p9m-other')
      expect(ran).toEqual(['up', 'image', 'ps'])
    })

    it('none runs: fails as before with the note as its last line, also within the hour', async () => {
      has.running = false
      const fails = /^Error response from daemon: Get "https:\/\/ghcr\.io\/v2\/": EOF\n.*ghcr\.io and pkg-containers\.githubusercontent\.com[^\n]*$/
      await expect(ensure(0)).rejects.toThrow(fails)
      has.running = true
      await ensure(1)
      has.running = false
      await expect(ensure(2)).rejects.toThrow(fails)
      expect(ran).toEqual(['ps', 'up', 'image', 'ps'])
    })

    it('another failure, with the image there: its own error, tried again each time', async () => {
      has = { image: true, running: true, pull: true, upFails: 'Error response from daemon: port is already allocated' }
      for (const at of [0, 1]) {
        await expect(ensure(at)).rejects.toThrow(/^Error response from daemon: port is already allocated$/)
        expect(ran).toEqual(['up', 'image'])
      }
      expect(warned).not.toHaveBeenCalled()
    })
  })

  // Root in the sandbox can write its /inner: a planted symlink must never lead Purgatorium to another file
  it.runIf(process.platform !== 'win32')('does not follow a symlink at authorized_keys', async () => {
    await prepare()
    const outside = path.join(root, 'outside')
    fs.writeFileSync(outside, 'secret\n')
    fs.rmSync(path.join(dir, 'authorized_keys'))
    fs.symlinkSync(outside, path.join(dir, 'authorized_keys'))
    expect(await addKey(item(), KEY)).toEqual({ added: true, count: 1 })
    expect(fs.readFileSync(outside, 'utf8')).toBe('secret\n')
    expect(fs.lstatSync(path.join(dir, 'authorized_keys')).isSymbolicLink()).toBe(false)
    await prepare()
    fs.rmSync(path.join(dir, 'compose.yml'))
    fs.symlinkSync(outside, path.join(dir, 'compose.yml'))
    await prepare()
    expect(fs.readFileSync(outside, 'utf8')).toBe('secret\n')
  })

  it.runIf(process.platform !== 'win32')('refuses a symlink at inner/claude-code itself', async () => {
    const outside = path.join(root, 'outdir')
    fs.mkdirSync(outside, { recursive: true })
    fs.writeFileSync(path.join(outside, 'authorized_keys'), 'secret\n')
    fs.mkdirSync(path.join(users, 'p9m-shop', 'inner'), { recursive: true })
    fs.symlinkSync(outside, dir)
    await expect(prepare()).rejects.toThrow()
    await expect(addKey(item(), KEY)).rejects.toThrow()
    expect(fs.readdirSync(outside)).toEqual(['authorized_keys'])
    expect(fs.readFileSync(path.join(outside, 'authorized_keys'), 'utf8')).toBe('secret\n')
  })
})
