import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'
import crypto from 'crypto'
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
// 1024 bits: the type, the exponent 65537 and a modulus of 128 bytes after its zero byte
const SHORT = `ssh-rsa ${Buffer.concat([Buffer.from('000000077373682d727361' + '00000003010001' + '0000008100', 'hex'), Buffer.alloc(128, 0xff)]).toString('base64')}`
const SHORT_PRINT = `SHA256:${crypto.createHash('sha256').update(Buffer.from(SHORT.split(' ')[1], 'base64')).digest('base64').replace(/=+$/, '')}`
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
    sandbox('p9m-s', { 'p9m.ssh': 'true', 'p9m.owner': 'alice' }, `${SHORT} old\n${EXTRA}`)
    const said = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(writeAuthorizedKeys('p9m-s', [`${SHORT} laptop`, `${LINE} new`], users)).toBe(2)
    expect(said).toHaveBeenCalledWith(`[ssh-keys] p9m-s: RSA keys under 2048 bits left out: ${SHORT_PRINT} (laptop), ${SHORT_PRINT} (old)`)
    said.mockRestore()
    expect(fs.readFileSync(path.join(users, 'p9m-s', 'authorized_keys'), 'utf8')).toBe(`${LINE} new\n${EXTRA}\n`)
  })

  it('takes such a key out of every sandbox at the start, and leaves the other files as they are', () => {
    for (const n of ['p9m-s1', 'p9m-s2', 'p9m-s3']) sandbox(n, { 'p9m.ssh': 'true', 'p9m.owner': 'alice' })
    const file = (n: string) => path.join(users, n, 'authorized_keys')
    fs.writeFileSync(file('p9m-s1'), `${SHORT} old\n${LINE} laptop\n${SHORT}\n`)
    fs.writeFileSync(file('p9m-s2'), `${LINE} laptop`)
    const said = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const inode = fs.statSync(file('p9m-s1')).ino
    dropShortKeys()
    dropShortKeys()
    // A running sandbox has this file mounted, not its name
    expect(fs.statSync(file('p9m-s1')).ino).toBe(inode)
    expect(said.mock.calls).toEqual([[`[ssh-keys] p9m-s1: RSA keys under 2048 bits taken out: ${SHORT_PRINT} (old), ${SHORT_PRINT}`]])
    said.mockRestore()
    expect(fs.readFileSync(file('p9m-s1'), 'utf8')).toBe(`${LINE} laptop\n`)
    expect(fs.readFileSync(file('p9m-s2'), 'utf8')).toBe(`${LINE} laptop`)
    expect(fs.existsSync(file('p9m-s3'))).toBe(false)
  })

  it('a full disk costs no key: the file is as it was, the log says so, and the next sandbox is done', () => {
    for (const n of ['p9m-s1', 'p9m-s2']) sandbox(n, { 'p9m.ssh': 'true', 'p9m.owner': 'alice' })
    const file = (n: string) => path.join(users, n, 'authorized_keys')
    const before = `${SHORT} old\n${LINE} laptop\n`
    for (const n of ['p9m-s1', 'p9m-s2']) fs.writeFileSync(file(n), before)
    const said = vi.spyOn(console, 'error').mockImplementation(() => {}), warned = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const full = vi.spyOn(fs, 'writeSync').mockImplementationOnce(() => { throw new Error('ENOSPC: no space left on device, write') })
    dropShortKeys()
    full.mockRestore()
    expect(said.mock.calls).toEqual([[expect.stringMatching(/^\[ssh-keys\] p9m-s1: RSA keys under 2048 bits may still open it: ENOSPC/)]])
    said.mockRestore(); warned.mockRestore()
    expect(fs.readFileSync(file('p9m-s1'), 'utf8')).toBe(before)
    expect(fs.readFileSync(file('p9m-s2'), 'utf8')).toBe(`${LINE} laptop\n`)
  })

  it.skipIf(process.platform === 'win32')('a file it cannot look into is named, not passed over: a link, one over 1 MiB, a folder', () => {
    for (const n of ['p9m-s1', 'p9m-s2', 'p9m-s3', 'p9m-s4']) sandbox(n, { 'p9m.ssh': 'true', 'p9m.owner': 'alice' })
    const file = (n: string) => path.join(users, n, 'authorized_keys')
    const other = path.join(users, 'other-file')
    fs.writeFileSync(other, `${SHORT} old\n`)
    fs.symlinkSync(other, file('p9m-s1'))
    fs.writeFileSync(file('p9m-s2'), `${SHORT} ${'x'.repeat(1024 * 1024)}\n`)
    fs.mkdirSync(file('p9m-s3'))
    const said = vi.spyOn(console, 'error').mockImplementation(() => {})
    dropShortKeys()
    const lines = said.mock.calls.map(c => String(c[0])).sort()
    said.mockRestore()
    expect(lines.map(l => /^\[ssh-keys\] (\S+): RSA keys under 2048 bits may still open it: ./.exec(l)?.[1])).toEqual(['p9m-s1', 'p9m-s2', 'p9m-s3'])
    expect(fs.readFileSync(other, 'utf8')).toBe(`${SHORT} old\n`)
  })

  it("a key's name in the log is one short line, whatever is in it", () => {
    sandbox('p9m-s', { 'p9m.ssh': 'true', 'p9m.owner': 'alice' })
    fs.writeFileSync(path.join(users, 'p9m-s', 'authorized_keys'), `${SHORT} a\u001b[2J\r${'b'.repeat(500)}\n`)
    const said = vi.spyOn(console, 'warn').mockImplementation(() => {})
    dropShortKeys()
    const line = String(said.mock.calls[0]?.[0])
    said.mockRestore()
    expect(line).toMatch(/\(a\[2J b+\)$/)
    expect(line.length).toBeLessThan(220)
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
  it('one more key, and the write fails half way: the keys given before stay, in both files', () => {
    sandbox('p9m-xfull', { 'p9m.ssh': 'true' }, EXTRA)
    writeAuthorizedKeys('p9m-xfull', [], users)
    const texts = () => ['ssh-extra-keys', 'authorized_keys'].map(f => fs.readFileSync(path.join(users, 'p9m-xfull', f), 'utf8'))
    const real = fs.writeSync
    let calls = 0
    const spy = vi.spyOn(fs, 'writeSync').mockImplementation(((fd: number, data: Buffer, at: number, length: number, position: number) => {
      if (++calls === 2) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
      return real(fd, data, at, calls === 1 ? 20 : length, position)
    }) as never)
    try { expect(() => addSandboxKey('p9m-xfull', KEY, [], users)).toThrow('ENOSPC') } finally { spy.mockRestore() }
    expect(texts()).toEqual([`${EXTRA}\n`, `${EXTRA}\n`])
    expect(addSandboxKey('p9m-xfull', KEY, [], users)).toEqual({ added: true })
    expect(texts()[1]).toContain(LINE)
  })
  // Emptied first, a full disk would shut the owner out until the next change of their keys
  it.each([['longer', ''], ['shorter', 'old key\n'.repeat(40)]])('a write that fails half way (a full disk), the new text %s: the old keys stay, in the same file, but for one that is being removed', (_, gone) => {
    const stays = `${LINE} laptop\n`, old = gone + stays
    sandbox('p9m-full', { 'p9m.ssh': 'true' })
    const f = path.join(users, 'p9m-full', 'authorized_keys')
    fs.writeFileSync(f, old)
    const ino = fs.statSync(f).ino, real = fs.writeSync
    let calls = 0
    const spy = vi.spyOn(fs, 'writeSync').mockImplementation(((fd: number, data: Buffer, at: number, length: number, position: number) => {
      if (++calls === 2) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
      return real(fd, data, at, calls === 1 ? 20 : length, position)
    }) as never)
    const keys = [`${LINE} laptop`, `${EXTRA} new`]
    try { expect(() => writeAuthorizedKeys('p9m-full', keys, users)).toThrow('ENOSPC') } finally { spy.mockRestore() }
    expect([fs.readFileSync(f, 'utf8'), fs.statSync(f).ino]).toEqual([stays, ino])
    writeAuthorizedKeys('p9m-full', keys, users)
    expect([fs.readFileSync(f, 'utf8'), fs.statSync(f).ino]).toEqual([`${stays}${EXTRA} new\n`, ino])
  })
  it('a disk that takes nothing at all: the log says that a removed key may still open the sandbox', () => {
    sandbox('p9m-dead', { 'p9m.ssh': 'true' })
    fs.writeFileSync(path.join(users, 'p9m-dead', 'authorized_keys'), 'old key\n')
    const spy = vi.spyOn(fs, 'writeSync').mockImplementation(() => { throw new Error('EIO') })
    const cut = vi.spyOn(fs, 'ftruncateSync').mockImplementation(() => { throw new Error('EIO') })
    const said = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(() => writeAuthorizedKeys('p9m-dead', [`${LINE} laptop`], users)).toThrow('EIO')
      expect(said.mock.calls.join()).toMatch(/p9m-dead\/authorized_keys.*a removed key may still open the sandbox/)
    } finally { for (const s of [spy, cut, said]) s.mockRestore() }
  })
  it('one more key, in ssh-extra-keys but not in authorized_keys (that write failed): the next try puts it there', () => {
    sandbox('p9m-again', { 'p9m.ssh': 'true' }, EXTRA)
    const f = path.join(users, 'p9m-again', 'authorized_keys')
    fs.mkdirSync(f)
    expect(() => addSandboxKey('p9m-again', KEY, [], users)).toThrow()
    fs.rmdirSync(f)
    expect(addSandboxKey('p9m-again', KEY, [], users)).toEqual({ added: false })
    expect(fs.readFileSync(f, 'utf8')).toContain(LINE)
    expect(fs.readFileSync(path.join(users, 'p9m-again', 'ssh-extra-keys'), 'utf8').split(LINE)).toHaveLength(2)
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
