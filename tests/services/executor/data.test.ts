import { describe, it, expect, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { MOVED_FILES, moveExecutorData } from '../../../services/executor/data'
import { persistedRangesStore } from '../../../services/egress/ranges'

function data() {
  const from = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-data-'))
  const to = path.join(from, 'executor')
  for (const f of MOVED_FILES) fs.writeFileSync(path.join(from, f), JSON.stringify({ f }), { mode: 0o640 })
  return { from, to }
}
const quiet = () => {}

describe("the executor's data", () => {
  it('first start: copies all five, leaves the originals byte for byte, makes its folder 0750 and the closed ones in it 0700', () => {
    const { from, to } = data()
    const before = MOVED_FILES.map(f => fs.readFileSync(path.join(from, f)))
    expect(moveExecutorData({ from, to, log: quiet }).copied).toEqual([...MOVED_FILES])
    expect(MOVED_FILES.map(f => fs.readFileSync(path.join(from, f)))).toEqual(before)
    expect(MOVED_FILES.map(f => fs.readFileSync(path.join(to, f)))).toEqual(before)
    if (process.platform !== 'win32') {
      expect(fs.statSync(to).mode & 0o777).toBe(0o750)
      for (const d of ['audit', 'copies', 'exports']) expect(fs.statSync(path.join(to, d)).mode & 0o777, d).toBe(0o700)
      expect(fs.statSync(path.join(to, MOVED_FILES[0])).mode & 0o777).toBe(0o640)
    }
  })

  it.skipIf(process.getuid?.() !== 0)("the web's group reads the folder and what is copied into it, without root", () => {
    const { from, to } = data()
    moveExecutorData({ from, to, log: quiet })
    expect(fs.statSync(to).gid).toBe(10001)
    expect(fs.statSync(path.join(to, MOVED_FILES[0])).gid).toBe(10001)
  })

  it('audit/ left open by an earlier hand is closed again', () => {
    const { from, to } = data()
    fs.mkdirSync(path.join(to, 'audit'), { recursive: true, mode: 0o755 })
    moveExecutorData({ from, to, log: quiet })
    if (process.platform !== 'win32') expect(fs.statSync(path.join(to, 'audit')).mode & 0o777).toBe(0o700)
  })

  it('a second start copies nothing', () => {
    const { from, to } = data()
    moveExecutorData({ from, to, log: quiet })
    expect(moveExecutorData({ from, to, log: quiet }).copied).toEqual([])
  })

  it('an original written after its copy (a rollback ran meanwhile): that one again', () => {
    const { from, to } = data()
    moveExecutorData({ from, to, log: quiet })
    const f = path.join(from, 'disk-usage.json')
    fs.writeFileSync(f, '{"rolled":"back"}')
    const later = new Date(Date.now() + 60_000)
    fs.utimesSync(f, later, later)
    expect(moveExecutorData({ from, to, log: quiet }).copied).toEqual(['disk-usage.json'])
    expect(fs.readFileSync(path.join(to, 'disk-usage.json'), 'utf8')).toBe('{"rolled":"back"}')
  })

  it('a missing original is skipped; the copy the executor wrote since is never overwritten by an older one', () => {
    const { from, to } = data()
    fs.rmSync(path.join(from, 'registry-gc.json'))
    expect(moveExecutorData({ from, to, log: quiet }).copied).not.toContain('registry-gc.json')
    const mine = path.join(to, 'backup-upkeep.json')
    fs.writeFileSync(mine, '{"new":true}')
    expect(moveExecutorData({ from, to, log: quiet }).copied).toEqual([])
    expect(fs.readFileSync(mine, 'utf8')).toBe('{"new":true}')
  })
})

describe("the executor's egress ranges", () => {
  it('closed until set; what was set is kept for its next start', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-ranges-')), 'executor', 'egress-ranges.json')
    const a = persistedRangesStore(file)
    expect(a.get()).toMatchObject({ closed: true, hostRanges: [] })
    const r = { never: ['10.0.0.0/8'], hostRanges: ['172.17.0.1'], closed: false, newMode: 'monitor' as const, ownersMayMonitor: true }
    a.set(r)
    expect(a.get()).toEqual(r)
    expect(persistedRangesStore(file).get()).toEqual(r)
    fs.writeFileSync(file, '{"never":"x"}')
    expect(persistedRangesStore(file).get()).toMatchObject({ closed: true })
  })
})

describe('review #2234: the upgrade step', () => {
  it('a file there that cannot be read stops it (said by name), after the others are copied; one not there is no problem', () => {
    const { from, to } = data()
    fs.rmSync(path.join(from, 'registry-gc.json'))
    const open = (f: string) => {
      if (f.endsWith('backup-upkeep.json')) throw Object.assign(new Error('denied'), { code: 'EACCES' })
      return fs.openSync(f, 'r')
    }
    expect(() => moveExecutorData({ from, to, log: quiet, open })).toThrow(/backup-upkeep\.json \(EACCES\)/)
    expect(fs.existsSync(path.join(to, 'backup-repositories.json'))).toBe(true)
    expect(fs.existsSync(path.join(to, 'registry-gc.json'))).toBe(false)
  })
  // The web writes data/: what it puts there is copied by root into a folder the web's group reads
  it.skipIf(process.platform === 'win32')("a link in data/ into the executor's own log is not followed; the rest is copied and the start goes on", () => {
    const { from, to } = data()
    fs.mkdirSync(path.join(to, 'audit'), { recursive: true })
    fs.writeFileSync(path.join(to, 'audit', '2026-12.jsonl'), 'SECRET', { mode: 0o600 })
    fs.rmSync(path.join(from, 'registry-gc.json'))
    fs.symlinkSync(path.join(to, 'audit', '2026-12.jsonl'), path.join(from, 'registry-gc.json'))
    const said: string[] = []
    expect(moveExecutorData({ from, to, log: s => said.push(s) }).copied).toEqual(MOVED_FILES.filter(f => f !== 'registry-gc.json'))
    expect(fs.existsSync(path.join(to, 'registry-gc.json'))).toBe(false)
    expect(said.join('\n')).toMatch(/not copied.*registry-gc\.json \(a link\)/)
  })
  it.skipIf(process.platform === 'win32')('a FIFO, a folder and a file far too large there: not copied, nothing hangs, the start goes on', () => {
    const { from, to } = data()
    for (const f of ['registry-gc.json', 'disk-usage.json', 'backup-upkeep.json']) fs.rmSync(path.join(from, f))
    execFileSync('mkfifo', [path.join(from, 'registry-gc.json')])
    fs.mkdirSync(path.join(from, 'disk-usage.json'))
    fs.writeFileSync(path.join(from, 'backup-upkeep.json'), ''); fs.truncateSync(path.join(from, 'backup-upkeep.json'), 65 * 1024 * 1024)
    expect(moveExecutorData({ from, to, log: quiet }).copied).toEqual(['backup-repositories.json', 'backups-deleted.json'])
  })
  it.skipIf(process.platform === 'win32')('a socket there does not stop the start either', async () => {
    const { from, to } = data()
    fs.rmSync(path.join(from, 'registry-gc.json'))
    const server = net.createServer().listen(path.join(from, 'registry-gc.json'))
    await once(server, 'listening')
    try { expect(moveExecutorData({ from, to, log: quiet }).copied).not.toContain('registry-gc.json') } finally { server.close() }
  })
  it('a write that takes only a part of what it is given (a disk nearly full) still leaves a whole copy', () => {
    const { from, to } = data()
    const text = JSON.stringify({ x: 'y'.repeat(100_000) })
    fs.writeFileSync(path.join(from, 'registry-gc.json'), text)
    const real = fs.writeSync
    vi.spyOn(fs, 'writeSync').mockImplementation(((fd: number, b: Buffer, off?: number | null, len?: number | null, pos?: number | null) => real(fd, b, off ?? 0, Math.min(len ?? b.length - (off ?? 0), 1000), pos)) as typeof fs.writeSync)
    try { moveExecutorData({ from, to, log: quiet }) } finally { vi.restoreAllMocks() }
    expect(fs.readFileSync(path.join(to, 'registry-gc.json'), 'utf8')).toBe(text)
  })
  it.skipIf(process.platform === 'win32')('a copy is never writable by others, whatever the original allows', () => {
    const { from, to } = data()
    fs.chmodSync(path.join(from, 'registry-gc.json'), 0o4777)
    moveExecutorData({ from, to, log: quiet })
    expect(fs.statSync(path.join(to, 'registry-gc.json')).mode & 0o7777).toBe(0o644)
  })
  it('reads data/ at LEGACY_DATA_DIR (the one-shot p9m-executor-data mounts it there)', () => {
    const { from } = data()
    const to = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-exec-'))
    const old = process.env.LEGACY_DATA_DIR
    process.env.LEGACY_DATA_DIR = from
    try { expect(moveExecutorData({ to, log: quiet }).copied).toEqual([...MOVED_FILES]) } finally {
      if (old === undefined) delete process.env.LEGACY_DATA_DIR; else process.env.LEGACY_DATA_DIR = old
    }
  })
})
