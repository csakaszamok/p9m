import { describe, it, expect } from 'vitest'
import { Flat } from '../../services/flat'
import { lineSplitter, splitTimestamp, serviceOf, timeKey, truncate, MAX_LINE } from '../../services/logLines'

// Docker's log frame: 1 byte stream (1 stdout, 2 stderr), 3 zero bytes, 4 bytes big-endian length, payload
const frame = (stream: 1 | 2, s: string | Buffer) => {
  const b = Buffer.isBuffer(s) ? s : Buffer.from(s)
  const h = Buffer.alloc(8); h[0] = stream; h.writeUInt32BE(b.length, 4)
  return Buffer.concat([h, b])
}
const collect = (tty: boolean) => {
  const got: Array<[string, string]> = []
  const s = lineSplitter(tty, (stream, raw) => got.push([stream, raw]))
  return { got, s }
}

describe('lineSplitter', () => {
  it('splits frames into lines, by stream, across chunk borders and several lines per frame', () => {
    const { got, s } = collect(false)
    const all = Buffer.concat([frame(1, 'one\ntwo\n'), frame(2, 'oops\n'), frame(1, 'thr'), frame(1, 'ee\n')])
    s.push(all.subarray(0, 5)); s.push(all.subarray(5, 13)); s.push(all.subarray(13))
    expect(got).toEqual([['out', 'one'], ['out', 'two'], ['err', 'oops'], ['out', 'three']])
  })

  it('a frame larger than Docker makes is not kept in memory', () => {
    const { got, s } = collect(false)
    const huge = Buffer.alloc(8); huge[0] = 1; huge.writeUInt32BE(0xffffffff, 4)
    s.push(Buffer.concat([frame(1, 'ok\n'), huge]))
    const chunk = Buffer.alloc(1024 * 1024, 'x'), from = process.memoryUsage().arrayBuffers
    for (let i = 0; i < 64; i++) s.push(chunk)
    s.end()
    expect(got).toEqual([['out', 'ok']])
    expect(process.memoryUsage().arrayBuffers - from).toBeLessThan(16 * 1024 * 1024)
  })

  it('keeps a multi-byte character split across chunks intact', () => {
    const { got, s } = collect(false)
    const bytes = Buffer.from('árvíztűrő\n')
    s.push(frame(1, bytes.subarray(0, 1))); s.push(frame(1, bytes.subarray(1)))
    expect(got).toEqual([['out', 'árvíztűrő']])
    const tty = collect(true)
    tty.s.push(bytes.subarray(0, 1)); tty.s.push(bytes.subarray(1))
    expect(tty.got).toEqual([['out', 'árvíztűrő']])
  })

  it('reads a TTY container raw (no frame headers) as stdout, without the \\r', () => {
    const { got, s } = collect(true)
    s.push(Buffer.from('hello\r\nworld\r\n'))
    expect(got).toEqual([['out', 'hello'], ['out', 'world']])
  })

  it('end() gives the last line without a newline; a line with no end in sight is let go', () => {
    const { got, s } = collect(false)
    s.push(frame(1, 'tail'))
    s.end()
    expect(got).toEqual([['out', 'tail']])
    const big = collect(false)
    big.s.push(frame(1, 'x'.repeat(MAX_LINE * 3)))
    expect(big.got.length).toBe(1)
  })
})

describe('lineSplitter, bytes no Docker sends', () => {
  it('a frame of more than 1 MiB: nothing more is read, nor kept', () => {
    const { got, s } = collect(false)
    s.push(Buffer.concat([frame(1, 'one\n'), Buffer.from([1, 0, 0, 0, 255, 255, 255, 255])]))
    for (let i = 0; i < 100; i++) s.push(Buffer.alloc(64 * 1024, '\n'))
    s.push(frame(1, 'two\n'))
    s.end()
    expect(got).toEqual([['out', 'one']])
  })
  it('a frame that comes byte by byte, or a line of one-byte frames, takes no longer for its size', () => {
    const slow = collect(false), tiny = collect(false), byte = frame(1, 'x')
    const big = frame(1, `${'x'.repeat(1023)}\n`.repeat(1024))
    const pieces = Buffer.concat(Array.from({ length: 200_000 }, () => byte))
    const from = performance.now()
    for (let i = 0; i < big.length; i++) slow.s.push(big.subarray(i, i + 1))
    for (let i = 0; i < pieces.length; i += 64 * 1024) tiny.s.push(pieces.subarray(i, i + 64 * 1024))
    expect(performance.now() - from).toBeLessThan(5000)
    expect(slow.got).toHaveLength(1024)
    expect(tiny.got.length).toBeGreaterThan(5)
  }, 60_000)
  it('a line of 16 KiB with its time, cut by a read at any place, stays one line', () => {
    const line = `2026-10-02T09:00:00.123456789Z ${'x'.repeat(16 * 1024)}`, all = Buffer.concat([frame(1, line), frame(1, `${line.slice(0, 40)}\n`)])
    for (const at of [16_392, 16_410, all.length - 5]) {
      const { got, s } = collect(false)
      s.push(all.subarray(0, at)); s.push(all.subarray(at)); s.end()
      expect(got.map(g => g[1].length), String(at)).toEqual([line.length + 40])
    }
  })
  it('a line without an end takes no more than some of its characters, whatever its bytes are', () => {
    for (const byte of [0x78, 0x80, 0xff]) {
      let held = 0, most = 0
      const s = lineSplitter(false, () => {}, () => new Flat(n => { held += n; most = Math.max(most, held) }))
      for (let i = 0; i < 100_000; i++) s.push(frame(1, Buffer.of(byte)))
      expect(most, String(byte)).toBeLessThan(200_000)
      s.end()
      expect(held).toBe(0)
    }
  })
  it('a line that is let go is cut between two characters', () => {
    const { got, s } = collect(false), text = 'é'.repeat(20_000), bytes = Buffer.from(text)
    s.push(frame(1, bytes.subarray(0, 35_001))); s.push(frame(1, bytes.subarray(35_001))); s.push(frame(1, '\n'))
    expect(got.map(g => g[1]).join('')).toBe(text)
    expect(got.length).toBe(2)
  })
  it('empty frames, and a carriage return cut off from its line end', () => {
    const { got, s } = collect(false)
    s.push(Buffer.concat([frame(1, ''), frame(2, 'a\r'), frame(1, ''), frame(2, '\nb\r')]))
    s.end()
    expect(got).toEqual([['err', 'a'], ['err', 'b']])
  })
})

describe('line parts', () => {
  it('splits the timestamp Docker puts in front', () => {
    expect(splitTimestamp('2026-10-02T09:00:00.123456789Z GET / 200')).toEqual({ t: '2026-10-02T09:00:00.123456789Z', text: 'GET / 200' })
    expect(splitTimestamp('no time here').text).toBe('no time here')
    // Nine digits are all that Docker writes: a time is short, whatever the sandbox says
    expect(splitTimestamp(`2026-10-02T09:00:00.${'1'.repeat(5000)}Z x`).t.length).toBeLessThan(40)
  })

  it('orders times by value although Docker trims trailing zeros', () => {
    const ts = ['2026-10-02T09:00:00.5Z', '2026-10-02T09:00:00Z', '2026-10-02T09:00:00.123456789Z']
    expect([...ts].sort((a, b) => (timeKey(a) < timeKey(b) ? -1 : 1))).toEqual(['2026-10-02T09:00:00Z', '2026-10-02T09:00:00.123456789Z', '2026-10-02T09:00:00.5Z'])
  })

  it('names a container by its compose service, else its own name', () => {
    expect(serviceOf({ Names: ['/inner-web-1'], Labels: { 'com.docker.compose.service': 'web' } })).toBe('web')
    expect(serviceOf({ Names: ['/portainer'], Labels: {} })).toBe('portainer')
  })

  it('cuts a line over 8 KB', () => {
    expect(truncate('a'.repeat(MAX_LINE + 10))).toBe('a'.repeat(MAX_LINE) + '…')
    expect(truncate('short')).toBe('short')
  })
})
