import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { parseKeep, pruneAudit } from '../../../services/audit/retention'
import { createAuditWriter } from '../../../services/audit/writer'
import { auditTick, startAudit, setAuditWriterForTests } from '../../../services/audit'
import { verifyAudit } from '../../../services/audit/verify'
import type { EventInput } from '../../../services/audit/event'

const DAY = 86_400_000
let dir: string
beforeEach(() => { dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'audit-')), 'audit') })
afterEach(() => {
  setAuditWriterForTests(null)
  vi.restoreAllMocks()
  delete process.env.AUDIT_DIR; delete process.env.AUDIT_KEEP; delete process.env.AUDIT_LOG
  fs.rmSync(path.dirname(dir), { recursive: true, force: true })
})

const input = (n: number): EventInput => ({ action: 'sandbox.create', outcome: 'ok', status: 200, channel: 'api', actor: { sub: 'alice' }, detail: { n } })

// Two events in 2025-10, three in 2025-11, two in 2026-12
async function fill(): Promise<ReturnType<typeof createAuditWriter>> {
  let clock = new Date('2025-10-05T10:00:00Z')
  const w = createAuditWriter({ dir, now: () => clock })
  const days = ['2025-10-05', '2025-10-31', '2025-11-01', '2025-11-10', '2025-11-30', '2026-12-01', '2026-12-10']
  for (const [i, d] of days.entries()) { clock = new Date(`${d}T10:00:00Z`); await w.record(input(i + 1)) }
  return w
}

describe('parseKeep', () => {
  it('unset and empty are 365 days', () => {
    expect(parseKeep(undefined)).toEqual({ ms: 365 * DAY, invalid: false })
    expect(parseKeep('')).toEqual({ ms: 365 * DAY, invalid: false })
  })
  it('forever keeps everything', () => { expect(parseKeep('forever')).toEqual({ ms: null, invalid: false }) })
  it('reads a duration', () => {
    expect(parseKeep('90d')).toEqual({ ms: 90 * DAY, invalid: false })
    expect(parseKeep('12h')).toEqual({ ms: 12 * 3_600_000, invalid: false })
  })
  it('anything else is 365 days and invalid, zero and negative included', () => {
    for (const v of ['abc', '0', '0d', '-5d', '1.5d', '10']) expect(parseKeep(v)).toEqual({ ms: 365 * DAY, invalid: true })
  })
})

describe('pruneAudit', () => {
  const now = new Date('2026-12-15T12:00:00Z')

  it('removes the months that ended more than the keep ago and reports their ranges', async () => {
    const w = await fill()
    const mid = fs.readFileSync(path.join(dir, '2025-11.jsonl'), 'utf8').trim().split('\n').pop()!
    const removed = pruneAudit(dir, 365 * DAY, now)
    expect(removed).toEqual([
      { file: '2025-10.jsonl', first_seq: 1, last_seq: 2, last_hash: expect.stringMatching(/^[0-9a-f]{64}$/) },
      { file: '2025-11.jsonl', first_seq: 3, last_seq: 5, last_hash: JSON.parse(mid).hash },
    ])
    expect(fs.readdirSync(dir)).toEqual(['2026-12.jsonl'])
    expect(w.head().seq).toBe(7)
  })

  it('keeps all with null', async () => {
    await fill()
    expect(pruneAudit(dir, null, now)).toEqual([])
    expect(fs.readdirSync(dir)).toHaveLength(3)
  })

  it('never removes the current month, even with a tiny keep', async () => {
    await fill()
    const removed = pruneAudit(dir, 1, now)
    expect(removed.map(r => r.file)).toEqual(['2025-10.jsonl', '2025-11.jsonl'])
    expect(fs.existsSync(path.join(dir, '2026-12.jsonl'))).toBe(true)
    expect(pruneAudit(dir, 1, new Date('2026-12-31T23:59:59Z'))).toEqual([])
  })

  it('compares on the end of the month: a month is kept until the whole of it is older than keep', async () => {
    await fill()
    const end = Date.UTC(2025, 10, 1)                          // 2025-10 ended here
    expect(pruneAudit(dir, 30 * DAY, new Date(end + 30 * DAY))).toEqual([])
    expect(pruneAudit(dir, 30 * DAY, new Date(end + 30 * DAY + 1)).map(r => r.file)).toEqual(['2025-10.jsonl'])
  })

  it('ignores a keep that is not positive and other files, and a missing directory', async () => {
    await fill()
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'x')
    expect(pruneAudit(dir, 0, now)).toEqual([])
    expect(pruneAudit(dir, -1, now)).toEqual([])
    pruneAudit(dir, 1, now)
    expect(fs.existsSync(path.join(dir, 'notes.txt'))).toBe(true)
    expect(pruneAudit(path.join(dir, 'nope'), 1, now)).toEqual([])
  })

  it('logs a file it cannot read or remove and goes on', async () => {
    await fill()
    fs.rmSync(path.join(dir, '2025-10.jsonl'))
    fs.mkdirSync(path.join(dir, '2025-10.jsonl'))               // a directory with a file's name: unreadable
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const removed = pruneAudit(dir, 365 * DAY, now)
    expect(removed.map(r => r.file)).toEqual(['2025-11.jsonl'])
    expect(err).toHaveBeenCalledWith(expect.stringMatching(/^\[audit\] cannot prune 2025-10\.jsonl: /))
  })

  it('reads the last whole line of a file whose end is torn', async () => {
    await fill()
    fs.appendFileSync(path.join(dir, '2025-11.jsonl'), '{"seq":99,"ha')
    const r = pruneAudit(dir, 365 * DAY, now).find(x => x.file === '2025-11.jsonl')!
    expect(r.last_seq).toBe(5)
  })
})

describe('auditTick and startAudit', () => {
  it('prunes, records audit.pruned and the rest still verifies as after a prune', async () => {
    const w = await fill()
    expect(w.head().seq).toBe(7)
    process.env.AUDIT_DIR = dir
    setAuditWriterForTests(w)
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    auditTick(new Date('2026-12-15T12:00:00Z'))
    await w.idle()
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/^\[audit\] head: seq 7 hash [0-9a-f]{64}$/))
    const lines = fs.readFileSync(path.join(dir, fs.readdirSync(dir).sort().pop()!), 'utf8').trim().split('\n').map(l => JSON.parse(l))
    const pruned = lines.filter(e => e.action === 'audit.pruned')
    expect(pruned.map(e => e.detail.file)).toEqual(['2025-10.jsonl', '2025-11.jsonl'])
    expect(pruned[0]).toMatchObject({ channel: 'system', actor: { sub: 'system' }, detail: { first_seq: 1, last_seq: 2 } })
    const r = verifyAudit(dir)
    expect(r).toMatchObject({ ok: true, files: 1, events: 4, first_seq: 6, last_seq: 9, after_prune: true })
  })

  it('says empty for a log with no events, and repeats nothing when AUDIT_LOG is off', () => {
    process.env.AUDIT_DIR = dir
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    startAudit()
    expect(log).toHaveBeenCalledWith('[audit] head: empty')
    log.mockClear()
    setAuditWriterForTests(null)
    process.env.AUDIT_LOG = 'off'
    startAudit()
    expect(log.mock.calls).toEqual([['[audit] off (AUDIT_LOG)']])
  })

  it('does not prune when the log cannot be opened', async () => {
    await fill()
    fs.rmSync(path.join(dir, '2026-12.jsonl'))
    fs.mkdirSync(path.join(dir, '2026-12.jsonl'))               // the newest "file" is a directory: the writer cannot open
    process.env.AUDIT_DIR = dir
    setAuditWriterForTests(null)
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    auditTick(new Date('2026-12-15T12:00:00Z'))
    expect(fs.readdirSync(dir)).toEqual(['2025-10.jsonl', '2025-11.jsonl', '2026-12.jsonl'])
    expect(log).not.toHaveBeenCalled()
  })
})

describe('the newest file and odd files', () => {
  const now = new Date('2026-12-15T12:00:00Z')

  it('never removes the newest month file, however old, and the chain continues after a tick and a restart', async () => {
    let clock = new Date('2026-10-05T10:00:00Z')
    const w = createAuditWriter({ dir, now: () => clock })
    await w.record(input(1))
    clock = new Date('2026-11-05T10:00:00Z')
    await w.record(input(2))
    expect(pruneAudit(dir, DAY, now).map(r => r.file)).toEqual(['2026-10.jsonl'])
    expect(fs.readdirSync(dir)).toEqual(['2026-11.jsonl'])
    process.env.AUDIT_DIR = dir
    setAuditWriterForTests(w)
    vi.spyOn(console, 'log').mockImplementation(() => {})
    process.env.AUDIT_KEEP = '1d'
    auditTick(now)
    await w.idle()
    expect(fs.readdirSync(dir)).toEqual(['2026-11.jsonl'])
    const w2 = createAuditWriter({ dir, now: () => now })
    const e = await w2.record(input(3))
    expect(e!.seq).toBe(3)                                      // 2026-10 went in the direct call (no event), 2026-11 stayed
    expect(verifyAudit(dir)).toMatchObject({ ok: true, after_prune: true })
  })

  it('keeps a file with no readable event and says so', () => {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, '2025-01.jsonl'), 'garbage\n')
    fs.writeFileSync(path.join(dir, '2025-02.jsonl'), '')
    fs.writeFileSync(path.join(dir, '2026-12.jsonl'), '')
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(pruneAudit(dir, DAY, now)).toEqual([])
    expect(fs.readdirSync(dir)).toEqual(['2025-01.jsonl', '2025-02.jsonl', '2026-12.jsonl'])
    expect(err).toHaveBeenCalledWith('[audit] cannot prune 2025-01.jsonl: no readable event')
    expect(err).toHaveBeenCalledWith('[audit] cannot prune 2025-02.jsonl: no readable event')
  })

  it('never removes the newest file that holds an event, when a newer one is empty', async () => {
    await fill()
    fs.writeFileSync(path.join(dir, '2027-01.jsonl'), '')        // made by an append that failed at once
    const removed = pruneAudit(dir, 365 * DAY, new Date('2028-03-01T00:00:00Z'))
    expect(removed.map(r => r.file)).toEqual(['2025-10.jsonl', '2025-11.jsonl'])
    expect(fs.readdirSync(dir)).toEqual(['2026-12.jsonl', '2027-01.jsonl'])
  })

  it('prunes as usual while the newest file is named ahead of the clock', async () => {
    const w = await fill()
    const ahead = createAuditWriter({ dir, now: () => new Date('2027-03-01T00:00:00Z') })
    await ahead.record(input(8))
    expect(w.head().seq).toBe(7)
    expect(pruneAudit(dir, 365 * DAY, now).map(r => r.file)).toEqual(['2025-10.jsonl', '2025-11.jsonl'])
    expect(fs.readdirSync(dir)).toEqual(['2026-12.jsonl', '2027-03.jsonl'])
    expect(verifyAudit(dir)).toMatchObject({ ok: true, after_prune: true })
  })

  it('ignores a name with a month or year that cannot be', () => {
    fs.mkdirSync(dir, { recursive: true })
    for (const n of ['2026-13.jsonl', '2026-00.jsonl', '1969-12.jsonl']) fs.writeFileSync(path.join(dir, n), '')
    fs.writeFileSync(path.join(dir, '2020-01.jsonl'), '')
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    pruneAudit(dir, DAY, now)
    expect(fs.readdirSync(dir)).toHaveLength(4)
    expect(err).not.toHaveBeenCalledWith(expect.stringContaining('2026-13'))
  })
})
