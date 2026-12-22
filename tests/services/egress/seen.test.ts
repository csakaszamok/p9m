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
const blocked = vi.hoisted(() => ({ noteBlocked: vi.fn(), forgetBlocked: vi.fn() }))
vi.mock('../../../services/egress/audit', () => blocked)
// The machine's own networks are on the never list (Purgatorium's own): a CI runner's 10.1.0.0/16 holds the
// private address the tests use, which is then refused for an admin's entry too. None here.
vi.mock('node:os', async orig => {
  const real = await orig<typeof import('node:os')>()
  const ifaces = () => ({})
  return { ...real, default: { ...real, networkInterfaces: ifaces }, networkInterfaces: ifaces }
})

type Seen = typeof import('../../../services/egress/seen')
let seen: Seen
const { writeState } = await import('../../../services/executor/egressFiles')
const { writeSettings, BASE_LIST, policyOf } = await import('../../../services/egress/settings')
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

/** A name of 253 characters, the longest there is, with last two labels of its own */
const long = (i: number) => {
  const head = `n${i}`.padEnd(63, 'a') + '.' + 'b'.repeat(63) + '.' + 'c'.repeat(63) + '.', tail = `s${i}.com`
  return head + 'd'.repeat(253 - head.length - tail.length - 1) + '.' + tail
}
const readFile = () => JSON.parse(fs.readFileSync(file, 'utf8')) as { destinations: { host: string }[]; names: unknown[] }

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
  // Bounded work without a wall clock: nothing is written before the flush, and ten times the names take about ten
  // times as long (a generous factor; the suite runs many files at once)
  const writes = () => [vi.spyOn(fs, 'writeFileSync'), vi.spyOn(fs, 'renameSync')]
  const timed = (f: () => void) => { const t0 = performance.now(); f(); return performance.now() - t0 }
  it('10 000 different names: at most 200 lines, the file under 1 MB, nothing written before the flush, linear', () => {
    const names = (name: string, n: number) => () => {
      for (let i = 0; i < n; i++) {
        seen.noteRefused(name, { host: `n${i}.site${i}.com` }, 'not-allowed')
        seen.rememberNames(name, `n${i}.site${i}.com`, [`198.51.${(i >> 8) & 255}.${i & 255}`])
        seen.noteConnection(name, { host: `n${i}.site${i}.com`, port: 443, sent: 10, received: 20 })
      }
    }
    const spies = writes()
    const small = timed(names('p9m-b', 1000))
    const big = timed(names(S, 10_000))
    for (const spy of spies) { expect(spy).not.toHaveBeenCalled(); spy.mockRestore() }
    seen.flushSeen()
    expect(seen.waitingOf(S)).toHaveLength(200)
    expect(hosts()[0]).toBe('n9999.site9999.com') // the newest stay
    expect(fs.statSync(file).size).toBeLessThan(1024 * 1024)
    expect(big).toBeLessThan(30 * Math.max(small, 5))
  }, 60_000)
  it('the worst a program can do still writes under 1 MB, nothing before the flush, linear', () => {
    const worst = (name: string, n: number) => () => {
      for (let i = 0; i < n; i++) {
        const h = long(i)
        seen.noteRefused(name, { host: h, port: 65535 }, 'not-allowed')
        seen.rememberNames(name, h, Array.from({ length: 32 }, (_, k) => `10.${(i >> 8) & 255}.${i & 255}.${k}`))
        seen.noteConnection(name, { host: h, port: 1 + (i % 65535), sent: Number.MAX_SAFE_INTEGER, received: Number.MAX_SAFE_INTEGER })
      }
    }
    const spies = writes()
    const small = timed(worst('p9m-b', 1000))
    const big = timed(worst(S, 10_000))
    for (let i = 0; i < 20; i++) seen.ask(S, { host: long(20_000 + i), port: 65535 }, '"\\é'.repeat(70), 'inside')
    for (let i = 0; i < 2000; i++) {
      seen.hide(S, { host: long(30_000 + i), port: 65535 })
      seen.noteRefused(S, { host: long(30_000 + i), port: 65535 }, 'private')
    }
    for (const spy of spies) { expect(spy).not.toHaveBeenCalled(); spy.mockRestore() }
    seen.flushSeen()
    expect(fs.statSync(file).size).toBeLessThan(1024 * 1024)
    expect(big).toBeLessThan(30 * Math.max(small, 5))
  }, 60_000)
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

describe('the refused ones', () => {
  const later = (ms: number) => vi.advanceTimersByTime(ms)
  beforeEach(() => { vi.useFakeTimers({ now: Date.parse('2026-12-22T12:00:00Z'), toFake: ['Date'] }) })
  it('are listed, the newest refusal first, with how often and when each was tried since', () => {
    seen.noteRefused(S, { host: 'nag.example.com', port: 443 }, 'not-allowed')
    seen.hide(S, { host: 'nag.example.com', port: 443 })
    later(1000)
    seen.hide(S, { host: 'quiet.example.com' })
    later(1000)
    for (let i = 0; i < 3; i++) seen.noteRefused(S, { host: 'nag.example.com', port: 443 }, 'not-allowed')
    expect(seen.refusedOf(S)).toEqual([
      { host: 'quiet.example.com', at: '2026-12-22T12:00:01.000Z', count: 0, needs: 'owner' },
      { host: 'nag.example.com', port: 443, at: '2026-12-22T12:00:00.000Z', count: 3, last: '2026-12-22T12:00:02.000Z', needs: 'owner' },
    ])
    expect(seen.waitingCount(S)).toBe(0)
  })
  it('refused again: the count and the time stay', () => {
    seen.hide(S, { host: 'nag.example.com' })
    seen.noteRefused(S, { host: 'nag.example.com' }, 'not-allowed')
    later(1000)
    seen.hide(S, { host: 'nag.example.com' })
    expect(seen.refusedOf(S)).toEqual([expect.objectContaining({ at: '2026-12-22T12:00:00.000Z', count: 1 })])
  })
  it('a folded line counts the tries of every name under it, and makes no line of them', () => {
    for (let i = 0; i < 21; i++) seen.noteRefused(S, { host: `h${i}.x.example` }, 'not-allowed')
    seen.hide(S, { host: '*.x.example' })
    for (let i = 0; i < 3000; i++) seen.noteRefused(S, { host: `n${i}.x.example` }, 'not-allowed')
    expect(seen.refusedOf(S)).toEqual([expect.objectContaining({ host: '*.x.example', folded: 21, count: 3000 })])
    expect(hosts()).toEqual([])
  })
  it('what only an admin can open stays so: from its line, a later try, or its address', () => {
    seen.noteRefused(S, { host: 'db.corp.example', port: 5432 }, 'private')
    seen.hide(S, { host: 'db.corp.example', port: 5432 })
    seen.hide(S, { host: 'turns.example.com' })
    seen.noteRefused(S, { host: 'turns.example.com' }, 'private')
    seen.hide(S, { host: '10.2.0.0/16' })
    expect(seen.refusedOf(S).map(x => x.needs)).toEqual(['admin', 'admin', 'admin'])
    // As for a waiting line: an owner's entry would open nothing, its addresses forgotten or not
    expect(seen.needsAdminIn(S, { host: 'db.corp.example', port: 5432 }, policyOf(S))).toBe(true)
  })
  it('unhide forgets the refusal: nothing waits until the next try, which waits from one', () => {
    seen.hide(S, { host: 'nag.example.com' })
    seen.noteRefused(S, { host: 'nag.example.com' }, 'not-allowed')
    expect(seen.unhide(S, { host: 'other.example.com' })).toBe(false)
    expect(seen.unhide(S, { host: 'nag.example.com', port: 443 })).toBe(false)
    expect(seen.unhide(S, { host: 'NAG.example.com' })).toBe(true)
    expect(seen.unhide(S, { host: 'nag.example.com' })).toBe(false)
    expect(seen.refusedOf(S)).toEqual([])
    expect(hosts()).toEqual([])
    seen.noteRefused(S, { host: 'nag.example.com' }, 'not-allowed')
    expect(seen.waitingOf(S)).toEqual([expect.objectContaining({ host: 'nag.example.com', count: 1 })])
  })
  it('what is allowed is refused no more; the others stay, in monitor mode too', () => {
    for (const mode of ['block', 'monitor'] as const) {
      seen.hide(S, { host: 'lookup.example.com' })
      seen.hide(S, { host: 'a.example.com', port: 443 })
      seen.hide(S, { host: 'a.example.com', port: 22 })
      seen.hide(S, { host: 'other.example.com' })
      writeState(S, { mode, baseList: false, gateway: true, entries: ['lookup.example.com', 'a.example.com'].map(host => ({ host, port: 443, by: 'u', role: 'user' as const, at: new Date().toISOString() })) })
      seen.dropAllowed(S, ['lookup.example.com', 'a.example.com'])
      expect(seen.refusedOf(S).map(x => `${x.host}:${x.port ?? ''}`).sort(), mode).toEqual(['a.example.com:22', 'other.example.com:'])
    }
  })
  it('at most 200: the one neither refused nor tried for the longest goes first', () => {
    for (let i = 0; i < 200; i++) { seen.hide(S, { host: `h${i}.s${i}.com` }); later(1) }
    seen.noteRefused(S, { host: 'h0.s0.com' }, 'not-allowed')
    later(1)
    seen.hide(S, { host: 'one.more.com' })
    const left = seen.refusedOf(S).map(x => x.host)
    expect(left).toHaveLength(200)
    expect(left).toContain('h0.s0.com')
    expect(left).toContain('one.more.com')
    expect(left).not.toContain('h1.s1.com')
  })
  it('there after a restart; a file from before is read as it is', async () => {
    for (let i = 0; i < 21; i++) seen.noteRefused(S, { host: `h${i}.x.example` }, 'not-allowed')
    seen.hide(S, { host: '*.x.example' })
    seen.noteRefused(S, { host: 'y.x.example' }, 'private')
    const before = seen.refusedOf(S)
    seen.flushSeen()
    vi.resetModules()
    seen = await import('../../../services/egress/seen')
    expect(seen.refusedOf(S)).toEqual(before)

    const at = '2026-12-01T00:00:00.000Z'
    fs.writeFileSync(file, JSON.stringify({ waiting: [], destinations: [], names: [], hidden: [
      { host: 'old.example.com', port: 443, at }, { host: '10.2.0.15', at },
      { host: '*.old.example', at }, { host: '*.new.example', at, count: 0 },
      { host: 'odd.example.com', at, count: -1, last: 7, needs: 'root', folded: 'x' },
    ] }))
    vi.resetModules()
    seen = await import('../../../services/egress/seen')
    expect(seen.refusedOf(S)).toEqual([
      { host: 'odd.example.com', at, count: 0, needs: 'owner' },
      { host: '*.new.example', at, count: 0, needs: 'owner' },
      // It may be a folded line, which the old file did not say: only Remove, as for those
      { host: '*.old.example', at, count: 0, needs: 'owner', folded: 0 },
      { host: '10.2.0.15', at, count: 0, needs: 'admin' },
      { host: 'old.example.com', port: 443, at, count: 0, needs: 'owner' },
    ])
  })
})

describe('ask', () => {
  it('without control, bidi or zero-width characters, and no half of a pair at the cut', () => {
    seen.ask(S, { host: 'a.example.com' }, 'a\u202Eb\u200Bc\uFEFFd\u2066e\u200Ff\uD800g', 'api')
    expect(seen.waitingOf(S)[0].asked!.reason).toBe('abcdefg')
    seen.ask(S, { host: 'b.example.com' }, 'x'.repeat(199) + '\u{1F600}', 'api')
    expect(seen.waitingOf(S)[0].asked!.reason).toBe('x'.repeat(199))
  })
  it('a host address is the admin\'s, whatever the owner\'s entries or the mode', () => {
    vi.stubEnv('HOST_ADDRESSES', '203.0.113.7')
    try {
      const entries = [{ host: '203.0.113.7', by: 'a', role: 'user' as const, at: '2026-12-01T00:00:00Z' }]
      writeState(S, { mode: 'block', baseList: false, gateway: true, entries })
      expect(seen.ask(S, { host: '203.0.113.7' }, 'r', 'api')).toBe('asked')
      expect(seen.waitingOf(S)[0]).toMatchObject({ host: '203.0.113.7', needs: 'admin' })
      writeState(S, { mode: 'monitor', baseList: false, gateway: true, entries })
      expect(seen.ask(S, { host: '203.0.113.7', port: 22 }, 'r', 'api')).toBe('asked')
    } finally { vi.stubEnv('HOST_ADDRESSES', '') }
  })
  it('a never target is not allowed, in monitor mode or on the base list either: the admin sees it', () => {
    writeSettings({ base: BASE_LIST, never: ['github.com'], newMode: 'block', ownersMayMonitor: true })
    try {
      writeState(S, { mode: 'block', baseList: true, gateway: true, entries: [] })
      expect(seen.ask(S, { host: 'github.com' }, 'r', 'api')).toBe('asked')
      expect(seen.waitingOf(S)[0]).toMatchObject({ host: 'github.com', needs: 'admin' })
      writeState(S, { mode: 'monitor', baseList: true, gateway: true, entries: [] })
      expect(seen.ask(S, { host: '169.254.169.254', port: 80 }, 'r', 'api')).toBe('asked')
      expect(seen.waitingOf(S)[0]).toMatchObject({ needs: 'admin' })
    } finally { fs.rmSync(path.join(root, 'egress.json'), { force: true }) }
  })
  it('cuts the reason at 200 characters, without control characters', () => {
    seen.ask(S, { host: 'a.example.com', port: 8443 }, 'line\u0000one\nline\u001b[31mtwo\u007f' + 'x'.repeat(300), 'inside')
    const w = seen.waitingOf(S)[0]
    expect(w.asked).toMatchObject({ by: 'inside' })
    expect(w.asked!.reason).toBe('lineoneline[31mtwo' + 'x'.repeat(182))
  })
  it('at most 20 open requests per sandbox', () => {
    for (let i = 0; i < 20; i++) expect(seen.ask(S, { host: `h${i}.com` }, 'r', 'api')).toBe('asked')
    expect(seen.ask(S, { host: 'h20.com' }, 'r', 'api')).toBe('limit')
    expect(seen.ask(S, { host: 'h0.com' }, 'asked again', 'api')).toBe('again') // one already open: no new request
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

// A refused lookup waits as the name alone (no port): an entry for the name on any port lets the lookup through
describe('a refused lookup (the name, no port)', () => {
  const entry = (port: number) => ({ host: 'prog.hu', port, by: 'a', role: 'user' as const, at: '2026-12-01T00:00:00Z' })
  it('leaves the list once an entry for that name on one port lets the name be looked up', () => {
    writeState(S, { mode: 'block', baseList: false, gateway: true, entries: [] })
    seen.noteRefused(S, { host: 'prog.hu' }, 'not-allowed')
    writeState(S, { mode: 'block', baseList: false, gateway: true, entries: [entry(80), entry(443)] })
    seen.dropAllowed(S)
    expect(hosts()).toEqual([])
  })
  it('stays for an entry of another name', () => {
    writeState(S, { mode: 'block', baseList: false, gateway: true, entries: [] })
    seen.noteRefused(S, { host: 'prog.hu' }, 'not-allowed')
    writeState(S, { mode: 'block', baseList: false, gateway: true, entries: [{ ...entry(443), host: 'other.hu' }] })
    seen.dropAllowed(S)
    expect(hosts()).toEqual(['prog.hu'])
  })
})

// I3: a name that resolves to a private address, judged as decide judges it (targetAllowed, with its remembered addresses)
describe('an entry that is gone waits again', () => {
  const rules = (entries: { host: string; port?: number }[], mode: 'block' | 'monitor' = 'block') => writeState(S, {
    mode, baseList: false, gateway: true, entries: entries.map(e => ({ ...e, by: 'alice', role: 'user' as const, at: new Date().toISOString() })),
  })
  it('at once, marked; it makes no count until something tries it or asks for it', () => {
    seen.waitAgain(S, { host: 'a.example.com', port: 443 }, 'removed')
    expect(seen.waitingOf(S)).toMatchObject([{ host: 'a.example.com', port: 443, count: 0, needs: 'owner', was: 'removed' }])
    expect(seen.waitingCount(S)).toBe(0)
    seen.noteRefused(S, { host: 'a.example.com', port: 443 }, 'not-allowed')
    expect(seen.waitingCount(S)).toBe(1)
    seen.waitAgain(S, { host: 'b.example.com' }, 'expired')
    expect(seen.ask(S, { host: 'b.example.com' }, 'npm', 'inside')).toBe('asked')
    expect(seen.waitingCount(S)).toBe(2)
  })
  it('a line that waits already keeps its count; one refused before waits again', () => {
    seen.noteRefused(S, { host: 'a.example.com' }, 'not-allowed')
    seen.waitAgain(S, { host: 'a.example.com' }, 'removed')
    expect(seen.waitingOf(S)).toMatchObject([{ count: 1, was: 'removed' }])
    seen.hide(S, { host: 'a.example.com' })
    expect(seen.waitingOf(S)).toEqual([])
    seen.waitAgain(S, { host: 'a.example.com' }, 'removed')
    expect(hosts()).toEqual(['a.example.com'])
  })
  it('not while something else allows it, nor in monitor mode', () => {
    rules([{ host: '*.example.com' }])
    seen.waitAgain(S, { host: 'a.example.com', port: 443 }, 'removed')
    expect(hosts()).toEqual([])
    rules([], 'monitor')
    seen.waitAgain(S, { host: 'a.example.com', port: 443 }, 'removed')
    expect(hosts()).toEqual([])
  })
  it('a private address needs an admin; the metadata range, which nobody allows, does not wait', () => {
    seen.waitAgain(S, { host: '10.2.0.15', port: 5432 }, 'removed')
    seen.waitAgain(S, { host: '169.254.169.254', port: 80 }, 'removed')
    expect(seen.waitingOf(S)).toMatchObject([{ host: '10.2.0.15', needs: 'admin' }])
  })
  it('without a port: it leaves the list once its host is allowed on any port, not for another entry', () => {
    for (const host of ['a.example.com', '*.example.org', '203.0.113.0/24']) seen.waitAgain(S, { host }, 'removed')
    rules([{ host: 'a.example.com', port: 8443 }])
    seen.dropAllowed(S, ['other.example'])
    expect(hosts()).toHaveLength(3)
    seen.dropAllowed(S, ['a.example.com', '*.example.org', '203.0.113.0/24'])
    expect(hosts()).toEqual([])
  })
  it('is not folded away under its domain, and is there after a restart', async () => {
    seen.waitAgain(S, { host: 'keep.example.com' }, 'expired')
    for (let i = 0; i < 25; i++) seen.noteRefused(S, { host: `n${i}.example.com` }, 'not-allowed')
    expect(hosts()).toEqual(['*.example.com', 'keep.example.com'])
    seen.flushSeen()
    vi.resetModules()
    seen = await import('../../../services/egress/seen')
    expect(seen.waitingOf(S).find(w => w.host === 'keep.example.com')).toMatchObject({ was: 'expired', count: 0 })
  })
})

describe('a name that resolves to a private address', () => {
  const db = { host: 'db.corp.example', port: 5432 }
  const by = (role: 'user' | 'admin') => [{ host: 'db.corp.example', port: 5432, by: 'a', role, at: '2026-12-01T00:00:00Z' }]
  it('monitor mode without private open: asked, for an admin; never "allowed already"', () => {
    writeState(S, { mode: 'monitor', baseList: false, gateway: true, entries: [] })
    seen.rememberNames(S, db.host, ['10.1.2.3'])
    expect(seen.ask(S, db, 'the database', 'inside')).toBe('asked')
    expect(seen.waitingOf(S)[0]).toMatchObject({ host: db.host, port: 5432, needs: 'admin' })
    expect(seen.ask(S, db, 'still', 'inside')).toBe('again')
  })
  it("an owner's entry for it leaves the line: decide still refuses it; an admin's takes it off", () => {
    writeState(S, { mode: 'block', baseList: false, gateway: true, entries: [] })
    seen.rememberNames(S, db.host, ['10.1.2.3'])
    seen.noteRefused(S, db, 'private')
    writeState(S, { mode: 'block', baseList: false, gateway: true, entries: by('user') })
    seen.dropAllowed(S)
    expect(hosts()).toEqual(['db.corp.example:5432'])
    writeState(S, { mode: 'block', baseList: false, gateway: true, entries: by('admin') })
    seen.dropAllowed(S)
    expect(hosts()).toEqual([])
  })
  it('its addresses forgotten, a line refused as private still is not allowed by monitor mode', () => {
    writeState(S, { mode: 'block', baseList: false, gateway: true, entries: [] })
    seen.noteRefused(S, db, 'private')
    writeState(S, { mode: 'monitor', baseList: false, gateway: true, entries: [] })
    seen.dropAllowed(S)
    expect(hosts()).toEqual(['db.corp.example:5432'])
    expect(seen.ask(S, db, 'r', 'api')).toBe('asked')
  })
  it('needs an admin in this sandbox (an owner allowing it would open nothing); a public one does not', () => {
    writeState(S, { mode: 'block', baseList: false, gateway: true, entries: [] })
    const p = { mode: 'block' as const, privateOpen: false, entries: [], base: [], never: [], hostRanges: [] }
    expect(seen.needsAdminIn(S, db, p)).toBe(false)
    seen.rememberNames(S, db.host, ['10.1.2.3'])
    expect(seen.needsAdminIn(S, db, p)).toBe(true)
    seen.rememberNames(S, 'example.org', ['93.184.216.34'])
    expect(seen.needsAdminIn(S, { host: 'example.org', port: 443 }, p)).toBe(false)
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
  it('more bytes of a connection already counted: the bytes and the time, not another connection', () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-01T10:00:00Z') })
    try {
      seen.noteConnection(S, { host: 'api.anthropic.com', port: 443, sent: 10, received: 20 })
      vi.setSystemTime(Date.parse('2026-12-01T10:01:00Z'))
      seen.noteConnection(S, { host: 'api.anthropic.com', port: 443, sent: 5, received: 7, opened: false })
      expect(seen.destinationsOf(S)).toEqual([{ host: 'api.anthropic.com', port: 443, first: '2026-12-01T10:00:00.000Z', last: '2026-12-01T10:01:00.000Z', connections: 1, sent: 15, received: 27 }])
    } finally { vi.useRealTimers() }
  })
  it('1000 at most, the oldest go', () => {
    for (let i = 0; i < 1001; i++) seen.noteConnection(S, { host: `d${i}.com`, port: 443, sent: 1, received: 1 })
    const d = seen.destinationsOf(S).map(x => x.host)
    expect(d).toHaveLength(1000)
    expect(d).not.toContain('d0.com')
    expect(d).toContain('d1000.com')
  })
  it('older than 30 days are not written at the flush', () => {
    vi.useFakeTimers({ now: new Date('2026-11-01T00:00:00Z') })
    seen.noteConnection(S, { host: 'old.com', port: 443, sent: 1, received: 1 })
    vi.setSystemTime(new Date('2026-12-02T00:00:00Z'))
    seen.noteConnection(S, { host: 'new.com', port: 443, sent: 1, received: 1 })
    seen.flushSeen()
    expect(readFile().destinations.map(d => d.host)).toEqual(['new.com'])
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
  it('32 addresses of one answer at most', () => {
    seen.rememberNames(S, 'many.com', Array.from({ length: 40 }, (_, i) => `198.51.100.${i}`))
    expect(seen.namesFor(S, '198.51.100.31')).toEqual(['many.com'])
    expect(seen.namesFor(S, '198.51.100.32')).toEqual([])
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

describe('a file read back', () => {
  it('one bad item does not lose the rest; a time in the future becomes now', () => {
    fs.mkdirSync(seenDir, { recursive: true })
    const future = '2099-01-01T00:00:00.000Z'
    fs.writeFileSync(file, JSON.stringify({
      waiting: [null, { host: 'a.example.com', count: 1, first: future, last: future, needs: 'owner' }],
      hidden: [null, 7, { host: 'h.example.com', at: future }],
      destinations: [null, { host: 'github.com', port: 443, first: future, last: future, connections: 1, sent: 1, received: 1 }],
      names: [null, ['140.82.121.4', 'github.com', Date.parse(future)]],
    }))
    const w = seen.waitingOf(S)
    expect(w.map(x => x.host)).toEqual(['a.example.com'])
    expect(Date.parse(w[0].last)).toBeLessThanOrEqual(Date.now())
    const d = seen.destinationsOf(S)
    expect(d.map(x => x.host)).toEqual(['github.com'])
    expect(Date.parse(d[0].last)).toBeLessThanOrEqual(Date.now())
    seen.noteRefused(S, { host: 'h.example.com' }, 'not-allowed')
    expect(seen.waitingOf(S)).toHaveLength(1) // still hidden
    vi.useFakeTimers({ now: Date.now() + 25 * HOUR })
    expect(seen.namesFor(S, '140.82.121.4')).toEqual([]) // its 24 h count from now, not from 2099
  })
})

describe('the audit log', () => {
  it('every refusal of a sandbox is offered as blocked, the never ones too; none of a name that is no sandbox', () => {
    blocked.noteBlocked.mockClear()
    seen.noteRefused(S, { host: 'A.example.com', port: 8443 }, 'not-allowed')
    seen.noteRefused(S, { host: 'evil.example.com' }, 'never')
    seen.noteRefused('p9m-nosuch', { host: 'a.example.com' }, 'not-allowed')
    seen.noteRefused(S, { host: 'not a name' }, 'not-allowed')
    expect(blocked.noteBlocked.mock.calls).toEqual([[S, { host: 'a.example.com', port: 8443 }, 'not-allowed'], [S, { host: 'evil.example.com' }, 'never']])
  })
  it('forget forgets its count too', () => {
    seen.forget(S)
    expect(blocked.forgetBlocked).toHaveBeenCalledWith(S)
  })
})

describe('forget and flushSeen', () => {
  it('nothing comes back for a deleted sandbox: a late note writes no file', () => {
    fs.rmSync(sbx, { recursive: true, force: true })
    forgetSandboxDir()
    seen.forget(S)
    seen.noteRefused(S, { host: 'late.example.com' }, 'not-allowed')
    seen.rememberNames(S, 'late.example.com', ['1.2.3.4'])
    seen.noteConnection(S, { host: 'late.example.com', port: 443, sent: 1, received: 1 })
    seen.flushSeen()
    expect(fs.existsSync(file)).toBe(false)
    seen.noteRefused('p9m-nosuch', { host: 'a.example.com' }, 'not-allowed')
    seen.flushSeen()
    expect(fs.existsSync(path.join(seenDir, 'p9m-nosuch.json'))).toBe(false)
  })
  it('forget throws when the file cannot be removed (the web tries again), its memory gone all the same', () => {
    fs.mkdirSync(path.join(file, 'x'), { recursive: true }) // a folder where the file would be
    expect(() => seen.forget(S)).toThrow()
    fs.rmSync(file, { recursive: true })
  })
  it.runIf(process.platform !== 'win32')('writes its files 0600 in a 0700 folder', () => {
    seen.noteRefused(S, { host: 'a.example.com' }, 'not-allowed')
    seen.flushSeen()
    expect(fs.statSync(file).mode & 0o777).toBe(0o600)
    expect(fs.statSync(seenDir).mode & 0o777).toBe(0o700)
  })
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
