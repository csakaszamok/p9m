import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-egress-seen-'))
const seenDir = path.join(root, 'egress')
vi.stubEnv('SANDBOXES_DIR', path.join(root, 'sandboxes'))
vi.stubEnv('EGRESS_SETTINGS_FILE', path.join(root, 'egress.json'))
vi.stubEnv('EGRESS_SEEN_DIR', seenDir)
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

type Seen = typeof import('../../../services/egress/seen')
let seen: Seen
const { writeState } = await import('../../../services/egress/state')
const { forgetSandboxDir } = await import('../../../services/sandboxPaths')

const S = 'p9m-a'
const file = path.join(seenDir, `${S}.json`)
const sbx = path.join(root, 'sandboxes', 'admin', S)
const HOUR = 3600_000, DAY = 24 * HOUR

beforeEach(async () => {
  vi.useRealTimers()
  fs.rmSync(seenDir, { recursive: true, force: true })
  fs.rmSync(path.join(root, 'sandboxes'), { recursive: true, force: true })
  fs.mkdirSync(sbx, { recursive: true })
  fs.writeFileSync(path.join(sbx, 'docker-compose.yml'), 'services: {}\n')
  forgetSandboxDir()
  writeState(S, { mode: 'block', baseList: false, gateway: true, entries: [] })
  vi.resetModules()
  seen = await import('../../../services/egress/seen')
})
afterEach(() => vi.useRealTimers())

const hosts = (name = S) => seen.waitingOf(name).map(w => w.port ? `${w.host}:${w.port}` : w.host)

describe('the waiting list', () => {
  it('notes a refusal once per host and port, counting', () => {
    seen.noteRefused(S, { host: 'a.example.com' }, 'not-allowed')
    seen.noteRefused(S, { host: 'a.example.com' }, 'not-allowed')
    seen.noteRefused(S, { host: 'a.example.com', port: 8443 }, 'not-allowed')
    seen.noteRefused(S, { host: '10.2.0.15', port: 5432 }, 'private')
    expect(seen.waitingOf(S)).toEqual(expect.arrayContaining([
      expect.objectContaining({ host: 'a.example.com', count: 2, needs: 'owner' }),
      expect.objectContaining({ host: 'a.example.com', port: 8443, count: 1 }),
      expect.objectContaining({ host: '10.2.0.15', port: 5432, needs: 'admin' }),
    ]))
    expect(seen.waitingOf(S)).toHaveLength(3)
  })
  it('a never refusal is not waiting: nobody can allow it; nor a mismatch: its name is allowed already', () => {
    seen.noteRefused(S, { host: 'evil.com' }, 'never')
    seen.noteRefused(S, { host: 'cdn.example.com', port: 443 }, 'mismatch')
    expect(seen.waitingOf(S)).toEqual([])
  })
  it('ignores what is not a host', () => {
    seen.noteRefused(S, { host: 'a b' }, 'not-allowed')
    seen.noteRefused(S, { host: 'x'.repeat(300) + '.com' }, 'not-allowed')
    seen.noteRefused(S, { host: 'a.com', port: 70000 }, 'not-allowed')
    seen.noteRefused('../etc', { host: 'a.com' }, 'not-allowed')
    expect(seen.waitingOf(S)).toEqual([])
    expect(seen.waitingOf('../etc')).toEqual([])
  })
  it('10 000 different names: at most 200 lines, the file under 1 MB, under a second in all', () => {
    const t0 = performance.now()
    for (let i = 0; i < 10_000; i++) {
      seen.noteRefused(S, { host: `n${i}.site${i}.com` }, 'not-allowed')
      seen.rememberNames(S, `n${i}.site${i}.com`, [`198.51.${(i >> 8) & 255}.${i & 255}`])
      seen.noteConnection(S, { host: `n${i}.site${i}.com`, port: 443, sent: 10, received: 20 })
    }
    seen.flushSeen()
    const ms = performance.now() - t0
    expect(seen.waitingOf(S)).toHaveLength(200)
    expect(hosts()[0]).toBe('n9999.site9999.com') // the newest stay
    expect(fs.statSync(file).size).toBeLessThan(1024 * 1024)
    expect(ms).toBeLessThan(1000)
  })
  it('more than 20 names under the same last two labels fold into one line', () => {
    for (let i = 0; i < 20; i++) seen.noteRefused(S, { host: `h${i}.x.example` }, 'not-allowed')
    expect(seen.waitingOf(S)).toHaveLength(20)
    seen.noteRefused(S, { host: 'h20.x.example' }, 'not-allowed')
    expect(seen.waitingOf(S)).toEqual([expect.objectContaining({ host: '*.x.example', folded: 21, count: 21 })])
    seen.noteRefused(S, { host: 'deep.h99.x.example', port: 8080 }, 'not-allowed')
    expect(seen.waitingOf(S)).toEqual([expect.objectContaining({ host: '*.x.example', folded: 22, count: 22 })])
  })
  it('a line asked for is never folded, nor pushed out by others', () => {
    expect(seen.ask(S, { host: 'keep.x.example' }, 'npm install', 'inside')).toBe('asked')
    for (let i = 0; i < 21; i++) seen.noteRefused(S, { host: `h${i}.x.example` }, 'not-allowed')
    expect(hosts().sort()).toEqual(['*.x.example', 'keep.x.example'])
    for (let i = 0; i < 1000; i++) seen.noteRefused(S, { host: `n${i}.s${i}.com` }, 'not-allowed')
    expect(hosts()).toContain('keep.x.example')
    expect(seen.waitingOf(S)).toHaveLength(200)
  })
  it('a hidden one comes back only through ask', () => {
    seen.noteRefused(S, { host: 'nag.example.com' }, 'not-allowed')
    seen.hide(S, { host: 'nag.example.com' })
    expect(hosts()).toEqual([])
    seen.noteRefused(S, { host: 'nag.example.com' }, 'not-allowed')
    expect(hosts()).toEqual([])
    expect(seen.ask(S, { host: 'nag.example.com' }, 'really', 'api')).toBe('asked')
    expect(hosts()).toEqual(['nag.example.com'])
  })
  it('a hidden folded line hides the names under it', () => {
    for (let i = 0; i < 21; i++) seen.noteRefused(S, { host: `h${i}.x.example` }, 'not-allowed')
    seen.hide(S, { host: '*.x.example' })
    seen.noteRefused(S, { host: 'other.x.example' }, 'not-allowed')
    expect(hosts()).toEqual([])
  })
})

describe('ask', () => {
  it('cuts the reason at 200 characters, without control characters', () => {
    seen.ask(S, { host: 'a.example.com', port: 8443 }, 'line\u0000one\nline\u001b[31mtwo\u007f' + 'x'.repeat(300), 'inside')
    const w = seen.waitingOf(S)[0]
    expect(w.asked).toMatchObject({ by: 'inside' })
    expect(w.asked!.reason).toBe('lineoneline[31mtwo' + 'x'.repeat(182))
  })
  it('at most 20 open requests per sandbox', () => {
    for (let i = 0; i < 20; i++) expect(seen.ask(S, { host: `h${i}.com` }, 'r', 'api')).toBe('asked')
    expect(seen.ask(S, { host: 'h20.com' }, 'r', 'api')).toBe('limit')
    expect(seen.ask(S, { host: 'h0.com' }, 'asked again', 'api')).toBe('asked') // one already open
    expect(seen.waitingOf(S)).toHaveLength(20)
  })
  it('already allowed', () => {
    writeState(S, { mode: 'block', baseList: false, gateway: true, entries: [{ host: '*.ok.com', by: 'a', role: 'user', at: '2026-12-01T00:00:00Z' }] })
    expect(seen.ask(S, { host: 'api.ok.com' }, 'r', 'api')).toBe('allowed')
    expect(seen.ask(S, { host: 'api.ok.com', port: 443 }, 'r', 'api')).toBe('allowed')
    expect(seen.ask(S, { host: 'api.ok.com', port: 22 }, 'r', 'api')).toBe('asked')
    expect(seen.waitingOf(S)).toHaveLength(1)
  })
  it('a private address needs an admin', () => {
    seen.ask(S, { host: '10.2.0.15', port: 5432 }, 'db', 'api')
    expect(seen.waitingOf(S)[0]).toMatchObject({ needs: 'admin' })
  })
})

describe('destinations', () => {
  it('counts connections and bytes per host and port', () => {
    seen.noteConnection(S, { host: 'github.com', port: 443, sent: 100, received: 2000 })
    seen.noteConnection(S, { host: 'github.com', port: 443, sent: 1, received: 2 })
    seen.noteConnection(S, { host: 'bad host', port: 443, sent: 1, received: 2 })
    seen.noteConnection(S, { host: 'x.com', port: 443, sent: -5, received: Number.NaN })
    expect(seen.destinationsOf(S)).toEqual(expect.arrayContaining([
      expect.objectContaining({ host: 'github.com', port: 443, connections: 2, sent: 101, received: 2002 }),
      expect.objectContaining({ host: 'x.com', sent: 0, received: 0 }),
    ]))
    expect(seen.destinationsOf(S)).toHaveLength(2)
  })
  it('1000 at most, the oldest go', () => {
    for (let i = 0; i < 1001; i++) seen.noteConnection(S, { host: `d${i}.com`, port: 443, sent: 1, received: 1 })
    const d = seen.destinationsOf(S).map(x => x.host)
    expect(d).toHaveLength(1000)
    expect(d).not.toContain('d0.com')
    expect(d).toContain('d1000.com')
  })
  it('older than 30 days go', () => {
    vi.useFakeTimers({ now: new Date('2026-11-01T00:00:00Z') })
    seen.noteConnection(S, { host: 'old.com', port: 443, sent: 1, received: 1 })
    vi.setSystemTime(new Date('2026-11-20T00:00:00Z'))
    seen.noteConnection(S, { host: 'new.com', port: 443, sent: 1, received: 1 })
    vi.setSystemTime(new Date('2026-12-02T00:00:00Z'))
    expect(seen.destinationsOf(S).map(d => d.host)).toEqual(['new.com'])
  })
})

describe('remembered names', () => {
  it('kept 24 h after the last answer', () => {
    vi.useFakeTimers({ now: new Date('2026-12-01T00:00:00Z') })
    seen.rememberNames(S, 'GitHub.com.', ['140.82.121.4', '2001:db8::1', 'junk'])
    expect(seen.namesFor(S, '140.82.121.4')).toEqual(['github.com'])
    vi.advanceTimersByTime(23 * HOUR)
    seen.rememberNames(S, 'github.com', ['140.82.121.4'])
    vi.advanceTimersByTime(23 * HOUR)
    expect(seen.namesFor(S, '140.82.121.4')).toEqual(['github.com'])
    vi.advanceTimersByTime(2 * HOUR)
    expect(seen.namesFor(S, '140.82.121.4')).toEqual([])
  })
  it('5000 addresses at most', () => {
    for (let i = 0; i < 5001; i++) seen.rememberNames(S, `n${i}.com`, [`198.51.${i >> 8}.${i & 255}`])
    expect(seen.namesFor(S, '198.51.0.0')).toEqual([])
    expect(seen.namesFor(S, '198.51.0.1')).toEqual(['n1.com'])
    expect(seen.namesFor(S, `198.51.${5000 >> 8}.${5000 & 255}`)).toEqual(['n5000.com'])
  })
  it('a flood of names for one address keeps it bounded', () => {
    for (let i = 0; i < 1000; i++) seen.rememberNames(S, `n${i}.cdn.com`, ['198.51.100.1'])
    const names = seen.namesFor(S, '198.51.100.1')
    expect(names.length).toBeLessThanOrEqual(20)
    expect(names).toContain('n999.cdn.com')
  })
  it('there again after a flush and a fresh import of the module', async () => {
    seen.rememberNames(S, 'github.com', ['140.82.121.4'])
    seen.noteRefused(S, { host: 'a.example.com' }, 'not-allowed')
    seen.noteConnection(S, { host: 'github.com', port: 443, sent: 1, received: 2 })
    seen.flushSeen()
    vi.resetModules()
    seen = await import('../../../services/egress/seen')
    expect(seen.namesFor(S, '140.82.121.4')).toEqual(['github.com'])
    expect(hosts()).toEqual(['a.example.com'])
    expect(seen.destinationsOf(S)).toHaveLength(1)
  })
  it('a damaged file is an empty record and a log line, not an error', async () => {
    fs.mkdirSync(seenDir, { recursive: true })
    fs.writeFileSync(file, '{ damaged')
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(seen.waitingOf(S)).toEqual([])
    expect(seen.namesFor(S, '1.2.3.4')).toEqual([])
    expect(log).toHaveBeenCalled()
    log.mockRestore()
  })
})

describe('forget and flushSeen', () => {
  it('forget removes file and memory', () => {
    seen.noteRefused(S, { host: 'a.example.com' }, 'not-allowed')
    seen.flushSeen()
    expect(fs.existsSync(file)).toBe(true)
    seen.forget(S)
    expect(fs.existsSync(file)).toBe(false)
    expect(seen.waitingOf(S)).toEqual([])
    seen.flushSeen()
    expect(fs.existsSync(file)).toBe(false)
  })
  it('writes nothing until flushSeen, and nothing when unchanged', () => {
    seen.noteRefused(S, { host: 'a.example.com' }, 'not-allowed')
    expect(fs.existsSync(file)).toBe(false)
    seen.flushSeen()
    const at = fs.statSync(file).mtimeMs
    fs.rmSync(file)
    seen.flushSeen()
    expect(fs.existsSync(file)).toBe(false)
    expect(at).toBeGreaterThan(0)
  })
})
