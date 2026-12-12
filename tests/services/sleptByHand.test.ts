import { describe, it, expect } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { markSleptByHand, clearSleptByHand, sleptByHand } from '../../services/sleptByHand'

describe('slept by hand', () => {
  it('is kept in the sandbox directory until it is started again', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-slept-'))
    expect(sleptByHand('p9m-a', dir)).toBe(false)
    markSleptByHand('p9m-a', dir)
    expect(sleptByHand('p9m-a', dir)).toBe(true)
    clearSleptByHand('p9m-a', dir)
    expect(sleptByHand('p9m-a', dir)).toBe(false)
    clearSleptByHand('p9m-a', dir) // nothing to clear: no error
    fs.rmSync(dir, { recursive: true, force: true })
  })

  // Deleted meanwhile, or not a sandbox name: nothing is written, nothing throws
  it('does nothing without a directory', () => {
    expect(() => markSleptByHand('p9m-gone', null)).not.toThrow()
    expect(sleptByHand('p9m-gone', null)).toBe(false)
  })
})
