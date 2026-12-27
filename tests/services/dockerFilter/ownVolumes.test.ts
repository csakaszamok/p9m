import { afterEach, describe, expect, it } from 'vitest'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { dropOldRoots, ensureOwnVolumes, hostRootVolume, isOwnVolume, ownVolumesOf, sameDevice, sandboxesVolume, type DockerCall } from '../../../services/dockerFilter/ownVolumes'
import { dockerCall, dockerHost } from '../../../services/dockerFilter/p9mHost'
import { checkCreate, checkVolumeCreate, volumeIsOurs, type Host } from '../../../services/dockerFilter/p9mRules'
import { decide } from '../../../services/dockerFilter/p9mProxy'
import { startFilter } from '../../../services/dockerFilter/proxy'
import { helperCommand } from '../../../services/helperCommands'
import { fakeHost, SANDBOX } from '../../helpers/filterHost'
import { testSocket } from '../../helpers/testSocket'

const sha12 = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 12)
type Vol = { Name: string; Driver: string; Options: Record<string, string> | null; Labels: Record<string, string> | null }
type Box = { Mounts: Array<{ Type: string; Name?: string; Destination?: string; Source?: string }>; State?: string }
const bind = (Name: string, device: string, o = 'bind,slave'): Vol => ({ Name, Driver: 'local', Options: { type: 'none', o, device }, Labels: null })
const uses = (Name: string, State = 'running'): Box => ({ State, Mounts: [{ Type: 'volume', Name }] })

/** A Docker with volumes and containers. `lost`: the volumes whose own files went with them: any but a bind of a folder */
function fakeDocker(o: { volumes?: Vol[]; containers?: Box[]; os?: string | false; kernel?: string; fail?: (method: string, url: string) => number | undefined } = {}) {
  const volumes = new Map((o.volumes ?? []).map(v => [v.Name, v]))
  const containers = o.containers ?? []
  const calls: string[] = [], lost: string[] = [], urls: string[] = []
  const call: DockerCall = async (method, url, body) => {
    urls.push(`${method} ${url}`)
    const failed = o.fail?.(method, url)
    if (failed) return { status: failed, body: { message: 'broken' } }
    const [p, q] = url.split('?')
    const filters = JSON.parse(new URLSearchParams(q).get('filters') ?? '{}') as Record<string, string[]>
    if (p === '/info') return { status: 200, body: { ...(o.os === false ? {} : { OperatingSystem: o.os ?? 'Ubuntu 24.04.1 LTS' }), KernelVersion: o.kernel ?? '6.8.0', DockerRootDir: '/var/lib/docker' } }
    // As Docker: a mount's path in the container counts as a hit too
    if (p === '/containers/json') return { status: 200, body: containers.filter(c => new URLSearchParams(q).get('all') && c.Mounts.some(m => m.Name === filters.volume?.[0] || m.Destination === filters.volume?.[0])) }
    if (p === '/volumes') return { status: 200, body: { Volumes: [...volumes.values()].filter(v => filters.name.some(n => v.Name.includes(n))) } }
    if (p === '/volumes/create') {
      const b = body as { Name: string; Driver: string; DriverOpts: Record<string, string> }
      calls.push(`make ${b.Name} ${b.DriverOpts.o} ${b.DriverOpts.device}`)
      // One that is there is given back as it is, whatever was asked
      if (!volumes.has(b.Name)) volumes.set(b.Name, { Name: b.Name, Driver: b.Driver, Options: b.DriverOpts, Labels: null })
      return { status: 201, body: volumes.get(b.Name) }
    }
    const name = decodeURIComponent(p.slice('/volumes/'.length)), v = volumes.get(name)
    if (!v) return { status: 404, body: { message: 'no such volume' } }
    if (method === 'GET') return { status: 200, body: v }
    if (containers.some(c => c.Mounts.some(m => m.Name === name))) return { status: 409, body: { message: 'volume is in use' } }
    calls.push(`remove ${name}`)
    if (v.Driver !== 'local' || v.Options?.type !== 'none' || !/^r?bind(,r?slave)?$/.test(v.Options.o)) lost.push(name)
    volumes.delete(name)
    return { status: 204, body: null }
  }
  return { call, calls, lost, urls, volumes, containers }
}

const BOXES = '/srv/p9m/opt/sandboxes'
const want = (o: Partial<Parameters<typeof ownVolumesOf>[0]> = {}) => ownVolumesOf({ stack: 'p9m', sandboxes: BOXES, roots: ['/mnt/disk'], ...o })
const ROOT = `p9m_host_${sha12('/mnt/disk')}`
const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c() })

describe('the volumes docker-filter makes', () => {
  it('their names and options', () => {
    expect(want()).toEqual([
      { name: 'p9m_sandboxes', options: { type: 'none', o: 'bind,slave', device: BOXES } },
      { name: ROOT, options: { type: 'none', o: 'rbind,rslave', device: '/mnt/disk' } },
    ])
    expect([sandboxesVolume('p9m'), hostRootVolume('p9m', '/mnt/disk')]).toEqual(['p9m_sandboxes', ROOT])
  })
  it('two roots that differ in a trailing slash are one', () => {
    expect(want({ roots: ['/mnt/disk', '/mnt/disk/'] }).map(v => v.name)).toEqual(['p9m_sandboxes', ROOT])
    expect(hostRootVolume('p9m', '/mnt/disk/')).toBe(ROOT)
  })
  it("without the host's folder of opt/sandboxes: only the roots'", () => { expect(want({ sandboxes: null }).map(v => v.name)).toEqual([ROOT]) })

  it('makes what is missing, then leaves it alone', async () => {
    const d = fakeDocker()
    expect([...await ensureOwnVolumes(want(), d.call)]).toEqual([['p9m_sandboxes', null], [ROOT, null]])
    expect(d.calls).toEqual([`make p9m_sandboxes bind,slave ${BOXES}`, `make ${ROOT} rbind,rslave /mnt/disk`])
    await ensureOwnVolumes(want(), d.call)
    expect(d.calls).toHaveLength(2)
  })
  // bind,rslave would be an rbind: the kernel's flag for "recursive" is the same
  it.each(['bind', 'rbind', 'bind,rslave'])("the sandboxes' volume with %s is made anew with bind,slave", async o => {
    const d = fakeDocker({ volumes: [bind('p9m_sandboxes', BOXES, o)] })
    expect((await ensureOwnVolumes(want({ roots: [] }), d.call)).get('p9m_sandboxes')).toBeNull()
    expect(d.calls).toEqual(['remove p9m_sandboxes', `make p9m_sandboxes bind,slave ${BOXES}`])
  })
  it('leaves one alone that is right; makes one anew that points elsewhere and is unused', async () => {
    const d = fakeDocker({ volumes: [bind('p9m_sandboxes', '/old/opt/sandboxes'), bind(ROOT, '/mnt/disk/', 'rbind,rslave')] })
    expect([...(await ensureOwnVolumes(want(), d.call)).values()]).toEqual([null, null])
    expect(d.calls).toEqual(['remove p9m_sandboxes', `make p9m_sandboxes bind,slave ${BOXES}`])
    expect(d.lost).toEqual([])
    // Never by force
    expect(d.urls.filter(u => u.startsWith('DELETE'))).toEqual(['DELETE /volumes/p9m_sandboxes'])
  })
  // Without slave Docker's unmount goes on to the host: the last container that ends takes a disk below the root away from it
  it.each(['bind', 'rbind', 'bind,rslave', 'rbind,slave'])("a host root's volume is made with rbind,rslave; one there with %s is made anew when unused, and named when used", async o => {
    const d = fakeDocker({ volumes: [bind(ROOT, '/mnt/disk', o)], containers: [uses(ROOT)] })
    expect((await ensureOwnVolumes(want(), d.call)).get(ROOT)).toMatch(/volume points elsewhere.*rbind,rslave/)
    d.containers.length = 0
    expect((await ensureOwnVolumes(want(), d.call)).get(ROOT)).toBeNull()
    expect(d.lost).toEqual([])
    expect(d.volumes.get(ROOT)!.Options).toEqual({ type: 'none', o: 'rbind,rslave', device: '/mnt/disk' })
  })
  it.each(['running', 'exited', 'created'])('one that points elsewhere and is used by a container (%s) stays, and the answer names both folders', async state => {
    const d = fakeDocker({ volumes: [bind('p9m_sandboxes', '/old/opt/sandboxes')], containers: [uses('p9m_sandboxes', state)] })
    expect((await ensureOwnVolumes(want(), d.call)).get('p9m_sandboxes')).toMatch(new RegExp(`^volume points elsewhere.*/old/opt/sandboxes.*${BOXES}`))
    expect(d.calls).toEqual([`make ${ROOT} rbind,rslave /mnt/disk`])
  })
  it('a container that came between the look and the removal: Docker says it is used, it stays', async () => {
    const d = fakeDocker({ volumes: [bind('p9m_sandboxes', '/old')], fail: m => (m === 'DELETE' ? 409 : undefined) })
    expect((await ensureOwnVolumes(want(), d.call)).get('p9m_sandboxes')).toMatch(/^volume points elsewhere/)
    expect(d.volumes.get('p9m_sandboxes')!.Options!.device).toBe('/old')
  })
  it('a container that only mounts something at a path of that name does not use it', async () => {
    const d = fakeDocker({ volumes: [bind('p9m_sandboxes', '/old')], containers: [{ Mounts: [{ Type: 'bind', Destination: 'p9m_sandboxes' }] }] })
    expect((await ensureOwnVolumes(want(), d.call)).get('p9m_sandboxes')).toBeNull()
  })
  it.each<[string, Partial<Vol>]>([
    ['a plain volume', { Options: null }], ['a plain volume, empty options', { Options: {} }], ['another driver', { Driver: 'rclone' }],
    ['a tmpfs', { Options: { type: 'tmpfs', o: 'size=1m', device: 'tmpfs' } }], ['a disk', { Options: { type: 'ext4', device: '/dev/sdb1' } }],
    ['an nfs share', { Options: { type: 'nfs', o: 'addr=10.0.0.1', device: ':/x' } }],
  ])('%s of that name, which may hold files of its own, is never removed, unused or not', async (_, over) => {
    const d = fakeDocker({ volumes: [{ ...bind('p9m_sandboxes', '/old'), ...over }] })
    expect((await ensureOwnVolumes(want(), d.call)).get('p9m_sandboxes')).toMatch(/^volume points elsewhere.*files of its own.*docker volume rm p9m_sandboxes/)
    expect(d.volumes.has('p9m_sandboxes')).toBe(true)
    expect([d.calls.filter(c => c.startsWith('remove')), d.lost]).toEqual([[], []])
  })
  it('another option beside the three is another volume', async () => {
    const v = bind('p9m_sandboxes', BOXES); v.Options!.size = '1g'
    const d = fakeDocker({ volumes: [v] })
    await ensureOwnVolumes(want({ roots: [] }), d.call)
    expect(d.calls).toEqual(['remove p9m_sandboxes', `make p9m_sandboxes bind,slave ${BOXES}`])
  })
  it('Docker gives back one that somebody made meanwhile: not taken for ours', async () => {
    const d = fakeDocker()
    const call: DockerCall = async (m, u, b) => { if (u === '/volumes/create' && !d.volumes.has('p9m_sandboxes')) d.volumes.set('p9m_sandboxes', bind('p9m_sandboxes', '/etc')); return d.call(m, u, b) }
    expect((await ensureOwnVolumes(want({ roots: [] }), call)).get('p9m_sandboxes')).toMatch(/^volume points elsewhere.*\/etc/)
  })
  it.each<[string, (m: string, u: string) => number | undefined]>([
    ['the volume', (m, u) => (m === 'GET' && u.startsWith('/volumes/') ? 500 : undefined)], ['who uses it', (_m, u) => (u.startsWith('/containers') ? 500 : undefined)],
    ['the removal', m => (m === 'DELETE' ? 500 : undefined)], ['the making', (_m, u) => (u === '/volumes/create' ? 500 : undefined)],
  ])('Docker fails at %s: an answer for that volume, no throw', async (_, fail) => {
    const d = fakeDocker({ volumes: [bind('p9m_sandboxes', '/old')], fail })
    expect((await ensureOwnVolumes(want(), d.call)).get('p9m_sandboxes')).toMatch(/could not be checked or made.*500/)
    expect(d.lost).toEqual([])
  })
  it('Docker does not answer: the same', async () => {
    expect([...(await ensureOwnVolumes(want(), async () => { throw new Error('ECONNREFUSED') })).values()]).toEqual([expect.stringContaining('ECONNREFUSED'), expect.stringContaining('ECONNREFUSED')])
  })

  it("the volume of a root that is no longer in HOST_MOUNT_ROOTS goes when unused; a used one, another stack's and one with files of its own stay", async () => {
    const old = `p9m_host_${sha12('/old')}`, used = `p9m_host_${sha12('/used')}`, plain = `p9m_host_${sha12('/plain')}`
    const d = fakeDocker({ volumes: [bind(ROOT, '/mnt/disk', 'rbind,rslave'), bind(old, '/old', 'rbind,rslave'), bind(used, '/used', 'rbind,rslave'), { ...bind(plain, ''), Options: null }, bind('p9m_host_data', '/x'), bind(`xp9m_host_${sha12('/old')}`, '/old', 'rbind,rslave')], containers: [uses(used, 'exited')] })
    expect(await dropOldRoots('p9m', want(), d.call)).toEqual({ removed: [old], failed: [] })
    expect([d.calls, d.lost]).toEqual([[`remove ${old}`], []])
  })
  it('one of them that Docker does not remove: the others go on, and it is named', async () => {
    const [a, b] = ['/a', '/b'].map(r => `p9m_host_${sha12(r)}`)
    const d = fakeDocker({ volumes: [bind(a, '/a'), bind(b, '/b')], fail: (m, u) => (m === 'DELETE' && u.endsWith(a) ? 500 : undefined) })
    expect(await dropOldRoots('p9m', want(), d.call)).toEqual({ removed: [b], failed: [[a, expect.stringContaining('500')]] })
  })
})

describe('sameDevice', () => {
  const win = ['C:/p9m/opt/sandboxes', 'c:\\p9m\\opt\\sandboxes', '/c/p9m/opt/sandboxes', '/run/desktop/mnt/host/c/p9m/opt/sandboxes', '/host_mnt/c/p9m/opt/sandboxes', '/run/desktop/mnt/host/c/P9M/opt/sandboxes/']
  it('on Docker Desktop C:/p9m/opt/sandboxes and /run/desktop/mnt/host/c/p9m/opt/sandboxes are one folder; on Linux they are not', () => {
    for (const a of win) for (const b of win) expect(sameDevice(a, b, true), `${a} ${b}`).toBe(true)
    expect(sameDevice(win[0], win[3], false)).toBe(false)
    expect(sameDevice('/c/p9m', '/run/desktop/mnt/host/c/p9m', false)).toBe(false)
    expect(sameDevice('/srv/P9M', '/srv/p9m', false)).toBe(false)
  })
  it('another folder is another one, there too', () => {
    expect(sameDevice('C:/p9m', 'D:/p9m', true)).toBe(false)
    expect(sameDevice('/home/a', '/home/A', true)).toBe(false)
    expect(sameDevice('/srv/a', '/srv/a/', false)).toBe(true)
  })
  it('one under another name is left alone on Docker Desktop, made anew on Linux', async () => {
    for (const [os, made] of [['Docker Desktop', 0], ['Ubuntu 24.04.1 LTS', 2]] as const) {
      const d = fakeDocker({ os, volumes: [bind('p9m_sandboxes', '/mnt/host/c/p9m/opt/sandboxes')] })
      expect((await ensureOwnVolumes(want({ sandboxes: 'c:/p9m/opt/sandboxes', roots: [] }), d.call)).get('p9m_sandboxes')).toBeNull()
      expect(d.calls, os).toHaveLength(made)
    }
  })
  // Docker Desktop puts its VM's path in place of C:/ only where o is just "bind": with ours the mount would find no such folder
  it("a folder on a Windows drive is given to Docker by the VM's path, a root too; its name stays that of the root as it is set", () => {
    const [boxes, root] = want({ sandboxes: 'C:\\P9M\\opt\\sandboxes', roots: ['d:/Media'] })
    expect([boxes.options.device, root.options.device]).toEqual(['/run/desktop/mnt/host/c/P9M/opt/sandboxes', '/run/desktop/mnt/host/d/Media'])
    expect(root.name).toBe(hostRootVolume('p9m', 'd:/Media'))
  })
  it('one made with C:/ in it cannot be mounted: made anew, or named while a container has it', async () => {
    const old = bind('p9m_sandboxes', 'C:/p9m/opt/sandboxes'), boxes = want({ sandboxes: 'C:/p9m/opt/sandboxes', roots: [] })
    const d = fakeDocker({ os: 'Docker Desktop', volumes: [old] })
    expect((await ensureOwnVolumes(boxes, d.call)).get('p9m_sandboxes')).toBeNull()
    expect(d.calls).toEqual(['remove p9m_sandboxes', 'make p9m_sandboxes bind,slave /run/desktop/mnt/host/c/p9m/opt/sandboxes'])
    const used = fakeDocker({ os: 'Docker Desktop', volumes: [old], containers: [uses('p9m_sandboxes', 'created')] })
    expect((await ensureOwnVolumes(boxes, used.call)).get('p9m_sandboxes')).toMatch(/points elsewhere: p9m_sandboxes is C:.*containers use it/)
    expect(used.calls).toEqual([])
  })
})

describe('nobody else makes, removes or mounts one', () => {
  const said = (p: Promise<unknown>) => p.then(() => 'passed', (e: Error) => e.message)
  const own = 'p9m-stack'
  const host = (over: Partial<Host> = {}) => fakeHost({ ownProject: async () => own, isSandboxProject: async p => p === SANDBOX || p.startsWith(`${own}_`), ...over })
  const names = [`${own}_sandboxes`, `${own}_host_${sha12('/mnt/disk')}`, `${own}_host_${sha12('/not/a/root')}`]

  it('isOwnVolume', () => {
    for (const n of names) expect(isOwnVolume(n, own), n).toBe(true)
    for (const n of [`${own}_sandboxes2`, `${own}_host_data`, `x${names[0]}`, `${SANDBOX}_sandboxes`]) expect(isOwnVolume(n, own), n).toBe(false)
  })
  it("the executor may neither make nor remove one, with a sandbox's labels either", async () => {
    // Sandboxes whose own volumes would have these names
    for (const [name, project] of [[names[0], own], [names[1], `${own}_host`], [names[0], SANDBOX]]) {
      const h = host({ isSandboxProject: async () => true })
      expect(await said(checkVolumeCreate({ Name: name, Labels: { 'com.docker.compose.project': project } }, h)), name).toMatch(/whose/)
      expect(await volumeIsOurs(name, { 'com.docker.compose.project': project }, h), name).toBe(false)
    }
    const at = testSocket()
    const docker = http.createServer((_q, res) => { res.end(JSON.stringify({ Name: names[1], Labels: { 'com.docker.compose.project': SANDBOX } })) })
    await new Promise<void>(r => docker.listen(at, () => r())); cleanups.push(() => { docker.closeAllConnections(); docker.close() })
    for (const n of names) for (const url of [`/volumes/${n}`, `/v1.45/volumes/${n}?force=1`]) {
      expect(await said(decide({ upstream: at, host: host(), mode: 'enforce', log: () => {} }, 'DELETE', url, null)), url).toMatch(/whose/)
    }
  })
  it('the executor may read one (compose looks an external volume up), under its very name only', async () => {
    const at = testSocket()
    const docker = http.createServer((_q, res) => { res.end(JSON.stringify({ Name: names[0], Labels: null })) })
    await new Promise<void>(r => docker.listen(at, () => r())); cleanups.push(() => { docker.closeAllConnections(); docker.close() })
    const o = { upstream: at, host: host(), mode: 'enforce' as const, log: () => {} }
    for (const n of names) expect(await decide(o, 'GET', `/v1.45/volumes/${n}`, null)).toMatchObject({ url: `/v1.45/volumes/${n}` })
    for (const n of [`${own}_sandboxes2`, `${own}_registry_data`]) expect(await said(decide(o, 'GET', `/volumes/${n}`, null)), n).toMatch(/whose/)
  })
  it('one that is gone (docker volume prune -a) is made when compose looks it up: it stops at a 404, before any create', async () => {
    const at = testSocket()
    const there = new Set<string>(), looked: string[] = [], logged: string[] = []
    const docker = http.createServer((q, res) => {
      const name = decodeURIComponent(q.url!.split('/').pop()!)
      res.writeHead(there.has(name) ? 200 : 404, { 'content-type': 'application/json' })
      res.end(JSON.stringify(there.has(name) ? { Name: name, Labels: null } : { message: `get ${name}: no such volume` }))
    })
    await new Promise<void>(r => docker.listen(at, () => r())); cleanups.push(() => { docker.closeAllConnections(); docker.close() })
    let problem: string | null = null
    const h = host({ ownVolumeProblem: async n => { looked.push(n); if (!problem) there.add(n); return problem } })
    const ask = (method: string, name: string) => decide({ upstream: at, host: h, mode: 'enforce', log: l => logged.push(l) }, method, `/v1.45/volumes/${name}`, null)
    expect(await ask('GET', names[0])).toMatchObject({ url: `/v1.45/volumes/${names[0]}` })
    // There now: no second look
    await ask('GET', names[0])
    expect([looked, logged]).toEqual([[names[0]], []])
    // It cannot be made: Docker's own answer, and why in the log
    problem = 'volume x is not made: HOST_SANDBOXES_DIR'
    expect(await ask('GET', names[1])).toMatchObject({ answer: { status: 404 } })
    expect(logged.join()).toContain(problem)
    // Never for a removal, nor for a volume that is not the filter's
    looked.length = 0
    expect(await ask('DELETE', names[2])).toMatchObject({ answer: { status: 404 } })
    expect(await ask('GET', `${SANDBOX}_docker_data`)).toMatchObject({ answer: { status: 404 } })
    expect(looked).toEqual([])
  })
  it('a create with several of them looks once', async () => {
    let looks = 0
    const h = host({ mountRoots: ['/mnt/disk'], ownVolumeProblem: async () => { looks++; return null } })
    // Refused at the first; several that are right: subpaths.test.ts
    await said(checkCreate({ Image: 'x', Labels: { 'p9m.helper': 'clone' }, HostConfig: { Mounts: [0, 1, 2].map(i => ({ Type: 'volume', Source: names[0], Target: `/${i}` })) } }, h))
    expect(looks).toBe(1)
  })
  it('its creates are refused by name, with both folders, when it points elsewhere; whole also when it is right (a subpath, and the root of a host folder: subpaths.test.ts)', async () => {
    const body = (hc: object) => ({ Image: 'ghcr.io/csakaszamok/foxglove:0.15.0-sysbox', Labels: { 'com.docker.compose.project': SANDBOX, 'com.docker.compose.project.working_dir': `/opt/sandboxes/admin/${SANDBOX}`, 'com.docker.compose.service': 'sandbox' }, HostConfig: { Runtime: 'sysbox-runc', ...hc } })
    const asked: string[] = []
    const h = (problem: string | null) => host({ ownVolumeProblem: async n => { asked.push(n); return problem }, volume: async () => ({ labels: { 'com.docker.compose.project': SANDBOX } }) })
    for (const hc of [{ Binds: [`${names[1]}:/x`] }, { Binds: [`${names[0]}:/x`] }]) {
      expect(await said(checkCreate(body(hc), h('volume points elsewhere: /old, not /new')))).toMatch(/HostConfig.*rule: volume points elsewhere: \/old, not \/new/)
      expect(await said(checkCreate(body(hc), h(null)))).toMatch(/rule: volume\)/)
    }
    expect(asked).toEqual([names[1], names[1], names[0], names[0]])
  })
})

describe('every protected name, at every way in', () => {
  const PROJECT = 'com.docker.compose.project', KEY = `sha256.${'c'.repeat(64)}.165536.165536`, HEX = 'a1b2c3d4e5f6'
  const compose = (project: string) => ({ [PROJECT]: project, [`${PROJECT}.working_dir`]: `/opt/sandboxes/admin/${project}`, 'com.docker.compose.service': 'frps' })
  /** With the project whose own volume it would be */
  const PROTECTED: [name: string, project: string][] = [['p9m_sandboxes', 'p9m'], [`p9m_host_${HEX}`, 'p9m'], [`p9m_host_${sha12('/mnt/disk')}`, 'p9m_host'], [`${SANDBOX}_system`, SANDBOX], [`${SANDBOX}_data_system`, SANDBOX], [`p9m_base_${KEY}`, 'p9m'], [`${SANDBOX}_base_${KEY}`, SANDBOX]]
  /** One character or word off: a volume as any other */
  const NEAR: [name: string, project: string][] = [
    ['p9m_sandboxes2', 'p9m'], ['p9m_host_data', 'p9m'], [`p9m_host_${HEX}0`, 'p9m'], [`p9m_host_${HEX.slice(1)}`, 'p9m'], [`p9m_host_${HEX.toUpperCase()}`, 'p9m'], ['p9m_base_data', 'p9m'], [`p9m_base_${KEY}0x`, 'p9m'],
    [`${SANDBOX}_sandboxes`, SANDBOX], [`${SANDBOX}_host_${HEX}`, SANDBOX], [`${SANDBOX}_system_etc`, SANDBOX], [`${SANDBOX}_system2`, SANDBOX], [`${SANDBOX}_filesystem`, SANDBOX],
  ]
  // The kindest Docker there is: every project is a sandbox, every volume is there and is that sandbox's, and right
  const host = (project: string) => fakeHost({ isSandboxProject: async () => true, volume: async () => ({ labels: { [PROJECT]: project }, driver: 'local', options: null }), ownVolumeProblem: async () => null })
  async function ask(url: string, body: object, h: Host): Promise<{ said: string; reached: number }> {
    const at = testSocket(); let reached = 0
    const docker = http.createServer((_q, res) => { reached++; res.end('{}') })
    await new Promise<void>(r => docker.listen(at, () => r())); cleanups.push(() => { docker.closeAllConnections(); docker.close() })
    const said = await decide({ upstream: at, host: h, mode: 'enforce', log: () => {} }, 'POST', url, Buffer.from(JSON.stringify(body))).then(() => 'passed', (e: Error) => e.message)
    return { said, reached }
  }
  const mounts = (name: string): [string, object][] => [
    ['Binds', { Binds: [`${name}:/data`] }], ['Binds, read-only', { Binds: [`${name}:/data:ro`] }],
    ['Mounts', { Mounts: [{ Type: 'volume', Source: name, Target: '/data' }] }], ['Mounts, NoCopy', { Mounts: [{ Type: 'volume', Source: name, Target: '/data', ReadOnly: true, VolumeOptions: { NoCopy: true } }] }],
  ]
  const helper = (hc: object) => ({ Image: 'ghcr.io/csakaszamok/alpine:3.22', Labels: { 'p9m.helper': 'export' }, Cmd: helperCommand('export').cmd, HostConfig: { NetworkMode: 'none', ...hc } })
  const service = (hc: object) => ({ Image: 'ghcr.io/csakaszamok/frps:0.61.0', Labels: compose(SANDBOX), HostConfig: { Runtime: 'runc', ...hc } })

  it.each(PROTECTED)('%s: no mount of it', async (name, project) => {
    for (const [how, hc] of mounts(name)) for (const [body, p] of [[helper(hc), project], [service(hc), SANDBOX]] as const) {
      const { said, reached } = await ask('/v1.45/containers/create', body, host(p))
      expect(said, how).toMatch(/HostConfig\.(Binds|Mounts)\[0\]/); expect(reached).toBe(0)
    }
  })
  it.each(PROTECTED)("%s: not made as a sandbox's own", async (name, project) => {
    for (const p of [project, SANDBOX]) for (const more of [{}, { DriverOpts: { type: 'none', o: 'bind', device: '/' } }]) {
      const { said, reached } = await ask('/v1.45/volumes/create', { Name: name, Driver: 'local', Labels: { ...compose(p), 'com.docker.compose.volume': name.slice(p.length + 1) }, ...more }, host(p))
      expect(said).toMatch(/Name.*\(rule: (whose|a volume whose name ends with _system)/); expect(reached).toBe(0)
    }
  })
  it.each(NEAR)('%s: as any other volume of its project, and no other project makes it', async (name, project) => {
    for (const [how, hc] of mounts(name)) expect((await ask('/v1.45/containers/create', helper(hc), host(project))).said, how).toBe('passed')
    const make = async (p: string) => (await ask('/v1.45/volumes/create', { Name: name, Driver: 'local', Labels: compose(p) }, host(p))).said
    expect(await make(project)).toBe('passed'); expect(await make('p9m-other')).toMatch(/Name.*\(rule: whose/)
  })
})

describe('docker-filter itself', () => {
  /** The filter's host on a Docker of its own socket */
  async function filterHost(d: ReturnType<typeof fakeDocker>, env: Record<string, string> = {}, mounts: unknown[] = [{ Destination: '/opt/sandboxes', Source: BOXES }]) {
    const at = testSocket()
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', c => chunks.push(c)); req.on('end', () => void (async () => {
        const text = Buffer.concat(chunks).toString()
        const a = req.url === '/containers/me/json' ? { status: 200, body: { Config: { Labels: { 'com.docker.compose.project': 'p9m' } }, Mounts: mounts } } : await d.call(req.method as 'GET', req.url!, text ? JSON.parse(text) : undefined)
        res.writeHead(a.status, { 'content-type': 'application/json' }); res.end(a.body === null ? undefined : JSON.stringify(a.body))
      })())
    })
    await new Promise<void>(r => server.listen(at, () => r())); cleanups.push(() => { server.closeAllConnections(); server.close() })
    return { host: dockerHost({ upstream: at, env, self: () => 'me' }), at }
  }

  it('dockerCall sends a body and reads an answer without one', async () => {
    const d = fakeDocker(), { at } = await filterHost(d), call = dockerCall(at)
    expect((await call('POST', '/volumes/create', { Name: 'v', Driver: 'local', DriverOpts: { type: 'none', o: 'bind', device: '/x' } })).status).toBe(201)
    expect(await call('DELETE', '/volumes/v')).toEqual({ status: 204, body: null })
  })

  describe('/c/Work, and the other names of such a folder', () => {
    const windows = { os: 'Docker Desktop', kernel: '6.6.87.2-microsoft-standard-WSL2' }, vm = '/run/desktop/mnt/host/c/Work'
    const made = async (root: string, o: Parameters<typeof fakeDocker>[0]) => {
      const d = fakeDocker(o), { host } = await filterHost(d, { HOST_MOUNT_ROOTS: root }), log: string[] = []
      await host.makeOwnVolumes(l => log.push(l))
      return { calls: d.calls.filter(c => !c.includes('p9m_sandboxes')), log, host }
    }
    it("on Docker Desktop for Windows Docker is given the VM's path, as with C:/", async () => {
      for (const root of ['/c/Work', '/C/Work', '/host_mnt/c/Work', '/mnt/host/c/Work', vm]) expect((await made(root, windows)).calls, root).toEqual([`make ${hostRootVolume('p9m', root)} rbind,rslave ${vm}`])
      expect((await made('/d', windows)).calls).toEqual([`make ${hostRootVolume('p9m', '/d')} rbind,rslave /run/desktop/mnt/host/d`])
      // A folder of the VM that only looks a little like one
      for (const root of ['/data/c', '/cc/Work', '/mnt/wsl/x']) expect((await made(root, windows)).calls, root).toEqual([`make ${hostRootVolume('p9m', root)} rbind,rslave ${root}`])
    })
    it('anywhere else they are folders like any other', async () => {
      for (const o of [{}, { os: 'Docker Desktop', kernel: '6.10.14-linuxkit' }, { os: 'Ubuntu 24.04.1 LTS', kernel: windows.kernel }]) for (const root of ['/d/p9m2', '/mnt/host/d/x', '/host_mnt/c/x']) {
        expect((await made(root, o)).calls, `${o.os} ${root}`).toEqual([`make ${hostRootVolume('p9m', root)} rbind,rslave ${root}`])
      }
    })
    it('a volume with another device: made anew once nobody uses it, till then as it is', async () => {
      const name = hostRootVolume('p9m', '/c/Work')
      const free = await made('/c/Work', { ...windows, volumes: [bind(name, '/c/Work', 'rbind,rslave')] })
      expect(free.calls).toEqual([`remove ${name}`, `make ${name} rbind,rslave ${vm}`])
      const used = await made('/c/Work', { ...windows, volumes: [bind(name, '/c/Work', 'rbind,rslave')], containers: [uses(name)] })
      expect([used.calls, used.log, await used.host.ownVolumeProblem(name)]).toEqual([[], [], null])
    })
    it('Docker does not say what it is: no guess, and no volume; the others do not ask', async () => {
      const d = fakeDocker({ os: false }), { host } = await filterHost(d, { HOST_MOUNT_ROOTS: '/c/Work' })
      await expect(host.makeOwnVolumes(() => {})).rejects.toThrow(/does not tell/); expect(d.calls).toEqual([])
      expect((await made('/mnt/disk', { os: false })).calls).toEqual([`make ${ROOT} rbind,rslave /mnt/disk`])
      // An answer without a name of what it runs on: some other Docker
      expect((await made('/c/Work', { os: '' })).calls).toEqual([`make ${hostRootVolume('p9m', '/c/Work')} rbind,rslave /c/Work`])
    })
  })
  it('makes the sandboxes volume and one per root before it listens', async () => {
    const d = fakeDocker(), { host, at } = await filterHost(d, { HOST_MOUNT_ROOTS: '/mnt/disk,/mnt/disk/' })
    const sock = path.join(os.tmpdir(), `p9m-own-${randomBytes(6).toString('hex')}.sock`)
    const log: string[] = []
    let there: boolean | null = null
    const filter = await startFilter({ upstream: at, listeners: [{ client: 'traefik', path: sock }], log: l => log.push(l), before: async () => { await host.makeOwnVolumes(l => log.push(l)); there = fs.existsSync(sock) } })
    cleanups.push(() => filter.close())
    expect(there).toBe(false)
    expect(d.calls).toEqual([`make p9m_sandboxes bind,slave ${BOXES}`, `make ${ROOT} rbind,rslave /mnt/disk`])
    expect(log).toEqual([])
  })
  it("a folder inside another one of the list gets no volume of its own; one that is there goes when nothing uses it", async () => {
    const narrow = `p9m_host_${sha12("/mnt/disk/in")}`
    for (const roots of ["/mnt/disk,/mnt/disk/in", "/mnt/disk/in,/mnt/disk"]) {
      const d = fakeDocker({ volumes: [bind(narrow, "/mnt/disk/in", "rbind,rslave")] }), { host } = await filterHost(d, { HOST_MOUNT_ROOTS: roots })
      const log: string[] = []
      await host.makeOwnVolumes(l => log.push(l))
      expect(d.calls).toEqual([`make p9m_sandboxes bind,slave ${BOXES}`, `make ${ROOT} rbind,rslave /mnt/disk`, `remove ${narrow}`])
      expect(log).toContainEqual(expect.stringMatching(/^HOST_MOUNT_ROOTS: \/mnt\/disk\/in .*is inside \/mnt\/disk/))
      expect(log.join()).not.toMatch(/WARNING|is no longer in HOST_MOUNT_ROOTS \(/)
    }
  })
  it("no volume of a root that holds Purgatorium's or Docker's own folder: the log names it, and one there is removed", async () => {
    const wide = `p9m_host_${sha12('/srv')}`
    const d = fakeDocker({ volumes: [bind(wide, '/srv', 'rbind,rslave')] }), { host } = await filterHost(d, { HOST_MOUNT_ROOTS: '/srv,/var,/mnt/disk' })
    const log: string[] = []
    await host.makeOwnVolumes(l => log.push(l))
    expect(d.calls).toEqual([`make p9m_sandboxes bind,slave ${BOXES}`, `make ${ROOT} rbind,rslave /mnt/disk`, `remove ${wide}`])
    for (const root of ['/srv', '/var']) expect(log.join('\n')).toMatch(new RegExp(`WARNING: HOST_MOUNT_ROOTS.*${root} holds .*name the folders themselves`))
  })
  it('a Docker that hangs or fails does not keep Traefik and Sablier from their sockets', async () => {
    const sock = path.join(os.tmpdir(), `p9m-own-${randomBytes(6).toString('hex')}.sock`)
    for (const before of [() => new Promise<void>(() => {}), async () => { throw new Error('no docker') }]) {
      const log: string[] = []
      const filter = await startFilter({ upstream: '/none', listeners: [{ client: 'traefik', path: sock }], log: l => log.push(l), before, beforeMs: 20 })
      expect(filter.clients).toEqual(['traefik'])
      expect(log.join()).toMatch(/WARNING.*volumes/)
      await filter.close()
    }
  })
  it('looks at each create: also right after the last look (docker volume prune -a by the admin)', async () => {
    const d = fakeDocker(), { host } = await filterHost(d)
    await host.makeOwnVolumes(() => {})
    d.volumes.clear()
    expect(await host.ownVolumeProblem('p9m_sandboxes')).toBeNull()
    expect(d.volumes.has('p9m_sandboxes')).toBe(true)
    d.volumes.set('p9m_sandboxes', bind('p9m_sandboxes', '/moved')); d.containers.push(uses('p9m_sandboxes'))
    expect(await host.ownVolumeProblem('p9m_sandboxes')).toMatch(/^volume points elsewhere.*\/moved/)
    d.containers.length = 0
    expect(await host.ownVolumeProblem('p9m_sandboxes')).toBeNull()
    expect(d.volumes.get('p9m_sandboxes')!.Options!.device).toBe(BOXES)
  })
  it('looks only at the volume the create names, not at another that is wrong', async () => {
    const d = fakeDocker({ volumes: [bind('p9m_sandboxes', '/moved'), bind(ROOT, '/elsewhere')], containers: [uses('p9m_sandboxes')] })
    const { host } = await filterHost(d, { HOST_MOUNT_ROOTS: '/mnt/disk' })
    expect(await host.ownVolumeProblem(ROOT)).toBeNull()
    expect(d.calls).toEqual([`remove ${ROOT}`, `make ${ROOT} rbind,rslave /mnt/disk`])
    expect(d.urls.filter(u => u.includes('p9m_sandboxes'))).toEqual([])
  })
  it('creates at the same moment share one look', async () => {
    const d = fakeDocker(), { host } = await filterHost(d)
    expect(await Promise.all([1, 2, 3].map(() => host.ownVolumeProblem('p9m_sandboxes')))).toEqual([null, null, null])
    expect(d.calls).toHaveLength(1)
  })
  it("cannot tell the host's opt/sandboxes: does not make its volume, and says so, at the start and at a create", async () => {
    const d = fakeDocker(), { host } = await filterHost(d, { HOST_MOUNT_ROOTS: '/mnt/disk' }, [])
    const log: string[] = []
    await host.makeOwnVolumes(l => log.push(l))
    expect(d.calls).toEqual([`make ${ROOT} rbind,rslave /mnt/disk`])
    expect(log.join()).toMatch(/WARNING.*p9m_sandboxes.*HOST_SANDBOXES_DIR/)
    expect(await host.ownVolumeProblem('p9m_sandboxes')).toMatch(/HOST_SANDBOXES_DIR/)
  })
  it("a root's volume that is not wanted any more", async () => {
    const { host } = await filterHost(fakeDocker())
    expect(await host.ownVolumeProblem(`p9m_host_${sha12('/gone')}`)).toMatch(/not in HOST_MOUNT_ROOTS/)
  })
  it("an old root's volume that cannot be removed: the log names it, and does not say that nothing was looked at", async () => {
    const [a, b] = ['/a', '/b'].map(r => `p9m_host_${sha12(r)}`)
    const d = fakeDocker({ volumes: [bind(a, '/a'), bind(b, '/b')], fail: (m, u) => (m === 'DELETE' && u.endsWith(a) ? 500 : undefined) })
    const log: string[] = [], { host } = await filterHost(d)
    await host.makeOwnVolumes(l => log.push(l))
    expect(log).toEqual([expect.stringMatching(`^WARNING: ${a}.*500`), expect.stringMatching(`^removed ${b}`)])
  })
  it('the list of volumes cannot be had: said as that', async () => {
    const log: string[] = [], { host } = await filterHost(fakeDocker({ fail: (_m, u) => (u.startsWith('/volumes?') ? 500 : undefined) }))
    await host.makeOwnVolumes(l => log.push(l))
    expect(log).toEqual([expect.stringMatching(/^WARNING: .*no longer in HOST_MOUNT_ROOTS.*500/)])
  })
  it('says at the start which one points elsewhere, and what it removed', async () => {
    const gone = `p9m_host_${sha12('/gone')}`
    const d = fakeDocker({ volumes: [bind('p9m_sandboxes', '/old'), bind(gone, '/gone', 'rbind,rslave')], containers: [uses('p9m_sandboxes', 'exited')] })
    const log: string[] = [], { host } = await filterHost(d)
    await host.makeOwnVolumes(l => log.push(l))
    expect(log.join('\n')).toMatch(new RegExp(`WARNING: p9m_sandboxes: volume points elsewhere.*/old.*${BOXES}`))
    expect(log.join('\n')).toContain(gone)
    expect(d.lost).toEqual([])
  })
})
