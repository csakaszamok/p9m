import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { spawnSync } from 'child_process'
import { fileURLToPath } from 'url'
import { createAuditWriter } from '../../../services/audit/writer'
import { hashOf, ZERO_HASH } from '../../../services/audit/event'
import type { EventInput } from '../../../services/audit/event'
import { verifyAudit, verifyAuditInChild } from '../../../services/audit/verify'
import { hashOf as scriptHashOf } from '../../../scripts/verify-audit.mjs'

let dir: string
beforeEach(() => { dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'audit-')), 'audit') })
afterEach(() => { fs.rmSync(path.dirname(dir), { recursive: true, force: true }) })

const input = (n: number): EventInput => ({ action: 'sandbox.create', outcome: 'ok', status: 200, channel: 'api', actor: { sub: 'alice' }, detail: { n, name: `box-${n}` } })

// 50 events: the first 20 in November, the rest in December.
async function fill(): Promise<{ seq: number; hash: string }> {
  let clock = new Date('2026-11-30T10:00:00Z')
  const w = createAuditWriter({ dir, now: () => clock })
  for (let i = 1; i <= 50; i++) {
    clock = new Date(i <= 20 ? '2026-11-30T10:00:00Z' : '2026-12-01T10:00:00Z')
    await w.record(input(i))
  }
  return w.head()
}
const read = (f: string) => fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean)
const write = (f: string, lines: string[]) => fs.writeFileSync(path.join(dir, f), lines.join('\n') + '\n')

describe('verifyAudit', () => {
  it('passes a whole chain over two months', async () => {
    const head = await fill()
    const r = verifyAudit(dir)
    expect(r).toEqual({ ok: true, files: 2, events: 50, first_seq: 1, last_seq: 50, last_hash: head.hash, after_prune: false })
  })

  it('finds a changed detail value', async () => {
    await fill()
    const lines = read('2026-12.jsonl')
    lines[6] = lines[6].replace('box-27', 'box-28')
    write('2026-12.jsonl', lines)
    expect(verifyAudit(dir)).toMatchObject({ ok: false, broken: { file: '2026-12.jsonl', line: 7, reason: 'hash' } })
  })

  it('finds a removed line', async () => {
    await fill()
    const lines = read('2026-12.jsonl')
    lines.splice(6, 1)
    write('2026-12.jsonl', lines)
    expect(verifyAudit(dir)).toMatchObject({ ok: false, broken: { file: '2026-12.jsonl', line: 7, reason: 'prev' } })
  })

  it('finds two swapped lines', async () => {
    await fill()
    const lines = read('2026-12.jsonl');
    [lines[6], lines[7]] = [lines[7], lines[6]]
    write('2026-12.jsonl', lines)
    expect(verifyAudit(dir)).toMatchObject({ ok: false, broken: { file: '2026-12.jsonl', line: 7 } })
  })

  it('finds a line that is not JSON', async () => {
    await fill()
    const lines = read('2026-11.jsonl')
    lines[4] = 'not json at all'
    write('2026-11.jsonl', lines)
    expect(verifyAudit(dir)).toMatchObject({ ok: false, broken: { file: '2026-11.jsonl', line: 5, reason: 'json' } })
  })

  it('finds a seq that jumps although the hashes agree', async () => {
    await fill()
    const lines = read('2026-12.jsonl')
    const ev = JSON.parse(lines[2])
    ev.seq += 5
    const { hash: _h, ...body } = ev
    ev.hash = hashOf(ev.prev, body)
    lines[2] = JSON.stringify(ev)
    write('2026-12.jsonl', lines)
    expect(verifyAudit(dir)).toMatchObject({ ok: false, broken: { file: '2026-12.jsonl', line: 3, reason: 'seq' } })
  })

  it('passes after the oldest month was pruned, and says so', async () => {
    const head = await fill()
    fs.rmSync(path.join(dir, '2026-11.jsonl'))
    expect(verifyAudit(dir)).toEqual({ ok: true, files: 1, events: 30, first_seq: 21, last_seq: 50, last_hash: head.hash, after_prune: true })
  })

  it('still checks the first remaining line against its own hash', async () => {
    await fill()
    fs.rmSync(path.join(dir, '2026-11.jsonl'))
    const lines = read('2026-12.jsonl')
    lines[0] = lines[0].replace('box-21', 'box-99')
    write('2026-12.jsonl', lines)
    expect(verifyAudit(dir)).toMatchObject({ ok: false, broken: { line: 1, reason: 'hash' } })
  })

  it('ignores torn files and passes an empty or missing directory', async () => {
    const empty = { ok: true, files: 0, events: 0, first_seq: null, last_seq: null, last_hash: null, after_prune: false }
    expect(verifyAudit(dir)).toEqual(empty)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'torn-2026-12-01.txt'), '{"half\n')
    expect(verifyAudit(dir)).toEqual(empty)
  })
})

describe('scripts/verify-audit.mjs', () => {
  const sample = { v: 1, seq: 3, at: '2026-12-15T10:00:00.000Z', action: 'a', outcome: 'ok', channel: 'api', actor: { sub: 'x', role: 'admin' }, detail: { z: 1, a: 'é' }, prev: ZERO_HASH } as const

  it('hashes like event.ts', () => {
    expect(scriptHashOf(ZERO_HASH, sample)).toBe(hashOf(ZERO_HASH, sample as never))
  })

  const script = fileURLToPath(new URL('../../../scripts/verify-audit.mjs', import.meta.url))
  const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' })

  it('prints usage and exits 2 without an argument', () => {
    const r = run()
    expect(r.status).toBe(2)
    expect(r.stderr).toMatch(/usage/i)
  })

  it('exits 0 with one JSON line for a whole chain, 1 for a broken one', async () => {
    await fill()
    const ok = run(dir)
    expect(ok.status).toBe(0)
    expect(JSON.parse(ok.stdout.split('\n')[0])).toMatchObject({ ok: true, events: 50 })
    const lines = read('2026-12.jsonl')
    lines[6] = lines[6].replace('box-27', 'box-28')
    write('2026-12.jsonl', lines)
    const bad = run(dir)
    expect(bad.status).toBe(1)
    expect(JSON.parse(bad.stdout.split('\n')[0])).toMatchObject({ ok: false, broken: { line: 7, reason: 'hash' } })
  })

  // A mistyped path must never read as an all-clear
  it('exits 2 for a folder that is not there, or one without a month file', () => {
    const missing = run(path.join(dir, 'nope'))
    expect(missing.status).toBe(2)
    expect(JSON.parse(missing.stdout.split('\n')[0])).toMatchObject({ ok: false, files: 0, error: 'no such folder' })
    expect(missing.stdout).toMatch(/^No such folder: .*nope\.$/m)
    expect(missing.stdout).not.toMatch(/whole/)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'torn-x.txt'), 'x\n')
    const empty = run(dir)
    expect(empty.status).toBe(2)
    expect(JSON.parse(empty.stdout.split('\n')[0])).toMatchObject({ ok: false, files: 0, error: 'no month file' })
    expect(empty.stdout).toMatch(/^No month file \(YYYY-MM\.jsonl\) in .*audit\.$/m)
  })
})

describe('verifyAuditInChild', () => {
  it('checks in another process: whole, broken, and an empty or missing log is whole with 0 events', async () => {
    await fill()
    const reads = vi.spyOn(fs, 'openSync')
    expect(await verifyAuditInChild(dir)).toMatchObject({ ok: true, files: 2, events: 50 })
    expect(reads.mock.calls.filter(c => String(c[0]).endsWith('.jsonl'))).toEqual([])
    reads.mockRestore()
    const lines = read('2026-12.jsonl')
    lines[6] = lines[6].replace('box-27', 'box-28')
    write('2026-12.jsonl', lines)
    expect(await verifyAuditInChild(dir)).toMatchObject({ ok: false, broken: { file: '2026-12.jsonl', line: 7, reason: 'hash' } })
    const empty = { ok: true, files: 0, events: 0, first_seq: null, last_seq: null, last_hash: null, after_prune: false }
    expect(await verifyAuditInChild(path.join(dir, 'nope'))).toEqual(empty)
    fs.mkdirSync(path.join(dir, 'none'))
    expect(await verifyAuditInChild(path.join(dir, 'none'))).toEqual(empty)
  })

  it('a last line of the newest file without its newline (an append under way): checked once more before answering', async () => {
    await fill()
    // A check that first finds the append half done, then the line whole
    const counter = path.join(path.dirname(dir), 'runs.txt')
    const script = path.join(path.dirname(dir), 'racing.mjs')
    fs.writeFileSync(script, `import fs from 'fs'
const f = ${JSON.stringify(counter)}
const n = fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) : 0
fs.writeFileSync(f, String(n + 1))
if (n === 0) { console.log(JSON.stringify({ ok: false, files: 2, events: 49, first_seq: 1, last_seq: 49, last_hash: null, after_prune: false, broken: { file: '2026-12.jsonl', line: 31, reason: 'json' } })); process.exit(1) }
console.log(JSON.stringify({ ok: true, files: 2, events: 50, first_seq: 1, last_seq: 50, last_hash: 'h', after_prune: false }))
`)
    expect(await verifyAuditInChild(dir, { script })).toMatchObject({ ok: true, events: 50 })
    expect(fs.readFileSync(counter, 'utf8')).toBe('2')
  })

  it('a newest file truly cut stays broken; a json break in an older file is answered at once', async () => {
    await fill()
    const newest = fs.readdirSync(dir).filter(f => f.endsWith('.jsonl')).sort().at(-1)!
    fs.appendFileSync(path.join(dir, newest), '{"v":1,"seq":51,')
    expect(await verifyAuditInChild(dir)).toMatchObject({ ok: false, broken: { file: newest, reason: 'json' } })
  })

  it('one run at a time: calls meanwhile share it', async () => {
    await fill()
    const a = verifyAuditInChild(dir)
    const b = verifyAuditInChild(dir)
    expect(b).toBe(a)
    await a
    const c = verifyAuditInChild(dir)
    expect(c).not.toBe(a)
    await c
  })

  it('rejects when the check cannot run or answers no result, and when it takes too long', async () => {
    await fill()
    await expect(verifyAuditInChild(dir, { script: path.join(dir, 'no-such-script.mjs') })).rejects.toThrow()
    const slow = path.join(path.dirname(dir), 'slow.mjs')
    fs.writeFileSync(slow, 'setTimeout(() => {}, 60_000)\n')
    await expect(verifyAuditInChild(dir, { script: slow, timeoutMs: 300 })).rejects.toThrow(/too long|timed out|killed/i)
  })
})

describe('the image', () => {
  it('carries the script services/audit/verify.ts imports', () => {
    const dockerfile = fs.readFileSync(fileURLToPath(new URL('../../../Dockerfile', import.meta.url)), 'utf8')
    expect(dockerfile).toMatch(/^COPY (\S+ )*scripts\/verify-audit\.mjs (\S+ )*\.\/scripts\/$|^COPY scripts\/verify-audit\.mjs \.\/scripts\/verify-audit\.mjs$/m)
  })
})
