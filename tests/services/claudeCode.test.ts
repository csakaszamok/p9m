import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import yaml from 'js-yaml'
import { passageOf } from '../helpers/passage'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-claudecode-'))
// The sandboxes' folders as Purgatorium finds them (<SANDBOXES_DIR>/<owner>/<name>): a revoke looks a sandbox up by name
const users = path.join(root, 'sb', 'admin')
process.env.SANDBOXES_DIR = path.join(root, 'sb')
process.env.ACCESS_TOKENS_FILE = path.join(root, 'access-tokens.json')
process.env.APPS_DOMAIN = 'p9m.example.com'
process.env.PUBLIC_URL = 'https://p9m.example.com'
process.env.P9M_PACKAGE_JSON = path.resolve('package.json')
delete process.env.P9M_CLAUDE_CODE_IMAGE
const { prepareClaudeCode, addClaudeCodeKey, claudeCodeInfo, ensureClaudeCode, moveClaudeCodeKeys, revokeTokenAndKeys } = await import('../../services/claudeCode')
const { createCreatorToken, revokeToken } = await import('../../services/tokens')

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

  it('writes the compose project and keeps the host key across runs', () => {
    prepareClaudeCode('p9m-shop', users)
    const key = read('ssh_host_ed25519_key')
    const pub = read('ssh_host_ed25519_key.pub')
    prepareClaudeCode('p9m-shop', users)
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

  it('takes the image from P9M_CLAUDE_CODE_IMAGE when set', () => {
    process.env.P9M_CLAUDE_CODE_IMAGE = 'registry.local/x:1'
    try { prepareClaudeCode('p9m-shop', users) } finally { delete process.env.P9M_CLAUDE_CODE_IMAGE }
    expect(read('compose.yml')).toContain('image: registry.local/x:1')
  })

  it("writes a CLAUDE.md with the sandbox's raw name and domain", () => {
    prepareClaudeCode('p9m-shop', users)
    const t = read('CLAUDE.md')
    expect(t).toContain('shop')
    expect(t).toContain('https://shop-<subdomain>.p9m.example.com')
    expect(t).toContain('-p')
    expect(t).toContain('localhost')
  })

  it('puts in CLAUDE.md the passage the docs have about refused outgoing connections', () => {
    prepareClaudeCode('p9m-shop', users)
    const docs = passageOf(fs.readFileSync(path.resolve('docs/agent-guide.md'), 'utf8'))
    expect(docs).not.toBe('')
    expect(passageOf(read('CLAUDE.md'))).toBe(docs)
  })

  it('adds a key per token, once by type and data, and refuses what is not one public key', () => {
    prepareClaudeCode('p9m-shop', users)
    const t = item()
    expect(addClaudeCodeKey('p9m-shop', t, KEY, users)).toEqual({ added: true })
    expect(addClaudeCodeKey('p9m-shop', t, KEY_OTHER_COMMENT, users)).toEqual({ added: false })
    const before = read('authorized_keys')
    expect(before).toBe(`${KEY}\n`)
    for (const bad of ['-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----', `${KEY}\n${KEY}`, 'garbage']) {
      expect(addClaudeCodeKey('p9m-shop', t, bad, users)).toHaveProperty('error')
    }
    expect(read('authorized_keys')).toBe(before)
    // The same key from two menu items (two tokens): one line
    expect(addClaudeCodeKey('p9m-shop', item(), KEY, users)).toEqual({ added: true })
    expect(keyLines()).toEqual([KEY])
  })

  it('keeps the record in the sandbox\'s own folder, outside its /inner, and no key of a token that does not reach it', () => {
    prepareClaudeCode('p9m-shop', users)
    const t = item()
    addClaudeCodeKey('p9m-shop', t, KEY, users)
    expect(JSON.parse(fs.readFileSync(RECORD, 'utf8'))).toEqual({ [t]: KEY })
    expect(fs.readdirSync(dir)).not.toContain('claude-code-keys.json')
    // A token for another sandbox, or none at all
    addClaudeCodeKey('p9m-shop', item(new Date(), ['p9m-other']), KEY2, users)
    addClaudeCodeKey('p9m-shop', 'no-such-token', KEY2, users)
    expect(keyLines()).toEqual([KEY])
  })

  it('a revoked token: its key is gone from authorized_keys at once', () => {
    prepareClaudeCode('p9m-shop', users)
    const t = item()
    addClaudeCodeKey('p9m-shop', t, KEY, users)
    expect(keyLines()).toEqual([KEY])
    expect(revokeTokenAndKeys(t)).toBe(true)
    expect(read('authorized_keys')).toBe('')
    expect(fs.existsSync(path.join(dir, 'authorized_keys.tmp'))).toBe(false)
    // Its entry goes from the record too
    expect(JSON.parse(fs.readFileSync(RECORD, 'utf8'))).toEqual({})
  })

  it('two tokens, one revoked: the other one\'s key stays; another owner cannot revoke it', () => {
    prepareClaudeCode('p9m-shop', users)
    const a = item(), b = item()
    addClaudeCodeKey('p9m-shop', a, KEY, users)
    addClaudeCodeKey('p9m-shop', b, KEY2, users)
    expect(keyLines()).toEqual([KEY, KEY2])
    expect(revokeTokenAndKeys(b, 'bob@example.com')).toBe(false)
    expect(keyLines()).toEqual([KEY, KEY2])
    expect(revokeTokenAndKeys(b, 'admin')).toBe(true)
    expect(keyLines()).toEqual([KEY])
  })

  it('an expired token: its key is gone after the next ensure (prepareClaudeCode), with no timer', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const t0 = new Date('2026-12-13T10:00:00Z')
      vi.setSystemTime(t0)
      prepareClaudeCode('p9m-shop', users)
      addClaudeCodeKey('p9m-shop', item(t0), KEY, users)
      addClaudeCodeKey('p9m-shop', item(new Date(t0.getTime() + 30 * 86_400_000)), KEY2, users)
      expect(keyLines()).toEqual([KEY, KEY2])
      // The first expires after 90 days, the second 30 days later
      vi.setSystemTime(new Date(t0.getTime() + 91 * 86_400_000))
      prepareClaudeCode('p9m-shop', users)
      expect(keyLines()).toEqual([KEY2])
    } finally { vi.useRealTimers() }
  })

  it('a token revoked by hand in the store (not through the API): gone at the next ensure', () => {
    prepareClaudeCode('p9m-shop', users)
    const t = item()
    addClaudeCodeKey('p9m-shop', t, KEY, users)
    revokeToken(t)
    expect(keyLines()).toEqual([KEY])
    prepareClaudeCode('p9m-shop', users)
    expect(read('authorized_keys')).toBe('')
  })

  it('a menu item signing in again: its keys go over to the new token, and outlive the old one', () => {
    prepareClaudeCode('p9m-shop', users)
    const old = item(), fresh = item()
    addClaudeCodeKey('p9m-shop', old, KEY, users)
    moveClaudeCodeKeys(old, fresh, ['p9m-shop', 'p9m-never-prepared'])
    expect(revokeTokenAndKeys(old)).toBe(true)
    expect(keyLines()).toEqual([KEY])
    expect(JSON.parse(fs.readFileSync(RECORD, 'utf8'))).toEqual({ [fresh]: KEY })
  })

  it('an unreadable record or token store is never taken for empty: refused, authorized_keys unchanged', () => {
    prepareClaudeCode('p9m-shop', users)
    addClaudeCodeKey('p9m-shop', item(), KEY, users)
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      for (const bad of ['{not json', '["a"]', '{"t": 5}']) {
        fs.writeFileSync(RECORD, bad)
        expect(() => prepareClaudeCode('p9m-shop', users), bad).toThrow(/key record/)
        expect(() => addClaudeCodeKey('p9m-shop', item(), KEY2, users), bad).toThrow(/key record/)
        expect(keyLines()).toEqual([KEY])
        expect(fs.readFileSync(RECORD, 'utf8')).toBe(bad)
      }
      fs.rmSync(RECORD)
      fs.mkdirSync(RECORD)
      expect(() => prepareClaudeCode('p9m-shop', users)).toThrow(/key record/)
      expect(keyLines()).toEqual([KEY])
      fs.rmSync(RECORD, { recursive: true })
      fs.writeFileSync(RECORD, '{}')
      fs.writeFileSync(process.env.ACCESS_TOKENS_FILE!, '{corrupt')
      expect(() => prepareClaudeCode('p9m-shop', users)).toThrow()
      expect(keyLines()).toEqual([KEY])
      // A revoke throws as revokeToken does (the route answers 500)
      expect(() => revokeTokenAndKeys('x')).toThrow()
    } finally { errors.mockRestore() }
  })

  it('says its address and host keys once prepared', () => {
    expect(claudeCodeInfo('p9m-shop', users)).toBeNull()
    prepareClaudeCode('p9m-shop', users)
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
  it.runIf(process.platform !== 'win32')('does not follow a symlink at authorized_keys', () => {
    prepareClaudeCode('p9m-shop', users)
    const outside = path.join(root, 'outside')
    fs.writeFileSync(outside, 'secret\n')
    fs.rmSync(path.join(dir, 'authorized_keys'))
    fs.symlinkSync(outside, path.join(dir, 'authorized_keys'))
    expect(addClaudeCodeKey('p9m-shop', item(), KEY, users)).toEqual({ added: true })
    expect(fs.readFileSync(outside, 'utf8')).toBe('secret\n')
    expect(fs.lstatSync(path.join(dir, 'authorized_keys')).isSymbolicLink()).toBe(false)
    prepareClaudeCode('p9m-shop', users)
    fs.rmSync(path.join(dir, 'compose.yml'))
    fs.symlinkSync(outside, path.join(dir, 'compose.yml'))
    prepareClaudeCode('p9m-shop', users)
    expect(fs.readFileSync(outside, 'utf8')).toBe('secret\n')
  })

  it.runIf(process.platform !== 'win32')('refuses a symlink at inner/claude-code itself', () => {
    const outside = path.join(root, 'outdir')
    fs.mkdirSync(outside, { recursive: true })
    fs.writeFileSync(path.join(outside, 'authorized_keys'), 'secret\n')
    fs.mkdirSync(path.join(users, 'p9m-shop', 'inner'), { recursive: true })
    fs.symlinkSync(outside, dir)
    expect(() => prepareClaudeCode('p9m-shop', users)).toThrow()
    expect(() => addClaudeCodeKey('p9m-shop', item(), KEY, users)).toThrow()
    expect(fs.readdirSync(outside)).toEqual(['authorized_keys'])
    expect(fs.readFileSync(path.join(outside, 'authorized_keys'), 'utf8')).toBe('secret\n')
  })
})
