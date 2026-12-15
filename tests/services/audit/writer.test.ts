import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { createAuditWriter, fileOf } from '../../../services/audit/writer'
import { hashOf, ZERO_HASH, SYSTEM } from '../../../services/audit/event'
import type { AuditEvent, EventInput } from '../../../services/audit/event'

let dir: string
beforeEach(() => { dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'audit-')), 'audit') })
afterEach(() => { fs.rmSync(path.dirname(dir), { recursive: true, force: true }) })

const at = (iso: string) => () => new Date(iso)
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
    expect(evs.map(e => [e.seq, e.action])).toEqual([[1, 'sandbox.create'], [2, 'audit.gap'], [3, 'sandbox.create']])
    expect(evs[1].detail).toMatchObject({ lost: 1 })
    expect(ev!.seq).toBe(3)
    evs.forEach((e, i) => {
      expect(e.prev).toBe(i === 0 ? ZERO_HASH : evs[i - 1].hash)
      const { hash, ...rest } = e
      expect(hashOf(e.prev, rest)).toBe(hash)
    })
    const torn = fs.readdirSync(dir).filter(f => /^torn-.*\.txt$/.test(f))
    expect(torn).toHaveLength(1)
    expect(fs.readFileSync(path.join(dir, torn[0]), 'utf8')).toContain('"seq":2')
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
})
