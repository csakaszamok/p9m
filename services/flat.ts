/**
 * Bytes that come in pieces, kept in one buffer: kept as they come, pieces of one byte would take a hundred times their
 * size, and a text put together from them thirty times. counts is told what it takes, and gives back.
 */

/** What a buffer takes beside its bytes */
const BESIDE = 200, SMALLEST = 256
const NONE = Buffer.alloc(0)

export class Flat {
  private buf = NONE
  private from = 0
  private to = 0
  constructor(private readonly counts: (more: number) => void = () => {}) {}

  get length(): number { return this.to - this.from }
  /** What is there, as long as nothing is added or dropped */
  peek(): Buffer { return this.buf.subarray(this.from, this.to) }

  add(c: Buffer): void {
    if (!c.length) return
    if (this.to + c.length > this.buf.length) {
      const need = this.length + c.length
      // Room for as much again, or a piece of one byte would copy all the others each time
      const bigger = need * 2 <= this.buf.length ? this.buf : Buffer.allocUnsafeSlow(Math.max(SMALLEST, need, this.length ? 2 * this.length : 0))
      this.buf.copy(bigger, 0, this.from, this.to)
      this.to -= this.from
      this.from = 0
      if (bigger !== this.buf) {
        this.counts(bigger.length - this.buf.length + (this.buf.length ? 0 : BESIDE))
        this.buf = bigger
      }
    }
    c.copy(this.buf, this.to)
    this.to += c.length
  }

  /** The first n are done with. Empty, it takes nothing */
  drop(n = this.length): void {
    this.from += Math.min(n, this.length)
    if (this.from < this.to || !this.buf.length) return
    this.counts(-this.buf.length - BESIDE)
    this.buf = NONE
    this.from = this.to = 0
  }
  /** The first n at most, as a copy */
  take(n: number): Buffer {
    const c = Buffer.from(this.buf.subarray(this.from, Math.min(this.to, this.from + n)))
    this.drop(c.length)
    return c
  }
}
