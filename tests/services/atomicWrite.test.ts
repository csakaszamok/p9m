import { describe, it, expect, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { writeFileAtomic } from '../../services/atomicWrite'

describe('writeFileAtomic', () => {
  it('writes through a temp file and a rename', () => {
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-aw-')), 'x.json')
    writeFileAtomic(f, '{"a":1}')
    expect(fs.readFileSync(f, 'utf8')).toBe('{"a":1}')
  })
  // Windows: a virus scanner holding the fresh file makes rename fail with EPERM for a moment
  it('retries a rename that fails for a moment, and gives up on a lasting failure', () => {
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-aw-')), 'y.json')
    let fails = 2
    const rename = vi.fn((a: string, b: string) => { if (fails-- > 0) throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); fs.renameSync(a, b) })
    writeFileAtomic(f, 'ok', { rename })
    expect(fs.readFileSync(f, 'utf8')).toBe('ok')
    expect(rename).toHaveBeenCalledTimes(3)
    const always = vi.fn(() => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }) })
    expect(() => writeFileAtomic(f, 'no', { rename: always })).toThrow('EPERM')
  })
  it('with a mode: the file has it, also over one left by a write cut short; a write that fails keeps the old one and leaves nothing', () => {
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-aw-')), 'z.json')
    const tmp = `${f}.${process.pid}.tmp`
    fs.writeFileSync(tmp, 'part', { mode: 0o644 })
    writeFileAtomic(f, 'old', { mode: 0o600 })
    expect(fs.readFileSync(f, 'utf8')).toBe('old')
    if (process.platform !== 'win32') expect(fs.statSync(f).mode & 0o777).toBe(0o600)
    expect(() => writeFileAtomic(f, 'new', { mode: 0o600, rename: () => { throw new Error('no') } })).toThrow('no')
    const spy = vi.spyOn(fs, 'writeFileSync').mockImplementationOnce(() => { throw new Error('disk full') })
    try { expect(() => writeFileAtomic(f, 'new', { mode: 0o600 })).toThrow('disk full') } finally { spy.mockRestore() }
    expect(fs.readFileSync(f, 'utf8')).toBe('old')
    expect(fs.existsSync(tmp)).toBe(false)
  })
})
