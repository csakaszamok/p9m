import { beforeEach, describe, it, expect, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import yaml from 'js-yaml'
import { withBesideUsers } from '../../services/besideUsers'
import { composeCreate, composeStart, composeUp, composeUpService, type ComposeShell } from '../../services/compose'
import { readNote, writeNote, type Note } from '../../services/egress/moveNote'
import { BESIDE_NOW } from '../helpers/composeBodies'

/** The project's containers, by service */
let there: string[] = []
vi.mock('../../services/docker', () => ({ projectContainers: vi.fn(async () => there.map(service => ({ service, state: 'exited', error: '' }))) }))
beforeEach(() => { there = [] })

const FRPS = { image: 'frps', container_name: 'p9m-a-frps' }, SOCAT = { image: 'socat', depends_on: ['frps'] }
const old = () => ({ services: { sandbox: { image: 'x', user: '5' }, frps: { ...FRPS }, socat: { ...SOCAT } } })
const now = { services: { sandbox: { image: 'x', user: '5' }, frps: { ...FRPS, ...BESIDE_NOW.frps }, socat: { ...SOCAT, ...BESIDE_NOW.socat } } }

describe('withBesideUsers', () => {
  it('gives frps and socat their user and rights, whatever they had; nothing else changes; then there is nothing to do', () => {
    const doc = old()
    Object.assign(doc.services.socat, { user: '0:0', cap_drop: [], security_opt: ['no-new-privileges:false'] })
    expect(withBesideUsers(doc.services)).toEqual(['frps', 'socat'])
    expect(doc).toEqual(now)
    expect(withBesideUsers(doc.services)).toEqual([])
  })
  it('each of the three is noticed on its own', () => {
    for (const key of ['user', 'cap_drop', 'security_opt']) {
      const doc = structuredClone(now) as { services: Record<string, Record<string, unknown>> }
      delete doc.services.frps[key]
      expect(withBesideUsers(doc.services), key).toEqual(['frps'])
      expect(doc).toEqual(now)
    }
  })
  it('only one of them; none there; no services', () => {
    const doc = old()
    expect(withBesideUsers(doc.services, 'socat')).toEqual(['socat'])
    expect(doc.services.frps).toEqual(FRPS)
    expect(withBesideUsers(old().services, 'sandbox')).toEqual([])
    for (const none of [{ sandbox: {} }, {}, null, undefined, 'x', { frps: null }]) expect(withBesideUsers(none)).toEqual([])
  })
})

describe("compose.ts: an earlier release's file, before containers are made from it", () => {
  const put = () => {
    const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-beside-')), 'p9m-a'), file = path.join(dir, 'docker-compose.yml')
    fs.mkdirSync(dir)
    fs.writeFileSync(file, yaml.dump(old()))
    return file
  }
  const read = (file: string) => yaml.load(fs.readFileSync(file, 'utf8')) as ReturnType<typeof old>
  /** What the file said at each command */
  const seen = (file: string) => { const at: unknown[] = []; return { at, exec: vi.fn(async (_: string) => { at.push(read(file)) }) } }

  it('up and up --no-start: both have it by then', async () => {
    const file = put(), at: unknown[] = []
    const sh: ComposeShell = {
      run: async () => { at.push(read(file)) }, start: async () => {}, containers: async () => new Map(),
      out: async () => { at.push(read(file)); return JSON.stringify({ name: 'p9m-a', services: { frps: {} } }) },
    }
    await composeUp(file, 'missing', sh)
    expect(at.length).toBeGreaterThan(1)
    for (const doc of at) expect(doc).toEqual(now)
    const other = put(), s = seen(other)
    await composeCreate(other, s.exec)
    expect(s.at).toEqual([now])
  })
  it('one service: only that one has it, as only its container is made', async () => {
    const file = put(), s = seen(file)
    await composeUpService(file, 'socat', true, s.exec)
    expect(s.at.at(-1)).toEqual({ services: { ...old().services, socat: now.services.socat } })
    const other = put(), before = fs.readFileSync(other, 'utf8')
    await composeUpService(other, 'sandbox', true, seen(other).exec)
    expect(fs.readFileSync(other, 'utf8')).toBe(before)
  })
  it('a start makes nothing: its file stays as its containers are', async () => {
    const file = put(), before = fs.readFileSync(file, 'utf8')
    await composeStart(file, seen(file).exec)
    expect(fs.readFileSync(file, 'utf8')).toBe(before)
  })
  it('a start Docker refuses, whose containers are all made anew: they have it by then', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const file = put(), at: Array<[string, unknown]> = []
    there = ['sandbox', 'frps', 'socat']
    await composeStart(file, async cmd => {
      at.push([cmd.split('" ')[1], read(file)])
      if (cmd.endsWith(' start')) throw new Error('failed to pre-register container with sysbox-fs: Container 2bdf already pre-registered: unknown')
    })
    expect(at).toEqual([['start', old()], ['up -d --force-recreate --pull never', now]])
    expect(readNote(path.dirname(file))).toBeNull()
    warn.mockRestore()
  })

  // Nothing else tells what a container was made from: the file is never newer than they are, unless a note says so
  describe('cut short', () => {
    const noteOf = (file: string) => readNote(path.dirname(file))
    const failing = async () => { throw new Error('docker says no') }
    const whole: Array<[string, (file: string, exec: () => Promise<void>) => Promise<void>]> = [
      ['up', (file, run) => composeUp(file, 'missing', { run, start: async () => {}, containers: async () => new Map(), out: failing })],
      ['up --no-start', (file, run) => composeCreate(file, run)],
      ['all made anew', (file, run) => composeStart(file, async cmd => { if (cmd.endsWith(' start')) throw new Error('already pre-registered'); await run() })],
    ]
    beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); return () => { vi.restoreAllMocks() } })

    it.each(whole)('%s: the old ones are noted before the file changes, and until it is done', async (_, make) => {
      const file = put(); there = ['sandbox', 'frps', 'socat']
      await expect(make(file, failing)).rejects.toThrow('docker says no')
      expect(read(file)).toEqual(now)
      expect(noteOf(file)).toEqual({ was: 'stopped', compose: yaml.dump(old()), daemon: null, egress: null, renew: ['frps', 'socat'] })
      // Its file made old again (a migration that put it back): then it works
      fs.writeFileSync(file, yaml.dump(old()))
      await composeCreate(file, async () => {})
      expect([read(file), noteOf(file)]).toEqual([now, null])
    })
    it.each(whole)('%s: no old container there, nothing to note', async (_, make) => {
      const file = put(); there = ['sandbox']
      await expect(make(file, failing)).rejects.toThrow('docker says no')
      expect([read(file), noteOf(file)]).toEqual([now, null])
    })
    it('what a renewal still had to make stays noted beside them', async () => {
      const file = put(); there = ['sandbox', 'frps', 'socat']
      const note: Note = { was: 'running', compose: yaml.dump(old()), daemon: null, egress: null, renew: ['egress', 'socat'] }
      writeNote(path.dirname(file), note)
      await expect(composeCreate(file, failing)).rejects.toThrow('docker says no')
      expect(noteOf(file)).toEqual({ ...note, renew: ['egress', 'socat', 'frps'] })
    })
    it('the note of a move, and one that cannot be read, are left as they are', async () => {
      const file = put(), dir = path.dirname(file); there = ['sandbox', 'frps', 'socat']
      const { renew: _, ...move }: Note = { was: 'running', compose: yaml.dump(old()), daemon: null, egress: null, renew: [] }
      writeNote(dir, move)
      await composeCreate(file, async () => {})
      expect([read(file), noteOf(file)]).toEqual([now, move])
      fs.writeFileSync(file, yaml.dump(old())); fs.writeFileSync(path.join(dir, 'egress-move.json'), '{')
      await composeCreate(file, async () => {})
      expect([read(file), fs.readFileSync(path.join(dir, 'egress-move.json'), 'utf8')]).toEqual([now, '{'])
    })
    it('one service: its file changes once the old container is gone', async () => {
      const file = put(), at: Array<[string, unknown]> = []
      await composeUpService(file, 'socat', true, async cmd => { at.push([cmd.split('" ')[1].split(' ')[0], read(file)]) })
      expect(at).toEqual([['rm', old()], ['up', { services: { ...old().services, socat: now.services.socat } }]])
      const other = put()
      await expect(composeUpService(other, 'socat', true, failing)).rejects.toThrow('docker says no')
      expect(read(other)).toEqual(old())
    })
  })
})
