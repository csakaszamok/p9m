import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { createAuditWriter, fileOf } from '../../../services/audit/writer'
import { hashOf, ZERO_HASH, SYSTEM } from '../../../services/audit/event'
import type { AuditEvent, EventInput } from '../../../services/audit/event'
import { verifyAuditDir } from '../../../scripts/verify-audit.mjs'

let dir: string
beforeEach(() => { dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'audit-')), 'audit') })
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(path.dirname(dir), { recursive: true, force: true }) })

const at = (iso: string) => () => new Date(iso)
// The bytes fs.readSync was asked for (its 4th argument, the length)
const bytesRead = (spy: { mock: { calls: unknown[][] } }): number => spy.mock.calls.reduce((n, c) => n + Number(c[3] ?? 0), 0)
const input = (n = 0): EventInput => ({ action: 'sandbox.create', outcome: 'ok', status: 200, channel: 'api', actor: { sub: 'alice' }, detail: { n } })
const lines = (file: string): AuditEvent[] =>
  fs.readFileSync(path.join(dir, file), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))

describe('fileOf', () => {
  it('is the UTC month', () => {
    expect(fileOf(new Date('2026-12-31T23:59:59Z'))).toBe('2026-12.jsonl')
    expect(fileOf(new Date('2027-01-01T00:00:01Z'))).toBe('2027-01.jsonl')
  })
})

describe('createAuditWriter', () => {
  const now = at('2026-12-15T10:00:00Z')

  it('writes the first event with seq 1 and the zero hash, in a 0700 dir and a 0600 file', async () => {
    const w = createAuditWriter({ dir, now })
    const ev = await w.record(input())
    expect(ev).toMatchObject({ v: 1, seq: 1, prev: ZERO_HASH, at: '2026-12-15T10:00:00.000Z' })
    expect(lines('2026-12.jsonl')).toHaveLength(1)
    expect(w.head()).toEqual({ seq: 1, hash: ev!.hash })
    if (process.platform !== 'win32') {
      expect(fs.statSync(path.join(dir, '2026-12.jsonl')).mode & 0o777).toBe(0o600)
      expect(fs.statSync(dir).mode & 0o777).toBe(0o700)
    }
  })

  it('keeps order, seq and the chain for 200 calls fired without awaiting', async () => {
    const w = createAuditWriter({ dir, now })
    for (let i = 1; i <= 200; i++) void w.record(input(i))
    await w.idle()
    const evs = lines('2026-12.jsonl')
    expect(evs).toHaveLength(200)
    evs.forEach((e, i) => {
      expect(e.seq).toBe(i + 1)
      expect(e.detail).toEqual({ n: i + 1 })
      expect(e.prev).toBe(i === 0 ? ZERO_HASH : evs[i - 1].hash)
      const { hash, ...rest } = e
      expect(hashOf(e.prev, rest)).toBe(hash)
    })
  })

  it('continues seq and the chain in a second writer', async () => {
    const a = createAuditWriter({ dir, now })
    for (let i = 0; i < 200; i++) void a.record(input(i))
    await a.idle()
    const b = createAuditWriter({ dir, now })
    expect(b.head()).toEqual(a.head())
    const ev = await b.record(input())
    expect(ev!.seq).toBe(201)
    expect(ev!.prev).toBe(a.head().hash)
  })

  it('chains across a month change', async () => {
    let t = new Date('2026-12-31T23:59:59Z')
    const w = createAuditWriter({ dir, now: () => t })
    const first = await w.record(input())
    t = new Date('2027-01-01T00:00:01Z')
    const second = await w.record(input())
    expect(lines('2027-01.jsonl')[0]).toMatchObject({ seq: 2, prev: first!.hash, hash: second!.hash })
  })

  it('moves a torn last line aside, records it and continues the chain', async () => {
    const w1 = createAuditWriter({ dir, now })
    await w1.record(input(1))
    await w1.record(input(2))
    const file = path.join(dir, '2026-12.jsonl')
    fs.appendFileSync(file, '{"v":1,"seq":3,"at":"20')
    const w2 = createAuditWriter({ dir, now })
    await w2.idle()
    const evs = lines('2026-12.jsonl')
    expect(evs.map(e => e.action)).toEqual(['sandbox.create', 'sandbox.create', 'audit.recovered'])
    expect(evs[2]).toMatchObject({ seq: 3, prev: evs[1].hash, channel: 'system', actor: SYSTEM, outcome: 'ok', detail: { file: '2026-12.jsonl' } })
    const torn = fs.readdirSync(dir).filter(f => /^torn-.*\.txt$/.test(f))
    expect(torn).toEqual(['torn-2026-12-15T10-00-00.000Z.txt'])
    expect(fs.readFileSync(path.join(dir, torn[0]), 'utf8')).toContain('{"v":1,"seq":3,"at":"20')
    const next = await w2.record(input(4))
    expect(next).toMatchObject({ seq: 4, prev: evs[2].hash })
  })

  it('continues from the older file when the newest holds only a torn line', async () => {
    const w1 = createAuditWriter({ dir, now })
    const last = await w1.record(input())
    fs.writeFileSync(path.join(dir, '2027-01.jsonl'), '{"v":1,')
    const w2 = createAuditWriter({ dir, now: at('2027-01-02T00:00:00Z') })
    await w2.idle()
    expect(lines('2027-01.jsonl')[0]).toMatchObject({ action: 'audit.recovered', seq: 2, prev: last!.hash })
  })

  it('answers null on a failed write, logs once, and writes a gap event afterwards', async () => {
    let fail = true
    const logged: string[] = []
    const w = createAuditWriter({
      dir, now, log: l => logged.push(l),
      append: (file, text) => { if (fail) throw new Error('disk full'); fs.appendFileSync(file, text) },
    })
    expect(await w.record(input(1))).toBeNull()
    expect(await w.record(input(2))).toBeNull()
    expect(await w.record(input(3))).toBeNull()
    expect(logged).toEqual(['[audit] write failed: disk full'])
    expect(w.head().seq).toBe(0)
    fail = false
    const ev = await w.record(input(4))
    const evs = lines('2026-12.jsonl')
    expect(evs.map(e => [e.seq, e.action])).toEqual([[1, 'audit.gap'], [2, 'sandbox.create']])
    expect(evs[0]).toMatchObject({ channel: 'system', actor: SYSTEM, outcome: 'ok', detail: { from: '2026-12-15T10:00:00.000Z', to: '2026-12-15T10:00:00.000Z', lost: 3 } })
    expect(ev!.seq).toBe(2)
    expect(evs[1].prev).toBe(evs[0].hash)
  })

  it('cuts off half a line left by a failed append before the next write', async () => {
    let fail = false
    const w = createAuditWriter({
      dir, now, log: () => {},
      append: (file, text) => {
        if (fail) { fs.appendFileSync(file, text.slice(0, text.length / 2)); throw new Error('disk full') }
        fs.appendFileSync(file, text)
      },
    })
    await w.record(input(1))
    fail = true
    expect(await w.record(input(2))).toBeNull()
    fail = false
    const ev = await w.record(input(3))
    const raw = fs.readFileSync(path.join(dir, '2026-12.jsonl'), 'utf8')
    expect(raw.endsWith('\n')).toBe(true)
    const evs = lines('2026-12.jsonl')
    expect(evs.map(e => [e.seq, e.action])).toEqual([[1, 'sandbox.create'], [2, 'audit.recovered'], [3, 'audit.gap'], [4, 'sandbox.create']])
    expect(evs[2].detail).toMatchObject({ lost: 1 })
    expect(ev!.seq).toBe(4)
    evs.forEach((e, i) => {
      expect(e.prev).toBe(i === 0 ? ZERO_HASH : evs[i - 1].hash)
      const { hash, ...rest } = e
      expect(hashOf(e.prev, rest)).toBe(hash)
    })
    const torn = fs.readdirSync(dir).filter(f => /^torn-.*\.txt$/.test(f))
    expect(torn).toHaveLength(1)
    expect(fs.readFileSync(path.join(dir, torn[0]), 'utf8')).toContain('"seq":2')
    // The moved half line can be traced from the log
    expect(evs[1]).toMatchObject({ channel: 'system', actor: SYSTEM, detail: { file: '2026-12.jsonl', torn: torn[0] } })
  })

  it('logs and counts an error thrown outside append as a lost event', async () => {
    let broken = false
    const logged: string[] = []
    const w = createAuditWriter({ dir, now: () => { if (broken) throw new Error('clock broke'); return new Date('2026-12-15T10:00:00Z') }, log: l => logged.push(l) })
    broken = true
    expect(await w.record(input(1))).toBeNull()
    broken = false
    await w.record(input(2))
    expect(logged).toEqual(['[audit] write failed: clock broke'])
    expect(lines('2026-12.jsonl').map(e => e.action)).toEqual(['audit.gap', 'sandbox.create'])
    expect(lines('2026-12.jsonl')[0].detail).toMatchObject({ lost: 1 })
  })

  it('never rejects, whatever append does', async () => {
    const w = createAuditWriter({ dir, now, log: () => { throw new Error('log broke') }, append: () => { throw 'not an Error' } })
    await expect(w.record(input())).resolves.toBeNull()
    await w.idle()
  })

  it('moves aside a whole last line that is not an event, and continues from the line before', async () => {
    const w1 = createAuditWriter({ dir, now })
    const last = await w1.record(input(1))
    fs.appendFileSync(path.join(dir, '2026-12.jsonl'), 'not an event\n')
    const w2 = createAuditWriter({ dir, now })
    await w2.idle()
    expect(w2.head().seq).toBe(2)
    expect(lines('2026-12.jsonl')[1]).toMatchObject({ action: 'audit.recovered', seq: 2, prev: last!.hash })
    expect(verifyAuditDir(dir).ok).toBe(true)
  })

  it('counts the event behind a gap event that could not be written, and reports both later', async () => {
    let mode: 'all' | 'gap' | 'none' = 'all'
    const w = createAuditWriter({
      dir, now, log: () => {},
      append: (file, text) => {
        if (mode === 'all' || (mode === 'gap' && text.includes('"audit.gap"'))) throw new Error('disk full')
        fs.appendFileSync(file, text)
      },
    })
    expect(await w.record(input(1))).toBeNull()
    mode = 'gap'
    expect(await w.record(input(2))).toBeNull()
    mode = 'none'
    await w.record(input(3))
    const evs = lines('2026-12.jsonl')
    expect(evs.map(e => e.action)).toEqual(['audit.gap', 'sandbox.create'])
    expect(evs[0].detail).toMatchObject({ lost: 2 })
    expect(evs[1].detail).toEqual({ n: 3 })
  })

  it('writes a gap that began in one month into the next', async () => {
    let t = new Date('2026-12-31T23:59:58Z')
    let fail = true
    const w = createAuditWriter({ dir, now: () => t, log: () => {}, append: (file, text) => { if (fail) throw new Error('disk full'); fs.appendFileSync(file, text) } })
    expect(await w.record(input(1))).toBeNull()
    t = new Date('2027-01-01T00:00:02Z')
    fail = false
    await w.record(input(2))
    expect(fs.existsSync(path.join(dir, '2026-12.jsonl'))).toBe(false)
    expect(lines('2027-01.jsonl')[0]).toMatchObject({ seq: 1, action: 'audit.gap', detail: { from: '2026-12-31T23:59:58.000Z', to: '2026-12-31T23:59:58.000Z', lost: 1 } })
  })

  it('reads only the end of a big month file at start', async () => {
    const file = path.join(dir, '2026-12.jsonl')
    const w1 = createAuditWriter({ dir, now })
    await w1.record(input(1))
    // About 4 MB of whole lines before the last event (no real 2 GiB file: the bytes read are counted)
    const filler = fs.readFileSync(file, 'utf8')
    fs.writeFileSync(file, filler.repeat(20_000))
    const last = await createAuditWriter({ dir, now }).record(input(2))
    const whole = vi.spyOn(fs, 'readFileSync')
    const read = vi.spyOn(fs, 'readSync')
    const w2 = createAuditWriter({ dir, now })
    expect(w2.head()).toEqual({ seq: last!.seq, hash: last!.hash })
    expect(whole.mock.calls.filter(c => String(c[0]).endsWith('.jsonl'))).toEqual([])
    expect(bytesRead(read)).toBeLessThan(256 * 1024)
  })

  it('reads only the end of a big month file to cut off half a line', async () => {
    const file = path.join(dir, '2026-12.jsonl')
    let fail = false
    const w = createAuditWriter({
      dir, now, log: () => {},
      append: (f, text) => { if (fail) { fs.appendFileSync(f, text.slice(0, 10)); throw new Error('disk full') } fs.appendFileSync(f, text) },
    })
    await w.record(input(1))
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').repeat(20_000))
    fail = true
    await w.record(input(2))
    fail = false
    const whole = vi.spyOn(fs, 'readFileSync')
    const read = vi.spyOn(fs, 'readSync')
    await w.record(input(3))
    expect(whole.mock.calls.filter(c => String(c[0]).endsWith('.jsonl'))).toEqual([])
    expect(bytesRead(read)).toBeLessThan(256 * 1024)
    expect(fs.readFileSync(file, 'utf8').endsWith('\n')).toBe(true)
  })

  it('makes one torn file per failure, and waits a second before trying the repair again', async () => {
    let t = new Date('2026-12-15T10:00:00Z')
    let full = false
    const w = createAuditWriter({
      dir, now: () => t, clock: () => t.getTime(), log: () => {},
      append: (file, text) => { if (full) { fs.appendFileSync(file, text.slice(0, 10)); throw new Error('ENOSPC') } fs.appendFileSync(file, text) },
    })
    await w.record(input(1))
    full = true
    await w.record(input(2))                                     // leaves half a line
    // The disk stays full: making the torn file leaves it empty and fails
    const realAppend = fs.appendFileSync
    const spy = vi.spyOn(fs, 'appendFileSync').mockImplementation(((p: fs.PathOrFileDescriptor) => {
      fs.closeSync(fs.openSync(p as string, 'a'))
      throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })
    }) as typeof fs.appendFileSync)
    const read = vi.spyOn(fs, 'readSync')
    for (let i = 0; i < 50; i++) { t = new Date(t.getTime() + 10); await w.record(input(3 + i)) }
    const torn = () => fs.readdirSync(dir).filter(f => /^torn-.*\.txt$/.test(f))
    expect(torn().length).toBeLessThanOrEqual(1)
    expect(read.mock.calls.length).toBeLessThan(10)              // not a read of the file for each event
    spy.mockImplementation(realAppend)
    full = false
    t = new Date(t.getTime() + 1_500)
    await w.record(input(99))
    expect(torn()).toHaveLength(1)
    const evs = lines('2026-12.jsonl')
    expect(evs.map(e => e.action)).toEqual(['sandbox.create', 'audit.recovered', 'audit.gap', 'sandbox.create'])
    expect(evs[2].detail).toMatchObject({ lost: 51 })
    expect(verifyAuditDir(dir).ok).toBe(true)
  })
})

describe('a clock that steps back', () => {
  it('never writes into an older month file than the last one written: the chain stays whole', async () => {
    let t = new Date('2026-12-31T23:59:59Z')
    const w = createAuditWriter({ dir, now: () => t, log: () => {} })
    for (const iso of ['2026-12-31T23:59:59Z', '2027-01-01T00:00:01Z', '2026-12-31T23:59:59.500Z', '2027-01-01T00:00:02Z']) {
      t = new Date(iso)
      await w.record(input())
    }
    expect(lines('2026-12.jsonl').map(e => e.seq)).toEqual([1])
    const jan = lines('2027-01.jsonl')
    expect(jan.map(e => e.seq)).toEqual([2, 3, 4])
    expect(jan[1].at).toBe('2026-12-31T23:59:59.500Z')           // at stays the real clock
    expect(verifyAuditDir(dir)).toMatchObject({ ok: true, events: 4 })
  })

  it('continues in the newest file after a restart with the clock behind it', async () => {
    let t = new Date('2027-02-01T00:00:01Z')
    const a = createAuditWriter({ dir, now: () => t, log: () => {} })
    await a.record(input(1))
    t = new Date('2027-01-20T00:00:00Z')
    await a.record(input(2))
    const b = createAuditWriter({ dir, now: () => t, log: () => {} })
    expect(b.head().seq).toBe(2)
    await b.record(input(3))
    expect(fs.existsSync(path.join(dir, '2027-01.jsonl'))).toBe(false)
    expect(lines('2027-02.jsonl').map(e => e.seq)).toEqual([1, 2, 3])
    expect(verifyAuditDir(dir).ok).toBe(true)
  })

  it('says once in the container log that the clock is behind the file', async () => {
    const logged: string[] = []
    let t = new Date('2027-01-01T00:00:01Z')
    const w = createAuditWriter({ dir, now: () => t, log: l => logged.push(l) })
    await w.record(input())
    t = new Date('2026-12-31T23:59:59Z')
    await w.record(input())
    await w.record(input())
    expect(logged).toEqual(['[audit] the clock is behind the newest file 2027-01.jsonl: writing on in it'])
  })
})

describe('a repair whose own audit.recovered fails', () => {
  // Every append writes half its line and fails; cutting and keeping the torn end works. The clock moves 2 s per event,
  // so the repair is tried before each one
  function halfFailing() {
    let mono = 0, failing = false
    const w = createAuditWriter({
      dir, now: at('2026-12-15T10:00:00Z'), clock: () => mono, log: () => {},
      append: (f, text) => { if (failing) { fs.appendFileSync(f, text.slice(0, 10)); throw new Error('disk full') } fs.appendFileSync(f, text) },
    })
    return { w, fail: (on: boolean) => { failing = on }, tick: () => { mono += 2_000 } }
  }
  const torn = () => fs.readdirSync(dir).filter(f => /^torn-.*\.txt$/.test(f))

  it('only the append fails, for 50 events: lost is 50, one torn file, the chain whole', async () => {
    const { w, fail, tick } = halfFailing()
    await w.record(input(0))
    fail(true)
    for (let i = 1; i <= 50; i++) { tick(); await w.record(input(i)) }
    fail(false)
    tick()
    await w.record(input(51))
    const evs = lines('2026-12.jsonl')
    expect(evs.map(e => e.action)).toEqual(['sandbox.create', 'audit.recovered', 'audit.gap', 'sandbox.create'])
    expect(evs[2].detail).toMatchObject({ lost: 50 })
    expect(evs[3].detail).toEqual({ n: 51 })
    expect(torn()).toHaveLength(1)
    expect(verifyAuditDir(dir).ok).toBe(true)
  })

  it('half, half, ok: the two events lost are counted, nothing of the writer\'s own, the chain whole', async () => {
    const { w, fail, tick } = halfFailing()
    await w.record(input(0))
    fail(true)
    tick(); await w.record(input(1))
    tick(); await w.record(input(2))
    fail(false)
    tick(); await w.record(input(3))
    const evs = lines('2026-12.jsonl')
    expect(evs.map(e => e.action)).toEqual(['sandbox.create', 'audit.recovered', 'audit.gap', 'sandbox.create'])
    expect(evs[2].detail).toMatchObject({ lost: 2 })
    expect(evs[3].detail).toEqual({ n: 3 })
    expect(torn()).toHaveLength(1)
    expect(verifyAuditDir(dir).ok).toBe(true)
  })

  it('waits on a clock that never steps back: a wall clock stepped back 30 days loses nothing more', async () => {
    let wall = new Date('2026-12-15T10:00:00Z'), mono = 0, failing = false
    const w = createAuditWriter({
      dir, now: () => wall, clock: () => mono, log: () => {},
      append: (f, text) => { if (failing) { fs.appendFileSync(f, text.slice(0, 10)); throw new Error('disk full') } fs.appendFileSync(f, text) },
    })
    await w.record(input(0))
    failing = true
    await w.record(input(1))
    failing = false
    const cut = vi.spyOn(fs, 'truncateSync').mockImplementationOnce(() => { throw new Error('EIO') })
    await w.record(input(2))                                     // its repair fails: the next try waits a second
    cut.mockRestore()
    wall = new Date('2026-11-15T10:00:00Z')
    mono += 1_500
    await w.record(input(3))
    expect(lines('2026-12.jsonl').at(-1)?.detail).toEqual({ n: 3 })
  })
})

