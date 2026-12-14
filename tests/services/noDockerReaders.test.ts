import { describe, it, expect, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

// A sandbox whose runtime runs no Docker: the readers never ask its (absent) inner Docker
vi.mock('../../services/capabilities', () => ({
  hasDocker: vi.fn(() => false),
  capabilitiesOf: vi.fn(() => ({ docker: false, apps: 'declared' })),
}))
vi.mock('../../services/innerDocker', () => ({ innerDocker: vi.fn(() => { throw new Error('the inner Docker was asked') }) }))

const { innerDocker } = await import('../../services/innerDocker')
const { appLinks, appLinksForView } = await import('../../services/appLinks')
const { publicTcpPorts } = await import('../../services/tcpNames')
const { hubEntries, refreshHub } = await import('../../services/hub/list')
const { sandboxContainers } = await import('../../services/sandboxContainers')
const { sandboxVolumes } = await import('../../services/sandboxVolumes')
const { innerLogSource } = await import('../../services/sandboxLogs')
const { composeUpInner } = await import('../../services/compose')

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-nd-'))
const never = vi.fn(async () => { throw new Error('the inner Docker was asked') })

describe('readers of a sandbox without Docker', () => {
  it('app links: none, its Docker not asked, and not marked unreachable', async () => {
    const deps = { domains: async () => ['vm.lvh.me'], containers: never, instance: () => 'vm', remember: vi.fn(), rememberAccess: vi.fn(), rememberAllow: vi.fn(), recall: () => [{ url: 'old.lvh.me', port: 80, service: 'web', access: 'public' as const }] }
    expect(await appLinks('p9m-vm', deps)).toEqual([])
    expect(await appLinksForView('p9m-vm', deps)).toEqual({ links: [], stale: false })
    expect(never).not.toHaveBeenCalled()
  })
  it('public TCP ports: none', async () => {
    expect(await publicTcpPorts('p9m-vm', tmp())).toEqual([])
    expect(innerDocker).not.toHaveBeenCalled()
  })
  it('the Hub list leaves it out, without an error', async () => {
    const dir = tmp()
    const containers = vi.fn(async () => { throw new Error('the inner Docker was asked') })
    const deps = { states: async () => [{ name: 'p9m-vm', owner: 'a@x.com', status: 'running' }] as never, containers, instance: () => 'vm', dir: () => dir, now: Date.now, nameOf: () => null, lastRan: async () => ({ at: null, estimated: false }) as never }
    expect(await hubEntries(deps)).toEqual([])
    expect((await refreshHub('p9m-vm', deps)).apps).toEqual([])
    expect(containers).not.toHaveBeenCalled()
  })
  it('containers and volumes: none', async () => {
    expect(await sandboxContainers('p9m-vm')).toEqual([])
    expect(await sandboxVolumes('p9m-vm')).toEqual([])
    expect(innerDocker).not.toHaveBeenCalled()
  })
  it('logs: no containers to follow', async () => {
    const make = vi.fn(() => { throw new Error('the inner Docker was asked') })
    const source = innerLogSource('p9m-vm', tmp(), make as never)
    expect(await source.list()).toEqual([])
    expect(make).not.toHaveBeenCalled()
  })
  it('compose in the sandbox: refused before any exec', async () => {
    const exec = vi.fn(async () => ({ code: 0, stderr: '' }))
    await expect(composeUpInner('p9m-vm', 'inner', { exec } as never)).rejects.toThrow('this sandbox runs no Docker')
    expect(exec).not.toHaveBeenCalled()
  })
})
