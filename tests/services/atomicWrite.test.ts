import { describe, it, expect, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { syncTree, writeFileAtomic } from '../../services/atomicWrite'

describe('syncTree', () => {
  it('every file and folder, the two folders above it too; no link is followed, and a failure is thrown', async () => {
    const up = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-st-')), dir = path.join(up, 'admin', 'x'), at = (...p: string[]) => path.join(dir, ...p)
    fs.mkdirSync(at('volumes'), { recursive: true }); fs.writeFileSync(at('manifest.json'), '{}'); fs.writeFileSync(at('volumes', 'a.tar.gz'), 'a'); fs.symlinkSync('/etc/hostname', at('link'))
    const real = fs.promises.open, open = vi.spyOn(fs.promises, 'open'), synced: string[] = []
    let bad = ''
    open.mockImplementation(async (p, ...rest) => {
      const f = await real(p, ...rest), sync = f.sync.bind(f)
      f.sync = async () => { if (p === bad) throw new Error('EIO'); await sync(); synced.push(String(p)) }
      return f
    })
    try {
      await syncTree(dir)
      expect(synced.sort()).toEqual([up, path.join(up, 'admin'), dir, at('manifest.json'), at('volumes'), at('volumes', 'a.tar.gz')].sort())
      bad = at('volumes', 'a.tar.gz'); await expect(syncTree(dir)).rejects.toThrow('EIO')
    } finally { open.mockRestore() }
  })
})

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
