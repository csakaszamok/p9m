import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-egress-ping-'))
vi.stubEnv('SANDBOXES_DIR', path.join(root, 'sandboxes'))
vi.stubEnv('EGRESS_SETTINGS_FILE', path.join(root, 'egress.json'))
vi.stubEnv('EGRESS_SEEN_DIR', path.join(root, 'seen'))
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))
vi.mock('../../../services/egress/audit', () => ({ noteBlocked: vi.fn(), forgetBlocked: vi.fn() }))

const { pingLookup, pingChanged, pingSyncAll, pingSettingsChanged, _setPingForTests, _pushedForTests, PING_LOOKUP_MS, PING_MAX, PENDING_MAX, ADDS_PER_MINUTE } = await import('../../../services/egress/ping')
const { PING_FLUSH, PING_BATCH, pingAdd, pingAddAll, pingDelete, pingReplace } = await import('../../../services/egress/image')
const { writeState } = await import('../../../services/executor/egressFiles')
const { pingCommand } = await import('../../../services/executor/egress')
const { writeSettings } = await import('../../../services/egress/settings')
const seen = await import('../../../services/egress/seen')
const { forgetSandboxDir } = await import('../../../services/sandboxPaths')
type Entry = import('../../../services/egress/decide').Entry

const S = 'p9m-a'
const sbx = path.join(root, 'sandboxes', 'admin', S)
const at = '2026-12-01T00:00:00.000Z'
const ping = (host: string, over: Partial<Entry> = {}): Entry => ({ host, ping: true, by: 'admin', role: 'admin', at, ...over })
const state = (entries: Entry[], over = {}) => writeState(S, { mode: 'block', baseList: false, gateway: true, entries, ...over })

let now = Date.now()
let calls: string[][] = []
let fail: (cmd: string[]) => boolean = () => false
let startedAt: string | null = 'start-1'
const run = vi.fn(async (container: string, cmd: string[]) => {
  expect(container).toBe(`${S}-egress`)
  calls.push(cmd)
  return fail(cmd) ? { code: 1, stdout: '', stderr: 'Error: No such file or directory' } : { code: 0, stdout: '' }
})
/** As the executor does it: the command it makes (checked against the rules), run in the gateway */
const set = async (name: string, s: import('../../../services/executor/ops').PingSet) => {
  const cmd = pingCommand(name, s, now)
  const r = await run(`${name}-egress`, cmd)
  if (r.code !== 0) throw new Error(`${cmd.slice(0, 3).join(' ')} ended with ${r.code}: ${r.stderr}`)
}
const started = vi.fn(async () => startedAt)
/** Lets the queued steps run */
const settle = () => new Promise(r => setTimeout(r, 20))

beforeEach(() => {
  fs.rmSync(path.join(root, 'sandboxes'), { recursive: true, force: true })
  fs.rmSync(path.join(root, 'seen'), { recursive: true, force: true })
  fs.rmSync(path.join(root, 'egress.json'), { force: true })
  fs.mkdirSync(sbx, { recursive: true })
  fs.writeFileSync(path.join(sbx, 'docker-compose.yml'), 'services:\n  egress:\n    networks:\n      egress-net: { ipv4_address: 10.214.1.0 }\n')
  forgetSandboxDir()
  seen.forget(S)
  now = Date.now()
  calls = []
  fail = () => false
  startedAt = 'start-1'
  run.mockClear()
  _setPingForTests({ set, started, now: () => now })
})

describe('a lookup of a name a ping entry matches', () => {
  it('puts its public addresses in the set for an hour; a name no ping entry matches, nothing', async () => {
    state([ping('prog.hu'), ping('*.example.com'), { host: 'other.com', by: 'a', role: 'user', at }])
    pingLookup(S, 'prog.hu', ['94.199.48.135', '10.0.0.5', '127.0.0.1', '169.254.169.254'])
    pingLookup(S, 'a.example.com', ['93.184.216.34'])
    pingLookup(S, 'other.com', ['1.2.3.4'])
    pingLookup(S, 'example.com', ['1.2.3.5'])
    await settle()
    // Gathered: one command for both
    expect(calls).toEqual([pingAddAll([{ ip: '94.199.48.135', timeoutS: 3600 }, { ip: '93.184.216.34', timeoutS: 3600 }])])
  })
  it('less than an hour when the entry ends sooner', async () => {
    state([ping('prog.hu', { until: new Date(now + 600_000).toISOString() })])
    pingLookup(S, 'prog.hu', ['94.199.48.135'])
    await settle()
    expect(calls).toEqual([pingAdd('94.199.48.135', 600)])
  })
  it('again soon after: nothing; after more than half the hour: renewed (taken out, put in)', async () => {
    state([ping('prog.hu')])
    pingLookup(S, 'prog.hu', ['94.199.48.135'])
    await settle()
    now += 60_000
    pingLookup(S, 'prog.hu', ['94.199.48.135'])
    await settle()
    expect(calls).toEqual([pingAdd('94.199.48.135', 3600)])
    now += PING_LOOKUP_MS / 2
    pingLookup(S, 'prog.hu', ['94.199.48.135'])
    await settle()
    expect(calls.slice(1)).toEqual([pingDelete('94.199.48.135'), pingAdd('94.199.48.135', 3600)])
  })
  it('a never name, a host address, the never list\'s addresses: nothing', async () => {
    writeSettings({ base: [], never: ['bad.hu', '8.8.0.0/16'], newMode: 'block', ownersMayMonitor: true })
    state([ping('bad.hu'), ping('prog.hu')])
    pingLookup(S, 'bad.hu', ['94.199.48.1'])
    pingLookup(S, 'prog.hu', ['8.8.8.8'])
    await settle()
    expect(calls).toEqual([])
  })
  it('a failure is logged once, never thrown; the next sync makes the set anew', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    state([ping('prog.hu')])
    fail = () => true
    expect(() => pingLookup(S, 'prog.hu', ['94.199.48.135'])).not.toThrow()
    pingLookup(S, 'prog.hu', ['94.199.48.135'])
    await settle()
    expect(log.mock.calls.map(c => String(c[0])).filter(l => l.includes("ping's addresses"))).toHaveLength(1)
    fail = () => false
    calls = []
    seen.rememberNames(S, 'prog.hu', ['94.199.48.135'])
    now = Date.now()
    await pingSyncAll()
    expect(calls).toEqual([pingReplace([{ ip: '94.199.48.135', timeoutS: 3600 }])])
    log.mockRestore()
  })
  it('not a sandbox, garbage: nothing, no throw', async () => {
    expect(() => pingLookup('../x', 'prog.hu', ['1.1.1.1'])).not.toThrow()
    expect(() => pingLookup(S, 'prog.hu', null as never)).not.toThrow()
    await settle()
    expect(calls).toEqual([])
  })
})

describe('what a sandbox\'s lookups make Purgatorium do is bounded', () => {
  const ips = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `8.${Math.floor((i + from) / 250) + 1}.${(i + from) % 250}.1`)
  let release: () => void = () => {}
  /** The gateway answers only once released */
  const slow = () => {
    let gate = new Promise<void>(r => { release = r })
    run.mockImplementation(async (_c: string, cmd: string[]) => { calls.push(cmd); await gate; gate = Promise.resolve(); return { code: 0, stdout: '' } })
  }
  const restore = () => run.mockImplementation(async (_c: string, cmd: string[]) => { calls.push(cmd); return fail(cmd) ? { code: 1, stdout: '', stderr: 'x' } : { code: 0, stdout: '' } })

  it('many lookups while the gateway is slow: gathered, PING_BATCH addresses a command, at most PENDING_MAX waiting', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    state([ping('*.cdn.test')])
    slow()
    pingLookup(S, 'a.cdn.test', ips(1))
    await settle()
    for (const [i, ip] of ips(200, 1).entries()) pingLookup(S, `h${i}.cdn.test`, [ip])
    expect(calls).toHaveLength(1)
    release()
    await settle()
    restore()
    // The first; then the waiting ones, PING_BATCH at a time, no more than PENDING_MAX of them
    expect(calls.slice(1).map(c => c.filter(w => /^8\./.test(w)).length)).toEqual(Array(PENDING_MAX / PING_BATCH).fill(PING_BATCH))
    expect(log.mock.calls.filter(c => String(c[0]).includes('wait to be put in'))).toHaveLength(1)
    log.mockRestore()
  })
  it('at most ADDS_PER_MINUTE addresses a minute, said once; the next minute more', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    state([ping('*.cdn.test')])
    const all = ips(ADDS_PER_MINUTE + 40)
    now = Math.floor(now / 60_000) * 60_000
    for (let i = 0; i < all.length; i += 16) { pingLookup(S, `h${i}.cdn.test`, all.slice(i, i + 16)); await settle() }
    expect(_pushedForTests(S)?.size).toBe(ADDS_PER_MINUTE)
    expect(log.mock.calls.filter(c => String(c[0]).includes('a minute'))).toHaveLength(1)
    now += 60_000
    pingLookup(S, 'last.cdn.test', all.slice(-16))
    await settle()
    expect(_pushedForTests(S)?.size).toBe(ADDS_PER_MINUTE + 16)
    log.mockRestore()
  })
  it('a full set: nothing more put in, said once, and no making anew over and over', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    state([ping('*.cdn.test')])
    const all = ips(PING_MAX + 32)
    // A new minute every ADDS_PER_MINUTE addresses, all within the hour
    for (let i = 0; i < all.length; i += 16) { if (i % ADDS_PER_MINUTE === 0) now += 60_000; pingLookup(S, `h${i}.cdn.test`, all.slice(i, i + 16)); await settle() }
    expect(_pushedForTests(S)?.size).toBe(PING_MAX)
    expect(log.mock.calls.filter(c => String(c[0]).includes(`holds ${PING_MAX}`))).toHaveLength(1)
    await pingSyncAll()
    calls = []
    await pingSyncAll()
    expect(calls).toEqual([])
    log.mockRestore()
  })
  it('an entry removed while lookups wait behind a slow gateway: what waits is dropped, the set made anew next', async () => {
    state([ping('*.cdn.test')])
    slow()
    pingLookup(S, 'a.cdn.test', ips(1))
    await settle()
    for (const [i, ip] of ips(40, 1).entries()) pingLookup(S, `h${i}.cdn.test`, [ip])
    state([])
    const done = pingChanged(S)
    const again = pingChanged(S)
    release()
    await done
    await again
    restore()
    // The add that was running, then only the making anew (once for both changes): nothing that waited
    expect(calls.slice(1)).toEqual([PING_FLUSH])
  })
  it('an address waiting when its entry is gone is checked again, and left out', async () => {
    state([ping('*.cdn.test')])
    slow()
    pingLookup(S, 'a.cdn.test', ips(1))
    await settle()
    pingLookup(S, 'b.cdn.test', ips(1, 1))
    // Removed without pingChanged (as a run-out entry is): the waiting address is checked against the entries anyway
    state([ping('a.cdn.test')])
    release()
    await settle()
    restore()
    expect(calls).toHaveLength(1)
  })
})

describe('the admin\'s settings saved', () => {
  it('every set filled before made anew: an address now on the never list leaves it', async () => {
    seen.rememberNames(S, 'prog.hu', ['94.199.48.135'])
    now = Date.now()
    state([ping('prog.hu'), ping('1.1.1.1')])
    await pingChanged(S)
    writeSettings({ base: [], never: ['94.199.0.0/16'], newMode: 'block', ownersMayMonitor: true })
    calls = []
    await pingSettingsChanged()
    expect(calls).toEqual([pingReplace([{ ip: '1.1.1.1' }])])
    writeSettings({ base: [], never: [], newMode: 'block', ownersMayMonitor: true })
  })
})

describe('the set made anew', () => {
  it('from the address entries (for good, or what is left of the hour) and the last hour\'s lookups of the names', async () => {
    seen.rememberNames(S, 'prog.hu', ['94.199.48.135', '10.1.1.1'])
    seen.rememberNames(S, 'unrelated.com', ['5.5.5.5'])
    now = Date.now()
    state([ping('prog.hu'), ping('1.1.1.1'), ping('9.9.9.9', { until: new Date(now + 1800_000).toISOString() }), { host: '4.4.4.4', by: 'a', role: 'user', at }])
    await pingChanged(S)
    // Emptied and filled in one command, the latest ends first
    expect(calls).toEqual([pingReplace([{ ip: '1.1.1.1' }, { ip: '94.199.48.135', timeoutS: 3600 }, { ip: '9.9.9.9', timeoutS: 1800 }])])
  })
  it('more than one command holds: the first replaces, the rest is added', async () => {
    const all = Array.from({ length: PING_BATCH + 2 }, (_, i) => ({ ip: `1.1.1.${i + 1}` }))
    state(all.map(a => ping(a.ip)))
    await pingChanged(S)
    expect(calls).toEqual([pingReplace(all.slice(0, PING_BATCH)), pingAddAll(all.slice(PING_BATCH))])
    expect(_pushedForTests(S)?.size).toBe(PING_BATCH + 2)
  })
  it('an entry removed: flushed, its addresses gone', async () => {
    state([ping('1.1.1.1')])
    await pingChanged(S)
    state([])
    calls = []
    await pingChanged(S)
    expect(calls).toEqual([PING_FLUSH])
    expect(_pushedForTests(S)?.size ?? 0).toBe(0)
  })
  it('a lookup older than an hour gives nothing', async () => {
    seen.rememberNames(S, 'prog.hu', ['94.199.48.135'])
    now += PING_LOOKUP_MS + 1000
    state([ping('prog.hu')])
    await pingChanged(S)
    expect(calls).toEqual([PING_FLUSH])
  })
})

describe('the gateway started again', () => {
  it('a new start time: the set made anew; the same: nothing; not running: nothing', async () => {
    state([ping('1.1.1.1')])
    await pingSyncAll()
    expect(calls).toEqual([pingReplace([{ ip: '1.1.1.1' }])])
    calls = []
    await pingSyncAll()
    expect(calls).toEqual([])
    startedAt = 'start-2'
    await pingSyncAll()
    expect(calls).toEqual([pingReplace([{ ip: '1.1.1.1' }])])
    calls = []
    startedAt = null
    await pingSyncAll()
    expect(calls).toEqual([])
    startedAt = 'start-3'
    await pingSyncAll()
    expect(calls).toEqual([pingReplace([{ ip: '1.1.1.1' }])])
  })
  it('set not there yet (the gateway still starting): tried again at the next round', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    state([ping('1.1.1.1')])
    fail = () => true
    await pingSyncAll()
    fail = () => false
    calls = []
    // A failure is tried again at most once a minute for the same start of the gateway
    now += 30_000
    await pingSyncAll()
    expect(calls).toEqual([])
    now += 31_000
    await pingSyncAll()
    expect(calls).toEqual([pingReplace([{ ip: '1.1.1.1' }])])
    log.mockRestore()
  })
  it('a set that keeps failing: tried at most once a minute; a new start of the gateway at once', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    state([ping('1.1.1.1')])
    fail = () => true
    for (let i = 0; i < 6; i++) { await pingSyncAll(); now += 20_000 }
    // 0, 60 s (and 120 s is past the loop's end)
    expect(calls).toEqual([pingReplace([{ ip: '1.1.1.1' }]), pingReplace([{ ip: '1.1.1.1' }])])
    calls = []
    startedAt = 'start-2'
    await pingSyncAll()
    expect(calls).toEqual([pingReplace([{ ip: '1.1.1.1' }])])
    log.mockRestore()
  })
  it('no ping entry and nothing put in before: Docker is not even asked', async () => {
    state([{ host: 'prog.hu', by: 'a', role: 'user', at }])
    started.mockClear()
    await pingSyncAll()
    expect(started).not.toHaveBeenCalled()
    expect(calls).toEqual([])
  })
  it('No gateway (the admin took it off): left alone', async () => {
    state([ping('1.1.1.1')], { gateway: false })
    started.mockClear()
    await pingSyncAll()
    expect(started).not.toHaveBeenCalled()
  })
})
