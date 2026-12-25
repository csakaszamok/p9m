import { describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import path from 'node:path'

const run = (...args: string[]) => spawnSync(process.execPath, [path.join(process.cwd(), 'scripts/clone-sandbox.mjs'), ...args], { encoding: 'utf8' })

describe('clone-sandbox unpack', () => {
  it('takes no name for the new sandbox: the server gives it', () => {
    const r = run('unpack', 'some-copy', 'shop')
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('unpack <copy> [--owner <e-mail>]')
    expect(r.stderr).not.toContain('<new name>')
  })
  it('the copy alone is enough', () => {
    const r = run('unpack', 'no-such-copy')
    expect(r.stderr).toContain('no copy at')
  })
})
