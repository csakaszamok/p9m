import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-egress-state-'))
vi.stubEnv('SANDBOXES_DIR', root)
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))
afterEach(() => { vi.restoreAllMocks() })

const { stateOf, forCopy, EGRESS_FILE } = await import('../../../services/egress/state')
const { writeState } = await import('../../../services/executor/egressFiles')
const { forgetSandboxDir } = await import('../../../services/sandboxPaths')

const dir = path.join(root, 'admin', 'p9m-a')
const file = path.join(dir, EGRESS_FILE)
const CLOSED = { mode: 'block', baseList: false, gateway: true, entries: [] }
const user = (host: string, over = {}) => ({ host, by: 'alice@x', role: 'user' as const, at: '2026-12-01T00:00:00.000Z', ...over })
const admin = (host: string, over = {}) => ({ host, by: 'admin', role: 'admin' as const, at: '2026-12-01T00:00:00.000Z', ...over })

beforeEach(() => {
  fs.rmSync(path.join(root, 'admin'), { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'docker-compose.yml'), 'services: {}\n')
  forgetSandboxDir()
})

describe('stateOf and writeState', () => {
  it('null without a file, and for a sandbox that is not there', () => {
    expect(stateOf('p9m-a')).toBeNull()
    expect(stateOf('p9m-none')).toBeNull()
    expect(stateOf('../etc')).toBeNull()
  })
  it('round trip', () => {
    const s = { mode: 'monitor' as const, privateOpen: true as const, baseList: true, gateway: true, entries: [user('example.com'), admin('10.0.0.0/8', { port: 5432 })] }
    writeState('p9m-a', s)
    expect(stateOf('p9m-a')).toEqual(s)
  })
  it.runIf(process.platform !== 'win32')('writes it 0640: the web reads it as its group', () => {
    writeState('p9m-a', { mode: 'block', baseList: true, gateway: true, entries: [] })
    expect(fs.statSync(file).mode & 0o777).toBe(0o640)
  })
  it('drops entries past their until', () => {
    const past = new Date(Date.now() - 1000).toISOString(), later = new Date(Date.now() + 3600_000).toISOString()
    writeState('p9m-a', { mode: 'block', baseList: true, gateway: true, entries: [user('old.com', { until: past }), user('new.com', { until: later })] })
    expect(stateOf('p9m-a')!.entries.map(e => e.host)).toEqual(['new.com'])
  })
  it('refuses to write an entry that is not one, or a sandbox that is not there', () => {
    const ok = { mode: 'block' as const, baseList: true, gateway: true }
    expect(() => writeState('p9m-a', { ...ok, entries: [user('a b')] })).toThrow(/a b/)
    expect(() => writeState('p9m-a', { ...ok, entries: [user('0.0.0.0/0')] })).toThrow()
    expect(() => writeState('p9m-a', { ...ok, entries: Array.from({ length: 1001 }, (_, i) => user(`h${i}.com`)) })).toThrow()
    expect(() => writeState('p9m-none', { ...ok, entries: [] })).toThrow()
  })
  it('ping entries: an admin\'s, to a name, *.name or one address, without a port', () => {
    const ok = { mode: 'block' as const, baseList: true, gateway: true }
    const ping = { ping: true as const }
    const s = { ...ok, entries: [admin('Prog.HU.', ping), admin('*.example.com', ping), admin('1.1.1.1', { ...ping, until: new Date(Date.now() + 3600_000).toISOString() }), admin('prog.hu')] }
    writeState('p9m-a', s)
    expect(stateOf('p9m-a')!.entries).toEqual([{ ...s.entries[0], host: 'prog.hu' }, s.entries[1], s.entries[2], s.entries[3]])
    for (const bad of [user('prog.hu', ping), admin('prog.hu', { ...ping, port: 443 }), admin('1.1.1.0/24', ping), admin('prog.hu', { ping: false }), admin('prog.hu', { ping: 'yes' })]) {
      expect(() => writeState('p9m-a', { ...ok, entries: [bad as never] }), JSON.stringify(bad)).toThrow()
    }
  })
  it('garbage → the closed state, and a log line', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    fs.writeFileSync(file, 'not json')
    expect(stateOf('p9m-a')).toEqual(CLOSED)
    fs.writeFileSync(file, JSON.stringify({ mode: 'open', baseList: true, gateway: true, entries: [] }))
    expect(stateOf('p9m-a')).toEqual(CLOSED)
    fs.writeFileSync(file, JSON.stringify({ mode: 'monitor', baseList: true, gateway: false, entries: [{ host: 'x y', by: 'a', role: 'user', at: '' }] }))
    expect(stateOf('p9m-a')).toEqual(CLOSED)
    expect(log).toHaveBeenCalledTimes(3)
    log.mockRestore()
  })
  it('a file that cannot be looked at (not missing) → the closed state', () => {
    writeState('p9m-a', { mode: 'monitor', baseList: true, gateway: true, entries: [] })
    const real = fs.lstatSync
    const lstat = vi.spyOn(fs, 'lstatSync').mockImplementation(((p: fs.PathLike, o?: fs.StatSyncOptions) => {
      if (String(p).endsWith(EGRESS_FILE)) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
      return real(p, o)
    }) as typeof fs.lstatSync)
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(stateOf('p9m-a')).toEqual(CLOSED)
    lstat.mockRestore()
    log.mockRestore()
  })
  it('a file grown too large → the closed state', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    fs.writeFileSync(file, JSON.stringify({ mode: 'monitor', baseList: true, gateway: false, entries: [], pad: 'x'.repeat(2 * 1024 * 1024) }))
    expect(stateOf('p9m-a')).toEqual(CLOSED)
    log.mockRestore()
  })
  it('sees a change made behind its back (a restore)', () => {
    writeState('p9m-a', { mode: 'block', baseList: true, gateway: true, entries: [] })
    expect(stateOf('p9m-a')!.mode).toBe('block')
    fs.writeFileSync(file, JSON.stringify({ mode: 'monitor', baseList: true, gateway: true, entries: [] }) + '   ')
    expect(stateOf('p9m-a')!.mode).toBe('monitor')
  })
  it.runIf(process.platform !== 'win32')('a symlink → the closed state, and its target is not read', () => {
    const other = path.join(root, 'other.json')
    fs.writeFileSync(other, JSON.stringify({ mode: 'monitor', baseList: true, gateway: true, entries: [] }))
    fs.symlinkSync(other, file)
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(stateOf('p9m-a')).toEqual(CLOSED)
    log.mockRestore()
  })
})

describe('forCopy', () => {
  it('leaves out private open, the admin\'s entries and No gateway', () => {
    const s = { mode: 'monitor' as const, privateOpen: true as const, baseList: false, gateway: false, entries: [user('example.com'), admin('10.0.0.5'), admin('db.corp.example')] }
    expect(forCopy(s, { mayMonitor: true, newMode: 'block' })).toEqual({ mode: 'monitor', baseList: false, gateway: true, entries: [user('example.com')] })
    expect(s.entries).toHaveLength(3)
  })
  // M1 (ruling 27): an owner the admin keeps out of monitor mode does not get it through a copy or a restore as new
  it("monitor only where the new owner may use it; else the admin's mode for new sandboxes", () => {
    const s = { mode: 'monitor' as const, baseList: true, gateway: true, entries: [] }
    expect(forCopy(s, { mayMonitor: false, newMode: 'block' }).mode).toBe('block')
    expect(forCopy(s, { mayMonitor: false, newMode: 'monitor' }).mode).toBe('monitor')
    expect(forCopy(s, { mayMonitor: true, newMode: 'block' }).mode).toBe('monitor')
    expect(forCopy({ ...s, mode: 'block' }, { mayMonitor: true, newMode: 'monitor' }).mode).toBe('block')
  })
})
