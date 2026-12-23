import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-sandboxssh-'))
process.env.SSH_KEYS_FILE = path.join(root, 'ssh-keys.json')
const users = path.join(root, 'sb', 'owner')
process.env.SANDBOXES_DIR = path.join(root, 'sb')
const { addSshKey } = await import('../../services/sshKeys')
const { sandboxHasSsh, sandboxOwner, sshKeyCount, hasGeneratedKey, sshHostKeys } = await import('../../services/sandboxSsh')
const { addSandboxKey, createGeneratedKey, dropShortKeys, readGeneratedKey, writeAuthorizedKeys } = await import('../../services/executor/sshKeys')
const { systemCaller } = await import('../../services/executor')
const { forgetSandboxDir } = await import('../../services/sandboxPaths')
const sandboxKeys = await import('../../services/sandboxKeys')
const ownerKeysOf = async (owner: string) => (await sandboxKeys.ownerKeysOf(owner)).lines
const refreshOwnerSandboxes = (owner: string) => sandboxKeys.refreshOwnerSandboxes(systemCaller('access'), owner)

const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILQbLq+klAOn7bvdZ+bf7t83dWYc3AfKM/YVFsjF6tLa test@p9m'
const LINE = KEY.split(' ').slice(0, 2).join(' ')
const EXTRA = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILQbLq+klAOn7bvdZ+bf7t83dWYc3AfKM/YVFsjF6tLb'

function sandbox(name: string, labels: Record<string, string>, extra?: string) {
  const d = path.join(users, name)
  fs.mkdirSync(d, { recursive: true })
  const lines = Object.entries(labels).map(([k, v]) => `        ${k}: ${JSON.stringify(v)}`).join('\n')
  fs.writeFileSync(path.join(d, 'docker-compose.yml'), `services:\n  sandbox:\n    image: x\n    labels:\n${lines}\n`)
  if (extra) fs.writeFileSync(path.join(d, 'ssh-extra-keys'), extra + '\n')
}

describe('sandbox authorized_keys', () => {
  beforeEach(() => { forgetSandboxDir(); fs.rmSync(users, { recursive: true, force: true }); fs.rmSync(process.env.SSH_KEYS_FILE!, { force: true }) })
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

  it('knows an SSH sandbox and its owner from its compose labels (quoted owners too)', () => {
    sandbox('p9m-new', { 'p9m.ssh': 'true', 'p9m.owner': 'a+b"c@example.com' })
    sandbox('p9m-old', { 'p9m.owner': 'a+b"c@example.com' })
    expect(sandboxHasSsh('p9m-new', users)).toBe(true)
    expect(sandboxHasSsh('p9m-old', users)).toBe(false)
    expect(sandboxHasSsh('p9m-missing', users)).toBe(false)
    expect(sandboxOwner('p9m-new', users)).toBe('a+b"c@example.com')
  })

  it("writes the owner's keys plus the sandbox's extra keys, one per line", async () => {
    addSshKey('alice', KEY, 'laptop')
    sandbox('p9m-a', { 'p9m.ssh': 'true', 'p9m.owner': 'alice' }, EXTRA)
    expect(writeAuthorizedKeys('p9m-a', await ownerKeysOf('alice'), users)).toBe(2)
    expect(fs.readFileSync(path.join(users, 'p9m-a', 'authorized_keys'), 'utf8')).toBe(`${LINE} laptop\n${EXTRA}\n`)
    expect(sshKeyCount('p9m-a', users)).toBe(2)
  })

  it('leaves out an RSA key under 2048 bits that was added before those were refused', () => {
    // 1024 bits: the type, the exponent 65537 and a modulus of 128 bytes after its zero byte
    const short = `ssh-rsa ${Buffer.concat([Buffer.from('000000077373682d727361' + '00000003010001' + '0000008100', 'hex'), Buffer.alloc(128, 0xff)]).toString('base64')}`
    sandbox('p9m-s', { 'p9m.ssh': 'true', 'p9m.owner': 'alice' }, `${short} old\n${EXTRA}`)
    const said = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(writeAuthorizedKeys('p9m-s', [`${short} laptop`, `${LINE} new`], users)).toBe(2)
    expect(said).toHaveBeenCalledWith('[ssh-keys] p9m-s: 2 RSA key(s) under 2048 bits left out')
    said.mockRestore()
    expect(fs.readFileSync(path.join(users, 'p9m-s', 'authorized_keys'), 'utf8')).toBe(`${LINE} new\n${EXTRA}\n`)
  })

  it('takes such a key out of every sandbox at the start, and leaves the other files as they are', () => {
    const short = `ssh-rsa ${Buffer.concat([Buffer.from('000000077373682d727361' + '00000003010001' + '0000008100', 'hex'), Buffer.alloc(128, 0xff)]).toString('base64')}`
    for (const n of ['p9m-s1', 'p9m-s2', 'p9m-s3']) sandbox(n, { 'p9m.ssh': 'true', 'p9m.owner': 'alice' })
    const file = (n: string) => path.join(users, n, 'authorized_keys')
    fs.writeFileSync(file('p9m-s1'), `${short} old\n${LINE} laptop\n${short}\n`)
    fs.writeFileSync(file('p9m-s2'), `${LINE} laptop`)
    const said = vi.spyOn(console, 'warn').mockImplementation(() => {})
    dropShortKeys()
    dropShortKeys()
    expect(said.mock.calls).toEqual([['[ssh-keys] p9m-s1: 2 RSA key(s) under 2048 bits taken out']])
    said.mockRestore()
    expect(fs.readFileSync(file('p9m-s1'), 'utf8')).toBe(`${LINE} laptop\n`)
    expect(fs.readFileSync(file('p9m-s2'), 'utf8')).toBe(`${LINE} laptop`)
    expect(fs.existsSync(file('p9m-s3'))).toBe(false)
  })

  it('one more key for one sandbox: into ssh-extra-keys once, then authorized_keys; a bad key or no SSH changes nothing', async () => {
    addSshKey('alice', KEY, 'laptop')
    sandbox('p9m-d', { 'p9m.ssh': 'true', 'p9m.owner': 'alice' }, EXTRA)
    const DESK = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl'
    expect(addSandboxKey('p9m-d', `${DESK} p9m-desktop`, await ownerKeysOf('alice'), users)).toEqual({ added: true })
    expect(addSandboxKey('p9m-d', `${DESK} other-comment`, await ownerKeysOf('alice'), users)).toEqual({ added: false })
    expect(fs.readFileSync(path.join(users, 'p9m-d', 'ssh-extra-keys'), 'utf8')).toBe(`${EXTRA}\n${DESK} p9m-desktop\n`)
    expect(fs.readFileSync(path.join(users, 'p9m-d', 'authorized_keys'), 'utf8')).toBe(`${LINE} laptop\n${EXTRA}\n${DESK} p9m-desktop\n`)
    expect(addSandboxKey('p9m-d', '-----BEGIN OPENSSH PRIVATE KEY-----', await ownerKeysOf('alice'), users)).toHaveProperty('error')
    expect(addSandboxKey('p9m-d', 'ssh-ed25519 AAAA\nssh-rsa AAAA', await ownerKeysOf('alice'), users)).toHaveProperty('error')
    sandbox('p9m-old', { 'p9m.owner': 'alice' })
    expect(addSandboxKey('p9m-old', DESK, await ownerKeysOf('alice'), users)).toEqual({ error: 'the sandbox has no SSH (made before SSH came)' })
    expect(fs.existsSync(path.join(users, 'p9m-old', 'ssh-extra-keys'))).toBe(false)
  })

  it('gives the public host keys, and nothing else the sandbox may have put there', () => {
    sandbox('p9m-a', { 'p9m.ssh': 'true' })
    expect(sshHostKeys('p9m-a', users)).toEqual([])
    const dir = path.join(users, 'p9m-a', 'ssh-host-keys')
    fs.mkdirSync(path.join(dir, 'ssh_host_rsa_key.pub'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'ssh_host_ed25519_key.pub'), `${KEY}\n`)
    fs.writeFileSync(path.join(dir, 'ssh_host_ecdsa_key.pub'), 'some other file\n')
    expect(sshHostKeys('p9m-a', users)).toEqual([LINE])
  })

  it.skipIf(process.platform === 'win32')('follows no link out of the host keys folder', () => {
    sandbox('p9m-a', { 'p9m.ssh': 'true' })
    const dir = path.join(users, 'p9m-a', 'ssh-host-keys')
    fs.mkdirSync(dir)
    fs.writeFileSync(path.join(users, 'other.pub'), `${KEY}\n`)
    fs.symlinkSync(path.join(users, 'other.pub'), path.join(dir, 'ssh_host_ed25519_key.pub'))
    expect(sshHostKeys('p9m-a', users)).toEqual([])
  })

  it("rewrites only that owner's SSH sandboxes when the owner's keys change", async () => {
    sandbox('p9m-a', { 'p9m.ssh': 'true', 'p9m.owner': 'alice' })
    sandbox('p9m-b', { 'p9m.ssh': 'true', 'p9m.owner': 'bob' })
    sandbox('p9m-old', { 'p9m.owner': 'alice' })
    for (const n of ['p9m-a', 'p9m-b']) fs.writeFileSync(path.join(users, n, 'authorized_keys'), '')
    addSshKey('alice', KEY, 'laptop')
    await refreshOwnerSandboxes('alice')
    expect(fs.readFileSync(path.join(users, 'p9m-a', 'authorized_keys'), 'utf8')).toBe(`${LINE} laptop\n`)
    expect(fs.readFileSync(path.join(users, 'p9m-b', 'authorized_keys'), 'utf8')).toBe('')
    expect(fs.existsSync(path.join(users, 'p9m-old', 'authorized_keys'))).toBe(false)
  })

  // e.g. a sandbox started before its authorized_keys file existed: Docker made a directory there
  it("keeps going when one sandbox's authorized_keys cannot be written, and says which", async () => {
    sandbox('p9m-a', { 'p9m.ssh': 'true', 'p9m.owner': 'alice' })
    sandbox('p9m-broken', { 'p9m.ssh': 'true', 'p9m.owner': 'alice' })
    fs.mkdirSync(path.join(users, 'p9m-broken', 'authorized_keys'))
    addSshKey('alice', KEY, 'laptop')
    const errors: string[] = []
    const orig = console.error
    console.error = (...a: unknown[]) => { errors.push(a.join(' ')) }
    try { await refreshOwnerSandboxes('alice') } finally { console.error = orig }
    expect(fs.readFileSync(path.join(users, 'p9m-a', 'authorized_keys'), 'utf8')).toBe(`${LINE} laptop\n`)
    expect(errors.join('\n')).toContain('p9m-broken')
    expect(fs.readdirSync(path.join(users, 'p9m-broken')).filter(f => f.endsWith('.tmp'))).toEqual([])
  })

  // A single-file bind mount follows the file, not the path: a rename over it would leave a running
  // sandbox reading the old keys (on a Linux Docker engine), so a deleted key would still get in
  it('rewrites authorized_keys in place, so the file a running sandbox has mounted sees the change', async () => {
    sandbox('p9m-m', { 'p9m.ssh': 'true', 'p9m.owner': 'alice' })
    const f = path.join(users, 'p9m-m', 'authorized_keys')
    fs.writeFileSync(f, 'old\n')
    const ino = fs.statSync(f).ino
    addSshKey('alice', KEY, 'laptop')
    writeAuthorizedKeys('p9m-m', await ownerKeysOf('alice'), users)
    expect(fs.statSync(f).ino).toBe(ino)
    expect(fs.readFileSync(f, 'utf8')).toBe(`${LINE} laptop\n`)
  })

  it('creates a generated key once: private file, public file, and the public key in authorized_keys', () => {
    sandbox('p9m-g', { 'p9m.ssh': 'true', 'p9m.owner': 'alice' })
    expect(hasGeneratedKey('p9m-g', users)).toBe(false)
    const priv = createGeneratedKey('p9m-g', users)
    expect(priv).toMatch(/^-----BEGIN OPENSSH PRIVATE KEY-----/)
    expect(readGeneratedKey('p9m-g', users)).toBe(priv)
    const pub = fs.readFileSync(path.join(users, 'p9m-g', 'ssh-key.pub'), 'utf8').trim()
    expect(pub).toMatch(/^ssh-ed25519 \S+ p9m-generated$/)
    expect(fs.readFileSync(path.join(users, 'p9m-g', 'authorized_keys'), 'utf8')).toContain(pub)
    expect(() => createGeneratedKey('p9m-g', users)).toThrow('exists')
  })

  it.skipIf(process.platform === 'win32')('a new key is written 0600', () => {
    sandbox('p9m-g3', { 'p9m.ssh': 'true', 'p9m.owner': 'alice' })
    createGeneratedKey('p9m-g3', users)
    expect(fs.statSync(path.join(users, 'p9m-g3', 'ssh-key')).mode & 0o7777).toBe(0o600)
  })

  it.skipIf(process.platform === 'win32')('a link in place of the key: none is there, what it leads to is not read or written, and a new key takes its place', () => {
    sandbox('p9m-g4', { 'p9m.ssh': 'true', 'p9m.owner': 'alice' })
    const secret = path.join(root, 'secret'), at = path.join(users, 'p9m-g4', 'ssh-key')
    fs.writeFileSync(secret, 'not a key of this sandbox')
    fs.symlinkSync(secret, at)
    expect([hasGeneratedKey('p9m-g4', users), readGeneratedKey('p9m-g4', users)]).toEqual([false, null])
    const priv = createGeneratedKey('p9m-g4', users)
    expect([readGeneratedKey('p9m-g4', users), fs.lstatSync(at).isFile()]).toEqual([priv, true])
    expect(fs.readFileSync(secret, 'utf8')).toBe('not a key of this sandbox')
  })

  it('keeps the generated key in authorized_keys when the owner keys change', async () => {
    sandbox('p9m-g2', { 'p9m.ssh': 'true', 'p9m.owner': 'alice' })
    createGeneratedKey('p9m-g2', users)
    addSshKey('alice', KEY, 'laptop')
    await refreshOwnerSandboxes('alice')
    const text = fs.readFileSync(path.join(users, 'p9m-g2', 'authorized_keys'), 'utf8')
    expect(text).toContain('p9m-generated')
    expect(text).toContain(`${LINE} laptop`)
  })

  it('writes an empty file when there are no keys (sshd then lets nobody in)', async () => {
    sandbox('p9m-e', { 'p9m.ssh': 'true', 'p9m.owner': 'nobody' })
    expect(writeAuthorizedKeys('p9m-e', await ownerKeysOf('nobody'), users)).toBe(0)
    expect(fs.readFileSync(path.join(users, 'p9m-e', 'authorized_keys'), 'utf8')).toBe('')
  })
})

describe('refreshOwnerSandboxes without a directory', () => {
  it("refreshes the owner's SSH sandboxes in the per-owner layout", async () => {
    const saved = process.env.SANDBOXES_DIR
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-owners-'))
    process.env.SANDBOXES_DIR = rootDir; forgetSandboxDir()
    try {
      const d = path.join(rootDir, 'carol', 'p9m-c')
      fs.mkdirSync(d, { recursive: true })
      fs.writeFileSync(path.join(d, 'docker-compose.yml'), 'services:\n  sandbox:\n    labels:\n        p9m.ssh: "true"\n        p9m.owner: "carol"\n')
      addSshKey('carol', KEY, 'laptop')
      await refreshOwnerSandboxes('carol')
      expect(fs.readFileSync(path.join(d, 'authorized_keys'), 'utf8')).toBe(`${LINE} laptop\n`)
      expect(sshKeyCount('p9m-c')).toBe(1)
    } finally { process.env.SANDBOXES_DIR = saved; forgetSandboxDir() }
  })
})
