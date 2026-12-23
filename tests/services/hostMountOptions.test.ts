import { describe, it, expect, vi } from 'vitest'
import { promisify } from 'node:util'

const calls: unknown[][] = []
vi.mock('node:child_process', async importOriginal => {
  const execFile = (() => {}) as unknown as Record<symbol, unknown>
  execFile[promisify.custom] = async (...args: unknown[]) => { calls.push(args); return { stdout: 'rw,nosuid,nodev,relatime\n', stderr: '' } }
  return { ...(await importOriginal<object>()), execFile }
})

vi.mock('../../services/executor/ownFolders', () => ({ stackOfFiles: async () => 'p9m' }))

import { hostRootVolume } from '../../services/dockerFilter/volumeNames'
import { hostMountOptions } from '../../services/executor/settings'

describe('hostMountOptions (default helper)', () => {
  it('reads the options from /proc/self/mounts (alpine has no findmnt) with a read-only --mount bind (no -v: it must not create a missing folder), with a timeout', async () => {
    expect(await hostMountOptions('/srv/shared/a:b')).toEqual(['rw', 'nosuid', 'nodev', 'relatime'])
    // The root's volume as a sandbox gets it; a bind (above) only for what docker-filter has no volume of
    vi.stubEnv('HOST_MOUNT_ROOTS', '/srv,/srv/shared')
    for (const host of ['/srv/shared/a:b c', '/srv/shared']) await hostMountOptions(host)
    vi.unstubAllEnvs()
    const v = `type=volume,src=${hostRootVolume('p9m', '/srv/shared')},dst=/m,readonly,volume-nocopy`
    expect(calls.slice(1).map(c => (c[1] as string[])[7])).toEqual([`${v},volume-subpath=a:b c`, v])
    expect(calls[0]).toEqual(['docker', ['run', '--rm', '--label', 'p9m.helper=mount-options', '--network', 'none', '--mount', 'type=bind,src=/srv/shared/a:b,dst=/m,readonly', 'ghcr.io/csakaszamok/alpine:3.22', 'awk', '$2 == "/m" { o = $4 } END { print o }', '/proc/self/mounts'], { timeout: 60_000 }])
  })
})
