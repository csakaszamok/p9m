import { describe, it, expect, beforeEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { createdCompose, rewritten } from '../helpers/createdCompose'
import { identityOf } from '../../services/sandboxIdentity'
import { ownerDirName, ownerOfSandbox, listSandboxDirs, entriesIn, sandboxDir, sandboxParent, newSandboxDir, archiveRoot, forgetSandboxDir } from '../../services/sandboxPaths'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-sp-')).replace(/\\/g, '/')
const put = (dir: string, owner?: string) => {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(`${dir}/docker-compose.yml`, owner ? `services:\n  sandbox:\n    labels:\n      p9m.owner: ${owner}\n` : 'services: {}\n')
}

// Where sandboxes sat before opt/sandboxes/<owner>/<name> (opt/users): not looked at any more
let OLD_USERS = ''

beforeEach(() => {
  process.env.SANDBOXES_DIR = tmp(); process.env.ARCHIVE_DIR = tmp(); OLD_USERS = tmp()
  forgetSandboxDir()
})

describe('ownerDirName', () => {
  it('keeps an e-mail, lower-cases, replaces anything unsafe', () => {
    expect(ownerDirName('admin')).toBe('admin')
    expect(ownerDirName('Jane.Doe@Example.com')).toBe('jane.doe@example.com')
    expect(ownerDirName('a/b c')).toBe('a_b_c')
    for (const bad of ['', '.', '..']) expect(ownerDirName(bad)).toBe('_')
  })
})

it("a compose file read while it is being written: not taken for the admin's from then on", () => {
  const dir = `${process.env.SANDBOXES_DIR}/ann@x.test/p9m-half`
  put(dir, 'ann@x.test')
  fs.writeFileSync(`${dir}/docker-compose.yml`, '')
  expect(ownerOfSandbox('p9m-half')).toBe('admin')
  put(dir, 'ann@x.test')
  expect(ownerOfSandbox('p9m-half')).toBe('ann@x.test')
})

describe('the owner in a compose file', () => {
  it('reads the p9m.owner label only, admin without one', () => {
    expect(identityOf('      p9m.owner: "a@b.c"\n').owner).toBe('a@b.c')
    expect(identityOf('      p9m.owner: bob\n').owner).toBe('bob')
    expect(identityOf('      leander.owner: bob\n').owner).toBe('admin')
    expect(identityOf('services: {}').owner).toBe('admin')
  })
  it('a $, which the create writes as $$, is one again: an$n and an$$n are two people', () => {
    for (const owner of ['an$n@x.test', 'an$$n@x.test', 'an$$$n@x.test']) {
      const text = createdCompose('p9m-shop', owner, '2026-12-22T10:00:00.000Z')
      for (const t of [text, rewritten(text)]) expect(identityOf(t).owner).toBe(owner)
    }
  })
})

describe('listSandboxDirs / sandboxDir', () => {
  it('lists the per-owner layout only', () => {
    put(`${process.env.SANDBOXES_DIR}/a@b.c/p9m-new`, 'a@b.c')
    put(`${OLD_USERS}/p9m-old`, 'admin')
    expect(listSandboxDirs()).toEqual([{ name: 'p9m-new', owner: 'a@b.c', dir: `${process.env.SANDBOXES_DIR}/a@b.c/p9m-new` }])
    expect(sandboxDir('p9m-new')).toBe(`${process.env.SANDBOXES_DIR}/a@b.c/p9m-new`)
    expect(sandboxDir('p9m-old')).toBeNull()
    expect(sandboxDir('p9m-none')).toBeNull()
    expect(sandboxDir('../etc')).toBeNull()
  })
  it('sandboxParent, newSandboxDir, archiveRoot', () => {
    put(`${process.env.SANDBOXES_DIR}/admin/p9m-y`, 'admin')
    expect(sandboxParent('p9m-y')).toBe(`${process.env.SANDBOXES_DIR}/admin`)
    expect(sandboxParent('p9m-none')).toBe(process.env.SANDBOXES_DIR)
    expect(newSandboxDir('Bob', 'p9m-z')).toBe(`${process.env.SANDBOXES_DIR}/bob/p9m-z`)
    expect(archiveRoot('a@b.c')).toBe(`${process.env.ARCHIVE_DIR}/a@b.c`)
  })
})

describe('entriesIn', () => {
  it('without a directory: every sandbox; with one: the sandboxes in that directory (tests)', () => {
    put(`${process.env.SANDBOXES_DIR}/admin/p9m-a`, 'admin')
    const flat = tmp()
    put(`${flat}/p9m-f`, 'bob')
    fs.writeFileSync(`${flat}/stray-file`, '')
    expect(entriesIn().map(e => e.name)).toEqual(['p9m-a'])
    expect(entriesIn(flat)).toEqual([{ name: 'p9m-f', owner: 'bob', dir: `${flat}/p9m-f` }])
    expect(entriesIn('/nonexistent')).toEqual([])
  })
})

describe('review fixes', () => {
  it("reads an owner label with an apostrophe or quotes (JSON-quoted as written at create)", () => {
    expect(identityOf(`      p9m.owner: ${JSON.stringify("o'brien@x.com")}\n`).owner).toBe("o'brien@x.com")
    expect(identityOf(`      p9m.owner: ${JSON.stringify('a"b@x')}\n`).owner).toBe('a"b@x')
    expect(identityOf("      p9m.owner: 'it''s@x'\n").owner).toBe("it's@x")
  })
})
