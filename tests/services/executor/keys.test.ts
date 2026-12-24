import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-keys-'))
vi.stubEnv('ADMIN_TOKEN', 'admin-secret')
vi.stubEnv('SANDBOXES_DIR', path.join(root, 'sb'))
vi.stubEnv('SSH_KEYS_FILE', path.join(root, 'ssh-keys.json'))
vi.stubEnv('ACCESS_TOKENS_FILE', path.join(root, 'access-tokens.json'))
const { createInProcessExecutor } = await import('../../../services/executor/inProcess')
const { executor, setExecutorForTests } = await import('../../../services/executor')
const { forgetSandboxDir } = await import('../../../services/sandboxPaths')
const { copyConsent, copyHistory } = await import('../../../services/copyConsent')
const { addClaudeCodeKey, ownerKeysOf, refreshClaudeCodeKeys, refreshOwnerSandboxes, revokeTokenAndKeys, createKeyWatch } = await import('../../../services/sandboxKeys')
const { withLogin } = await import('../../../services/login/context')
const { addSshKey, listSshKeys, removeSshKey } = await import('../../../services/sshKeys')
const { takeToken } = await import('../../../services/tokens')
const { createCreatorToken } = await import('../../helpers/creatorToken')

const admin = { sub: 'admin', role: 'admin', via: 'admin-token' } as const
const alice = { sub: 'alice', role: 'user', via: 'session' } as const
const A = 'p9m-a'
/** The owner's keys as the login service signs them now */
const signedKeys = async (owner = 'alice') => (await ownerKeysOf(owner)).signed
const dir = path.join(root, 'sb', 'alice', A)
const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILQbLq+klAOn7bvdZ+bf7t83dWYc3AfKM/YVFsjF6tLa'
const KEY2 = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJ'
const keys = () => fs.readFileSync(path.join(dir, 'authorized_keys'), 'utf8')
const containerKeys = () => fs.readFileSync(path.join(dir, 'inner/claude-code/authorized_keys'), 'utf8')
const record = () => JSON.parse(fs.readFileSync(path.join(dir, 'claude-code-keys.json'), 'utf8')) as Record<string, string>

beforeEach(() => {
  setExecutorForTests(null)
  for (const f of ['ssh-keys.json', 'access-tokens.json']) fs.rmSync(path.join(root, f), { force: true })
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'docker-compose.yml'), 'services:\n  sandbox:\n    labels:\n      p9m.ssh: "true"\n      p9m.owner: "alice"\n')
})
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

describe('the operations', () => {
  it('sandbox.setAuthorizedKeys: the keys it is given and the sandbox\'s own; it never opens the users\' key store', async () => {
    addSshKey('alice', KEY, 'laptop')
    const ownerKeys = await signedKeys()
    fs.writeFileSync(path.join(dir, 'ssh-extra-keys'), `${KEY2} extra\n`)
    const read = vi.spyOn(fs, 'readFileSync')
    try {
      expect(await executor().call(admin, 'sandbox.setAuthorizedKeys', { name: A, ownerKeys })).toEqual({ count: 2 })
      expect(read.mock.calls.map(c => String(c[0])).filter(f => f.endsWith('ssh-keys.json'))).toEqual([])
    } finally { read.mockRestore() }
    expect(keys()).toBe(`${KEY} laptop\n${KEY2} extra\n`)
  })
  it("sandbox.setAuthorizedKeys and addExtraKey: another owner's keys, or some that nobody signed, are not written, not even for the admin", async () => {
    addSshKey('mallet', KEY2, 'mine')
    fs.writeFileSync(path.join(dir, 'authorized_keys'), 'as it was\n')
    for (const ownerKeys of [await signedKeys('mallet'), JSON.stringify({ owner: 'alice', lines: [KEY2] })]) {
      await expect(executor().call(admin, 'sandbox.setAuthorizedKeys', { name: A, ownerKeys })).rejects.toMatchObject({ status: 403 })
      await expect(executor().call(admin, 'sandbox.addExtraKey', { name: A, key: KEY, ownerKeys })).rejects.toMatchObject({ status: 403 })
    }
    expect(keys()).toBe('as it was\n')
    expect(fs.existsSync(path.join(dir, 'ssh-extra-keys'))).toBe(false)
  })
  it("an owner with a $ in the address (the file has it as $$): their keys get in, those of the one with $$ there do not", async () => {
    fs.writeFileSync(path.join(dir, 'docker-compose.yml'), 'services:\n  sandbox:\n    labels:\n      p9m.ssh: "true"\n      p9m.owner: "al$$ice"\n')
    forgetSandboxDir()
    addSshKey('al$ice', KEY, 'mine')
    addSshKey('al$$ice', KEY2, 'theirs')
    for (const owner of ['al$ice', 'al$$ice']) await refreshOwnerSandboxes(admin, owner)
    expect(keys()).toBe(`${KEY} mine\n`)
    forgetSandboxDir()
  })
  it("the first start: where the file's owner has $$, the owner's lines (an earlier release put another's there) go, once; no other sandbox is touched", async () => {
    vi.stubEnv('EXECUTOR_DATA_DIR', path.join(root, 'exec'))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    fs.mkdirSync(path.join(root, 'exec'), { recursive: true })
    const { rewriteDollarOwners } = await import('../../../services/executor/sshKeys')
    const dollar = path.join(root, 'sb', 'al__ice', 'p9m-d'), file = path.join(dollar, 'authorized_keys')
    fs.mkdirSync(dollar, { recursive: true })
    fs.writeFileSync(path.join(dollar, 'docker-compose.yml'), 'services:\n  sandbox:\n    labels:\n      p9m.ssh: "true"\n      p9m.owner: "al$$ice"\n')
    fs.writeFileSync(path.join(dollar, 'ssh-extra-keys'), `${KEY} extra\n`)
    fs.writeFileSync(file, `${KEY2} theirs\n${KEY} extra\n`)
    fs.writeFileSync(path.join(dir, 'authorized_keys'), 'as it was\n')
    forgetSandboxDir()
    const ino = fs.statSync(file).ino
    try {
      // One that fails is tried again at the next start
      const real = fs.openSync
      const write = vi.spyOn(fs, 'openSync').mockImplementation((f, flags, ...a) => { if (f === file && (Number(flags) & fs.constants.O_RDWR)) throw new Error('EIO'); return real(f, flags, ...a) })
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      rewriteDollarOwners()
      rewriteDollarOwners() // fails at the next one too
      expect(warn.mock.calls.join()).toMatch(/p9m-d.*EIO/)
      write.mockRestore(); warn.mockRestore()
      rewriteDollarOwners()
      expect(fs.readFileSync(file, 'utf8')).toBe(`${KEY} extra\n`)
      expect(fs.statSync(file).ino).toBe(ino) // the sandbox has this file mounted
      expect(keys()).toBe('as it was\n')
      // The right owner's, written since, stay
      addSshKey('al$ice', KEY2, 'mine')
      await refreshOwnerSandboxes(admin, 'al$ice')
      const after = fs.readFileSync(file, 'utf8')
      expect(after).toContain(' mine\n')
      rewriteDollarOwners()
      expect(fs.readFileSync(file, 'utf8')).toBe(after)
      // A record that is there and cannot be used is not the first time
      const done = path.join(root, 'exec', 'dollar-owners.json')
      const said = vi.spyOn(console, 'warn').mockImplementation(() => {})
      for (const damaged of ['', '{"left":[', '{}', '{"left":"p9m-d"}', 'null']) {
        fs.writeFileSync(done, damaged)
        said.mockClear()
        rewriteDollarOwners()
        expect(fs.readFileSync(file, 'utf8'), damaged).toBe(after)
        expect(fs.readFileSync(done, 'utf8')).toBe(damaged)
        expect(said.mock.calls.join(), damaged).toMatch(/dollar-owners\.json.*left as they are/)
      }
      fs.rmSync(done)
      fs.mkdirSync(done) // EISDIR to who reads it, and nothing can be put in its place
      rewriteDollarOwners()
      expect(fs.readFileSync(file, 'utf8')).toBe(after)
      fs.rmdirSync(done)
      // The first time, but it cannot be noted: every start would take them out again
      const rename = vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw new Error('ENOSPC') })
      said.mockClear()
      rewriteDollarOwners()
      rename.mockRestore()
      expect(fs.readFileSync(file, 'utf8')).toBe(after)
      expect(said.mock.calls.join()).toMatch(/p9m-d.*ENOSPC/)
      said.mockRestore()
    } finally { fs.rmSync(path.join(root, 'sb', 'al__ice'), { recursive: true, force: true }); forgetSandboxDir(); vi.mocked(console.log).mockRestore() }
  })
  it('sandbox.createGeneratedKey: after the keys there are, and it stays when they are written again', async () => {
    addSshKey('alice', KEY, 'one')
    await executor().call(admin, 'sandbox.setAuthorizedKeys', { name: A, ownerKeys: await signedKeys() })
    expect((await executor().call(admin, 'sandbox.createGeneratedKey', { name: A })).privateKey).toMatch(/^-----BEGIN OPENSSH PRIVATE KEY-----/)
    const before = keys()
    expect(before).toMatch(/^ssh-ed25519 \S+ one\nssh-ed25519 \S+ p9m-generated\n$/)
    await executor().call(admin, 'sandbox.setAuthorizedKeys', { name: A, ownerKeys: await signedKeys() })
    expect(keys()).toBe(before)
  })
  it('sandbox.generatedKey: the private key as it was made, null when there is none', async () => {
    expect(await executor().call(alice, 'sandbox.generatedKey', { name: A })).toBeNull()
    const made = await executor().call(alice, 'sandbox.createGeneratedKey', { name: A })
    expect(await executor().call(alice, 'sandbox.generatedKey', { name: A })).toEqual(made)
  })
  it('claudeCode.keys: the key of a token that is not among the live ones goes, from the record too', async () => {
    await executor().call(admin, 'claudeCode.keys', { name: A, add: { tokenId: 't1', key: KEY }, liveTokens: ['t1', 't2'] })
    expect(await executor().call(admin, 'claudeCode.keys', { name: A, add: { tokenId: 't2', key: KEY2 }, liveTokens: ['t1', 't2'] })).toEqual({ added: true, count: 2 })
    expect(await executor().call(admin, 'claudeCode.keys', { name: A, liveTokens: ['t1'] })).toEqual({ count: 1, removed: 1 })
    expect(record()).toEqual({ t1: KEY })
    expect(containerKeys()).toBe(`${KEY}\n`)
    expect(await executor().call(admin, 'claudeCode.keys', { name: A, liveTokens: ['t1'] })).toEqual({ count: 1, removed: 0 })
  })
  it('claudeCode.keys: a key only the container still has (the write ended after the record) goes, and counts as removed', async () => {
    await executor().call(admin, 'claudeCode.keys', { name: A, add: { tokenId: 't1', key: KEY }, liveTokens: ['t1'] })
    fs.writeFileSync(path.join(dir, 'claude-code-keys.json'), '{}')
    expect(await executor().call(admin, 'claudeCode.keys', { name: A, liveTokens: [] })).toEqual({ count: 0, removed: 1 })
    expect(containerKeys()).toBe('')
  })
  it('copyConsent.take: without the permission it needs, nothing is taken or recorded; with it, once', async () => {
    const boss = { sub: 'boss@x.test', role: 'admin', via: 'session' } as const
    const take = (more: { reason?: string; what?: string } = {}) => executor().call(boss, 'copyConsent.take', { name: A, ...more })
    expect(await take({ what: 'export' })).toEqual({ via: null })
    expect(copyHistory(A)).toEqual([])
    expect(await executor().call(alice, 'copyConsent.set', { name: A, grant: true })).toMatchObject({ by: 'alice' })
    // With a reason: it needs none, and leaves it
    expect(await take({ reason: 'left the company' })).toEqual({ via: 'no_consent' })
    expect(copyConsent(A)).not.toBeNull()
    expect(await take({ what: 'export' })).toEqual({ via: 'consent' })
    expect(await take()).toEqual({ via: null })
    // Who made it is the caller, and when is the executor's clock
    const at = expect.stringMatching(/^20\d\d-.*Z$/)
    expect(copyHistory(A)).toEqual([{ at, by: 'boss@x.test', via: 'consent', what: 'export' }, { at, by: 'boss@x.test', via: 'no_consent', reason: 'left the company' }])
    await executor().call(alice, 'copyConsent.set', { name: A, grant: true })
    expect(await executor().call(alice, 'copyConsent.set', { name: A, grant: false })).toBeNull()
    expect(copyConsent(A)).toBeNull()
  })
  it("copyConsent.take: an admin's own sandbox needs no permission, by the owner in the sandbox's own file", async () => {
    vi.stubEnv('OIDC_ADMIN_EMAILS', 'Alice, other@x.test')
    try { expect(await executor().call(admin, 'copyConsent.take', { name: A })).toEqual({ via: 'own' }) } finally { vi.stubEnv('OIDC_ADMIN_EMAILS', '') }
    expect(await executor().call(admin, 'copyConsent.take', { name: A })).toEqual({ via: null })
    expect(copyHistory(A).map(r => [r.by, r.via])).toEqual([['admin', 'own']])
  })
})

describe('the web: a list read before a key was taken away is never written after that', () => {
  /** An executor whose first call waits until it is let go */
  function slowFirst(): () => void {
    const real = createInProcessExecutor()
    let go!: () => void, first = true
    const gate = new Promise<void>(r => { go = r })
    setExecutorForTests({ ...real, call: async (...a: Parameters<typeof real.call>) => { if (first) { first = false; await gate } return real.call(...a) } } as typeof real)
    return go
  }
  it('an SSH key deleted while an older list is on its way', async () => {
    addSshKey('alice', KEY, 'laptop')
    const go = slowFirst()
    const older = refreshOwnerSandboxes(admin, 'alice')
    await new Promise(r => setTimeout(r, 5))
    removeSshKey(listSshKeys('alice')[0].id, 'alice')
    const newer = refreshOwnerSandboxes(admin, 'alice')
    go()
    await Promise.all([older, newer])
    expect(keys()).toBe('')
  })
  it('a token revoked while its key is on its way in', async () => {
    const { info } = createCreatorToken('alice', new Date(), [A])
    await refreshClaudeCodeKeys(admin, A)
    const go = slowFirst()
    const adding = addClaudeCodeKey(admin, A, info.id, KEY)
    await new Promise(r => setTimeout(r, 5))
    const revoking = withLogin({ authorization: 'Bearer admin-secret' }, () => revokeTokenAndKeys(admin, info.id))
    go()
    expect(await Promise.all([adding, revoking])).toEqual([{ added: true, count: 1 }, []])
    expect(containerKeys()).toBe('')
    expect(record()).toEqual({})
  })
  it('one that fails stops neither the next of its sandbox nor the answer', async () => {
    fs.mkdirSync(path.join(dir, 'authorized_keys'))
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    try { await refreshOwnerSandboxes(admin, 'alice') } finally { expect(errors).toHaveBeenCalledWith(expect.stringContaining(A)); errors.mockRestore() }
    fs.rmdirSync(path.join(dir, 'authorized_keys'))
    addSshKey('alice', KEY, 'laptop')
    await refreshOwnerSandboxes(admin, 'alice')
    expect(keys()).toBe(`${KEY} laptop\n`)
  })
})

const quiet = () => vi.spyOn(console, 'error').mockImplementation(() => {})
/** The executor answers nothing until it is let: a restart of it, a full disk */
function awayUntil(): () => void {
  const real = createInProcessExecutor()
  let away = true
  setExecutorForTests({ ...real, call: async (...a: Parameters<typeof real.call>) => { if (away) throw new Error('the executor is away'); return real.call(...a) } } as typeof real)
  return () => { away = false }
}

describe('a removed SSH key that is still in a sandbox', () => {
  /** Both keys in the sandbox, then the first is off the owner's list and nothing else has happened */
  async function removedFromTheListOnly(): Promise<void> {
    addSshKey('alice', KEY, 'laptop')
    addSshKey('alice', KEY2, 'desk')
    await refreshOwnerSandboxes(admin, 'alice')
    removeSshKey(listSshKeys('alice').find(k => k.name === 'laptop')!.id, 'alice')
  }
  const both = `${KEY} laptop\n${KEY2} desk\n`

  it('the executor is away as it is removed: the sandbox is named, and the next round takes the key out', async () => {
    const errors = quiet(), watch = createKeyWatch()
    await watch.runOnce()
    await removedFromTheListOnly()
    const back = awayUntil()
    try {
      expect(await refreshOwnerSandboxes(admin, 'alice')).toEqual([A])
      expect(keys()).toBe(both)
      await watch.runOnce()
      expect(keys()).toBe(both)
      back()
      await watch.runOnce()
      expect(keys()).toBe(`${KEY2} desk\n`)
    } finally { errors.mockRestore() }
  })
  it('the web ended between the list and the sandboxes: its next start takes the key out', async () => {
    await removedFromTheListOnly()
    expect(keys()).toBe(both)
    await createKeyWatch().runOnce()
    expect(keys()).toBe(`${KEY2} desk\n`)
  })
  it("the round keeps the sandbox's own keys, and adds none that is missing", async () => {
    fs.writeFileSync(path.join(dir, 'ssh-extra-keys'), `${KEY2} extra\n`)
    fs.writeFileSync(path.join(dir, 'authorized_keys'), `${KEY2} named otherwise\n`)
    addSshKey('alice', KEY, 'laptop')
    await createKeyWatch().runOnce()
    expect(keys()).toBe(`${KEY2} named otherwise\n`)
  })
  it('nothing to take out: the file is not written, and the answer says so', async () => {
    addSshKey('alice', KEY, 'laptop')
    await refreshOwnerSandboxes(admin, 'alice')
    const write = vi.spyOn(fs, 'ftruncateSync'), writes = vi.spyOn(fs, 'writeSync')
    try {
      expect(await executor().call(admin, 'sandbox.setAuthorizedKeys', { name: A, ownerKeys: await signedKeys(), onlyRemove: true })).toEqual({ count: 1, removed: 0 })
      expect([write.mock.calls.length, writes.mock.calls.length]).toEqual([0, 0])
    } finally { write.mockRestore(); writes.mockRestore() }
  })
  it('no authorized_keys: no key opens it, so nothing is made and nothing said', async () => {
    const errors = quiet()
    try {
      await createKeyWatch().runOnce()
      expect(errors).not.toHaveBeenCalled()
    } finally { errors.mockRestore() }
    expect(fs.existsSync(path.join(dir, 'authorized_keys'))).toBe(false)
  })
  it('it goes on failing: said once, tried each round; a sandbox deleted meanwhile is let go', async () => {
    const errors = quiet(), watch = createKeyWatch()
    await removedFromTheListOnly()
    awayUntil()
    try {
      for (let i = 0; i < 3; i++) await watch.runOnce()
      expect(errors.mock.calls.filter(c => String(c[0]).includes(A))).toHaveLength(1)
      fs.rmSync(dir, { recursive: true, force: true })
      forgetSandboxDir()
      await watch.runOnce()
      expect(errors.mock.calls.filter(c => String(c[0]).includes(A))).toHaveLength(1)
    } finally { errors.mockRestore() }
  })
})

describe("a revoked token's key that is still in a claude-code container", () => {
  const revoke = (id: string) => withLogin({ authorization: 'Bearer admin-secret' }, () => revokeTokenAndKeys(admin, id))
  /** Two computers' keys in the container */
  async function two() {
    const gone = createCreatorToken('alice', new Date(), [A]).info.id, stays = createCreatorToken('alice', new Date(), [A]).info.id
    await addClaudeCodeKey(admin, A, gone, KEY)
    await addClaudeCodeKey(admin, A, stays, KEY2)
    return { gone, stays }
  }
  const both = `${KEY}\n${KEY2}\n`

  it('the executor is away as it is revoked: the sandbox is named, and the next round takes the key out', async () => {
    const errors = quiet(), watch = createKeyWatch()
    await watch.runOnce()
    const { gone, stays } = await two(), back = awayUntil()
    try {
      expect(await revoke(gone)).toEqual([A])
      await watch.runOnce()
      expect(containerKeys()).toBe(both)
      expect(errors.mock.calls.filter(c => String(c[0]).includes(A))).toHaveLength(1)
      back()
      await watch.runOnce()
      expect(containerKeys()).toBe(`${KEY2}\n`)
      expect(record()).toEqual({ [stays]: KEY2 })
    } finally { errors.mockRestore() }
  })
  it('the web ended between the token and the containers: its next start takes the key out', async () => {
    const { gone } = await two()
    takeToken(gone)
    expect(containerKeys()).toBe(both)
    await createKeyWatch().runOnce()
    expect(containerKeys()).toBe(`${KEY2}\n`)
  })
  it('a sandbox deleted meanwhile is let go; one without a claude-code folder is not asked', async () => {
    const errors = quiet(), watch = createKeyWatch()
    const { gone } = await two()
    awayUntil()
    try {
      await revoke(gone)
      fs.rmSync(dir, { recursive: true, force: true })
      forgetSandboxDir()
      errors.mockClear()
      await watch.runOnce()
      expect(errors).not.toHaveBeenCalled()
    } finally { errors.mockRestore() }
  })
})
