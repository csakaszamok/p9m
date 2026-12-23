import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import { createJournal, type Journal } from '../../../services/executor/journal'

const open: Journal<object>[] = []
afterEach(async () => { await Promise.all(open.splice(0).map(j => j.close())) })
function journal(o: { segmentBytes?: number; segments?: number } = {}, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-journal-'))) {
  const j = createJournal<{ kind: string; n?: number }>({ dir, ...o })
  open.push(j)
  return { j, dir }
}

describe('the event journal', () => {
  it('gives the events in order, after a cursor, with their place', async () => {
    const { j } = journal()
    j.append({ kind: 'a' }); const second = j.append({ kind: 'b' }); j.append({ kind: 'c' })
    const all = await j.read(null, 10, 1e6)
    expect(all).toEqual({ events: [{ kind: 'a', boot: j.boot, seq: 1 }, { kind: 'b', boot: j.boot, seq: 2 }, { kind: 'c', boot: j.boot, seq: 3 }] })
    expect(await j.read(second, 10, 1e6)).toEqual({ events: [{ kind: 'c', boot: j.boot, seq: 3 }] })
    expect(await j.read(j.head(), 10, 1e6)).toEqual({ events: [] })
  })
  it('gives at most max events, and about maxBytes (always one)', async () => {
    const { j } = journal()
    for (let n = 0; n < 5; n++) j.append({ kind: 'x', n })
    expect((await j.read(null, 2, 1e6) as { events: unknown[] }).events).toHaveLength(2)
    expect((await j.read(null, 10, 1) as { events: unknown[] }).events).toHaveLength(1)
  })
  it('closes a segment at segmentBytes, keeps only the newest ones, and reads across them', async () => {
    const { j, dir } = journal({ segmentBytes: 60, segments: 3 })
    for (let n = 1; n <= 12; n++) j.append({ kind: 'event', n })
    // Old segments are removed as their streams close: waited for, not a fixed pause (a busy host is slower)
    const files = () => fs.readdirSync(dir).filter(f => f.endsWith('.jsonl'))
    for (let i = 0; i < 300 && files().length !== 3; i++) await new Promise(r => setTimeout(r, 10))
    expect(files()).toHaveLength(3)
    const oldest = j.oldest()!
    expect(oldest.seq).toBeGreaterThan(1)
    const read = await j.read({ boot: j.boot, seq: oldest.seq - 1 }, 100, 1e6) as { events: Array<{ seq: number }> }
    expect(read.events.map(e => e.seq)).toEqual(Array.from({ length: 12 - oldest.seq + 1 }, (_, i) => oldest.seq + i))
    expect(j.bytes()).toBeLessThan(60 * 4)
  })
  it('a sealed segment cut short, changed or gone is a gap (the reader rebuilds); one read past it is not asked again', async () => {
    for (const harm of [
      (f: string) => fs.writeFileSync(f, fs.readFileSync(f, 'utf8').split('\n').slice(0, 1).join('\n')),
      (f: string) => fs.writeFileSync(f, '{"seq":'),
      (f: string) => fs.rmSync(f),
    ]) {
      const { j, dir } = journal({ segmentBytes: 150, segments: 8 }) // two events a segment
      for (let n = 1; n <= 8; n++) j.append({ kind: 'event', n })
      // A sealed segment is read once its file is written and closed: until then the harm would be written over
      expect(await j.read(null, 100, 1e6)).toMatchObject({ events: { length: 8 } })
      const kept = fs.readdirSync(dir).filter(f => f.endsWith('.jsonl')).sort((x, y) => Number(x.match(/-(\d+)\.jsonl$/)![1]) - Number(y.match(/-(\d+)\.jsonl$/)![1]))
      expect(kept.length).toBeGreaterThan(1)
      const first = kept[0] // the oldest kept: sealed
      harm(path.join(dir, first))
      expect(await j.read(null, 100, 1e6)).toEqual({ gap: true })
      // After a resync the reader is at the head: the bad segment is behind it
      const head = j.head()
      j.append({ kind: 'after' })
      expect(await j.read(head, 100, 1e6)).toEqual({ events: [{ kind: 'after', boot: j.boot, seq: head.seq + 1 }] })
    }
  })
  it('a cursor older than what is kept, ahead of it, or of another start is a gap', async () => {
    const { j } = journal({ segmentBytes: 60, segments: 2 })
    for (let n = 1; n <= 12; n++) j.append({ kind: 'event', n })
    expect(await j.read({ boot: j.boot, seq: 1 }, 10, 1e6)).toEqual({ gap: true })
    expect(await j.read({ boot: j.boot, seq: 13 }, 10, 1e6)).toEqual({ gap: true })
    expect(await j.read({ boot: 'another', seq: 12 }, 10, 1e6)).toEqual({ gap: true })
  })
  it('a new start on the same folder is a new boot, and the old files go', async () => {
    const { j, dir } = journal()
    j.append({ kind: 'a' })
    await j.close()
    const again = journal({}, dir).j
    expect(again.boot).not.toBe(j.boot)
    expect(await again.read({ boot: j.boot, seq: 1 }, 10, 1e6)).toEqual({ gap: true })
    expect(fs.readdirSync(dir).filter(f => f.startsWith(j.boot))).toEqual([])
  })
  it('waitFor resolves on an append, after its time, on an abort, and at once when there is something', async () => {
    const { j } = journal()
    const t0 = Date.now()
    await j.waitFor(j.head(), 30)
    expect(Date.now() - t0).toBeGreaterThanOrEqual(25)
    const waiting = j.waitFor(j.head(), 5000)
    j.append({ kind: 'a' })
    await waiting
    await j.waitFor({ boot: j.boot, seq: 0 }, 5000) // there is one
    const ac = new AbortController()
    const aborted = j.waitFor(j.head(), 5000, ac.signal)
    ac.abort()
    await aborted
  })
})
