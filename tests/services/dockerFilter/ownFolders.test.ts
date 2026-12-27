import { describe, it, expect } from 'vitest'
import { ownFolderHit, ownFoldersOf, ownFolderProblem, rootInside, rootsBeside, wayIn } from '../../../services/dockerFilter/ownFolders'

const PROJECT = { 'com.docker.compose.project': 'p9m', 'com.docker.compose.project.working_dir': '/srv/p9m' }
/** The stack's containers as Docker lists them, the folders where docker-compose.yml has them */
const stack = (dir = '/srv/p9m', labels: Record<string, string> = { ...PROJECT, 'com.docker.compose.project.working_dir': dir }) => [
  { Labels: { ...labels, 'com.docker.compose.service': 'p9m-executor' }, Mounts: [
    { Destination: '/opt/sandboxes', Source: `${dir}/opt/sandboxes` }, { Destination: '/opt/archive', Source: `${dir}/opt/archive` },
    { Destination: '/app/data/executor', Source: `${dir}/data/executor` }, { Destination: '/app/backup', Source: `${dir}/backup` },
    { Destination: '/host/sys/fs/cgroup', Source: '/sys/fs/cgroup' },
  ] },
  { Labels: { ...labels, 'com.docker.compose.service': 'p9m' }, Mounts: [{ Destination: '/app/data', Source: `${dir}/data` }, { Destination: '/app/certs', Source: `${dir}/certs` }, { Destination: '/media', Source: '/srv/media' }] },
]
const folders = (containers: unknown[] = stack(), sandboxes = '/srv/p9m/opt/sandboxes', repository: string | null = null, dockerRoot: unknown = '/var/lib/docker') => ownFoldersOf(containers, sandboxes, repository, dockerRoot)
const hit = (host: string, own = folders()) => ownFolderHit(host, own)?.path ?? null

describe('ownFolders: a host folder that is, holds or is in one of Purgatorium\'s own', () => {
  it('its own folder, the sandboxes folder, what holds them and what is in them', () => {
    for (const p of ['/', '/srv', '/srv/p9m', '/srv/p9m/', '/srv/p9m/data', '/srv/p9m/data/executor', '/srv/p9m/certs', '/srv/p9m/backup/ssh', '/srv/p9m/opt', '/srv/p9m/opt/archive', '/srv/p9m/opt/sandboxes', '/srv/p9m/opt/sandboxes/ann/p9m-a', '/srv/p9m/anything']) expect(hit(p), p).not.toBeNull()
  })
  it('another folder is none of them, whatever its name begins with or what else the stack mounts', () => {
    for (const p of ['/srv/media', '/srv/p9m2', '/srv/p9m-shared', '/sys/fs/cgroup', '/data', '/opt/sandboxes']) expect(hit(p), p).toBeNull()
  })
  it('folders kept elsewhere: by where the containers mount them', () => {
    const moved = stack()
    moved[0].Mounts[1].Source = '/big/archive'
    moved[0].Mounts[2].Source = '/fast/executor'
    moved[1].Mounts[0].Source = '/fast/data'
    const own = folders(moved, '/big/sandboxes', '/nas/backups')
    for (const p of ['/big', '/big/sandboxes', '/big/archive/x', '/fast', '/fast/data', '/fast/executor', '/nas', '/nas/backups', '/nas/backups/data', '/srv/p9m']) expect(hit(p, own), p).not.toBeNull()
    for (const p of ['/big/media', '/fast/media', '/nas/media']) expect(hit(p, own), p).toBeNull()
  })
  it('Docker Desktop: one folder, spelled as Windows does or as its VM has it, in any case', () => {
    const own = folders(stack('C:\\p9m'), 'C:/p9m/opt/sandboxes')
    for (const p of ['/run/desktop/mnt/host/c/p9m', '/run/desktop/mnt/host/c/P9M/data', '/host_mnt/c/p9m/certs', '/run/desktop/mnt/host/c', '/run/desktop']) expect(hit(p, own), p).not.toBeNull()
    expect(hit('/run/desktop/mnt/host/c/media', own)).toBeNull()
    expect(hit('/run/desktop/mnt/host/d/p9m', own)).toBeNull()
  })
  it('a stack installed at / protects its folders, not the whole host', () => {
    const own = folders(stack('', { ...PROJECT, 'com.docker.compose.project.working_dir': '/' }), '/opt/sandboxes')
    expect(hit('/data', own)).toBe('/data')
    expect(hit('/srv/media', own)).toBeNull()
  })
  it('Docker Desktop: what holds every drive, under each of its names', () => {
    const own = folders(stack('C:\\p9m'), 'C:/p9m/opt/sandboxes')
    for (const p of ['/run/desktop/mnt/host', '/host_mnt', '/host_mnt/', '/mnt/host', '/mnt', '/mnt/host/c', '/mnt/host/c/P9M/data']) expect(hit(p, own), p).not.toBeNull()
    expect(hit('/mnt/host/c/media', own)).toBeNull()
    // On a Linux host /mnt is a folder like any other
    for (const p of ['/mnt', '/mnt/host', '/host_mnt']) expect(hit(p), p).toBeNull()
  })
  it('/c/x is the same folder, whichever of the two is written so', () => {
    const own = folders(stack('C:\\p9m'), 'C:/p9m/opt/sandboxes', '/c/backups')
    for (const p of ['/c', '/c/p9m', '/C/P9M/data', '/c/backups/x', '/run/desktop/mnt/host/c/backups', '/host_mnt/c/Backups', '/mnt/host/c/backups/x', '/run/desktop/mnt/host/c']) expect(hit(p, own), p).not.toBeNull()
    for (const p of ['/c/media', '/c/p9m2', '/d/p9m', '/run/desktop/mnt/host/d/backups', '/data/backups']) expect(hit(p, own), p).toBeNull()
    expect(ownFolderProblem('/c/p9m', own)).toMatch(/^\/c\/p9m is Purgatorium's own folder/)
    expect(ownFolderProblem('/run/desktop/mnt/host/c/backups/x', own)).toBe('/run/desktop/mnt/host/c/backups/x is in /c/backups (the backups)')
    expect(ownFolderProblem('/c', own)).toMatch(/^\/c holds /)
    const home = folders(stack('C:\\Users\\anna\\p9m'), 'C:/Users/anna/p9m/opt/sandboxes')
    expect(rootsBeside(['/c/Users', '/c/Work'], home)).toMatchObject({ roots: ['/c/Work'], refused: [{ root: '/c/Users' }] })
  })
  it('on a Linux server with Purgatorium in /d/p9m: /mnt has nothing to do with it, /d has', () => {
    const own = folders(stack('/d/p9m'), '/d/p9m/opt/sandboxes')
    for (const p of ['/mnt', '/mnt/host', '/mnt/media', '/d/media', '/d/p9m2', '/srv/p9m']) expect(hit(p, own), p).toBeNull()
    for (const p of ['/d', '/d/p9m', '/d/p9m/data/x']) expect(hit(p, own), p).not.toBeNull()
    expect(rootsBeside(['/mnt', '/d/media'], own)).toEqual({ roots: ['/mnt', '/d/media'], inside: [], refused: [] })
  })
  it("Docker's and containerd's whole folders, and their sockets", () => {
    const own = folders()
    for (const p of ['/var', '/var/lib', '/var/lib/docker', '/var/lib/docker/volumes/p9m_p9m_certs/_data', '/var/lib/docker/containers', '/var/lib/docker/shared', '/var/lib/containerd', '/var/lib/containerd/x', '/run', '/run/docker.sock', '/run/containerd', '/run/containerd/containerd.sock', '/var/run', '/var/run/docker.sock', '/var/run/containerd']) expect(hit(p, own), p).not.toBeNull()
    for (const p of ['/var/lib/docker2', '/var/lib/media', '/run/media', '/var/run/media']) expect(hit(p, own), p).toBeNull()
    expect(ownFolderProblem('/var/lib/docker', own)).toMatch(/^\/var\/lib\/docker is Docker's own folder/)
    expect(ownFolderProblem('/run', own)).toBe('/run holds /run/docker.sock (the Docker socket)')
  })
  it("a volume of the stack or a Docker socket kept elsewhere: by where its containers have them", () => {
    const more = [...stack(), { Labels: { ...PROJECT, 'com.docker.compose.service': 'docker-filter' }, Mounts: [{ Type: 'bind', Destination: '/var/run/docker.sock', Source: '/fast/sock/docker.sock' }, { Type: 'volume', Destination: '/run/docker-filter/executor', Source: '/plugin/filter' }] }]
    const own = folders(more, undefined, null, '/big/docker')
    for (const p of ['/fast/sock', '/plugin', '/plugin/filter', '/big', '/big/docker', '/big/docker/containers/x']) expect(hit(p, own), p).not.toBeNull()
    expect(hit('/fast/media', own)).toBeNull()
  })
  it('Docker does not tell its folder: an error, not a shorter list', () => {
    for (const root of [undefined, null, '', 7, '/']) expect(() => ownFoldersOf(stack(), '/srv/p9m/opt/sandboxes', null, root)).toThrow('does not tell its folder')
  })
  it('says which folder, and what is in it', () => {
    expect(ownFolderProblem('/srv', folders())).toBe("/srv holds /srv/p9m (Purgatorium's own folder, with its .env, data and certificates)")
    expect(ownFolderProblem('/srv/p9m', folders())).toMatch(/^\/srv\/p9m is Purgatorium's own folder/)
    expect(ownFolderProblem('/srv/p9m/data/x', folders())).toBe("/srv/p9m/data/x is in /srv/p9m/data (Purgatorium's data)")
    expect(ownFolderProblem('/srv/p9m/opt/sandboxes', folders())).toBe("/srv/p9m/opt/sandboxes is the sandboxes' own files and keys")
    expect(ownFolderProblem('/srv/media', folders())).toBeNull()
  })
})

describe('rootsBeside: a folder of HOST_MOUNT_ROOTS inside another one is mounted from the wider one', () => {
  const own = folders()
  const of = (...roots: string[]) => { const r = rootsBeside(roots, own); return { roots: r.roots, inside: r.inside, refused: r.refused.map(x => x.root) } }
  it('narrow then wide, wide then narrow: the wide one is taken alone', () => {
    const inside = [{ root: '/mnt/disk/in', by: '/mnt/disk' }]
    expect(of('/mnt/disk/in', '/mnt/disk')).toEqual({ roots: ['/mnt/disk'], inside, refused: [] })
    expect(of('/mnt/disk', '/mnt/disk/in')).toEqual({ roots: ['/mnt/disk'], inside, refused: [] })
  })
  it('three levels: the widest holds both, in any order', () => {
    for (const roots of [['/a', '/a/b', '/a/b/c'], ['/a/b/c', '/a/b', '/a'], ['/a/b', '/a/b/c', '/a']]) {
      const r = of(...roots)
      expect(r.roots).toEqual(['/a'])
      expect(r.inside.map(i => i.by)).toEqual(['/a', '/a'])
    }
  })
  it("a narrow one stays when the wide one is not taken, since that holds an own folder", () => {
    expect(of('/srv', '/srv/media')).toEqual({ roots: ['/srv/media'], inside: [], refused: ['/srv'] })
    expect(of('/srv/media/films', '/srv', '/srv/media')).toEqual({ roots: ['/srv/media'], inside: [{ root: '/srv/media/films', by: '/srv/media' }], refused: ['/srv'] })
  })
  it('folders beside each other are all taken, whatever their names begin with', () => {
    expect(of('/srv/media', '/srv/media2', '/data')).toEqual({ roots: ['/srv/media', '/srv/media2', '/data'], inside: [], refused: [] })
  })
  it('the names of a Windows folder are one folder, in any case', () => {
    const wide = '/run/desktop/mnt/host/c/Work'
    for (const narrow of ['/run/desktop/mnt/host/c/Work/app', '/run/desktop/mnt/host/c/work/App', '/host_mnt/c/work/app', '/mnt/host/c/Work/app', '/c/Work/app', '/C/work/app']) {
      expect(of(narrow, wide), narrow).toEqual({ roots: [wide], inside: [{ root: narrow, by: wide }], refused: [] })
      expect(of(wide.replace('/run/desktop/mnt/host', ''), narrow).roots, narrow).toEqual(['/c/Work'])
    }
    // One folder twice: the first name stays
    expect(of('/c/Work', wide)).toEqual({ roots: ['/c/Work'], inside: [{ root: wide, by: '/c/Work' }], refused: [] })
  })
  it('/mnt of a Linux host has nothing to do with a folder of one letter beside it', () => {
    expect(of('/mnt', '/d/x', '/mnt/host2').roots).toEqual(['/mnt', '/d/x'])
  })
  it('the words: which one it is mounted from, and no error', () => {
    const words = rootInside({ root: '/a/b', by: '/a' })
    expect(words).toMatch(/^\/a\/b in HOST_MOUNT_ROOTS is inside \/a there: .*mounted from \/a/)
    expect(words).not.toMatch(/not taken|warning|error/i)
  })
})

describe('wayIn: where a folder is below another, as it is written', () => {
  it.each([
    ['/srv/a/B c', '/srv', 'a/B c'], ['/srv', '/srv', ''], ['/srv2', '/srv', null], ['/srv', '/srv/a', null],
    ['/c/Work/App/Src', '/run/desktop/mnt/host/c/work', 'App/Src'], ['/host_mnt/c/Work', '/run/desktop/mnt/host/c/work', ''],
    ['/run/desktop/mnt/host/c/work/App', '/run/desktop/mnt/host/c/Work', 'App'], ['/host_mnt/c/Work', '/mnt', 'host/c/work'],
    // On a Linux host these are two folders
    ['/c/data/x', '/c/Data', null], ['/mnt/host/d/data/x', '/mnt/host/d/Data', null],
  ])('%s in %s: %j', (folder, dir, way) => { expect(wayIn(folder, dir)).toBe(way) })
})
