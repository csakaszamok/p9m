import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import yaml from 'js-yaml'
import { createdCompose, rewritten, RUNTIMES } from '../helpers/createdCompose'

const docker = vi.hoisted(() => ({ list: [] as unknown[] }))
vi.mock('../../services/dockerClient', () => ({ dockerode: () => ({ listContainers: async () => docker.list, listNetworks: async () => [] }) }))

import { sandboxesFor } from '../../services/backup/access'
import { forgetContainerList } from '../../services/containerList'
import { deepSleepMeta } from '../../services/deepSleeping'
import { listManagedContainers } from '../../services/docker'
import { listSandboxes, sandboxStates } from '../../services/executor/list'
import { refuseOthersName, startNameOwners } from '../../services/executor/nameOwners'
import { getOwnedMeta } from '../../services/access'
import { sandboxOfOwner, stillTheOne } from '../../services/projectLink'
import { identityOf, NOBODY, withIdentity } from '../../services/sandboxIdentity'
import { forgetSandboxDir, ownerOfSandbox } from '../../services/sandboxPaths'
import { sandboxOwner, whichSandbox } from '../../services/sandboxSsh'
import { archivedOwners } from '../../services/executor/archived'

const MADE = '2026-12-23T08:00:00.000Z', GIVEN_AT = '2026-12-23T10:00:00.000Z'
const NAME = 'p9m-a1b2c3', BOB = 'bo$b@x.test'

describe('the text', () => {
  const made = createdCompose(NAME, NOBODY, MADE)

  it.each(['a@b.c', 'a$b@c.d', 'a$$b@c.d', "o'neil@x.y", 'a"b@x.y', 'admin'])('withIdentity then identityOf gives back %s', owner => {
    const text = withIdentity(made, { owner, createdAt: GIVEN_AT })
    expect(identityOf(text)).toEqual({ owner, createdAt: GIVEN_AT })
    // As a change of its limits or its sleep times leaves it
    expect(identityOf(rewritten(text))).toEqual({ owner, createdAt: GIVEN_AT })
    expect(identityOf(text.replaceAll('\n', '\r\n'))).toEqual({ owner, createdAt: GIVEN_AT })
    // Compose reads $$ as $: no variable is looked for
    expect((yaml.load(text) as { 'x-p9m': unknown })['x-p9m']).toEqual({ owner: owner.replaceAll('$', '$$$$'), created_at: GIVEN_AT })
  })
  it('without the block: the labels, as today, for the file of every runtime', () => {
    for (const runtime of RUNTIMES) {
      const text = createdCompose(NAME, 'a$b@c.d', MADE, runtime)
      for (const t of [text, rewritten(text)]) expect(identityOf(t)).toEqual({ owner: 'a$b@c.d', createdAt: MADE })
    }
    expect(identityOf(made)).toEqual({ owner: NOBODY, createdAt: MADE })
    expect(identityOf('services: {}')).toEqual({ owner: 'admin', createdAt: '' })
  })
  it('written twice: there once, and every other byte as it was', () => {
    const once = withIdentity(made, { owner: 'eve@x.test', createdAt: MADE }), twice = withIdentity(once, { owner: BOB, createdAt: GIVEN_AT })
    expect(twice.match(/x-p9m:/g)).toHaveLength(1)
    expect(identityOf(twice)).toEqual({ owner: BOB, createdAt: GIVEN_AT })
    expect(twice.endsWith(made)).toBe(true)
    // Also in a file rewritten since
    const later = withIdentity(rewritten(once), { owner: BOB, createdAt: GIVEN_AT })
    expect(yaml.load(later)).toEqual(yaml.load(twice))
  })
  it('only the block at the top level counts, not one inside a text of a service', () => {
    const text = `${made}x-other:\n  text: |\n    x-p9m:\n      owner: eve@x.test\n`
    expect(identityOf(text).owner).toBe(NOBODY)
    expect(identityOf(withIdentity(text, { owner: BOB, createdAt: MADE })).owner).toBe(BOB)
  })
})

describe('a sandbox that was given', () => {
  let root = ''
  const label = { Id: '1', Names: [`/${NAME}`], State: 'running', Status: 'Up 1 minute', Labels: { 'p9m.managed': 'true', 'p9m.name': NAME, 'p9m.owner': NOBODY, 'p9m.created_at': MADE } }
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-identity-')).replace(/\\/g, '/')
    vi.stubEnv('SANDBOXES_DIR', `${root}/sandboxes`)
    vi.stubEnv('ARCHIVE_DIR', `${root}/archive`)
    vi.stubEnv('EXECUTOR_DATA_DIR', `${root}/executor`)
    fs.mkdirSync(`${root}/sandboxes/Pool/${NAME}`, { recursive: true })
    fs.mkdirSync(`${root}/executor`)
    fs.writeFileSync(`${root}/sandboxes/Pool/${NAME}/docker-compose.yml`, withIdentity(createdCompose(NAME, NOBODY, MADE), { owner: BOB, createdAt: GIVEN_AT }))
    docker.list = [label]
    forgetSandboxDir(); forgetContainerList()
  })
  afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }) })

  it("the list has the owner and time of the file when Docker's label says p9m-pool", async () => {
    expect(await listManagedContainers()).toMatchObject([{ name: NAME, owner: BOB, created_at: GIVEN_AT, status: 'running' }])
    expect(await sandboxStates()).toMatchObject([{ owner: BOB }]) // what limits count, and a backup's manifest has
    // One without a folder: as Docker has it
    docker.list = [{ ...label, Id: '2', Labels: { ...label.Labels, 'p9m.name': 'p9m-left', 'p9m.owner': 'ann@x.test' } }]
    forgetContainerList()
    expect((await listManagedContainers())).toMatchObject([{ name: 'p9m-left', owner: 'ann@x.test', created_at: MADE }])
  })
  it('a list reads a compose file again only when it has changed; the marker is looked at each time', async () => {
    const file = `${root}/sandboxes/Pool/${NAME}/docker-compose.yml`, marker = `${root}/sandboxes/Pool/${NAME}/pool.json`
    const read = vi.spyOn(fs, 'readFileSync'), reads = () => read.mock.calls.filter(c => String(c[0]) === file).length
    try {
      for (let i = 0; i < 5; i++) expect(await listManagedContainers()).toMatchObject([{ owner: BOB }])
      expect(reads()).toBe(1)
      fs.writeFileSync(marker, '{}')
      expect(await listManagedContainers()).toEqual([])
      fs.rmSync(marker)
      expect(await listManagedContainers()).toMatchObject([{ owner: BOB }])
      expect(reads()).toBe(1)
      // Written anew beside it and renamed, with the same size and time: another inode
      const { mtime, atime } = fs.statSync(file)
      fs.writeFileSync(`${file}.new`, fs.readFileSync(file, 'utf8').replace('T10:00:00', 'T11:00:00'))
      fs.utimesSync(`${file}.new`, atime, mtime)
      fs.renameSync(`${file}.new`, file)
      expect(await listManagedContainers()).toMatchObject([{ owner: BOB, created_at: '2026-12-23T11:00:00.000Z' }])
    } finally { read.mockRestore() }
  })
  it('containers without a folder: the folders are looked through once a list, not once each', async () => {
    docker.list = [label, ...Array.from({ length: 20 }, (_, i) => ({ ...label, Id: `x${i}`, Labels: { ...label.Labels, 'p9m.name': `p9m-left${i}`, 'p9m.owner': 'ann@x.test' } }))]
    const read = vi.spyOn(fs, 'readdirSync')
    try {
      expect(await listManagedContainers()).toHaveLength(21)
      expect(read.mock.calls.filter(c => String(c[0]) === `${root}/sandboxes`)).toHaveLength(1)
    } finally { read.mockRestore() }
  })
  it('deep sleep names its owner', async () => {
    docker.list = []
    expect(deepSleepMeta(NAME)).toMatchObject({ owner: BOB, created_at: GIVEN_AT, status: 'deep_sleep' })
    expect(await listSandboxes(NAME)).toMatchObject([{ owner: BOB }])
  })
  it('its SSH keys and its project link are its owner\'s', () => {
    expect(sandboxOwner(NAME)).toBe(BOB)
    expect(whichSandbox(NAME)).toEqual({ owner: BOB, created: GIVEN_AT })
    expect(sandboxOfOwner(NAME, BOB)).not.toBeNull()
    expect(sandboxOfOwner(NAME, NOBODY)).toBeNull()
    expect(stillTheOne(NAME, { owner: BOB, created: GIVEN_AT })).toBe(true)
  })
  it('while it is nobody\'s there is none of either', () => {
    fs.writeFileSync(`${root}/sandboxes/Pool/${NAME}/pool.json`, '{}')
    expect(sandboxOwner(NAME)).toBeNull()
    expect(whichSandbox(NAME)).toBeNull()
  })
  it('a backup, a restore of it and a copy (which asks the API) name its owner', async () => {
    const of = (sub: string) => sandboxesFor({ kind: 'session', sub }).map(e => [e.name, e.owner])
    expect(of(BOB)).toEqual([[NAME, BOB]])
    expect(of(NOBODY)).toEqual([])
    expect((await getOwnedMeta({ sub: BOB, role: 'user', via: 'session' }, NAME)).owner).toBe(BOB)
  })
  it('its name is its owner\'s, and so is its archive', async () => {
    startNameOwners()
    expect(() => refuseOthersName('a1b2c3', BOB)).not.toThrow()
    expect(() => refuseOthersName('a1b2c3', 'eve@x.test')).toThrow(/another user/)
    const entry = `${root}/archive/bo_b@x.test/${NAME}-x`
    fs.mkdirSync(`${entry}/config`, { recursive: true })
    fs.writeFileSync(`${entry}/manifest.json`, '{}')
    fs.copyFileSync(`${root}/sandboxes/Pool/${NAME}/docker-compose.yml`, `${entry}/config/docker-compose.yml`)
    expect(await archivedOwners(`${root}/archive`)).toEqual([BOB])
    expect(ownerOfSandbox(NAME)).toBe(BOB)
  })
})

it('no other source file reads the labels p9m.owner and p9m.created_at', () => {
  const top = path.join(__dirname, '../..')
  const files = ['services', 'routes', 'scripts', 'ui'].flatMap(d => fs.readdirSync(path.join(top, d), { recursive: true }).map(f => `${d}/${String(f).replace(/\\/g, '/')}`)).filter(f => /\.(ts|mjs|js)$/.test(f))
  const reads = /p9m(\\*\.)(owner|created_at)\b|readLabel\([^\n]*['"](owner|created_at)['"]\)|labelKey\(['"](owner|created_at)['"]\)/
  expect([...files, 'server.ts'].filter(f => reads.test(fs.readFileSync(path.join(top, f), 'utf8')))).toEqual(['services/sandboxIdentity.ts'])
})
