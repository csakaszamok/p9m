import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'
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
const { createCreatorToken, createToken, revokeToken } = await import('../../services/tokens')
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
    const [maj, min] = pkg.version.split('.')
    const c = yaml.load(read('compose.yml')) as { services: Record<string, Record<string, unknown>> }
    expect(Object.keys(c.services)).toEqual(['p9m-claude-code'])
    const s = c.services['p9m-claude-code']
    expect(s.image).toBe(`ghcr.io/csakaszamok/p9m-claude-code-ssh:${maj}.${min}`)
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
    expect(await revoke(t)).toBe(true)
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
    expect(await revokeAs(bobs.token, b, { sub: 'bob@example.com', role: 'user', via: 'token', tokenId: bobs.info.id })).toBe(false)
    expect(keyLines()).toEqual([KEY, KEY2])
    expect(await revoke(b)).toBe(true)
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
    revokeToken(t)
    expect(keyLines()).toEqual([KEY])
    await prepare()
    expect(read('authorized_keys')).toBe('')
  })

  it('a menu item signing in again: its keys go over to the new token, and outlive the old one', async () => {
    await prepare()
    const old = item(), fresh = item()
    await addKey(old, KEY)
    await moveClaudeCodeKeys(SELF, old, fresh, ['p9m-shop', 'p9m-never-prepared'])
    expect(await revoke(old)).toBe(true)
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
