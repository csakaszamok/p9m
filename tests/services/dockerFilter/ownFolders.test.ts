import { describe, it, expect } from 'vitest'
import { ownFolderHit, ownFoldersOf, ownFolderProblem } from '../../../services/dockerFilter/ownFolders'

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
