import { describe, it, expect, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import yaml from 'js-yaml'
import { withBesideUsers } from '../../services/besideUsers'
import { composeCreate, composeStart, composeUp, composeUpService, type ComposeShell } from '../../services/compose'
import { BESIDE_NOW } from '../helpers/composeBodies'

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
})
