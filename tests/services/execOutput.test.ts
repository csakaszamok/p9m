import { describe, it, expect, vi } from 'vitest'
import { PassThrough } from 'node:stream'

// What a sandbox sends is bounded: root in it decides what its commands print. The real demuxStream, made-up streams
const next = vi.hoisted(() => ({ stream: null as unknown as import('node:stream').PassThrough, code: 0 }))
vi.mock('dockerode', async () => {
  const Modem = (await import('docker-modem' as string)).default
  return {
    default: class {
      modem = new Modem()
      getContainer() {
        return {
          inspect: async () => ({ Id: 'x', Config: { Labels: {} } }),
          exec: async () => ({ start: async () => next.stream, inspect: async () => ({ ExitCode: next.code }) }),
        }
      }
    },
  }
})
import { tarFile, firstFile } from '../../services/tar'
const { execRun, archiveOf } = await import('../../services/docker')

const frame = (type: 1 | 2, data: string | Buffer) => {
  const body = Buffer.from(data as string), head = Buffer.alloc(8)
  head.writeUInt8(type, 0); head.writeUInt32BE(body.length, 4)
  return Buffer.concat([head, body])
}
const open = (code = 0) => { next.stream = new PassThrough(); next.code = code; return next.stream }
const tick = () => new Promise(r => setImmediate(r))

describe('execRun', () => {
  it('gives the output of both streams and the exit code', async () => {
    const s = open(3)
    const run = execRun('p9m-a', ['x'])
    s.write(frame(1, 'out')); s.write(frame(2, 'err')); s.end()
    expect(await run).toEqual({ code: 3, stdout: 'out', stderr: 'err' })
  })

  it.each([1, 2] as const)('more than maxBytes (stream %i): an error, and the connection is closed', async type => {
    const s = open()
    const run = execRun('p9m-a', ['x'], { maxBytes: 1000 })
    const failed = expect(run).rejects.toThrow('the sandbox sent too much output')
    for (let i = 0; i < 3; i++) s.write(frame(type, 'a'.repeat(400)))
    await failed
    expect(s.destroyed).toBe(true)
  })

  it('exactly maxBytes is fine', async () => {
    const s = open()
    const run = execRun('p9m-a', ['x'], { maxBytes: 1000 })
    s.write(frame(1, 'a'.repeat(1000))); s.end()
    expect((await run).stdout).toHaveLength(1000)
  })

  it('a limit of its own without maxBytes: 16 MB', async () => {
    const s = open()
    const run = execRun('p9m-a', ['x'])
    const failed = expect(run).rejects.toThrow('the sandbox sent too much output')
    for (let i = 0; i < 17 && !s.destroyed; i++) { s.write(frame(1, Buffer.alloc(1024 * 1024))); await tick() }
    await failed
  })

  it('timeoutMs: an error, and the connection is closed', async () => {
    const s = open()
    await expect(execRun('p9m-a', ['x'], { timeoutMs: 20 })).rejects.toThrow('the sandbox did not answer in time')
    expect(s.destroyed).toBe(true)
  })
})

describe('firstFile on an archive a sandbox made up', () => {
  const header = (type: string, size: number) => {
    const h = tarFile('a', Buffer.alloc(0)).subarray(0, 512)
    h.write(size.toString(8).padStart(11, '0'), 124); h.write(type, 156)
    return h
  }
  it.each(['x', 'L', '5'])('entry of type %s that says it is 4 GB: not collected', async type => {
    let sent = 0
    const src = (async function* () { yield header(type, 4 * 1024 ** 3); while (sent < 64) { sent++; yield Buffer.alloc(1024 * 1024) } })()
    expect(await firstFile(src)).toBeNull()
    expect(sent).toBeLessThan(4)
  })
  it('closes the archive when its reader stops early', async () => {
    let closed = false
    const src = (async function* () { try { yield tarFile('a', Buffer.alloc(4096)).subarray(0, 1024); yield Buffer.alloc(3072) } finally { closed = true } })()
    for await (const _ of (await firstFile(src))!.body) break
    await tick()
    expect(closed).toBe(true)
  })
})

describe('archiveOf', () => {
  it('waits for a slow reader instead of collecting the archive in memory', async () => {
    const s = open()
    const out = await archiveOf('p9m-a', '/root/big') as unknown as PassThrough
    for (let i = 0; i < 64; i++) { s.write(frame(1, Buffer.alloc(64 * 1024, i))); await tick() }
    expect(out.readableLength + out.writableLength).toBeLessThan(1024 * 1024)
    s.end()
    let size = 0, inOrder = true, last = 0
    for await (const c of out) { size += c.length; inOrder &&= c[0] >= last; last = c[c.length - 1] }
    expect([size, inOrder]).toEqual([64 * 64 * 1024, true])
  })

  it('keeps only the start of a long error output', async () => {
    const s = open(1)
    const out = await archiveOf('p9m-a', '/root/a') as unknown as PassThrough
    const failed = new Promise<Error>(r => out.on('error', r))
    for (let i = 0; i < 50; i++) s.write(frame(2, 'e'.repeat(10_000)))
    s.end()
    expect((await failed).message.length).toBeLessThanOrEqual(64 * 1024)
  })

  it('a reader that leaves closes the connection', async () => {
    const s = open()
    const out = await archiveOf('p9m-a', '/root/a') as unknown as PassThrough
    out.destroy()
    await tick(); await tick()
    expect(s.destroyed).toBe(true)
  })
})
