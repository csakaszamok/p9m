import { describe, it, expect, vi } from 'vitest'
import { promisify } from 'node:util'

const calls: unknown[][] = []
vi.mock('node:child_process', async importOriginal => {
  const execFile = (() => {}) as unknown as Record<symbol, unknown>
  execFile[promisify.custom] = async (...args: unknown[]) => { calls.push(args); return { stdout: 'rw,nosuid,nodev,relatime\n', stderr: '' } }
  return { ...(await importOriginal<object>()), execFile }
})

import { hostMountOptions } from '../../services/executor/settings'

describe('hostMountOptions (default helper)', () => {
  it('reads the options from /proc/self/mounts (alpine has no findmnt) with a read-only --mount bind (no -v: it must not create a missing folder), with a timeout', async () => {
    expect(await hostMountOptions('/srv/shared/a:b')).toEqual(['rw', 'nosuid', 'nodev', 'relatime'])
    expect(calls[0]).toEqual(['docker', ['run', '--rm', '--label', 'p9m.helper=mount-options', '--network', 'none', '--mount', 'type=bind,src=/srv/shared/a:b,dst=/m,readonly', 'ghcr.io/csakaszamok/alpine:3.22', 'awk', '$2 == "/m" { o = $4 } END { print o }', '/proc/self/mounts'], { timeout: 60_000 }])
  })
})
