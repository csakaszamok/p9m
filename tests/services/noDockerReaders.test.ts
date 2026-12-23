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
const { setExecutorForTests } = await import('../../services/executor')
const asked = vi.fn(async (_caller: unknown, op: string) => { if (op.startsWith('inner.')) throw new Error('the inner Docker was asked'); return null })
setExecutorForTests({ call: asked } as never)
const noneAsked = () => { expect(innerDocker).not.toHaveBeenCalled(); expect(asked.mock.calls.filter(c => c[1].startsWith('inner.'))).toEqual([]) }
const { appLinks, appLinksForView, rememberDeclaredAccess } = await import('../../services/appLinks')
const { publicTcpPorts } = await import('../../services/tcpNames')
const { hubEntries, refreshHub } = await import('../../services/hub/list')
const { sandboxContainers } = await import('../../services/sandboxContainers')
const { sandboxVolumes } = await import('../../services/sandboxVolumes')
const { logsOf } = await import('../../services/executor/inner/logs')
const { composeUpInner } = await import('../../services/compose')
const { writePorts } = await import('../../services/declaredPorts')
const { alsoHosts } = await import('../../services/appNames')
const { appsDomain } = await import('../../services/domains')
type DeclaredPort = import('../../services/declaredPorts').DeclaredPort

const ANN = { sub: 'ann@x.test', role: 'user', via: 'session' } as const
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
    noneAsked()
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
    expect(await sandboxContainers(ANN, 'p9m-vm')).toEqual({ rows: [] })
    expect(await sandboxVolumes(ANN, 'p9m-vm')).toEqual({ rows: [] })
    noneAsked()
  })
  it('logs: refused before its Docker is asked', async () => {
    const make = vi.fn(() => { throw new Error('the inner Docker was asked') })
    await expect(logsOf('p9m-vm', { tail: 100, follow: true }, new AbortController().signal, make)).rejects.toThrow('this sandbox runs no Docker')
    expect(make).not.toHaveBeenCalled()
  })
  it('compose in the sandbox: refused before any exec', async () => {
    const exec = vi.fn(async () => ({ code: 0, stderr: '' }))
    await expect(composeUpInner('p9m-vm', 'inner', { exec } as never)).rejects.toThrow('this sandbox runs no Docker')
    expect(exec).not.toHaveBeenCalled()
  })
})

describe('readers of a sandbox with declared ports', () => {
  const ports: DeclaredPort[] = [{ port: 8080, name: 'web', type: 'http', access: 'public' }, { port: 5432, name: 'db', type: 'tcp', access: 'owner' }]
  // A sandbox folder as create leaves it: instance-name, ports.json and the frpc include file
  const sandbox = (list = ports) => {
    const usersDir = tmp()
    const dir = path.join(usersDir, 'p9m-vm')
    fs.mkdirSync(dir)
    fs.writeFileSync(path.join(dir, 'instance-name'), 'vm\n')
    writePorts('p9m-vm', list, { dir, instance: 'vm', domain: appsDomain() })
    return { usersDir, dir }
  }
  const linkDeps = (dir: string) => ({ domains: async () => [`vm-web.${appsDomain()}`], containers: never, instance: () => 'vm', remember: vi.fn(), rememberAccess: vi.fn(), rememberAllow: vi.fn(), recall: () => null, now: () => Date.now() + Math.random() * 1e9, ports: () => JSON.parse(fs.readFileSync(path.join(dir, 'ports.json'), 'utf8')) })

  it('a save remembers every port\'s level and invited list at once, and an empty list clears them', () => {
    const deps = { instance: () => 'vm', rememberAccess: vi.fn(), rememberAllow: vi.fn() }
    rememberDeclaredAccess('p9m-vm', [...ports, { port: 3000, name: 'app', type: 'http', access: 'invited', allow: ['a@b.c'] }], deps)
    expect(deps.rememberAccess).toHaveBeenCalledWith('p9m-vm', { 'vm-web': 'public', 'vm-db': 'owner', 'vm-app': 'invited' })
    expect(deps.rememberAllow).toHaveBeenCalledWith('p9m-vm', { 'vm-app': ['a@b.c'] })
    rememberDeclaredAccess('p9m-vm', [], deps)
    expect(deps.rememberAccess).toHaveBeenLastCalledWith('p9m-vm', {})
    expect(deps.rememberAllow).toHaveBeenLastCalledWith('p9m-vm', {})
  })

  it('app links: the declared web port, at its level, without asking the inner Docker', async () => {
    const { dir } = sandbox()
    const links = await appLinks('p9m-vm', linkDeps(dir))
    expect(links).toHaveLength(1)
    expect(links[0]).toMatchObject({ url: `vm-web.${appsDomain()}`, port: 8080, access: 'public', subdomain: 'web' })
    expect(never).not.toHaveBeenCalled()
  })
  it('the admin\'s short-name grant for a declared port routes to it', async () => {
    const { dir } = sandbox()
    const [link] = await appLinks('p9m-vm', linkDeps(dir))
    expect(alsoHosts(link, ['web'])).toEqual([`web.${appsDomain()}`])
  })
  it('TCP addresses: the opted-in tcp port and the public one; none for a port at the default level', async () => {
    const { usersDir } = sandbox()
    const hosts = (await publicTcpPorts('p9m-vm', usersDir)).map(p => p.host).sort()
    expect(hosts).toEqual([`vm-db-tcp.${appsDomain()}`, `vm-web-tcp.${appsDomain()}`])
    const plain = sandbox([{ port: 8080, name: 'web', type: 'http' }])
    expect(await publicTcpPorts('p9m-vm', plain.usersDir)).toEqual([])
    noneAsked()
  })
  it('the Hub reads the declared ports, not the inner Docker', async () => {
    const { dir } = sandbox()
    const containers = vi.fn(async () => { throw new Error('the inner Docker was asked') })
    const deps = { containers, instance: () => 'vm', dir: () => dir, now: Date.now, nameOf: () => null, lastRan: async () => ({ at: null, estimated: false }) as never }
    await refreshHub('p9m-vm', deps)
    expect(containers).not.toHaveBeenCalled()
  })
})
