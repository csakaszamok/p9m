import { describe, it, expect, vi, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { Writable } from 'node:stream'
import { saveOutput } from '../../scripts/save-output.mjs'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-save-'))
const file = path.join(dir, 'x.tar.gz')
const node = (code: string) => spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'pipe'] })
/** Prints for ever, unless it is told to end */
const endless = () => node("const w = () => { while (process.stdout.write('x'.repeat(65536))); process.stdout.once('drain', w) }; w()")

/** The disk is full after `after` bytes; the file is there, as far as it got */
function fullDisk(after: number) {
  vi.spyOn(fs, 'createWriteStream').mockImplementation(((p: string) => {
    fs.writeFileSync(p, 'partial')
    let n = 0
    return new Writable({ write(chunk: Buffer, _e, cb) { n += chunk.length; cb(n > after ? Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }) : null) } })
  }) as never)
}

afterEach(() => { vi.restoreAllMocks(); fs.rmSync(file, { force: true }) })

describe("a command's output, saved to a file", () => {
  it('is there whole when it resolves', async () => {
    await saveOutput(node("process.stdout.write('x'.repeat(3000000))"), file)
    expect(fs.statSync(file).size).toBe(3000000)
  })
  it('a full disk: an error for the caller, the command ended, the partial file gone', async () => {
    fullDisk(200_000)
    const proc = endless()
    await expect(saveOutput(proc, file)).rejects.toThrow('ENOSPC')
    expect(proc.exitCode !== null || proc.signalCode !== null).toBe(true)
    expect(fs.existsSync(file)).toBe(false)
  })
  it('a full disk at the very end, the command done and well', async () => {
    fullDisk(1)
    await expect(saveOutput(node("process.stdout.write('xyz')"), file)).rejects.toThrow('ENOSPC')
    expect(fs.existsSync(file)).toBe(false)
  })
  it('a file that cannot be opened', async () => {
    const proc = endless()
    await expect(saveOutput(proc, path.join(dir, 'none', 'x'))).rejects.toThrow('ENOENT')
    expect(proc.exitCode !== null || proc.signalCode !== null).toBe(true)
  })
  it('the command failed: what it said, no file', async () => {
    await expect(saveOutput(node("process.stdout.write('half'); console.error('tar: broken'); process.exitCode = 2"), file)).rejects.toThrow('tar: broken')
    expect(fs.existsSync(file)).toBe(false)
    await expect(saveOutput(node('process.exitCode = 3'), file)).rejects.toThrow('exit 3')
  })
  const filter = (code: string) => spawn(process.execPath, ['-e', code], { stdio: ['pipe', 'pipe', 'pipe'] })
  it('through a second program (gzip): what that prints', async () => {
    await saveOutput(node("process.stdout.write('abc')"), file, filter("process.stdin.on('data', d => process.stdout.write(String(d).toUpperCase()))"))
    expect(fs.readFileSync(file, 'utf8')).toBe('ABC')
  })
  it('the second program fails, half way or at once, or is not there: no file, the command ended', async () => {
    for (const [through, message] of [
      [() => filter("process.stdout.write('half'); process.stdin.once('data', () => process.exit(4))"), 'exit 4'], [() => filter('process.exit(5)'), 'exit 5'],
      [() => spawn('/no/such/gzip', [], { stdio: ['pipe', 'pipe', 'pipe'] }), 'ENOENT'],
    ] as const) {
      const proc = endless()
      await expect(saveOutput(proc, file, through())).rejects.toThrow(message)
      expect(proc.exitCode !== null || proc.signalCode !== null, message).toBe(true)
      expect(fs.existsSync(file), message).toBe(false)
    }
  })
  it('the command fails before the second program: what the command said, no file', async () => {
    await expect(saveOutput(node("console.error('no such image'); process.exitCode = 1"), file, filter('process.stdin.pipe(process.stdout)'))).rejects.toThrow('no such image')
    expect(fs.existsSync(file)).toBe(false)
  })
  it('the command cannot be started', async () => {
    await expect(saveOutput(spawn('/no/such/program', [], { stdio: ['ignore', 'pipe', 'pipe'] }), file)).rejects.toThrow('ENOENT')
    expect(fs.existsSync(file)).toBe(false)
  })
})
