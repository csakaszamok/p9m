import fs from 'fs'
import os from 'os'
import path from 'path'
import { describe, it, expect, vi, afterAll } from 'vitest'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-match-system-'))
vi.stubEnv('SANDBOXES_DIR', path.join(root, 'sandboxes'))

const { repinBase, toNamedSystemVolumes } = vi.hoisted(() => ({ repinBase: vi.fn(async (..._: unknown[]) => true), toNamedSystemVolumes: vi.fn(async () => ['etc']) }))
vi.mock('../../../services/executor/systemBase', async orig => ({ ...await orig<typeof import('../../../services/executor/systemBase')>(), repinBase, toNamedSystemVolumes }))
vi.mock('../../../services/docker', async orig => ({ ...await orig<typeof import('../../../services/docker')>(), resolveHostSandboxesDir: async () => '/srv/p9m/opt/sandboxes' }))

import { matchSystemFolders } from '../../../services/backup/restore'
import { forgetSandboxDir } from '../../../services/sandboxPaths'

afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

const HEX = 'a'.repeat(64)
const KEY = `sha256.${HEX}.165536.165536`
const PIN = `ghcr.io/csakaszamok/foxglove@sha256:${HEX}\n${KEY}\n`

function sandbox(name: string, pinned: boolean) {
  const dir = path.join(root, 'sandboxes', 'admin', name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'docker-compose.yml'), 'services: {}\n')
  if (pinned) fs.writeFileSync(path.join(dir, 'system-base'), PIN)
  forgetSandboxDir(name)
}

const deps = (volumes: string[]) => ({
  volumes: vi.fn(async () => volumes),
  down: vi.fn(async () => {}),
  restic: { readConfig: vi.fn(async () => PIN) },
}) as unknown as Parameters<typeof matchSystemFolders>[3]

describe("a sandbox's system folders, matched with its backup's", () => {
  it('repinned also when a repin that failed half way removed all its overlay volumes', async () => {
    sandbox('p9m-retry', true)
    repinBase.mockClear()
    await matchSystemFolders('p9m-retry', 'snap', ['system_etc', 'sandbox_root'], deps(['p9m-retry_sandbox_root']), new AbortController().signal)
    expect(repinBase).toHaveBeenCalledTimes(1)
    expect(repinBase.mock.calls[0]).toEqual(['p9m-retry', { ref: `ghcr.io/csakaszamok/foxglove@sha256:${HEX}`, key: KEY }, '/srv/p9m/opt/sandboxes'])
  })

  it('nothing for a sandbox with neither overlay volumes nor a pin', async () => {
    sandbox('p9m-plain', false)
    repinBase.mockClear()
    const d = deps(['p9m-plain_sandbox_root'])
    await matchSystemFolders('p9m-plain', 'snap', ['system_etc'], d, new AbortController().signal)
    expect(repinBase).not.toHaveBeenCalled()
    expect(d.down).not.toHaveBeenCalled()
  })
})
