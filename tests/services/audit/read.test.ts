import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { createAuditWriter } from '../../../services/audit/writer'
import type { AuditEvent, EventInput } from '../../../services/audit/event'
import { matches, parseFilter, readAudit, streamAudit, CSV_COLUMNS, csvRow } from '../../../services/audit/read'
import type { AuditFilter } from '../../../services/audit/read'

// 250 events over three month files: 80 in October, 90 in November, 80 in December 2026
let dir: string
async function fill(target: string, inputs: Array<[Date, EventInput]>): Promise<void> {
  let at = inputs[0][0]
  const w = createAuditWriter({ dir: target, now: () => at })
  for (const [when, input] of inputs) { at = when; await w.record(input) }
}
const day = (month: number, i: number) => new Date(Date.UTC(2026, month, 1 + (i % 28), 10, 0, i % 60))
const actions = ['token.create', 'token.revoke', 'tokens', 'sandbox.start']

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-read-'))
  const inputs: Array<[Date, EventInput]> = []
  const months: Array<[number, number]> = [[9, 80], [10, 90], [11, 80]]
  for (const [month, n] of months) {
    for (let i = 0; i < n; i++) {
      const k = inputs.length
      inputs.push([day(month, i), {
        action: actions[k % 4], outcome: k % 5 === 0 ? 'denied' : 'ok', status: 200, channel: 'api',
        actor: { sub: k % 2 ? 'anna@x.test' : 'admin' }, ip: k % 3 ? '10.0.0.1' : '10.0.0.2',
        target: { kind: 'sandbox', name: k % 2 ? 'p9m-a' : 'p9m-b', owner: 'anna@x.test' },
      }])
    }
  }
  await fill(dir, inputs)
  // Not month files: ignored
  fs.writeFileSync(path.join(dir, 'torn-2026-12-01T00-00-00.000Z.txt'), '{"half\n')
})
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))

const all = async (f: AuditFilter): Promise<AuditEvent[]> => {
  const out: AuditEvent[] = []
  let before: number | undefined
  for (;;) {
    const page = await readAudit(dir, f, { before, limit: 500 })
    out.push(...page.events)
    if (page.next_before === null) return out
    before = page.next_before
  }
}

describe('readAudit', () => {
  it('newest first, 100 a page, paged by seq down to 1', async () => {
    const first = await readAudit(dir, {}, { limit: 100 })
    expect(first.events.map(e => e.seq)).toEqual(Array.from({ length: 100 }, (_, i) => 250 - i))
    expect(first.next_before).toBe(151)
    const second = await readAudit(dir, {}, { before: 151, limit: 100 })
    expect(second.events[0].seq).toBe(150)
    expect(second.events.at(-1)!.seq).toBe(51)
    const third = await readAudit(dir, {}, { before: second.next_before!, limit: 100 })
    expect(third.events.map(e => e.seq)).toEqual(Array.from({ length: 50 }, (_, i) => 50 - i))
    expect(third.next_before).toBeNull()
  })

  it('a page that ends exactly at the last event has no next page', async () => {
    const page = await readAudit(dir, {}, { before: 101, limit: 100 })
    expect(page.events).toHaveLength(100)
    expect(page.next_before).toBeNull()
  })

  it('action: a prefix when it ends with a dot, else exact', async () => {
    const prefix = await all({ action: 'token.' })
    expect(new Set(prefix.map(e => e.action))).toEqual(new Set(['token.create', 'token.revoke']))
    const exact = await all({ action: 'tokens' })
    expect(exact.length).toBeGreaterThan(0)
    expect(exact.every(e => e.action === 'tokens')).toBe(true)
  })

  it('outcome, actor, ip, target and owner', async () => {
    const denied = await all({ outcome: 'denied' })
    expect(denied).toHaveLength(50)
    expect(denied.every(e => e.outcome === 'denied')).toBe(true)
    expect((await all({ actor: 'anna@x.test' })).every(e => e.actor.sub === 'anna@x.test')).toBe(true)
    expect(await all({ actor: 'anna@x.test' })).toHaveLength(125)
    expect(await all({ ip: '10.0.0.2' })).toHaveLength(84)
    expect((await all({ target: 'p9m-a' })).every(e => e.target?.name === 'p9m-a')).toBe(true)
    expect(await all({ target: 'p9m-a', actor: 'admin' })).toEqual([])
    expect(await all({ owner: 'nobody@x.test' })).toEqual([])
    expect(await all({ scope: { kind: 'token', name: 'p9m-a' } })).toEqual([])
  })

  it('match=contains: any part of the value, case ignored; in quotes the whole value', async () => {
    const f = (q: string) => parseFilter(new URLSearchParams(q)) as AuditFilter
    expect(await all(f('match=contains&actor=ANNA'))).toHaveLength(125)
    expect(new Set((await all(f('match=contains&action=token'))).map(e => e.action))).toEqual(new Set(['token.create', 'token.revoke', 'tokens']))
    expect(new Set((await all(f('match=contains&action=.re'))).map(e => e.action))).toEqual(new Set(['token.revoke']))
    expect(await all(f('match=contains&ip=0.0.2'))).toHaveLength(84)
    expect(await all(f('match=contains&target=p9m'))).toHaveLength(250)
    expect(await all(f('match=contains&target="p9m"'))).toEqual([])
    expect(await all(f('match=contains&target="P9M-a"'))).toHaveLength(125)
    expect((await all(f('match=contains&owner=anna&outcome=denied')))).toHaveLength(50)
    // Without it, as before
    expect(await all(f('actor=anna'))).toEqual([])
    expect(await all(f('match=exact&actor=anna'))).toEqual([])
    expect(parseFilter(new URLSearchParams('match=meh'))).toEqual({ error: 'match: exact or contains' })
    expect(parseFilter(new URLSearchParams('views=meh'))).toEqual({ error: 'views: show or hide' })
  })

  it('the scope is exact whatever match says', async () => {
    expect(await all({ match: 'contains', scope: { kind: 'sandbox', name: 'p9m' } })).toEqual([])
    expect(await all({ match: 'contains', scope: { kind: 'sandbox', name: 'p9m-a', owner: 'na@x.test' } })).toEqual([])
    expect(await all({ match: 'contains', scope: { kind: 'sandbox', name: 'p9m-a', owner: 'Anna@x.test' } })).toHaveLength(125)
  })

  it('views=hide: without the successful looks at the log; refused ones and exports stay; action audit shows them', () => {
    const e = (action: string, outcome = 'ok') => ({ action, outcome, at: '2026-12-01', actor: { sub: 'admin' } }) as AuditEvent
    for (const a of ['audit.read', 'audit.verify', 'sandbox.audit.read']) {
      expect(matches(e(a), { views: 'hide' }), a).toBe(false)
      expect(matches(e(a), {}), a).toBe(true)
      expect(matches(e(a, 'denied'), { views: 'hide' }), a).toBe(true)
      expect(matches(e(a), { views: 'hide', match: 'contains', action: 'audit' }), a).toBe(true)
    }
    expect(matches(e('audit.export'), { views: 'hide' })).toBe(true)
    expect(matches(e('sandbox.start'), { views: 'hide' })).toBe(true)
  })

  it('from: files before it are not opened; to: later files are, a clock set back writes on in a newer file', async () => {
    const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-read-range-'))
    try {
      fs.copyFileSync(path.join(dir, '2026-11.jsonl'), path.join(copy, '2026-11.jsonl'))
      // Opening it would fail (a directory under a month file's name)
      fs.mkdirSync(path.join(copy, '2026-10.jsonl'))
      // The writer never goes back to an older file: a November time can stand in December's
      const late = { ...JSON.parse(fs.readFileSync(path.join(dir, '2026-12.jsonl'), 'utf8').split('\n')[0]), at: '2026-11-30T23:00:00.000Z' }
      fs.writeFileSync(path.join(copy, '2026-12.jsonl'), JSON.stringify(late) + '\n')
      const f = parseFilter(new URLSearchParams('from=2026-11-01&to=2026-11-30'))
      expect('error' in f).toBe(false)
      const page = await readAudit(copy, f as AuditFilter, { limit: 500 })
      expect(page.events).toHaveLength(91)
      expect(page.events[0].at).toBe('2026-11-30T23:00:00.000Z')
      expect(page.events.every(e => e.at.startsWith('2026-11-'))).toBe(true)
      // Within a file: by the event's time; to= a date is the whole of that day
      const some = parseFilter(new URLSearchParams('from=2026-11-05T00:00:00Z&to=2026-11-06'))
      const got = (await readAudit(copy, some as AuditFilter, { limit: 500 })).events
      expect(got.length).toBeGreaterThan(0)
      expect(got.every(e => e.at >= '2026-11-05' && e.at < '2026-11-07')).toBe(true)
    } finally { fs.rmSync(copy, { recursive: true, force: true }) }
  })

  it('a missing directory is an empty log; a malformed line is skipped', async () => {
    expect(await readAudit(path.join(dir, 'nope'), {}, { limit: 10 })).toEqual({ events: [], next_before: null })
    const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-read-bad-'))
    try {
      const lines = fs.readFileSync(path.join(dir, '2026-10.jsonl'), 'utf8').split('\n')
      lines.splice(3, 0, '{not json', '[]', '"x"')
      fs.writeFileSync(path.join(copy, '2026-10.jsonl'), lines.join('\n'))
      const page = await readAudit(copy, {}, { limit: 500 })
      expect(page.events).toHaveLength(80)
    } finally { fs.rmSync(copy, { recursive: true, force: true }) }
  })
})

describe('parseFilter', () => {
  it('reads the filter, ignores before and limit', () => {
    expect(parseFilter(new URLSearchParams('action=token.&outcome=denied&actor=a@x.test&ip=1.2.3.4&target=p9m-a&owner=b@x.test&before=4&limit=5')))
      .toEqual({ action: 'token.', outcome: 'denied', actor: 'a@x.test', ip: '1.2.3.4', target: 'p9m-a', owner: 'b@x.test' })
    expect(parseFilter(new URLSearchParams('from=2026-11-05T10:00:00+02:00'))).toEqual({ from: '2026-11-05T08:00:00.000Z' })
    expect(parseFilter(new URLSearchParams('to=2026-11-06'))).toEqual({ to: '2026-11-06T23:59:59.999Z' })
  })
  it('refuses what is not one', () => {
    for (const q of ['from=yesterday', 'to=2026-13-01', 'outcome=maybe', `actor=${'x'.repeat(300)}`, 'from=2026-12-01&to=2026-11-01']) {
      expect(parseFilter(new URLSearchParams(q)), q).toHaveProperty('error')
    }
  })
})

async function text(stream: ReadableStream<Uint8Array>): Promise<string> {
  return new Response(stream).text()
}

describe('streamAudit', () => {
  it('jsonl: oldest first, the whole filtered set, one event a line', async () => {
    const lines = (await text(streamAudit(dir, { action: 'token.' }, 'jsonl'))).split('\n').filter(Boolean)
    const seqs = lines.map(l => (JSON.parse(l) as AuditEvent).seq)
    expect(seqs).toHaveLength(126)
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b))
  })

  it('csv: the header is CSV_COLUMNS, a row per event', async () => {
    const out = await text(streamAudit(dir, { outcome: 'denied' }, 'csv'))
    const rows = out.split('\r\n').filter(Boolean)
    expect(rows[0]).toBe(CSV_COLUMNS.join(','))
    expect(CSV_COLUMNS).toEqual(['seq', 'at', 'action', 'outcome', 'status', 'channel', 'actor', 'via', 'token_id', 'ip', 'target_kind', 'target', 'owner', 'detail', 'hash'])
    expect(rows).toHaveLength(51)
    expect(rows[1]).toMatch(/^"1","2026-10-01T10:00:00\.000Z","token\.create","denied","200","api","admin","","","10\.0\.0\.2","sandbox","p9m-b","anna@x\.test","","[0-9a-f]{64}"$/)
  })

  it('a read that fails midway: logged, and the stream errors (never a clean end)', async () => {
    const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-read-fail-'))
    try {
      fs.copyFileSync(path.join(dir, '2026-10.jsonl'), path.join(copy, '2026-10.jsonl'))
      fs.mkdirSync(path.join(copy, '2026-11.jsonl'))                // reading it fails
      const err = vi.spyOn(console, 'error').mockImplementation(() => {})
      await expect(text(streamAudit(copy, {}, 'jsonl'))).rejects.toThrow()
      expect(err).toHaveBeenCalledWith(expect.stringMatching(/^\[audit\] export failed: /))
      err.mockRestore()
    } finally { fs.rmSync(copy, { recursive: true, force: true }) }
  })

  it('csv: quotes doubled, a newline stays inside its record, a formula is defused', async () => {
    const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-read-csv-'))
    try {
      await fill(copy, [[new Date('2026-12-02T00:00:00Z'), {
        action: 'sandbox.files.read', outcome: 'ok', channel: 'api', actor: { sub: '=HYPERLINK("x")', via: 'token', token_id: '+1' },
        ip: '-2', target: { kind: 'sandbox', name: '@sum', owner: 'a"b\nc' }, detail: { path: '=cmd()' },
      }]])
      const out = await text(streamAudit(copy, {}, 'csv'))
      const record = out.slice(out.indexOf('\r\n') + 2)
      expect(record).toContain(`"'=HYPERLINK(""x"")","token","'+1","'-2","sandbox","'@sum","a""b\nc"`)
      // The detail cell is JSON, its string values defused the same way, then quoted
      expect(record).toContain(`"{""path"":""'=cmd()""}"`)
      expect(record.endsWith('\r\n')).toBe(true)
      expect(record.split('\r\n').filter(Boolean)).toHaveLength(1)
      expect(csvRow(['=cmd()'])).toBe(`"'=cmd()"\r\n`)
      expect(csvRow(['\t=x', '\r=y'])).toBe(`"'\t=x","'\r=y"\r\n`)
    } finally { fs.rmSync(copy, { recursive: true, force: true }) }
  })
})
