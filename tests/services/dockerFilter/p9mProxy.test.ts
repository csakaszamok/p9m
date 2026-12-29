import { inGuest } from '../../../services/guestExec'
import { ALIAS_RULE } from '../../../services/dockerFilter/sandboxLabels'
import { describe, it, expect, afterEach } from 'vitest'
import http from 'node:http'
import net from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import type { Duplex } from 'node:stream'
import { startFilter } from '../../../services/dockerFilter/proxy'
import { dockerHost, mountRootsOf, backupFolderOf, selfId } from '../../../services/dockerFilter/p9mHost'
import { modeOf, decide, type Mode } from '../../../services/dockerFilter/p9mProxy'
import { REGISTRY_GC, VM_EXEC_RULE, type Host } from '../../../services/dockerFilter/p9mRules'
import { hostRootVolume } from '../../../services/dockerFilter/volumeNames'
import { hostMountRoots } from '../../../services/hostMounts'
import { baseStreamCommand, helperUser } from '../../../services/helperCommands'
import { DROPPED_READ, EGRESS_IMAGE, PING_FLUSH, pingAdd, pingDelete, pingReplace } from '../../../services/egress/image'

const WIN = process.platform === 'win32'
const sock = (name: string) => {
  const id = `p9m-test-${name}-${crypto.randomBytes(6).toString('hex')}`
  return WIN ? `\\\\.\\pipe\\${id}` : path.join(os.tmpdir(), `${id}.sock`)
}

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c() })

const ID = (c: string) => c.repeat(64 / c.length)
const SANDBOX = { 'com.docker.compose.project': 'p9m-abc', 'com.docker.compose.project.working_dir': '/opt/sandboxes/admin/p9m-abc' }
const BASE = `p9m_base_sha256.${'a'.repeat(64)}.165536.165536`
const holding = (id: string, base: string) => ({ Id: ID(id), Config: { Labels: { 'p9m.helper': 'holder', 'p9m.holds': 'p9m-abc' } }, Mounts: [{ Type: 'volume', Name: 'p9m-abc_system' }, { Type: 'volume', Name: base }] })
const CONTAINERS: Record<string, { Mounts?: unknown[]; Id: string; Config: { Image?: string; Labels: Record<string, string> }; HostConfig?: { Runtime: string; Privileged?: boolean } }> = {
  'p9m-abc': { Id: ID('a'), Config: { Labels: { ...SANDBOX, 'com.docker.compose.service': 'sandbox' } }, HostConfig: { Runtime: 'sysbox-runc' } },
  // A qemu sandbox's, and one of the removed dind runtime
  'p9m-abc-vm': { Id: ID('06'), Config: { Labels: { ...SANDBOX, 'com.docker.compose.service': 'sandbox' } }, HostConfig: { Runtime: 'runc', Privileged: false } },
  'p9m-abc-dind': { Id: ID('07'), Config: { Labels: { ...SANDBOX, 'com.docker.compose.service': 'sandbox' } }, HostConfig: { Runtime: 'runc', Privileged: true } },
  'p9m-abc-egress': { Id: ID('f'), Config: { Image: EGRESS_IMAGE, Labels: { ...SANDBOX, 'com.docker.compose.service': 'egress' } } },
  // The image under another tag: not the gateway
  'p9m-abc-fake': { Id: ID('0'), Config: { Image: `${EGRESS_IMAGE}-x`, Labels: { ...SANDBOX, 'com.docker.compose.service': 'fake' } } },
  // A gateway of an earlier release, not moved to today's image yet
  'p9m-abc-egress-old': { Id: ID('01'), Config: { Image: EGRESS_IMAGE.replace(/:.*/, ':0.1.0'), Labels: { ...SANDBOX, 'com.docker.compose.service': 'egress' } } },
  // Made by its image's id: the filter's label says on which. The label counts for nothing on one made by a name
  'p9m-abc-by-id': { Id: ID('0a'), Config: { Image: `sha256:${ID('e1')}`, Labels: { ...SANDBOX, 'com.docker.compose.service': 'other', 'p9m.image_ref': EGRESS_IMAGE } } },
  'p9m-abc-says': { Id: ID('0b'), Config: { Image: `${EGRESS_IMAGE}-x`, Labels: { ...SANDBOX, 'com.docker.compose.service': 'other', 'p9m.image_ref': EGRESS_IMAGE } } },
  'p9m-abc-denies': { Id: ID('0c'), Config: { Image: EGRESS_IMAGE, Labels: { ...SANDBOX, 'com.docker.compose.service': 'other', 'p9m.image_ref': 'x' } } },
  'p9m-abc-frps': { Id: ID('02'), Config: { Labels: { ...SANDBOX, 'com.docker.compose.service': 'frps' } } },
  'p9m-abc-socat': { Id: ID('03'), Config: { Labels: { ...SANDBOX, 'com.docker.compose.service': 'socat' } } },
  'p9m-abc-dns': { Id: ID('04'), Config: { Labels: { ...SANDBOX, 'com.docker.compose.service': 'dns' } } },
  // Brought up by hand on the host: its label has the host's folder
  'p9m-abc-hand': { Id: ID('08'), Config: { Labels: { ...SANDBOX, 'com.docker.compose.project.working_dir': '/srv/p9m/opt/sandboxes/admin/p9m-abc', 'com.docker.compose.service': 'sandbox' } }, HostConfig: { Runtime: 'sysbox-runc' } },
  // With a host folder, from the volume of its entry in HOST_MOUNT_ROOTS
  'p9m-abc-media': { Id: ID('09'), Config: { Labels: { ...SANDBOX, 'com.docker.compose.service': 'sandbox' } }, HostConfig: { Runtime: 'sysbox-runc' }, Mounts: [{ Type: 'volume', Name: hostRootVolume('p9m', '/data/media') }] },
  // Labelled as both: neither
  'p9m-abc-both': { Id: ID('05'), Config: { Labels: { ...SANDBOX, 'com.docker.compose.service': 'sandbox', 'p9m.helper': 'restic' } } },
  'p9m-egress-helper': { Id: ID('5'), Config: { Image: EGRESS_IMAGE, Labels: { 'p9m.helper': 'egress' } } },
  [ID('a')]: { Id: ID('a'), Config: { Labels: { ...SANDBOX, 'com.docker.compose.service': 'sandbox' } }, HostConfig: { Runtime: 'sysbox-runc' } },
  nextcloud: { Id: ID('b'), Config: { Labels: { 'com.docker.compose.project': 'nextcloud', 'com.docker.compose.project.working_dir': '/srv/nextcloud' } } },
  [ID('b')]: { Id: ID('b'), Config: { Labels: { 'com.docker.compose.project': 'nextcloud' } } },
  'p9m-traefik-1': { Id: ID('c'), Config: { Labels: { 'com.docker.compose.project': 'p9m', 'com.docker.compose.service': 'traefik' } } },
  'p9m-registry-1': { Id: ID('d'), Config: { Labels: { 'com.docker.compose.project': 'p9m', 'com.docker.compose.service': 'registry' } } },
  [ID('d')]: { Id: ID('d'), Config: { Labels: { 'com.docker.compose.project': 'p9m', 'com.docker.compose.service': 'registry' } } },
  'p9m-abc-holder': holding('c1', BASE),
  // Another Purgatorium's on the same Docker
  'p9m-other-holder': holding('c2', BASE.replace('p9m_', 'p9m2_')),
  'p9m-restic-1': { Id: ID('e'), Config: { Labels: { 'p9m.helper': 'restic' } } },
}
const EXECS: Record<string, unknown> = {
  ours: { ID: ID('1'), ContainerID: ID('a'), ProcessConfig: { entrypoint: 'sh', arguments: [] } },
  'vm-command': { ID: ID('b1'), ContainerID: ID('06'), ProcessConfig: { entrypoint: 'p9m-vm-exec', arguments: ['--', 'id'] } },
  'vm-shell': { ID: ID('b2'), ContainerID: ID('06'), ProcessConfig: { entrypoint: 'sh', arguments: [] } },
  foreign: { ID: ID('2'), ContainerID: ID('b'), ProcessConfig: { entrypoint: 'sh', arguments: [] } },
  gc: { ID: ID('3'), ContainerID: ID('d'), ProcessConfig: { entrypoint: REGISTRY_GC[0], arguments: REGISTRY_GC.slice(1) } },
  'registry-shell': { ID: ID('4'), ContainerID: ID('d'), ProcessConfig: { entrypoint: 'sh', arguments: [] } },
  read: { ID: ID('7'), ContainerID: ID('f'), ProcessConfig: { entrypoint: DROPPED_READ[0], arguments: DROPPED_READ.slice(1) } },
  'gateway-shell': { ID: ID('8'), ContainerID: ID('f'), ProcessConfig: { entrypoint: 'sh', arguments: [] } },
  'ping-add': { ID: ID('9'), ContainerID: ID('f'), ProcessConfig: { entrypoint: 'nft', arguments: pingAdd('1.1.1.1', 3600).slice(1) } },
  'frps-shell': { ID: ID('a1'), ContainerID: ID('02'), ProcessConfig: { entrypoint: 'sh', arguments: [] } },
  'helper-shell': { ID: ID('a2'), ContainerID: ID('e'), ProcessConfig: { entrypoint: 'sh', arguments: [] } },
  'both-shell': { ID: ID('a3'), ContainerID: ID('05'), ProcessConfig: { entrypoint: 'sh', arguments: [] } },
  'old-read': { ID: ID('a4'), ContainerID: ID('01'), ProcessConfig: { entrypoint: DROPPED_READ[0], arguments: DROPPED_READ.slice(1) } },
  'old-shell': { ID: ID('a5'), ContainerID: ID('01'), ProcessConfig: { entrypoint: 'sh', arguments: [] } },
  // An exec made around the filter: its words are read again at its start
  'ping-flush-ruleset': { ID: ID('6'), ContainerID: ID('f'), ProcessConfig: { entrypoint: 'nft', arguments: ['flush', 'ruleset'] } },
}
for (const c of Object.values({ ...CONTAINERS })) CONTAINERS[c.Id] ??= c
for (const e of Object.values({ ...EXECS })) EXECS[(e as { ID: string }).ID] ??= e
const VOLUMES: Record<string, unknown> = {
  'p9m-abc_data': { Name: 'p9m-abc_data', Labels: { 'com.docker.compose.project': 'p9m-abc' } },
  nextcloud_data: { Name: 'nextcloud_data', Labels: { 'com.docker.compose.project': 'nextcloud' } },
  'p9m-restic-cache': { Name: 'p9m-restic-cache', Labels: null },
}

type Seen = { method: string; url: string; body: string; headers: http.IncomingHttpHeaders }
type Upgrade = (req: http.IncomingMessage, socket: Duplex, head: Buffer) => void

const INFO = { ID: 'x', SecurityOptions: ['name=apparmor', 'name=seccomp,profile=builtin'] }

/** A fake Docker: answers the filter's own look-ups, records every other request and answers it 200. */
async function fakeDocker(upgrade?: Upgrade, images: Record<string, unknown> = {}) {
  const at = sock('docker')
  const seen: Seen[] = []
  const lookups: string[] = []
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const url = req.url ?? ''
      const json = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
      const lookup = /^\/(containers|exec|volumes)\/([^/?]+)(\/json)?$/.exec(url)
      if (req.method === 'GET' && lookup) {
        lookups.push(url)
        const table = lookup[1] === 'containers' ? CONTAINERS : lookup[1] === 'exec' ? EXECS : VOLUMES
        const found = (table as Record<string, unknown>)[lookup[2]]
        if (found) json(200, found); else json(404, { message: `No such ${lookup[1]}: ${lookup[2]}` })
        return
      }
      const image = /^\/images\/([^/?]+)\/json$/.exec(url)
      if (req.method === 'GET' && image) {
        lookups.push(url)
        const found = images[decodeURIComponent(image[1])]
        if (found) json(200, found); else json(404, { message: 'No such image' })
        return
      }
      seen.push({ method: req.method ?? '', url, body: Buffer.concat(chunks).toString(), headers: req.headers })
      json(200, url.endsWith('/info') ? INFO : { ok: true })
    })
  })
  // An upgraded socket is no longer the server's to close: destroyed with the test
  if (upgrade) server.on('upgrade', (req, socket, head) => { socket.on('error', () => {}); cleanups.push(() => { socket.destroy() }); upgrade(req, socket, head) })
  await new Promise<void>(resolve => server.listen(at, resolve))
  cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()) }))
  return { at, seen, lookups }
}

function fakeHost(): Host {
  return {
    ownProject: async () => 'p9m',
    sandboxPrefix: 'p9m-', ownHosts: [], sandboxesDir: '/opt/sandboxes',
    hostSandboxesDir: async () => '/srv/p9m/opt/sandboxes',
    mountRoots: [],
    ownFolders: async () => [],
    backupFolder: null,
    backupSshDir: async () => null,
    runtimeBinaries: async () => [],
    subnetPool: '10.213.0.0/16',
    executorImageId: async () => null,
    ownImageId: async () => `sha256:${ID('b')}`,
    runtimeImages: ['ghcr.io/csakaszamok/foxglove:0.15.0-sysbox'], runtimeServices: [],
    sysAdminProfile: null,
    projectImages: async () => [],
    isSandboxProject: async p => p === 'p9m-abc',
    volume: async name => (name === 'p9m-abc_data' ? { labels: { 'com.docker.compose.project': 'p9m-abc' } } : null),
    volumeUsers: async () => [],
    overlayOn: async () => false,
    ownVolumeProblem: async () => null,
    network: async name => {
      if (name === 'p9m-abc_default') return { id: ID('9'), name, labels: { 'com.docker.compose.project': 'p9m-abc' } }
      if (name === 'traefik-net') return { id: ID('8'), name, labels: { 'com.docker.compose.project': 'p9m' } }
      if (name === 'nextcloud_default') return { id: ID('7'), name, labels: { 'com.docker.compose.project': 'nextcloud' } }
      if (name === 'egress-net') return { id: ID('6'), name, labels: { 'com.docker.compose.project': 'p9m' } }
      return null
    },
  }
}

async function filter(docker: { at: string }, mode: Mode = 'enforce', over: Partial<Host> = {}) {
  const at = sock('executor')
  const logs: string[] = []
  const f = await startFilter({ upstream: docker.at, listeners: [{ client: 'executor', path: at, host: { ...fakeHost(), ...over }, mode }], log: l => logs.push(l) })
  cleanups.push(() => f.close())
  return { at, logs }
}

function call(at: string, method: string, url: string, body?: string | object, headers: http.OutgoingHttpHeaders = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const text = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body)
    const req = http.request({ socketPath: at, method, path: url, headers: { ...(text !== undefined ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) } : {}), ...headers }, agent: false }, res => {
      const chunks: Buffer[] = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }))
    })
    req.on('error', reject)
    req.end(text)
  })
}

const FOXGLOVE = 'ghcr.io/csakaszamok/foxglove:0.15.0-sysbox'
const sandboxBody = (hostConfig: object = {}) => ({ Image: FOXGLOVE, Labels: { ...SANDBOX, 'com.docker.compose.service': 'sandbox' }, HostConfig: { Runtime: 'sysbox-runc', ...hostConfig } })

describe('p9m socket: creating a container', () => {
  it('sends Docker its own writing of the body, and only the name of the query', async () => {
    const docker = await fakeDocker()
    const f = await filter(docker)
    const raw = `{"Image":"${FOXGLOVE}","Labels":${JSON.stringify(sandboxBody().Labels)},"HostConfig":{"Privileged":true},"HostConfig":{"Runtime":"sysbox-runc","PidMode":""}}`
    const res = await call(f.at, 'POST', '/v1.54/containers/create?name=p9m-abc&Privileged=true&HostConfig=x', raw)
    expect(res.status).toBe(200)
    expect(docker.seen).toHaveLength(1)
    expect(docker.seen[0].url).toBe('/v1.54/containers/create?name=p9m-abc')
    expect(JSON.parse(docker.seen[0].body)).toEqual({ Image: FOXGLOVE, Labels: sandboxBody().Labels, HostConfig: { Runtime: 'sysbox-runc' } })
    expect(docker.seen[0].headers['content-length']).toBe(String(Buffer.byteLength(docker.seen[0].body)))
  })

  it('refuses a privileged one with 403 and the field, and Docker never hears of it', async () => {
    const docker = await fakeDocker()
    const f = await filter(docker)
    const res = await call(f.at, 'POST', '/containers/create?name=x', sandboxBody({ Privileged: true }))
    expect(res.status).toBe(403)
    expect(JSON.parse(res.body)).toEqual({ message: 'docker-filter: refused: HostConfig.Privileged (rule: not allowed)' })
    expect(docker.seen).toEqual([])
    expect(f.logs).toContain('refused p9m POST /containers/create: not allowed: HostConfig.Privileged')
  })

  it('refuses a body that is not JSON, and one that is too large', async () => {
    const docker = await fakeDocker()
    const f = await filter(docker)
    expect((await call(f.at, 'POST', '/containers/create', '{"Image":')).status).toBe(403)
    const big = JSON.stringify({ ...sandboxBody(), Env: ['A=' + 'x'.repeat(5 * 1024 * 1024)] })
    const res = await call(f.at, 'POST', '/containers/create', big).catch(() => ({ status: 403, body: '' }))
    expect(res.status).toBe(403)
    expect(docker.seen).toEqual([])
  })

  it('the log of a refusal holds no value of the body', async () => {
    const docker = await fakeDocker()
    const f = await filter(docker)
    await call(f.at, 'POST', '/containers/create', { ...sandboxBody({ Privileged: true }), Env: ['ADMIN_TOKEN=secret-value'] })
    expect(f.logs.join('\n')).not.toContain('secret-value')
  })
})

// Docker reads the image's file again for each container made by a name, at every list of them; not for one made by an id
describe("p9m socket: a sandbox's container is made by its image's id", () => {
  const IMAGE_ID = `sha256:${ID('e1')}`
  const sent = (docker: { seen: Seen[] }) => docker.seen.map(s => JSON.parse(s.body) as { Image: string; Labels: Record<string, string> })

  it('the id goes to Docker in place of the name, and the name in a label', async () => {
    const docker = await fakeDocker(undefined, { [FOXGLOVE]: { Id: IMAGE_ID } })
    const f = await filter(docker)
    expect((await call(f.at, 'POST', '/v1.54/containers/create?name=p9m-abc&platform=linux%2Famd64', sandboxBody())).status).toBe(200)
    expect(docker.seen[0].url).toBe('/v1.54/containers/create?name=p9m-abc&platform=linux%2Famd64')
    expect(sent(docker)).toEqual([{ ...sandboxBody(), Image: IMAGE_ID, Labels: { ...sandboxBody().Labels, 'p9m.image_ref': FOXGLOVE } }])
  })

  it('an image Docker does not have, or says no id of: the name goes on', async () => {
    for (const images of [{}, { [FOXGLOVE]: { ok: true } }, { [FOXGLOVE]: { Id: 'x' } }]) {
      const docker = await fakeDocker(undefined, images)
      const f = await filter(docker)
      expect((await call(f.at, 'POST', '/containers/create?name=p9m-abc', sandboxBody())).status).toBe(200)
      expect(sent(docker)).toEqual([sandboxBody()])
      expect(docker.lookups).toContain(`/images/${encodeURIComponent(FOXGLOVE)}/json`)
    }
  })

  it("a helper on an image's name: as it came", async () => {
    const helper = { Image: 'ghcr.io/csakaszamok/alpine:3.22', Labels: { 'p9m.helper': 'nudge' }, Cmd: ['true'] }
    const docker = await fakeDocker(undefined, { [helper.Image]: { Id: IMAGE_ID } })
    const f = await filter(docker)
    expect((await call(f.at, 'POST', '/containers/create', helper)).status).toBe(200)
    expect(sent(docker)).toEqual([helper])
    expect(docker.lookups.filter(l => l.startsWith('/images/'))).toEqual([])
  })

  // Docker gives a container the labels of its image too, where the request has none of that name
  it('one asked for by an id, a helper too: the label has that id', async () => {
    const base = baseStreamCommand(165536, 165536, ['etc'])
    const helper = { Image: IMAGE_ID, Labels: { 'p9m.helper': 'system-base' }, User: helperUser('system-base'), HostConfig: { NetworkMode: 'none' }, Entrypoint: base.entrypoint, Cmd: base.cmd }
    const docker = await fakeDocker()
    const f = await filter(docker, 'enforce', { projectImages: async () => [IMAGE_ID] })
    expect((await call(f.at, 'POST', '/containers/create?name=p9m-abc', { ...sandboxBody(), Image: IMAGE_ID })).status).toBe(200)
    expect((await call(f.at, 'POST', '/containers/create', helper)).status).toBe(200)
    expect(sent(docker).map(b => [b.Image, b.Labels])).toEqual([[IMAGE_ID, { ...sandboxBody().Labels, 'p9m.image_ref': IMAGE_ID }], [IMAGE_ID, { ...helper.Labels, 'p9m.image_ref': IMAGE_ID }]])
    expect(docker.lookups.filter(l => l.startsWith('/images/'))).toEqual([])
  })

  it('an image that is not allowed is refused as before, whatever its id; so is the label from outside', async () => {
    const docker = await fakeDocker(undefined, { 'evil/x:1': { Id: IMAGE_ID }, [FOXGLOVE]: { Id: IMAGE_ID } })
    const f = await filter(docker)
    const says = async (body: object) => JSON.parse((await call(f.at, 'POST', '/containers/create?name=p9m-abc', body)).body).message
    expect(await says({ ...sandboxBody(), Image: 'evil/x:1' })).toBe('docker-filter: refused: Image (rule: image)')
    expect(await says({ ...sandboxBody(), Image: IMAGE_ID })).toBe('docker-filter: refused: Image (rule: image)')
    expect(await says({ ...sandboxBody(), Labels: { ...sandboxBody().Labels, 'p9m.image_ref': FOXGLOVE } })).toBe('docker-filter: refused: Labels.p9m.image_ref (rule: not allowed)')
    expect(docker.seen).toEqual([])
  })

  it('a gateway made by its id is one to every rule; the label makes none of a container made by a name, and unmakes none', async () => {
    const docker = await fakeDocker()
    const f = await filter(docker)
    const nft = { AttachStdout: true, Cmd: DROPPED_READ }
    for (const [name, status] of [['p9m-abc-by-id', 200], ['p9m-abc-denies', 200], ['p9m-abc-says', 403]] as const) expect((await call(f.at, 'POST', `/containers/${name}/exec`, nft)).status, name).toBe(status)
    for (const name of ['p9m-abc-by-id', 'p9m-abc-denies']) {
      expect(JSON.parse((await call(f.at, 'POST', `/containers/${name}/exec`, { Cmd: ['sh'] })).body).message, name).toContain('gateway')
      expect(JSON.parse((await call(f.at, 'POST', '/networks/p9m-abc_default/connect', { Container: name })).body).message, name).toBe('docker-filter: refused: Container (rule: network)')
    }
    expect((await call(f.at, 'POST', '/networks/p9m-abc_default/connect', { Container: 'p9m-abc-says' })).status).toBe(200)
  })
})

describe('p9m socket: whose container, volume, network', () => {
  it('a call on a sandbox\'s container goes on under the id Docker gave', async () => {
    const docker = await fakeDocker()
    const f = await filter(docker)
    expect((await call(f.at, 'POST', '/v1.54/containers/p9m-abc/stop?t=20')).status).toBe(200)
    expect(docker.seen.map(s => `${s.method} ${s.url}`)).toEqual([`POST /v1.54/containers/${ID('a')}/stop?t=20`])
  })

  it("a container with the volume of an entry of HOST_MOUNT_ROOTS that is inside another one there: neither started nor restarted; stopped and removed", async () => {
    const own = [{ path: '/srv/p9m', what: 'its own' }]
    const says = async (mountRoots: string[], what: string, ownFolders = own) => (await call((await filter(await fakeDocker(), 'enforce', { mountRoots, ownFolders: async () => ownFolders })).at, ...(what.split(' ') as [string, string]))).status
    for (const act of ['start', 'restart?t=20']) expect(await says(['/data/media', '/data'], `POST /containers/p9m-abc-media/${act}`), act).toBe(403)
    for (const what of ['POST /containers/p9m-abc-media/stop', 'DELETE /containers/p9m-abc-media?force=1', 'GET /containers/p9m-abc-media/json', 'POST /containers/p9m-abc/start']) expect(await says(['/data/media', '/data'], what), what).toBe(200)
    // Whether its entry is still there or not: by the folder the volume is bound from
    const bound = async (mountRoots: string[], device: string | null, ownFolders = own) => (await call((await filter(await fakeDocker(), 'enforce', { mountRoots, ownFolders: async () => ownFolders, volume: async () => device === null ? null : { labels: {}, options: { type: 'none', o: 'rbind,rslave', device } } })).at, 'POST', '/containers/p9m-abc-media/start')).status
    for (const roots of [['/data'], ['/other', '/data']]) expect(await bound(roots, '/data/media'), roots.join()).toBe(403)
    for (const [roots, device] of [[['/c/Work'], '/run/desktop/mnt/host/c/Work/media'], [['/run/desktop/mnt/host/c/work'], '/run/desktop/mnt/host/c/Work/media']] as const) expect(await bound([...roots], device), device).toBe(403)
    // The same folder in another case, or under another name of the drive, is no wider one
    for (const [root, device] of [['/c/work', '/run/desktop/mnt/host/c/Work'], ['/host_mnt/c/Work', '/run/desktop/mnt/host/c/Work'], ['/d/data', '/d/Data']]) expect(await bound([root], device), root).toBe(200)
    // No wider one there, or none that is taken; or the volume is gone
    for (const roots of [[], ['/other'], ['/data/media/films'], ['/dat']]) expect(await bound(roots, '/data/media'), roots.join()).toBe(200)
    expect(await bound(['/data'], '/data/media', [{ path: '/data/p9m', what: 'its own' }])).toBe(200); expect(await bound(['/data'], null)).toBe(200)
    // The entry is by itself, or the wider one is not taken
    for (const roots of [['/data/media'], ['/data/media', '/srv/x']]) expect(await says(roots, 'POST /containers/p9m-abc-media/start')).toBe(200)
    expect(await says(['/data/media', '/data'], 'POST /containers/p9m-abc-media/start', [{ path: '/data/p9m', what: 'its own' }])).toBe(200)
  })

  it('a helper\'s container too', async () => {
    const docker = await fakeDocker()
    const f = await filter(docker)
    expect((await call(f.at, 'DELETE', '/containers/p9m-restic-1?force=1')).status).toBe(200)
    expect(docker.seen.map(s => `${s.method} ${s.url}`)).toEqual([`DELETE /containers/${ID('e')}?force=1`])
  })

  it('a holder: looked at and removed, nothing else; not another Purgatorium\'s', async () => {
    const docker = await fakeDocker()
    const f = await filter(docker)
    expect((await call(f.at, 'GET', '/containers/p9m-abc-holder/json')).status).toBe(200)
    expect((await call(f.at, 'DELETE', '/containers/p9m-abc-holder?force=1')).status).toBe(200)
    docker.seen.length = 0
    for (const [method, url, body] of [
      ['POST', '/containers/p9m-abc-holder/start'], ['POST', '/containers/p9m-abc-holder/exec', { Cmd: ['sh'] }], ['POST', '/containers/p9m-abc-holder/attach'], ['POST', '/containers/p9m-abc-holder/kill'], ['POST', '/containers/p9m-abc-holder/rename?name=x'],
      ['GET', '/containers/p9m-other-holder/json'], ['DELETE', '/containers/p9m-other-holder?force=1'],
    ] as [string, string, object?][]) expect((await call(f.at, method, url, body)).status, `${method} ${url}`).toBe(403)
    expect(docker.seen).toEqual([])
  })

  it('a foreign container is not touched, read or run in', async () => {
    const docker = await fakeDocker()
    const f = await filter(docker)
    for (const [method, url, body] of [
      ['POST', '/containers/nextcloud/stop'], ['DELETE', '/containers/nextcloud?force=1'], ['GET', '/containers/nextcloud/json'],
      ['GET', '/containers/nextcloud/logs?stdout=1'], ['POST', '/containers/nextcloud/exec', { Cmd: ['sh'] }], ['POST', '/containers/nextcloud/update', { Memory: 1 }],
      ['POST', '/containers/nextcloud/restart'], ['POST', '/containers/nextcloud/rename?name=x'],
    ] as [string, string, object?][]) {
      const res = await call(f.at, method, url, body)
      expect(res.status, `${method} ${url}`).toBe(403)
      expect(JSON.parse(res.body).message).toBe('docker-filter: refused: container (rule: whose)')
    }
    expect(docker.seen).toEqual([])
  })

  it('Purgatorium\'s own stack: read, never changed; in the registry only its garbage collection', async () => {
    const docker = await fakeDocker()
    const f = await filter(docker)
    expect((await call(f.at, 'GET', '/containers/p9m-traefik-1/json')).status).toBe(200)
    for (const [method, url, body] of [
      ['POST', '/containers/p9m-traefik-1/stop'], ['DELETE', '/containers/p9m-traefik-1'], ['POST', '/containers/p9m-traefik-1/exec', { Cmd: ['sh'] }],
      ['GET', '/containers/p9m-traefik-1/logs?stdout=1'], ['POST', '/containers/p9m-registry-1/stop'], ['POST', '/containers/p9m-registry-1/exec', { Cmd: ['sh'] }],
      ['POST', '/containers/p9m-registry-1/exec', { Cmd: REGISTRY_GC, Env: ['A=b'] }],
    ] as [string, string, object?][]) expect((await call(f.at, method, url, body)).status, `${method} ${url}`).toBe(403)
    docker.seen.length = 0
    expect((await call(f.at, 'POST', '/containers/p9m-registry-1/exec', { Cmd: REGISTRY_GC })).status).toBe(200)
    expect(docker.seen.map(s => `${s.method} ${s.url} ${s.body}`)).toEqual([`POST /containers/${ID('d')}/exec ${JSON.stringify({ Cmd: REGISTRY_GC })}`])
  })

  it('what Docker does not know gets Docker\'s own 404 (compose reads it as "not there yet")', async () => {
    const docker = await fakeDocker()
    const f = await filter(docker)
    for (const [method, url] of [['GET', '/containers/p9m-new/json'], ['POST', '/containers/p9m-new/stop'], ['GET', '/volumes/p9m-new_data'], ['DELETE', '/volumes/p9m-new_data'], ['GET', '/exec/none/json']]) {
      const res = await call(f.at, method, url)
      expect(res.status, `${method} ${url}`).toBe(404)
      expect(JSON.parse(res.body).message).toMatch(/^No such /)
    }
    expect(docker.seen).toEqual([])
  })

  it('an exec is judged by its container', async () => {
    const docker = await fakeDocker()
    const f = await filter(docker)
    expect((await call(f.at, 'GET', '/exec/ours/json')).status).toBe(200)
    expect((await call(f.at, 'POST', '/exec/ours/resize?h=1&w=2')).status).toBe(200)
    expect((await call(f.at, 'POST', '/exec/ours/start', { Detach: true })).status).toBe(200)
    expect((await call(f.at, 'GET', '/exec/gc/json')).status).toBe(200)
    expect((await call(f.at, 'POST', '/exec/gc/start', { Detach: true })).status).toBe(200)
    for (const url of ['/exec/foreign/json', '/exec/registry-shell/json']) expect((await call(f.at, 'GET', url)).status, url).toBe(403)
    for (const url of ['/exec/foreign/start', '/exec/registry-shell/start', '/exec/gc/resize?h=1&w=1']) expect((await call(f.at, 'POST', url, { Detach: true })).status, url).toBe(403)
    expect(docker.seen.filter(s => s.method === 'POST').map(s => s.url)).toEqual([`/exec/${ID('1')}/resize?h=1&w=2`, `/exec/${ID('1')}/start`, `/exec/${ID('3')}/start`])
  })

  it('any command in the sandbox itself, none in its other containers or a helper: refused when made and again at its start', async () => {
    const docker = await fakeDocker()
    const f = await filter(docker)
    expect((await call(f.at, 'POST', '/containers/p9m-abc/exec', { Cmd: ['sh', '-c', 'id'], Tty: true })).status).toBe(200)
    docker.seen.length = 0
    for (const name of ['p9m-abc-frps', 'p9m-abc-socat', 'p9m-abc-dns', 'p9m-abc-fake', 'p9m-abc-both', 'p9m-restic-1', 'p9m-egress-helper']) {
      // The gateway's own command neither
      for (const Cmd of [['secret-word'], DROPPED_READ]) {
        const res = await call(f.at, 'POST', `/containers/${name}/exec`, { Cmd })
        expect([res.status, JSON.parse(res.body)], name).toEqual([403, { message: 'docker-filter: refused: container (rule: exec)' }])
      }
    }
    for (const exec of ['frps-shell', 'helper-shell', 'both-shell']) for (const [method, rest] of [['POST', 'start'], ['POST', 'resize?h=1&w=1'], ['GET', 'json']]) {
      const res = await call(f.at, method, `/exec/${exec}/${rest}`)
      expect([res.status, JSON.parse(res.body).message], `${exec} ${rest}`).toEqual([403, 'docker-filter: refused: container (rule: exec)'])
    }
    expect(docker.seen).toEqual([])
    expect(f.logs).toContain('refused p9m POST /containers/p9m-abc-frps/exec: exec: container')
    expect(f.logs.join()).not.toContain('secret-word')
  })

  it('a CPU weight for the sandbox itself, for none of its other containers, a helper or one of the own stack', async () => {
    const docker = await fakeDocker()
    const f = await filter(docker)
    expect((await call(f.at, 'POST', '/containers/p9m-abc/update', { CpuShares: 4096 })).status).toBe(200)
    expect(docker.seen.map(s => `${s.method} ${s.url} ${s.body}`)).toEqual([expect.stringMatching(/^POST \/containers\/[0-9a-f]{64}\/update \{"CpuShares":4096\}$/)])
    docker.seen.length = 0
    expect((await call(f.at, 'POST', '/containers/p9m-abc/update', { CpuShares: 4096, Memory: 1 })).status).toBe(403)
    for (const name of ['p9m-abc-frps', 'p9m-abc-socat', 'p9m-abc-egress-old', 'p9m-restic-1', 'p9m-egress-helper', 'p9m-traefik-1', 'nextcloud']) {
      expect((await call(f.at, 'POST', `/containers/${name}/update`, { CpuShares: 1024 })).status, name).toBe(403)
    }
    expect(docker.seen).toEqual([])
  })

  it('a gateway of an earlier release takes the gateway\'s commands, and no other', async () => {
    const docker = await fakeDocker()
    const f = await filter(docker)
    for (const Cmd of [DROPPED_READ, pingAdd('1.1.1.1')]) expect((await call(f.at, 'POST', '/containers/p9m-abc-egress-old/exec', { Cmd })).status).toBe(200)
    expect((await call(f.at, 'POST', '/exec/old-read/start', { Detach: true })).status).toBe(200)
    docker.seen.length = 0
    expect(JSON.parse((await call(f.at, 'POST', '/containers/p9m-abc-egress-old/exec', { Cmd: ['sh'] })).body).message).toBe('docker-filter: refused: Cmd (rule: gateway)')
    expect(JSON.parse((await call(f.at, 'POST', '/exec/old-shell/start', { Detach: true })).body).message).toBe('docker-filter: refused: exec (rule: gateway)')
    expect(docker.seen).toEqual([])
  })

  it('a rename: only as compose does when it makes a container anew', async () => {
    const docker = await fakeDocker()
    const f = await filter(docker)
    for (const [container, name] of [['p9m-abc', 'p9m-abc'], ['p9m-abc', '0123456789ab_p9m-abc'], ['p9m-abc-frps', 'p9m-abc-frps'], ['p9m-abc-egress', 'p9m-abc-egress']]) {
      expect((await call(f.at, 'POST', `/containers/${container}/rename?name=${name}`)).status, name).toBe(200)
    }
    docker.seen.length = 0
    for (const [container, query] of [['p9m-abc', '?name=traefik'], ['p9m-abc', '?name=p9m-other'], ['p9m-abc', ''], ['p9m-abc', '?name='], ['p9m-abc', '?name=p9m-abc&name=traefik'], ['p9m-abc', '?name=0123456789ab_traefik'], ['p9m-restic-1', '?name=0123456789ab_x']]) {
      const res = await call(f.at, 'POST', `/containers/${container}/rename${query}`)
      expect([res.status, JSON.parse(res.body).message], `${container}${query}`).toEqual([403, 'docker-filter: refused: name (rule: name)'])
    }
    expect(docker.seen).toEqual([])
    expect(f.logs).toContain('refused p9m POST /containers/p9m-abc/rename: name: name')
    expect(f.logs.join()).not.toContain('traefik')
  })

  it('a kill: a helper only, which docker run sends it to when it is ended early', async () => {
    const docker = await fakeDocker()
    const f = await filter(docker)
    expect((await call(f.at, 'POST', '/containers/p9m-restic-1/kill?signal=TERM')).status).toBe(200)
    expect(docker.seen.splice(0).map(s => `${s.method} ${s.url}`)).toEqual([`POST /containers/${ID('e')}/kill?signal=TERM`])
    for (const name of ['p9m-abc', 'p9m-abc-frps', 'p9m-abc-egress', 'p9m-abc-both']) {
      const res = await call(f.at, 'POST', `/containers/${name}/kill?signal=TERM`)
      expect([res.status, JSON.parse(res.body).message], name).toEqual([403, 'docker-filter: refused: container (rule: kill)'])
    }
    for (const name of ['nextcloud', 'p9m-traefik-1']) expect(JSON.parse((await call(f.at, 'POST', `/containers/${name}/kill`)).body).message, name).toBe('docker-filter: refused: container (rule: whose)')
    expect(docker.seen).toEqual([])
  })

  it('a create under a name that is not its own: refused, or reported; the name is never in the log', async () => {
    const helper = { Image: 'ghcr.io/csakaszamok/alpine:3.22', Labels: { 'p9m.helper': 'nudge' }, Cmd: ['true'] }
    const docker = await fakeDocker()
    const f = await filter(docker)
    for (const [query, body] of [['?name=traefik', sandboxBody()], ['', sandboxBody()], ['?name=p9m-abc&name=traefik', sandboxBody()], ['?name=traefik', helper]] as const) {
      const res = await call(f.at, 'POST', `/containers/create${query}`, body)
      expect([res.status, JSON.parse(res.body).message], query).toEqual([403, 'docker-filter: refused: name (rule: name)'])
    }
    expect(docker.seen).toEqual([])
    expect(f.logs).toContain('refused p9m POST /containers/create: name: name')
    expect(f.logs.join()).not.toContain('traefik')
    expect((await call(f.at, 'POST', '/containers/create?name=0123456789ab_p9m-abc', sandboxBody())).status).toBe(200)
    expect((await call(f.at, 'POST', '/containers/create', helper)).status).toBe(200)
    const report = await filter(docker, 'report')
    expect((await call(report.at, 'POST', '/containers/create?name=traefik', helper)).status).toBe(200)
    expect(report.logs).toEqual(['would refuse p9m POST /containers/create: name: name'])
  })

  it('exec, attach, rename and a call that is gone: report lets them through and says so, off says nothing', async () => {
    const calls: [string, string][] = [['/containers/p9m-abc-frps/exec', 'exec: container'], ['/exec/frps-shell/start', 'exec: container'], ['/containers/p9m-abc/attach', 'attach: container'],
      ['/containers/p9m-abc/rename?name=traefik', 'name: name'], ['/containers/p9m-abc/kill', 'kill: container'], ['/containers/p9m-abc/resize', 'call: POST /containers/p9m-abc/resize']]
    for (const mode of ['report', 'off'] as const) {
      const docker = await fakeDocker()
      const f = await filter(docker, mode)
      for (const [url] of calls) expect((await call(f.at, 'POST', url, { Cmd: ['sh'] })).status, `${mode} ${url}`).toBe(200)
      expect(docker.seen.map(s => s.url)).toEqual(calls.map(([url]) => url))
      expect(f.logs).toEqual(mode === 'off' ? [] : calls.map(([url, why]) => `would refuse p9m POST ${url.replace(/\?.*/, '')}: ${why}`))
    }
  })

  it('volumes: a sandbox\'s may go, a foreign one and the backups\' cache stay', async () => {
    const docker = await fakeDocker()
    const f = await filter(docker)
    expect((await call(f.at, 'DELETE', '/volumes/nextcloud_data')).status).toBe(403)
    expect((await call(f.at, 'GET', '/volumes/nextcloud_data')).status).toBe(403)
    expect((await call(f.at, 'DELETE', '/volumes/p9m-restic-cache')).status).toBe(403)
    docker.seen.length = 0
    expect((await call(f.at, 'DELETE', '/volumes/p9m-abc_data')).status).toBe(200)
    expect(docker.seen.map(s => `${s.method} ${s.url}`)).toEqual(['DELETE /volumes/p9m-abc_data'])
  })

  it('networks: a sandbox\'s by its id; traefik-net and egress-net read, never removed; a foreign one not at all; none left', async () => {
    const docker = await fakeDocker()
    const f = await filter(docker)
    expect((await call(f.at, 'DELETE', '/networks/p9m-abc_default')).status).toBe(200)
    // compose looks up an external network before it starts the stack
    for (const name of ['traefik-net', 'egress-net']) expect((await call(f.at, 'GET', `/networks/${name}`)).status).toBe(200)
    expect(docker.seen.map(s => `${s.method} ${s.url} ${s.body}`)).toEqual([`DELETE /networks/${ID('9')} `, `GET /networks/${ID('8')} `, `GET /networks/${ID('6')} `])
    docker.seen.length = 0
    for (const name of ['traefik-net', 'egress-net', 'nextcloud_default']) expect((await call(f.at, 'DELETE', `/networks/${name}`)).status, name).toBe(403)
    for (const name of ['p9m-abc_default', 'egress-net']) {
      const res = await call(f.at, 'POST', `/networks/${name}/disconnect`, { Container: 'p9m-abc' })
      expect([res.status, JSON.parse(res.body).message]).toEqual([403, `docker-filter: refused: POST /networks/${name}/disconnect (rule: call)`])
    }
    expect(docker.seen).toEqual([])
  })

  it('a connect, as compose does on Docker Engine 24: a sandbox\'s container to its own network or traefik-net, nothing else', async () => {
    const docker = await fakeDocker()
    const f = await filter(docker)
    for (const [network, id, Container, containerId] of [['traefik-net', '8', 'p9m-abc-frps', '02'], ['p9m-abc_default', '9', 'p9m-abc-socat', '03']]) {
      expect((await call(f.at, 'POST', `/networks/${network}/connect`, { Container, EndpointConfig: { Aliases: [Container], IPAMConfig: null, Links: null } })).status).toBe(200)
      expect(docker.seen.splice(0).map(s => `${s.method} ${s.url} ${s.body}`)).toEqual([`POST /networks/${ID(id)}/connect ${JSON.stringify({ Container: ID(containerId), EndpointConfig: { Aliases: [Container] } })}`])
    }
    for (const [network, body, why] of [
      ['egress-net', { Container: 'p9m-abc' }, 'Container (rule: network)'], ['egress-net', { Container: 'p9m-abc-egress' }, 'Container (rule: network)'],
      ['traefik-net', { Container: 'p9m-abc-egress' }, 'Container (rule: network)'], ['p9m-abc_default', { Container: 'p9m-abc-egress-old' }, 'Container (rule: network)'],
      ['traefik-net', { Container: 'p9m-restic-1' }, 'Container (rule: network)'], ['p9m-abc_default', { Container: 'p9m-abc-both' }, 'Container (rule: network)'],
      ['traefik-net', { Container: 'nextcloud' }, 'Container (rule: whose)'], ['traefik-net', { Container: 'p9m-traefik-1' }, 'Container (rule: whose)'],
      ['nextcloud_default', { Container: 'p9m-abc' }, 'network (rule: whose)'], ['traefik-net', {}, 'Container (rule: shape)'], ['traefik-net', { Container: '../x' }, 'Container (rule: shape)'],
    ] as [string, object, string][]) {
      const res = await call(f.at, 'POST', `/networks/${network}/connect`, body)
      expect([res.status, JSON.parse(res.body).message], `${network} ${JSON.stringify(body)}`).toEqual([403, `docker-filter: refused: ${why}`])
    }
    // Its names on traefik-net are its own, as at its create
    const taken = await call(f.at, 'POST', '/networks/traefik-net/connect', { Container: 'p9m-abc-frps', EndpointConfig: { Aliases: ['p9m-registry-cache'] } })
    expect([taken.status, JSON.parse(taken.body).message]).toEqual([403, `docker-filter: refused: EndpointConfig.Aliases (rule: ${ALIAS_RULE})`])
    expect(docker.seen).toEqual([])
  })

  it('no command runs in the gateway, it holds capabilities: only the reading of what it dropped, word for word', async () => {
    const docker = await fakeDocker()
    const f = await filter(docker)
    const res = await call(f.at, 'POST', '/containers/p9m-abc-egress/exec', { Cmd: ['sh'] })
    expect(res.status).toBe(403)
    expect(JSON.parse(res.body).message).toBe('docker-filter: refused: Cmd (rule: gateway)')
    for (const body of [
      { Cmd: [...DROPPED_READ, 'x'] }, { Cmd: DROPPED_READ.slice(0, -1) }, { Cmd: ['nft', '-f', '-'] }, { Cmd: DROPPED_READ.join(' ') },
      { Cmd: DROPPED_READ, Env: ['A=b'] }, { Cmd: DROPPED_READ, User: '0' }, { Cmd: DROPPED_READ, WorkingDir: '/tmp' },
      { Cmd: DROPPED_READ, AttachStdin: true }, { Cmd: DROPPED_READ, Tty: true }, { Cmd: DROPPED_READ, Privileged: true }, {},
    ]) expect((await call(f.at, 'POST', '/containers/p9m-abc-egress/exec', body)).status, JSON.stringify(body)).toBe(403)
    expect(docker.seen).toEqual([])
    const read = { Cmd: DROPPED_READ, AttachStdout: true, AttachStderr: true }
    expect((await call(f.at, 'POST', '/containers/p9m-abc-egress/exec', read)).status).toBe(200)
    expect(docker.seen.map(s => `${s.method} ${s.url} ${s.body}`)).toEqual([`POST /containers/${ID('f')}/exec ${JSON.stringify(read)}`])
    docker.seen.length = 0
    // Its exec started and read; any other exec in a gateway (made some other way) neither
    expect((await call(f.at, 'POST', '/exec/read/start', { Detach: true })).status).toBe(200)
    expect((await call(f.at, 'GET', '/exec/read/json')).status).toBe(200)
    expect((await call(f.at, 'POST', '/exec/gateway-shell/start', { Detach: true })).status).toBe(403)
    expect((await call(f.at, 'POST', '/exec/gateway-shell/resize?h=1&w=1')).status).toBe(403)
    expect((await call(f.at, 'GET', '/exec/gateway-shell/json')).status).toBe(403)
    expect(docker.seen.map(s => `${s.method} ${s.url}`)).toEqual([`POST /exec/${ID('7')}/start`])
    docker.seen.length = 0
    // Nor is anything attached to it
    const attach = await decide({ upstream: docker.at, host: fakeHost(), mode: 'enforce', log: () => {} }, 'POST', '/containers/p9m-abc-egress/attach?stream=1&stdin=1', null).catch((err: Error) => err.message)
    expect(attach).toBe('refused: container (rule: attach)')
    expect((await call(f.at, 'POST', '/containers/p9m-abc-egress/restart')).status).toBe(200)
    expect(docker.seen.map(s => `${s.method} ${s.url}`)).toEqual([`POST /containers/${ID('f')}/restart`])
  })

  it('ping into a gateway: only the exact add, delete, flush and replacement of the ping set, a plain timeout', async () => {
    const docker = await fakeDocker()
    const f = await filter(docker)
    const exec = (Cmd: unknown, more: Record<string, unknown> = {}) => call(f.at, 'POST', '/containers/p9m-abc-egress/exec', { Cmd, AttachStdout: true, AttachStderr: true, ...more })
    for (const cmd of [pingAdd('1.1.1.1'), pingAdd('1.1.1.1', 3600), pingDelete('203.0.113.9'), PING_FLUSH, pingReplace([{ ip: '1.1.1.1' }, { ip: '1.0.0.1', timeoutS: 60 }])]) {
      expect((await exec(cmd)).status, cmd.join(' ')).toBe(200)
    }
    expect(docker.seen).toHaveLength(5)
    docker.seen.length = 0
    const add = pingAdd('1.1.1.1', 3600)
    const word = (i: number, w: string) => add.map((x, j) => (j === i ? w : x))
    const bypasses: Array<[unknown, Record<string, unknown>?]> = [
      [[...add, 'x']], [add.slice(0, -1)], [add.join(' ')], [PING_FLUSH.join(' ')], [['sh', '-c', add.join(' ')]],
      [[...add, ';', 'nft', 'flush', 'ruleset']], [word(7, '1.1.1.1;')], [word(7, '1.1.1.1\nflush ruleset')], [word(7, '1.1.1.1 }; flush ruleset; {')],
      [word(7, '$(id)')], [word(7, '`id`')], [word(7, '1.1.1.1,8.8.8.8')], [word(7, '1.1.1.0/24')], [word(7, '0.0.0.0/0')], [word(7, '::1')],
      [word(7, '2606:4700::1111')], [word(7, '01.1.1.1')], [word(7, '1.1.1.256')], [word(7, '1.1.1')], [word(9, '0s')], [word(9, '3600')],
      [word(9, '1h')], [word(9, '999999s')], [word(5, 'dropped')], [word(4, 'filter')], [word(3, 'ip')], [word(1, 'replace')],
      [['nft', 'flush', 'ruleset']], [['nft', 'delete', 'table', 'inet', 'egress']], [['nft', 'flush', 'set', 'inet', 'egress', 'dropped']],
      [['nft', 'add', 'rule', 'inet', 'egress', 'through', 'accept']], [['nft', '-f', '/tmp/x']],
      [add, { Env: ['A=b'] }], [add, { User: '0' }], [add, { WorkingDir: '/tmp' }], [add, { Privileged: true }], [add, { AttachStdin: true }],
      [add, { Tty: true }], [add, { Entrypoint: ['sh'] }],
    ]
    for (const [cmd, more] of bypasses) expect((await exec(cmd, more)).status, JSON.stringify([cmd, more])).toBe(403)
    expect(docker.seen).toEqual([])
    // At its start too: an exec in a gateway made some other way runs only when its words are one of these
    expect((await call(f.at, 'POST', '/exec/ping-add/start', { Detach: true })).status).toBe(200)
    expect((await call(f.at, 'POST', '/exec/ping-flush-ruleset/start', { Detach: true })).status).toBe(403)
    expect(docker.seen.map(s => `${s.method} ${s.url}`)).toEqual([`POST /exec/${ID('9')}/start`])
  })
})

describe('p9m socket: calls and headers', () => {
  it('a call that is not listed gets 403; a listed one passes with its answer', async () => {
    const docker = await fakeDocker()
    const f = await filter(docker)
    for (const [method, url] of [['POST', '/build'], ['GET', '/events'], ['POST', '/containers/prune'], ['GET', '/images/../containers/nextcloud/json'], ['POST', '/images/create?fromSrc=-']]) {
      expect((await call(f.at, method, url)).status, `${method} ${url}`).toBe(403)
    }
    expect(docker.seen).toEqual([])
    expect((await call(f.at, 'GET', '/v1.54/containers/json?all=1')).body).toBe('{"ok":true}')
    expect((await call(f.at, 'POST', '/images/create?fromImage=alpine%2Fsocat&tag=3', undefined, { 'x-registry-auth': 'e30=' })).status).toBe(200)
    expect(docker.seen.map(s => s.url)).toEqual(['/v1.54/containers/json?all=1', '/images/create?fromImage=alpine%2Fsocat&tag=3'])
    expect(docker.seen[1].headers['x-registry-auth']).toBe('e30=')
  })

  it("the sizes of one sandbox's containers: asked as the disk measurement does, and passed on as it is", async () => {
    const docker = await fakeDocker()
    const f = await filter(docker)
    const url = `/containers/json?all=true&size=true&filters=${encodeURIComponent(JSON.stringify({ label: ['com.docker.compose.project=p9m-abc'] }))}`
    expect((await call(f.at, 'GET', url)).status).toBe(200)
    expect(docker.seen.map(s => s.url)).toEqual([url])
  })

  it('a pull of an image Purgatorium does not run: refused by its field, never its name; report lets it through', async () => {
    for (const url of ['/images/create?fromImage=ghcr.io%2Fevil%2Fx&tag=1', '/images/create?tag=1', '/images/create', '/v1.54/images/create?fromImage=ghcr.io%2Fevil%2Fx&fromImage=alpine%2Fsocat&tag=1']) {
      const docker = await fakeDocker()
      const f = await filter(docker)
      const res = await call(f.at, 'POST', url)
      expect([res.status, JSON.parse(res.body)], url).toEqual([403, { message: 'docker-filter: refused: fromImage (rule: image)' }])
      expect(docker.seen).toEqual([])
      expect(f.logs.join()).toContain('/images/create: image: fromImage')
      expect(f.logs.join()).not.toContain('evil')
    }
    const docker = await fakeDocker()
    const f = await filter(docker, 'report')
    expect((await call(f.at, 'POST', '/images/create?fromImage=ghcr.io%2Fevil%2Fx&tag=1')).status).toBe(200)
    expect(f.logs).toContain('would refuse p9m POST /images/create: image: fromImage')
  })

  /** A POST with a body of that type, with a content-length or in chunks */
  function post(at: string, url: string, type: string | undefined, body: string, chunked: boolean, headers: http.OutgoingHttpHeaders = {}): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const req = http.request({ socketPath: at, method: 'POST', path: url, agent: false, headers: {
        ...(type === undefined ? {} : { 'content-type': type }), ...(chunked ? { 'transfer-encoding': 'chunked' } : { 'content-length': Buffer.byteLength(body) }), ...headers,
      } }, res => { let text = ''; res.on('data', c => { text += c }); res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text })) })
      req.on('error', reject)
      req.end(body)
    })
  }
  const PULL = '/images/create?fromImage=alpine%2Fsocat&tag=1'

  it('a form body is refused on every call: Docker would read its values before the query\'s', async () => {
    const docker = await fakeDocker()
    const f = await filter(docker)
    for (const url of [PULL, '/containers/p9m-abc/stop?t=1', '/exec/ours/start', '/containers/create']) for (const chunked of [false, true]) {
      for (const type of ['application/x-www-form-urlencoded', 'Application/X-WWW-Form-URLencoded ; charset=utf-8', 'multipart/form-data; boundary=x', 'multipart/mixed']) {
        const res = await post(f.at, url, type, 'fromImage=ghcr.io/evil/x&tag=1', chunked)
        expect([res.status, JSON.parse(res.body)], `${url} ${type}`).toEqual([403, { message: 'docker-filter: refused: Content-Type (rule: form)' }])
      }
    }
    expect(docker.seen).toEqual([])
    expect(f.logs.join()).not.toContain('evil')
  })

  it('a call whose body the rules do not read goes on without it and its type; a pull keeps its registry sign-in', async () => {
    for (const url of [PULL, '/containers/p9m-abc/stop?t=1', '/containers/p9m-abc/start', '/containers/p9m-abc/wait']) for (const chunked of [false, true]) {
      for (const [type, body] of [['application/json', '{"t":1}'], ['text/plain', ''], ['text/plain', 'fromImage=ghcr.io/evil/x'], [undefined, 'fromImage=ghcr.io/evil/x'], ['application/json', '']] as const) {
        const docker = await fakeDocker()
        const f = await filter(docker)
        expect((await post(f.at, url, type, body, chunked, { 'x-registry-auth': 'e30=' })).status, url).toBe(200)
        expect(docker.seen).toHaveLength(1)
        expect([docker.seen[0].body, docker.seen[0].headers['content-type'], docker.seen[0].headers['content-length'], docker.seen[0].headers['transfer-encoding']]).toEqual(['', undefined, '0', undefined])
        expect(docker.seen[0].headers['x-registry-auth']).toBe('e30=')
      }
    }
  })

  it('an exec\'s start keeps its JSON body; one the filter wrote goes as JSON', async () => {
    const docker = await fakeDocker()
    const f = await filter(docker)
    for (const chunked of [false, true]) expect((await post(f.at, '/exec/ours/start', 'application/json', '{"Detach":true}', chunked)).status).toBe(200)
    expect(docker.seen.map(s => [s.body, s.headers['content-type']])).toEqual([['{"Detach":true}', 'application/json'], ['{"Detach":true}', 'application/json']])
    await post(f.at, '/containers/create?name=p9m-abc', 'text/plain', JSON.stringify(sandboxBody()), false)
    expect(docker.seen[2].headers['content-type']).toBe('application/json')
  })

  it('report lets a form body through as it came, and says so', async () => {
    const docker = await fakeDocker()
    const f = await filter(docker, 'report')
    expect((await post(f.at, PULL, 'application/x-www-form-urlencoded', 'fromImage=x', false)).status).toBe(200)
    expect([docker.seen[0].body, docker.seen[0].headers['content-type']]).toEqual(['fromImage=x', 'application/x-www-form-urlencoded'])
    expect(f.logs).toContain('would refuse p9m POST /images/create: form: Content-Type')
  })

  it('docker info comes through whole: the backups read from it whether Docker has seccomp', async () => {
    const f = await filter(await fakeDocker())
    const res = await call(f.at, 'GET', '/v1.54/info')
    expect([res.status, JSON.parse(res.body)]).toEqual([200, INFO])
  })

  it('only what describes the request goes on, never the connection', async () => {
    const docker = await fakeDocker()
    const f = await filter(docker)
    await call(f.at, 'GET', '/version', undefined, { 'x-forwarded-for': '1.2.3.4', 'http2-settings': 'AAMAAABkAAQAoAAAAAIAAAAA', cookie: 'a=b' })
    expect(Object.keys(docker.seen[0].headers).sort()).toEqual(['connection', 'host'])
  })

  it('report: nothing is refused, the log says what would have been, and the body goes as it came', async () => {
    const docker = await fakeDocker()
    const f = await filter(docker, 'report')
    const body = JSON.stringify(sandboxBody({ Privileged: true }))
    expect((await call(f.at, 'POST', '/containers/create?name=x', body)).status).toBe(200)
    expect(docker.seen[0].body).toBe(body)
    expect(f.logs).toContain('would refuse p9m POST /containers/create: not allowed: HostConfig.Privileged')
    expect((await call(f.at, 'POST', '/containers/nextcloud/stop')).status).toBe(200)
    expect(f.logs.filter(l => l.startsWith('refused'))).toEqual([])
  })

  it('off: everything passes, nothing is looked up', async () => {
    const docker = await fakeDocker()
    const f = await filter(docker, 'off')
    expect((await call(f.at, 'POST', '/build')).status).toBe(200)
    expect((await call(f.at, 'POST', '/containers/nextcloud/stop')).status).toBe(200)
    expect(docker.lookups).toEqual([])
    expect(f.logs).toEqual([])
  })

  it('a helper with another command: refused, reported or passed, as the mode says; its words are never in the log', async () => {
    const body = JSON.stringify({ Image: 'x', Labels: { 'p9m.helper': 'nudge' }, Cmd: ['secret-word'] })
    for (const [mode, status, line] of [['enforce', 403, 'refused p9m POST /containers/create: helper: Cmd'], ['report', 200, 'would refuse p9m POST /containers/create: helper: Cmd'], ['off', 200, null]] as const) {
      const docker = await fakeDocker()
      const f = await filter(docker, mode)
      const res = await call(f.at, 'POST', '/containers/create', body)
      expect(res.status, mode).toBe(status)
      expect(docker.seen.map(s => s.body), mode).toEqual(status === 200 ? [body] : [])
      if (line) expect(f.logs).toContain(line)
      else expect(f.logs).toEqual([])
      expect(f.logs.join() + (status === 403 ? res.body : '')).not.toContain('secret-word')
    }
  })

  it('modeOf: anything but report and off is enforce', () => {
    expect([modeOf(undefined), modeOf(''), modeOf('enforce'), modeOf('OFF'), modeOf('report'), modeOf('off')]).toEqual(['enforce', 'enforce', 'enforce', 'enforce', 'report', 'off'])
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// attach and exec start
// ---------------------------------------------------------------------------------------------------------------------

/** A raw client: writes the request by hand, collects everything that comes back. */
function rawClient(at: string) {
  const socket = net.connect({ path: at, allowHalfOpen: true })
  let got = ''
  socket.on('data', c => { got += c.toString('latin1') })
  socket.on('error', () => {})
  const until = async (test: (s: string) => boolean, ms = 3000) => {
    const end = Date.now() + ms
    while (!test(got)) { if (Date.now() > end) throw new Error(`timed out; got: ${JSON.stringify(got)}`); await new Promise(r => setTimeout(r, 10)) }
    return got
  }
  // The other side is done: it ended its half, or the connection is gone
  const ended = new Promise<void>(resolve => { socket.on('end', () => resolve()); socket.on('close', () => resolve()) })
  cleanups.push(() => { socket.destroy() })
  return { socket, until, ended, text: () => got }
}

const upgradeRequest = (url: string, body = '') =>
  `POST ${url} HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`

describe('p9m socket: a call that becomes a stream', () => {
  /** Docker's side of an exec: 101, then every byte back in upper case; ends its side when the client ends its own. */
  const echo: Upgrade = (req, socket, head) => {
    let pending = Number(req.headers['content-length'] ?? 0) - head.length
    socket.write('HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.raw-stream\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n')
    socket.on('data', (c: Buffer) => {
      const skip = Math.min(pending, c.length); pending -= skip
      if (c.length > skip) socket.write(c.subarray(skip).toString().toUpperCase())
    })
    socket.on('end', () => socket.end('|done'))
  }

  it('exec start: bytes both ways, under the exec\'s own id, and the answer still arrives after the client ends its input', async () => {
    const urls: string[] = []
    const docker = await fakeDocker((req, socket, head) => { urls.push(req.url ?? ''); echo(req, socket, head) })
    const f = await filter(docker)
    const c = rawClient(f.at)
    c.socket.write(upgradeRequest('/v1.54/exec/ours/start', '{"Detach":false,"Tty":false}'))
    await c.until(s => s.includes('101 UPGRADED'))
    c.socket.write('hello')
    await c.until(s => s.includes('HELLO'))
    if (WIN) { c.socket.write(' world'); await c.until(s => s.endsWith('HELLO WORLD')) } else { c.socket.end(' world'); await c.until(s => s.endsWith('HELLO WORLD|done')) }
    expect(urls).toEqual([`/v1.54/exec/${ID('1')}/start`])
  })

  it('bytes sent right behind the request are not lost', async () => {
    const docker = await fakeDocker(echo)
    const f = await filter(docker)
    const c = rawClient(f.at)
    c.socket.write(upgradeRequest('/containers/p9m-restic-1/attach?stream=1&stdin=1&stdout=1') + 'early')
    await c.until(s => s.endsWith('EARLY'))
  })

  it('when Docker does not turn the connection into a stream, a second request behind the first never reaches it', async () => {
    const got: string[] = []
    const docker = await fakeDocker((req, socket) => {
      socket.on('data', (c: Buffer) => got.push(c.toString()))
      socket.write('HTTP/1.1 409 Conflict\r\nContent-Type: application/json\r\nContent-Length: 17\r\n\r\n{"message":"no"}\n')
    })
    const f = await filter(docker)
    const c = rawClient(f.at)
    c.socket.write(upgradeRequest('/exec/ours/start', '{"Detach":true}') + 'POST /containers/create HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\n\r\n{}')
    await c.until(s => s.includes('409 Conflict') && s.includes('{"message":"no"}'))
    c.socket.write('POST /build HTTP/1.1\r\nHost: x\r\n\r\n')
    await c.ended
    expect(got.join('')).not.toContain('/containers/create')
    expect(got.join('')).not.toContain('/build')
    expect(docker.seen.filter(s => s.method === 'POST')).toEqual([])
  })

  it('refused: a foreign container\'s attach, a foreign exec, an upgrade on any other call, another protocol', async () => {
    const reached: string[] = []
    const docker = await fakeDocker((req, socket) => { reached.push(req.url ?? ''); socket.destroy() })
    const f = await filter(docker)
    for (const request of [
      upgradeRequest('/containers/nextcloud/attach?stream=1'),
      upgradeRequest('/exec/foreign/start', '{}'),
      upgradeRequest('/exec/registry-shell/start', '{}'),
      upgradeRequest('/containers/p9m-abc/stop'),
      upgradeRequest('/containers/create', '{}'),
      'GET /_ping HTTP/1.1\r\nHost: x\r\nConnection: Upgrade, HTTP2-Settings\r\nUpgrade: h2c\r\nHTTP2-Settings: AAMAAABkAAQAoAAAAAIAAAAA\r\n\r\n',
      'POST /exec/ours/start HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: h2c\r\nContent-Length: 0\r\n\r\n',
    ]) {
      const c = rawClient(f.at)
      c.socket.write(request)
      await c.until(s => s.startsWith('HTTP/1.1 403 Forbidden'))
      await c.ended
    }
    expect(reached).toEqual([])
  })

  it('attach: a helper only; an exec\'s start only in the sandbox itself; report lets both through', async () => {
    const reached: string[] = []
    const docker = await fakeDocker((req, socket, head) => { reached.push(req.url ?? ''); echo(req, socket, head) })
    const f = await filter(docker)
    for (const [url, why] of [
      ...['p9m-abc', 'p9m-abc-frps', 'p9m-abc-egress', 'p9m-abc-both'].map(name => [`/containers/${name}/attach?stream=1&stdin=1`, 'container (rule: attach)']),
      ['/exec/frps-shell/start', 'container (rule: exec)'], ['/exec/helper-shell/start', 'container (rule: exec)'],
    ]) {
      const c = rawClient(f.at)
      c.socket.write(upgradeRequest(url))
      await c.until(s => s.startsWith('HTTP/1.1 403 Forbidden') && s.includes(why))
      await c.ended
    }
    expect(reached).toEqual([])
    const report = await filter(docker, 'report')
    for (const [at, url] of [[f.at, '/containers/p9m-restic-1/attach?stream=1&stdin=1'], [report.at, '/containers/p9m-abc/attach?stream=1&stdin=1'], [report.at, '/exec/frps-shell/start']]) {
      const c = rawClient(at)
      c.socket.write(upgradeRequest(url) + 'early')
      await c.until(s => s.endsWith('EARLY'))
    }
    expect(report.logs).toEqual(['would refuse p9m POST /containers/p9m-abc/attach: attach: container', 'would refuse p9m POST /exec/frps-shell/start: exec: container'])
  })

  it('a form body is refused on an attach and an exec\'s start; an attach\'s other body stays here', async () => {
    const reached: { headers: http.IncomingHttpHeaders }[] = []
    const docker = await fakeDocker((req, socket, head) => { reached.push({ headers: req.headers }); echo(req, socket, head) })
    const f = await filter(docker)
    for (const url of ['/exec/ours/start', '/containers/p9m-restic-1/attach?stream=1']) {
      const c = rawClient(f.at)
      c.socket.write(upgradeRequest(url, 'stdin=1').replace('application/json', 'application/x-www-form-urlencoded; a=b'))
      await c.until(s => s.startsWith('HTTP/1.1 403 Forbidden') && s.includes('Content-Type (rule: form)'))
      await c.ended
    }
    expect(reached).toEqual([])
    const c = rawClient(f.at)
    c.socket.write(upgradeRequest('/containers/p9m-restic-1/attach?stream=1&stdin=1', '{"a":1}') + 'early')
    await c.until(s => s.endsWith('EARLY'))
    expect(c.text()).not.toContain('{"A":1}')
    expect([reached[0].headers['content-length'], reached[0].headers['content-type']]).toEqual(['0', undefined])
  })

  it('an unknown exec gets Docker\'s 404', async () => {
    const docker = await fakeDocker(echo)
    const f = await filter(docker)
    const c = rawClient(f.at)
    c.socket.write(upgradeRequest('/exec/none/start', '{}'))
    await c.until(s => s.startsWith('HTTP/1.1 404') && s.includes('No such exec'))
  })

  it('a body larger than a start\'s few flags is refused', async () => {
    const docker = await fakeDocker(echo)
    const f = await filter(docker)
    const c = rawClient(f.at)
    c.socket.write(`POST /exec/ours/start HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Length: 1000000\r\n\r\n`)
    await c.until(s => s.startsWith('HTTP/1.1 403 Forbidden'))
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// What the filter learns about the host from Docker and the folder
// ---------------------------------------------------------------------------------------------------------------------

describe('p9m host: from Docker and the sandboxes folder', () => {
  /** A Docker that knows the filter's own container, the stack's p9m container and some projects' containers. */
  const asked: string[] = []
  /** The service of Purgatorium's stack that has ./backup */
  let backupOn = 'p9m-executor'
  /** What Docker says to the list of a service, when it fails */
  let broken: [number, unknown] | null = null
  let infoFails = false
  let listFails = false
  async function hostDocker(projects: Record<string, Record<string, string>[]> = {}, own = 'stack') {
    const at = sock('hostdocker')
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '', 'http://d')
      const json = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
      if (url.pathname === '/containers/self/json') return json(200, { Id: 'self', Image: 'sha256:own', Config: { Labels: { 'com.docker.compose.project': own } }, Mounts: [{ Destination: '/opt/sandboxes', Source: '/srv/p9m/opt/sandboxes' }, { Destination: '/var/run/docker.sock', Source: '/var/run/docker.sock' }] })
      if (url.pathname === '/containers/json' && url.searchParams.get('filters')?.includes('"volume"')) {
        asked.push(`${url.searchParams.get('all')} ${url.searchParams.get('filters')}`)
        // As Docker answers the filter: by the volume's name, and by a mount's path in the container too
        return json(200, [
          { Id: 'a', Image: 'img', Labels: { 'p9m.helper': 'x' }, Mounts: [{ Type: 'volume', Name: 'f'.repeat(64), Destination: '/d' }] },
          { Id: 'b', Labels: { other: 'path' }, Mounts: [{ Type: 'bind', Source: '/x', Destination: 'f'.repeat(64) }] },
          { Id: 'c', Labels: null, Mounts: [{ Type: 'volume', Name: 'f'.repeat(64), Destination: '/e' }, { Type: 'volume', Name: 'other', Destination: '/o' }] },
          { Id: 'd', Image: `sha256:${ID('e1')}`, Labels: { 'p9m.image_ref': EGRESS_IMAGE }, Mounts: [{ Type: 'volume', Name: 'f'.repeat(64), Destination: '/d' }] },
        ])
      }
      if (url.pathname === '/containers/json') {
        const labels = (JSON.parse(url.searchParams.get('filters') ?? '{}') as { label?: string[] }).label ?? []
        const project = labels.find(l => l.startsWith('com.docker.compose.project='))?.split('=')[1] ?? ''
        const service = labels.find(l => l.startsWith('com.docker.compose.service='))?.split('=')[1]
        if (service && broken) return json(...broken)
        if (service) return json(200, [{ Id: 'p', ImageID: `sha256:${service}`, Labels: {}, Mounts: service === backupOn ? [{ Destination: '/app/backup', Source: '/srv/p9m/backup' }] : [] }])
        if (listFails) return json(500, { message: 'x' })
        asked.push(`list ${project}`)
        return json(200, (projects[project] ?? []).map(Labels => ({ Id: 'x', Labels })))
      }
      if (url.pathname === '/info' && infoFails) return json(500, { message: 'x' })
      if (url.pathname === '/info') return json(200, { DockerRootDir: '/var/lib/docker', Runtimes: { runc: { path: 'runc' }, 'sysbox-runc': { path: '/opt/sysbox/sysbox-runc' }, kata: { runtimeType: 'io.containerd.kata.v2' } } })
      if (url.pathname === '/volumes/there') return json(200, { Name: 'there', Labels: { a: 'b' }, Driver: 'local', Mountpoint: '/data/docker/volumes/there/_data' })
      if (url.pathname === '/volumes') return json(200, { Volumes: [{ Name: 'a', Options: null }, { Name: 'b', Options: { type: 'overlay', o: 'lowerdir=/data/docker/volumes/base/_data/etc,upperdir=/x,workdir=/y' } }] })
      if (url.pathname === '/networks/there') return json(200, { Id: 'nid', Name: 'there', Labels: null })
      return json(404, { message: 'no such thing' })
    })
    await new Promise<void>(resolve => server.listen(at, resolve))
    cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()) }))
    return at
  }

  function folder(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-filter-'))
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }))
    fs.mkdirSync(path.join(dir, 'admin', 'p9m-abc'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'admin', 'p9m-abc', 'docker-compose.yml'), 'services: {}\n')
    fs.mkdirSync(path.join(dir, 'old-flat'))
    fs.writeFileSync(path.join(dir, 'old-flat', 'docker-compose.yml'), 'services: {}\n')
    fs.mkdirSync(path.join(dir, 'admin', 'nextcloud'))
    fs.writeFileSync(path.join(dir, 'admin', 'nextcloud', 'docker-compose.yml'), 'services: {}\n')
    fs.mkdirSync(path.join(dir, 'admin', 'empty'))
    return dir
  }

  const ours = (project: string) => ({ 'com.docker.compose.project': project, 'com.docker.compose.project.working_dir': `/opt/sandboxes/admin/${project}` })

  it('who holds a volume: every container, stopped ones too, that mounts it by that name', async () => {
    const host = dockerHost({ upstream: await hostDocker(), env: {}, sandboxesMount: '/opt/sandboxes', self: () => 'self' })
    expect(await host.volumeUsers('f'.repeat(64))).toEqual([{ labels: { 'p9m.helper': 'x' }, image: 'img' }, { labels: {}, image: undefined }, { labels: { 'p9m.image_ref': EGRESS_IMAGE }, image: EGRESS_IMAGE }])
    expect(asked.at(-1)).toBe(`true {"volume":["${'f'.repeat(64)}"]}`)
  })

  it('its own project, the host\'s paths, the runtimes\' binaries', async () => {
    const host = dockerHost({ upstream: await hostDocker(), env: {}, sandboxesMount: '/opt/sandboxes', self: () => 'self' })
    expect(await host.ownProject()).toBe('stack')
    expect(await host.ownImageId()).toBe('sha256:own')
    expect(await host.hostSandboxesDir()).toBe('/srv/p9m/opt/sandboxes')
    expect(await host.backupSshDir()).toBe('/srv/p9m/backup/ssh')
    expect(await host.runtimeBinaries()).toEqual(['/opt/sysbox/sysbox-runc', '/usr/bin/sysbox-runc', '/usr/bin/containerd-shim-kata-v2', '/usr/local/bin/containerd-shim-kata-v2'])
    expect(host.subnetPool).toBe('10.213.0.0/16')
    expect(await host.volume('there')).toEqual({ labels: { a: 'b' }, options: null, driver: 'local', mountpoint: '/data/docker/volumes/there/_data' })
    expect(await host.overlayOn('/data/docker/volumes/base/_data')).toBe(true)
    expect(await host.overlayOn('/data/docker/volumes/other/_data')).toBe(false)
    expect(await host.volume('missing')).toBeNull()
    expect(await host.network('there')).toEqual({ id: 'nid', name: 'there', labels: {} })
    expect(await host.network('missing')).toBeNull()
  })

  it('backup/ssh: from the executor, which has ./backup; from no other service, the web neither', async () => {
    try {
      for (const [service, dir] of [['p9m-executor', '/srv/p9m/backup/ssh'], ['p9m', null], ['other', null]] as const) {
        backupOn = service
        expect(await dockerHost({ upstream: await hostDocker(), env: {}, self: () => 'self' }).backupSshDir(), service).toBe(dir)
      }
    } finally { backupOn = 'p9m-executor' }
  })

  it('backup/ssh: a list Docker fails to give is an error, and is asked again, not kept as "none"', async () => {
    const host = dockerHost({ upstream: await hostDocker(), env: {}, self: () => 'self' })
    try {
      for (broken of [[500, { message: 'x' }], [200, { message: 'x' }]] as [number, unknown][]) await expect(host.backupSshDir()).rejects.toThrow('cannot list containers')
    } finally { broken = null }
    expect(await host.backupSshDir()).toBe('/srv/p9m/backup/ssh')
  })

  it('the executor\'s image: from the list of its service; a list Docker fails to give is an error, not kept', async () => {
    const host = dockerHost({ upstream: await hostDocker(), env: {}, self: () => 'self' })
    broken = [500, { message: 'x' }]
    try { await expect(host.executorImageId()).rejects.toThrow('cannot list containers') } finally { broken = null }
    expect(await host.executorImageId()).toBe('sha256:p9m-executor')
    broken = [200, []]
    try { expect(await dockerHost({ upstream: await hostDocker(), env: {}, self: () => 'self' }).executorImageId()).toBeNull() } finally { broken = null }
  })

  it('the runtimes\' binaries: an /info Docker fails to give is an error, and is asked again, not kept as "the usual places"', async () => {
    const host = dockerHost({ upstream: await hostDocker(), env: {}, self: () => 'self' })
    infoFails = true
    try { await expect(host.runtimeBinaries()).rejects.toThrow('cannot read the runtimes') } finally { infoFails = false }
    expect(await host.runtimeBinaries()).toContain('/opt/sysbox/sysbox-runc')
  })

  it('Purgatorium\'s own folders: from its stack\'s containers and its own settings; a list Docker fails to give is an error, not kept', async () => {
    const dir = { 'com.docker.compose.project.working_dir': '/srv/p9m' }
    const host = dockerHost({ upstream: await hostDocker({ stack: [dir] }), env: { BACKUP_REPOSITORY: '/nas/backups', HOST_SANDBOXES_DIR: '/big/sandboxes' }, self: () => 'self' })
    listFails = true
    try { await expect(host.ownFolders()).rejects.toThrow('cannot list containers') } finally { listFails = false }
    infoFails = true
    try { await expect(host.ownFolders()).rejects.toThrow('does not tell its folder') } finally { infoFails = false }
    expect((await host.ownFolders()).map(f => f.path)).toEqual(['/big/sandboxes', '/nas/backups', '/var/lib/docker', '/var/lib/containerd', '/run/containerd', '/var/run/containerd', '/run/docker.sock', '/var/run/docker.sock', '/srv/p9m'])
  })

  it('HOST_SANDBOXES_DIR wins over the mount (Docker Desktop)', async () => {
    const host = dockerHost({ upstream: await hostDocker(), env: { HOST_SANDBOXES_DIR: 'C:\\p9m\\opt\\sandboxes\\' }, self: () => 'self' })
    expect(await host.hostSandboxesDir()).toBe('c:/p9m/opt/sandboxes')
  })

  it('two keys that Docker would take for one are refused, at any depth', async () => {
    const docker = await fakeDocker()
    const f = await filter(docker)
    const says = async (body: object) => JSON.parse((await call(f.at, 'POST', '/containers/create?name=p9m-abc', body)).body).message
    expect(await says({ ...sandboxBody(), hostConfig: null })).toBe('docker-filter: refused: hostConfig (rule: a key given twice)')
    expect(await says({ ...sandboxBody({ Mounts: [{ Type: 'volume', type: '' }] }) })).toBe('docker-filter: refused: type (rule: a key given twice)')
    // Go folds the long s too
    expect(await says({ ...sandboxBody({ RestartPolicy: { MaximumRetryCount: 0 }, 'Re\u017ftartPolicy': null }) })).toBe('docker-filter: refused: Re?tartPolicy (rule: a key given twice)')
    expect(docker.seen).toEqual([])
    expect((await call(f.at, 'POST', '/containers/create?name=p9m-abc', sandboxBody())).status).toBe(200)
  })

  it("a sandbox brought up by hand on the host: Purgatorium stops, starts and removes it, and runs commands in it", async () => {
    const docker = await fakeDocker()
    const f = await filter(docker)
    for (const [method, url, body] of [['POST', '/stop'], ['POST', '/start'], ['DELETE', ''], ['POST', '/exec', { Cmd: ['id'] }]] as [string, string, object?][]) {
      expect((await call(f.at, method, `/containers/p9m-abc-hand${url}`, body)).status, url).toBe(200)
    }
    expect(docker.seen).toHaveLength(4)
  })

  it('a sandbox whose container runs on the host directly (qemu): commands go to its VM only', async () => {
    const docker = await fakeDocker()
    const f = await filter(docker)
    const make = (body: object) => call(f.at, 'POST', '/containers/p9m-abc-vm/exec', body)
    const spec = { Cmd: ['id'], AttachStdin: true, AttachStdout: true, AttachStderr: true, Tty: true, Env: ['TERM=xterm'], WorkingDir: '/root' }
    // As Purgatorium sends it (services/guestExec.ts), and the docker CLI, with what it leaves empty
    expect((await make(inGuest('p9m-vm-exec', spec))).status).toBe(200)
    expect((await make({ User: '', Privileged: false, Tty: false, Env: null, WorkingDir: '', DetachKeys: '', Cmd: ['p9m-vm-exec', '--', 'id'] })).status).toBe(200)
    expect((await call(f.at, 'POST', '/exec/vm-command/start', { Detach: true })).status).toBe(200)
    docker.seen.splice(0)
    for (const [body, field] of [[spec, 'Cmd'], [{ Cmd: ['sh', 'p9m-vm-exec'] }, 'Cmd'], [{ Cmd: ['/tmp/p9m-vm-exec', '--', 'id'] }, 'Cmd'], [{ Cmd: 'p9m-vm-exec' }, 'Cmd'], [{}, 'Cmd'],
      [{ Cmd: ['p9m-vm-exec', '--', 'id'], Env: ['PATH=/x'] }, 'Env'], [{ Cmd: ['p9m-vm-exec', '--', 'id'], WorkingDir: '/x' }, 'WorkingDir'], [{ Cmd: ['p9m-vm-exec', '--', 'id'], User: '1' }, 'User']] as [object, string][]) {
      const res = await make(body)
      expect([res.status, JSON.parse(res.body).message], JSON.stringify(body)).toEqual([403, `docker-filter: refused: ${field} (rule: ${VM_EXEC_RULE})`])
    }
    expect(JSON.parse((await call(f.at, 'POST', '/exec/vm-shell/start', { Detach: true })).body).message).toBe(`docker-filter: refused: exec (rule: ${VM_EXEC_RULE})`)
    // One left from the removed dind runtime has no VM: it is privileged as it is
    expect((await call(f.at, 'POST', '/containers/p9m-abc-dind/exec', { Cmd: ['sh'] })).status).toBe(200)
    expect(docker.seen).toHaveLength(1)
  })

  it('a sandbox project: by SANDBOX_PREFIX only, whatever folder is there; never the own stack, never one that holds a foreign container', async () => {
    const dir = folder()
    const upstream = await hostDocker({
      'p9m-abc': [ours('p9m-abc')],
      'p9m-prod': [{ 'com.docker.compose.project': 'p9m-prod', 'com.docker.compose.project.working_dir': '/srv/p9m-prod' }],
      'p9m-mixed': [ours('p9m-mixed'), { 'com.docker.compose.project': 'p9m-mixed' }],
    })
    const host = dockerHost({ upstream, env: {}, sandboxesMount: dir, self: () => 'self' })
    expect(await host.isSandboxProject('p9m-abc')).toBe(true)
    // Whoever writes the sandboxes folder makes no other project a sandbox: one of someone else's that is down, say
    expect(await host.isSandboxProject('old-flat')).toBe(false)
    expect(await host.isSandboxProject('nextcloud')).toBe(false)
    expect(await host.isSandboxProject('p9m-leftover')).toBe(true)  // no folder, no container
    expect(await host.isSandboxProject('p9m')).toBe(false)
    expect(await host.isSandboxProject('p9m-')).toBe(false)
    expect(await host.isSandboxProject('nextcloud')).toBe(false)
    expect(await host.isSandboxProject('empty')).toBe(false)        // a folder without a compose file
    expect(await host.isSandboxProject('stack')).toBe(false)        // the own stack
    const itself = dockerHost({ upstream: await hostDocker({}, 'p9m-stack'), env: {}, sandboxesMount: dir, self: () => 'self' })
    expect(await itself.isSandboxProject('p9m-stack')).toBe(false)  // the own stack, though named like a sandbox
    expect(await itself.isSandboxProject('p9m-other')).toBe(true)
    expect(await host.isSandboxProject('p9m-prod')).toBe(false)     // named like one, but a foreign stack runs in it
    expect(await host.isSandboxProject('p9m-mixed')).toBe(false)
    expect(await host.isSandboxProject('../etc')).toBe(false)
    expect(await host.isSandboxProject('admin')).toBe(false)        // an owner's folder
    const other = dockerHost({ upstream, env: { SANDBOX_PREFIX: 'box' }, sandboxesMount: dir, self: () => 'self' })
    expect(await other.isSandboxProject('p9m-leftover')).toBe(false)
    expect(await other.isSandboxProject('box-leftover')).toBe(true)
    expect(other.sandboxPrefix).toBe('box-')
    expect(dockerHost({ upstream, env: { HOST_DOMAIN: 'Example.com', USER_HOST: 'off', UI_HOST: 'console.example.com' }, sandboxesMount: dir, self: () => 'self' }).ownHosts).toEqual(['console.example.com', 'registry.example.com', 'hub.example.com', 'invite.example.com'])
    expect(await other.isSandboxProject('p9m-abc')).toBe(false)     // its folder does not help
    expect(await dockerHost({ upstream, env: { SANDBOX_PREFIX: '' }, sandboxesMount: dir, self: () => 'self' }).isSandboxProject('p9m-abc')).toBe(true)
  })

  it('a project\'s container list is asked once for the calls of a moment, again once it is older than listKeep', async () => {
    const dir = folder()
    const upstream = await hostDocker({ 'p9m-abc': [ours('p9m-abc')] })
    let t = 1_000
    const host = dockerHost({ upstream, env: {}, sandboxesMount: dir, self: () => 'self', listKeep: 2_000, now: () => t })
    const lists = () => asked.filter(a => a === 'list p9m-abc').length
    const before = lists()
    expect(await Promise.all([host.isSandboxProject('p9m-abc'), host.isSandboxProject('p9m-abc'), host.isSandboxProject('p9m-abc')])).toEqual([true, true, true])
    expect(lists() - before).toBe(1)
    t += 1_999
    expect(await host.isSandboxProject('p9m-abc')).toBe(true)
    expect(lists() - before).toBe(1)
    t += 1
    expect(await host.isSandboxProject('p9m-abc')).toBe(true)
    expect(lists() - before).toBe(2)
  })

  it('the images of a project: from the list kept already; by name where Docker lists the id of one whose tag has moved, or that was made by it', async () => {
    const at = sock('images')
    const urls: string[] = []
    const labelled = { ...ours('p9m-abc'), 'p9m.image_ref': 'e/f:2' }
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '', 'http://d')
      const json = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
      if (url.pathname === '/containers/self/json') return json(200, { Id: 'self', Config: { Labels: { 'com.docker.compose.project': 'stack' } }, Mounts: [] })
      urls.push(url.pathname)
      if (url.pathname === '/containers/json') return json(200, [{ Id: 'x', Image: 'a/b:1', Labels: ours('p9m-abc') }, { Id: 'moved', Image: `sha256:${ID('c')}`, Labels: ours('p9m-abc') }, { Id: 'gone', Image: `sha256:${ID('d')}`, Labels: ours('p9m-abc') }, { Id: 'by-id', Image: `sha256:${ID('e')}`, Labels: labelled }])
      if (url.pathname === '/containers/by-id/json') return json(200, { Id: 'by-id', Config: { Image: `sha256:${ID('e')}`, Labels: labelled } })
      if (url.pathname === '/containers/moved/json') return json(200, { Id: 'moved', Config: { Image: 'c/d:latest', Labels: labelled } })
      return json(404, { message: 'no such container' })
    })
    await new Promise<void>(resolve => server.listen(at, resolve))
    cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()) }))
    const host = dockerHost({ upstream: at, env: {}, sandboxesMount: folder(), self: () => 'self', listKeep: 60_000 })
    expect(await host.isSandboxProject('p9m-abc')).toBe(true)
    expect(await host.projectImages('p9m-abc')).toEqual(['a/b:1', 'c/d:latest', 'e/f:2'])
    expect(urls).toEqual(['/containers/json', '/containers/moved/json', '/containers/gone/json', '/containers/by-id/json'])
  })

  it('listKeep 0: the list is asked every time', async () => {
    const dir = folder()
    const host = dockerHost({ upstream: await hostDocker({ 'p9m-abc': [ours('p9m-abc')] }), env: {}, sandboxesMount: dir, self: () => 'self', listKeep: 0 })
    const before = asked.filter(a => a === 'list p9m-abc').length
    await host.isSandboxProject('p9m-abc')
    await host.isSandboxProject('p9m-abc')
    expect(asked.filter(a => a === 'list p9m-abc').length - before).toBe(2)
  })

  it('a failed list is not kept', async () => {
    const dir = folder()
    let fail = true
    const at = sock('flaky')
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '', 'http://d')
      if (url.pathname === '/containers/self/json') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ Id: 'self', Config: { Labels: { 'com.docker.compose.project': 'stack' } }, Mounts: [] })); return }
      if (fail) { res.writeHead(500); res.end('{}'); return }
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify([{ Id: 'x', Labels: ours('p9m-abc') }]))
    })
    await new Promise<void>(resolve => server.listen(at, resolve))
    cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()) }))
    const host = dockerHost({ upstream: at, env: {}, sandboxesMount: dir, self: () => 'self', listKeep: 60_000 })
    await expect(host.isSandboxProject('p9m-abc')).rejects.toThrow('cannot list containers')
    fail = false
    expect(await host.isSandboxProject('p9m-abc')).toBe(true)
  })

  it('HOST_MOUNT_ROOTS without "/", BACKUP_REPOSITORY when a folder', () => {
    expect(mountRootsOf('/srv/shared, /mnt/data/ ,/, relative, /a/../b, /with$var')).toEqual(['/srv/shared', '/mnt/data'])
    // One form of each, as services/hostMounts.ts has it: both have to name the same volume
    for (const raw of ['/srv//media', '//srv/media/', '/srv/./media', '/srv/media']) { expect(mountRootsOf(raw), raw).toEqual(['/srv/media']); expect(hostMountRoots({ HOST_MOUNT_ROOTS: raw } as unknown as NodeJS.ProcessEnv), raw).toEqual(['/srv/media']) }
    expect(mountRootsOf('/srv/media/../x,//,/.')).toEqual([])
    expect(mountRootsOf(undefined)).toEqual([])
    expect(backupFolderOf('/srv/backups')).toBe('/srv/backups')
    expect(backupFolderOf('local:/srv/backups/')).toBe('/srv/backups')
    expect(backupFolderOf('D:\\backups')).toBe('d:/backups')
    expect(backupFolderOf('s3:https://x/y')).toBeNull()
    expect(backupFolderOf(undefined)).toBeNull()
  })

  it('its own id from the files Docker mounts into it, else the hostname', () => {
    const id = 'f'.repeat(64)
    expect(selfId(p => (p === '/proc/self/mountinfo' ? `1 2 3:4 /var/lib/docker/containers/${id}/hostname /etc/hostname rw` : 'short\n'))).toBe(id)
    expect(selfId(p => { if (p === '/proc/self/mountinfo') throw new Error('none'); return 'short\n' })).toBe('short')
  })
})

describe('the executor socket (0.24.0)', () => {
  it('only the executor has Purgatorium\'s socket: none for the web (an old docker-compose.yml mounts a folder for one)', async () => {
    const { listeners } = await import('../../../services/dockerFilter/listeners')
    const l = listeners({ DOCKER_RULES: 'report' })
    expect(l.map(x => x.client)).toEqual(['traefik', 'sablier', 'executor'])
    const executor = l[2] as { mode: Mode; host: Host; optional?: boolean; path: string }
    expect(executor.path).toBe('/run/docker-filter/executor/docker.sock')
    expect(executor.mode).toBe('report')
    // Traefik and Sablier keep theirs with an old file, which has no folder for it
    expect(executor.optional).toBe(true)
  })

  it('serves the executor under the rules', async () => {
    const docker = await fakeDocker()
    const at = sock('executor')
    const f = await startFilter({ upstream: docker.at, log: () => {}, listeners: [
      { client: 'executor', path: at, host: fakeHost(), mode: 'enforce', optional: true },
    ] })
    cleanups.push(() => f.close())
    expect(f.clients).toEqual(['executor'])
    const res = await call(at, 'POST', '/containers/create?name=x', sandboxBody({ Privileged: true }))
    expect(res.status).toBe(403)
    expect(docker.seen).toEqual([])
  })
})
