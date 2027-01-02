import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { beforeEach, expect, it } from 'vitest'
import { fileVault } from '../../../services/keys/vault'

let dir: string, file: string, key: string
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-vault-'))
  file = path.join(dir, 'keys.bin')
  key = path.join(dir, 'master.key')
})

it('what was written is read by a later run, and is not in the file as text', () => {
  const v = fileVault(file, key)
  expect(v.read()).toBe(null)
  v.write({ token: 'very-secret-words' })
  expect(fileVault(file, key).read()).toEqual({ token: 'very-secret-words' })
  expect(fs.readFileSync(file).toString('latin1')).not.toContain('secret')
  if (process.platform !== 'win32') expect([file, key].map(f => fs.statSync(f).mode & 0o777)).toEqual([0o600, 0o600])
})
it('the same keys never make the same file twice', () => {
  const v = fileVault(file, key)
  v.write(1)
  const one = fs.readFileSync(file)
  v.write(1)
  expect(fs.readFileSync(file).equals(one)).toBe(false)
})
it('the key is gone: it says so, makes no new one and leaves the file', () => {
  fileVault(file, key).write({ a: 1 })
  const was = fs.readFileSync(file)
  fs.rmSync(key)
  expect(() => fileVault(file, key)).toThrow(/master\.key, which opens it, is not/)
  expect([fs.existsSync(key), fs.readFileSync(file).equals(was)]).toEqual([false, true])
})
it('one changed byte, or another key: it does not open', () => {
  fileVault(file, key).write({ a: 1 })
  const was = fs.readFileSync(file), bad = Buffer.from(was)
  bad[bad.length - 1] ^= 1
  fs.writeFileSync(file, bad)
  expect(() => fileVault(file, key).read()).toThrow(/does not open/)
  fs.writeFileSync(file, was)
  fs.writeFileSync(key, Buffer.alloc(32))
  expect(() => fileVault(file, key).read()).toThrow(/does not open/)
  fs.writeFileSync(file, 'something else')
  expect(() => fileVault(file, key).read()).toThrow(/not of this version/)
})
