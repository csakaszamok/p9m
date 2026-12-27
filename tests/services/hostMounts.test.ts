import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import yaml from 'js-yaml'
import {
  MOUNTS_LABEL, SYSTEM_DIRS, guestRootOf, hostMountRoots, parseHostMountRoots, cleanPath, underRoot, ownTargets,
  validateMount, readMounts, withMounts as withMountsFrom, copyMounts, hostMountOf, hostFolderWords, mountsOf, MountError, type HostMount,
} from '../../services/hostMounts'
import { removeOnce } from '../../services/removing'
import { setMounts as setMountsWith, type MountDeps } from '../../services/executor/settings'
// Where docker-compose.yml would have Purgatorium
vi.mock('../../services/executor/ownFolders', () => ({ ownFolders: async () => [{ path: '/opt/p9m', what: 'its own' }], stackOfFiles: async () => 'p9m' }))
// What Docker says the host is (services/qemuHost.ts); an Error: it did not say
const host = vi.hoisted(() => ({ desktop: false as boolean | Error }))
vi.mock('../../services/qemuHost', async orig => ({ ...(await orig<object>()), onDockerDesktop: async () => { if (host.desktop instanceof Error) throw host.desktop; return host.desktop } }))
import { hostRootVolume } from '../../services/dockerFilter/volumeNames'
import { diskPaths } from '../../services/diskUsage'
import { withBinds, withOldMounts } from '../helpers/composeBodies'
// What compose makes of a file
vi.mock('../../services/compose', async orig => {
  const { configOf } = await import('../helpers/composeBodies')
  return { ...(await orig<object>()), composeConfig: async (text: string, dir: string) => configOf(text, path.basename(dir)) }
})

// The sandbox's compose file as created from runtimes/sysbox.yaml (its mounts are what the targets must keep clear of)
const RUNTIME = yaml.load(fs.readFileSync(path.join(__dirname, '..', '..', 'runtimes', 'sysbox.yaml'), 'utf8')) as { docker_compose: unknown }
const HOST = '/data/p9m/opt/sandboxes/admin'
/** As 0.25 made it: its files as binds */
const asBinds = (text: string, dir = `${HOST}/p9m-shop`) => withBinds(text.split('${sandbox_path}').join('admin/p9m-shop'), dir)
const ROOTS = ['/srv/shared', '/data/projects']
/** What the look at a folder finds (executor/hostFolders.ts): it can be mounted, with these options of its mount */
const RW = { options: ['rw', 'nosuid', 'nodev'], below: [] as string[] }
const setMounts = (name: string, status: string, mounts: HostMount[], deps: MountDeps) => setMountsWith(name, status, mounts, { look: async () => RW, ...deps })
beforeEach(() => { vi.stubEnv('HOST_MOUNT_ROOTS', '/srv/shared,/data/projects') })
afterEach(() => { vi.unstubAllEnvs() })
const withMounts = (text: string, mounts: HostMount[], roots = ROOTS) => withMountsFrom(text, mounts, { stack: 'p9m', roots })
/** A mount of a host folder in its compose file */
const entry = (root: string, subpath: string, target: string, read_only: boolean) => ({ type: 'volume', source: `p9m_host_${hostRootVolume('p9m', root).slice(-12)}`, target, read_only, volume: { ...(subpath ? { subpath } : {}), nocopy: true } })
const compose = () => asBinds(yaml.dump(RUNTIME.docker_compose, { lineWidth: -1 })).split('${name}').join('p9m-shop')
const ctx = (existing: HostMount[] = [], text = compose()) => ({ roots: ['/srv/shared', '/data/projects'], existing, own: ownTargets(text) })

/** As the web does it: checked, then the whole new list to the executor (routes/sandboxes/mounts.test.ts: through the routes) */
async function addMount(name: string, status: string, input: unknown, { env, ...deps }: MountDeps & { env: NodeJS.ProcessEnv }): Promise<HostMount[]> {
  const text = fs.readFileSync(deps.composePath!(name), 'utf8'), existing = readMounts(text)
  const mount = validateMount(input, { roots: hostMountRoots(env), existing, own: ownTargets(text) })
  if (typeof mount === 'string') throw new MountError(mount, 400)
  return setMounts(name, status, [...existing, mount], deps)
}

describe('HOST_MOUNT_ROOTS', () => {
  it('a comma-separated list of absolute directories, normalized; unset or empty: none (the feature is off)', () => {
    expect(hostMountRoots({})).toEqual([])
    expect(hostMountRoots({ HOST_MOUNT_ROOTS: ' ' })).toEqual([])
    expect(hostMountRoots({ HOST_MOUNT_ROOTS: '/srv/shared/, /data//projects ,' })).toEqual(['/srv/shared', '/data/projects'])
  })
  it('relative ones and ones with .. are left out (and reported)', () => {
    expect(parseHostMountRoots('srv/x,/a/../b,/ok')).toEqual({ roots: ['/ok'], invalid: ['srv/x', '/a/../b'], whole: false })
  })
  it('/ is not taken: everything would be in it. Kept apart, so that nobody is told that nothing was named', () => {
    expect(parseHostMountRoots('/, /ok')).toEqual({ roots: ['/ok'], invalid: [], whole: true })
    expect(parseHostMountRoots('//')).toEqual({ roots: [], invalid: [], whole: true })
  })
})

describe('cleanPath / underRoot', () => {
  it('absolute, normalized, no trailing slash; relative, .., $ (compose variables) and control characters refused', () => {
    expect(cleanPath('/srv/shared/')).toBe('/srv/shared')
    expect(cleanPath('/srv//shared/./x')).toBe('/srv/shared/x')
    expect(cleanPath('/')).toBe('/')
    for (const bad of ['srv/shared', '', '/srv/../etc', '/srv/shared/..', '/srv/$HOME', '/srv/a\nb', 'C:\\x', 42, null]) expect(cleanPath(bad), String(bad)).toBeNull()
  })
  it('at or under a root, never a sibling that only starts with the same letters', () => {
    expect(underRoot('/srv/shared', ['/srv/shared'])).toBe(true)
    expect(underRoot('/srv/shared/team/a', ['/srv/shared'])).toBe(true)
    expect(underRoot('/srv/shared2', ['/srv/shared'])).toBe(false)
    expect(underRoot('/srv', ['/srv/shared'])).toBe(false)
    expect(underRoot('/srv/shared', [])).toBe(false)
  })
})

describe('ownTargets', () => {
  it("the sandbox container's own mount points, from its compose file (not its host mounts)", () => {
    const own = ownTargets(compose())
    for (const t of ['/var/lib/docker', '/opt', '/root', '/home', '/srv', '/certs/server', '/inner', '/etc/docker/daemon.json']) expect(own).toContain(t)
    const mounted = withMounts(compose(), [{ host: '/srv/shared', target: '/mnt/shared', readonly: false }])
    expect(ownTargets(mounted)).not.toContain('/mnt/shared')
  })
})

describe('validateMount', () => {
  it('a host path under a root; the target defaults to /mnt/<last part of the host path>, read-write', () => {
    expect(validateMount({ host: '/srv/shared/team/' }, ctx())).toEqual({ host: '/srv/shared/team', target: '/mnt/team', readonly: false })
    expect(validateMount({ host: '/data/projects', target: '/work/p/', readonly: true }, ctx())).toEqual({ host: '/data/projects', target: '/work/p', readonly: true })
  })
  it('refuses a host path outside the roots, relative, or with ..', () => {
    expect(validateMount({ host: '/srv/shared2' }, ctx())).toMatch(/HOST_MOUNT_ROOTS/)
    expect(validateMount({ host: '/etc' }, ctx())).toMatch(/HOST_MOUNT_ROOTS/)
    expect(validateMount({ host: 'srv/shared' }, ctx())).toMatch(/absolute/)
    expect(validateMount({ host: '/srv/shared/../../etc' }, ctx())).toMatch(/absolute/)
    expect(validateMount({}, ctx())).toMatch(/host/)
    expect(validateMount('x', ctx())).toMatch(/JSON object/)
  })
  it('names every character it refuses in a path, so a comma or a backslash is not a mystery', () => {
    for (const body of [{ host: '/srv/shared/a,b' }, { host: '/srv/shared/a\\b' }, { host: '/srv/shared', target: '/mnt/a,b' }]) {
      expect(validateMount(body, ctx())).toMatch(/\$, a comma, a backslash or a control character/)
    }
  })
  it('refuses a target that is relative, /, has .., or is taken', () => {
    expect(validateMount({ host: '/srv/shared', target: 'mnt/x' }, ctx())).toMatch(/absolute/)
    expect(validateMount({ host: '/srv/shared', target: '/' }, ctx())).toMatch(/not \//)
    expect(validateMount({ host: '/srv/shared', target: '/mnt/../x' }, ctx())).toMatch(/absolute/)
    const existing = [{ host: '/data/projects', target: '/mnt/shared', readonly: false }]
    expect(validateMount({ host: '/srv/shared' }, ctx(existing))).toMatch(/already/)
  })
  it("refuses a target on, above or under the sandbox's own mounts (from its compose file)", () => {
    for (const t of ['/var/lib/docker', '/var/lib', '/var', '/var/lib/docker/volumes/x', '/opt', '/opt/data', '/root/x', '/home', '/srv/x', '/inner', '/certs', '/certs/server/a']) {
      expect(validateMount({ host: '/srv/shared', target: t }, ctx()), t).toMatch(/own mount/)
    }
  })
  it('refuses a target in a system directory', () => {
    for (const d of ['/proc', '/sys', '/dev', '/etc', '/usr', '/bin', '/sbin', '/lib', '/run', '/boot']) expect(SYSTEM_DIRS).toContain(d)
    for (const t of ['/proc', '/etc/x', '/usr/local/share', '/dev/shm', '/run/docker']) {
      expect(validateMount({ host: '/srv/shared', target: t }, ctx()), t).toMatch(/system/)
    }
    // A sibling that only starts with the same letters is fine
    expect(validateMount({ host: '/srv/shared', target: '/etcetera' }, ctx())).toMatchObject({ target: '/etcetera' })
  })
  it('the host path / is under no root; readonly must be a boolean', () => {
    expect(validateMount({ host: '/', target: '/x' }, ctx())).toMatch(/not under HOST_MOUNT_ROOTS/)
    expect(validateMount({ host: '/srv/shared', readonly: 'yes' }, ctx())).toMatch(/readonly/)
  })
})

describe('withMounts / readMounts', () => {
  const m1 = { host: '/srv/shared', target: '/mnt/shared', readonly: true }
  const m2 = { host: '/data/projects/a', target: '/work/a', readonly: false }
  type Svc = { volumes: unknown[]; labels: Record<string, string> }
  const sandbox = (text: string) => (yaml.load(text) as { services: { sandbox: Svc } }).services.sandbox

  it("subpaths of their roots' volumes on the sandbox (a root itself: the whole volume), and the p9m.mounts label", () => {
    const text = withMounts(compose(), [m1, m2])
    const sb = sandbox(text)
    expect(sb.volumes).toContainEqual(entry('/srv/shared', '', '/mnt/shared', true))
    expect(sb.volumes).toContainEqual(entry('/data/projects', 'a', '/work/a', false))
    const top = (yaml.load(text) as { volumes: Record<string, unknown> }).volumes
    for (const root of ['/srv/shared', '/data/projects']) expect(top[entry(root, '', '', true).source]).toEqual({ external: true, name: hostRootVolume('p9m', root) })
    expect(JSON.parse(sb.labels[MOUNTS_LABEL])).toEqual([m1, m2])
    expect(readMounts(text)).toEqual([m1, m2])
    // Everything else stays: its own mounts and labels
    expect(sb.volumes).toContain('docker_data:/var/lib/docker')
    expect(sb.labels['p9m.name']).toBe('p9m-shop')
  })
  it('replaces the earlier ones; none left: no label, no mounts, no volume of theirs', () => {
    const one = withMounts(withMounts(compose(), [m1, m2]), [m2])
    expect(readMounts(one)).toEqual([m2])
    expect(sandbox(one).volumes.filter(v => typeof v === 'object')).toHaveLength(1)
    const none = withMounts(one, [])
    expect(readMounts(none)).toEqual([])
    expect(sandbox(none).labels[MOUNTS_LABEL]).toBeUndefined()
    expect(yaml.load(none)).toEqual(yaml.load(compose()))
    expect(Object.keys((yaml.load(one) as { volumes: object }).volumes).filter(v => v.startsWith('p9m_host_'))).toEqual([entry('/data/projects', '', '', true).source])
  })
  it('a file without the label, or not readable: no mounts', () => {
    expect(readMounts(compose())).toEqual([])
    expect(readMounts(': not yaml [')).toEqual([])
    expect(() => withMounts(yaml.dump({ services: { other: {} } }), [m1])).toThrow(/no sandbox service/)
  })

})

describe('host folders as subpaths of their root', () => {
  const at = (host: string, target = '/mnt/x', readonly = true): HostMount => ({ host, target, readonly })
  type Doc = { services: { sandbox: { volumes: Array<Record<string, unknown> | string>; labels: Record<string, string> } }; volumes: Record<string, unknown> }
  const load = (text: string) => yaml.load(text) as Doc
  const edit = (text: string, change: (d: Doc) => void) => { const d = load(text); change(d); return yaml.dump(d, { lineWidth: -1 }) }
  const theirs = (text: string) => load(text).services.sandbox.volumes.filter(v => typeof v === 'object')

  it('hostMountOf: the widest root that holds the folder, and the rest; none: null', () => {
    const roots = ['/srv/shared/a b/ő', '/srv/shared', '/data/a b/ő']
    expect(hostMountOf(at('/srv/shared/x/y'), { roots })).toEqual({ root: '/srv/shared', subpath: 'x/y' })
    expect(hostMountOf(at('/srv/shared2'), { roots })).toBeNull()
    expect(hostMountOf(at('/srv/shared'), { roots })).toEqual({ root: '/srv/shared', subpath: '' })
    expect(hostMountOf(at('/srv/shared/a b/ő/ű c'), { roots })).toEqual({ root: '/srv/shared', subpath: 'a b/ő/ű c' })
    expect(hostMountOf(at('/data/a b/ő/ű c'), { roots })).toEqual({ root: '/data/a b/ő', subpath: 'ű c' })
    // Another name of a Windows folder; the rest as it is written
    for (const host of ['/c/Work/App/Src', '/host_mnt/c/work/App/Src']) expect(hostMountOf(at(host), { roots: ['/run/desktop/mnt/host/c/Work'] }), host).toEqual({ root: '/run/desktop/mnt/host/c/Work', subpath: 'App/Src' })
    expect(hostMountOf(at('/run/desktop/mnt/host/c/Work/x'), { roots: ['/run/desktop/mnt/host/c/Work'] })).toEqual({ root: '/run/desktop/mnt/host/c/Work', subpath: 'x' })
    for (const host of ['/etc', '/srvx', '/srv/../etc', '/srv//x', '/srv/shared/', 'srv']) expect(hostMountOf(at(host), { roots }), host).toBeNull()
    // A new one that no root holds is never written, as a bind neither
    expect(() => withMounts(compose(), [at('/etc')])).toThrow(/\/etc is not under HOST_MOUNT_ROOTS/)
  })
  it('spaces and letters of any language go through; a $ or a comma has never been taken', () => {
    const m = at('/srv/shared/közös mappa/日本', '/mnt/日本')
    expect(validateMount({ ...m }, ctx())).toEqual(m)
    const text = withMounts(compose(), [m])
    expect(theirs(text)).toEqual([entry('/srv/shared', 'közös mappa/日本', '/mnt/日本', true)])
    expect(readMounts(text, [])).toEqual([m])
    for (const host of ['/srv/shared/a$b', '/srv/shared/a,b']) expect(validateMount({ host }, ctx()), host).toMatch(/without/)
    expect(parseHostMountRoots('/srv/a$b,/srv/ok').invalid).toEqual(['/srv/a$b'])
  })
  it('a bind of 0.25 becomes a subpath with whatever is written; one that no root holds stays as it is', () => {
    const old = withOldMounts(compose(), [at('/srv/shared/old', '/mnt/old')])
    expect(theirs(old)).toEqual([{ type: 'bind', source: '/srv/shared/old', target: '/mnt/old', read_only: true, bind: { create_host_path: false } }])
    const both = withMounts(old, [...readMounts(old), at('/srv/shared/new', '/mnt/new')])
    expect(theirs(both)).toEqual([entry('/srv/shared', 'old', '/mnt/old', true), entry('/srv/shared', 'new', '/mnt/new', true)])
    expect(theirs(withMounts(old, readMounts(old), ['/data']))).toEqual(theirs(old))
    expect(readMounts(both)).toEqual([at('/srv/shared/old', '/mnt/old'), at('/srv/shared/new', '/mnt/new')])
    // Made writable: another mount
    expect(theirs(withMounts(old, [at('/srv/shared/old', '/mnt/old', false)]))).toEqual([entry('/srv/shared', 'old', '/mnt/old', false)])
  })
  it('a root that is gone: another root that holds the folder takes it over, else it stays as it was', () => {
    const text = withMounts(compose(), [at('/srv/shared/a/b')], ['/srv/shared'])
    expect(theirs(withMounts(text, readMounts(text), ['/srv/shared/a']))).toEqual([entry('/srv/shared/a', 'b', '/mnt/x', true)])
    expect(withMounts(text, readMounts(text), ['/other'])).toBe(withMounts(text, readMounts(text), ['/srv/shared']))
  })
  it('a wider root named since: the folder is mounted from that one', () => {
    const text = withMounts(compose(), [at('/srv/shared/a')], ['/srv/shared/a'])
    for (const roots of [['/srv/shared', '/srv/shared/a'], ['/srv/shared/a', '/srv/shared']]) expect(theirs(withMounts(text, readMounts(text), roots))).toEqual([entry('/srv/shared', 'a', '/mnt/x', true)])
  })
  it('a wider root with another name of the Windows folder: the mount keeps the name it was added by', () => {
    const wide = '/run/desktop/mnt/host/c/Work', m = at('/host_mnt/c/Work/App')
    const text = withMounts(compose(), [m], [wide])
    expect(theirs(text)).toEqual([entry(wide, 'App', '/mnt/x', true)])
    expect(readMounts(text, [wide])).toEqual([m])
    expect(withMounts(text, readMounts(text, [wide]), [wide])).toBe(text)
  })
  it('the mounts are shown, not what the label says of them', () => {
    const text = withMounts(compose(), [at('/srv/shared/a'), at('/srv/shared/b', '/mnt/b')])
    const label = (l: unknown) => (d: Doc) => { d.services.sandbox.labels[MOUNTS_LABEL] = JSON.stringify(l) }
    // Another folder, another mode, one that is not mounted, none at all
    expect(readMounts(edit(text, label([at('/srv/shared/zzz', '/mnt/x', false), at('/srv/shared/b', '/mnt/b'), at('/srv/shared/c', '/mnt/c')])), ROOTS)).toEqual([at('/srv/shared/a'), at('/srv/shared/b', '/mnt/b')])
    expect(readMounts(edit(text, d => { delete d.services.sandbox.labels[MOUNTS_LABEL] }), ROOTS)).toEqual([at('/srv/shared/a'), at('/srv/shared/b', '/mnt/b')])
    // Its root is not known here, and the label names another: only the volume can be named
    const key = entry('/srv/shared', '', '', true).source
    const strange = readMounts(edit(text, label([at('/srv/other/a')])), ['/data'])
    expect(strange).toEqual([at(`/?${key}/a`), at(`/?${key}/b`, '/mnt/b')])
    expect(theirs(withMounts(edit(text, label([])), [strange[1]], ['/data']))).toEqual([entry('/srv/shared', 'b', '/mnt/b', true)])
    // A bind too: its source
    const bind = edit(withOldMounts(compose(), [at('/srv/shared/a')]), label([at('/srv/shared/zzz')]))
    expect(readMounts(bind)).toEqual([at('/srv/shared/a')])
    expect(ownTargets(text)).toEqual(ownTargets(compose()))
  })
  it('copyMounts: into another file of the sandbox, as they are there', () => {
    const from = withMounts(withOldMounts(compose(), [at('/srv/shared/old', '/mnt/old')]), [at('/srv/shared/old', '/mnt/old'), at('/data/projects', '/mnt/p')])
    const into = withMounts(compose(), [at('/srv/shared/gone')])
    expect(yaml.load(copyMounts(into, from))).toEqual(yaml.load(from))
  })
  it("the disk measurement does not count them as the sandbox's volumes", () => {
    expect(diskPaths(withMounts(compose(), [at('/srv/shared')]))).toEqual(diskPaths(compose()))
  })
  it("Docker's words about a folder that is not there, or behind a link that leads out: said with the folder", () => {
    const text = withMounts(compose(), [at('/srv/shared/a/b'), at('/srv/shared/c', '/mnt/c')])
    const v = `/var/lib/docker/volumes/${hostRootVolume('p9m', '/srv/shared')}/_data`
    const gone = `Error response from daemon: cannot access path ${v}/a/b: lstat ${v}/a: no such file or directory`
    expect(hostFolderWords(gone, text)).toBe('the host folder /srv/shared/a/b does not exist, or is behind a link that leads out of /srv/shared')
    // The root itself is no link's doing
    expect(hostFolderWords(`failed to mount local volume: mount /srv/shared:${v}, flags: 0x1000: no such file or directory`, withMounts(compose(), [at('/srv/shared')]))).toBe('the host folder /srv/shared does not exist')
    for (const loop of ['too many links', 'too many levels of symbolic links']) expect(hostFolderWords(`cannot access path ${v}/a/b: ${loop}`, text)).toMatch(/^the host folder \/srv\/shared\/a\/b is behind links that lead in a circle/)
    // Its root left the list, and docker-filter removed the volume: no hash for the admin to look up
    const [name] = v.match(/p9m_host_\w+/)!
    for (const w of [`external volume "${name}" not found`, `refused: HostConfig.Mounts[0] (rule: volume of a folder that is not in HOST_MOUNT_ROOTS) ${name}`]) {
      const s = hostFolderWords(w, text)!
      expect(s).toMatch(/\/srv\/shared\/a\/b, \/srv\/shared\/c.*HOST_MOUNT_ROOTS/)
      expect(s).not.toContain(name)
    }
    const out = `Error response from daemon: path concatenation escapes the base directory, base: ${v}, subpath: c`
    expect(hostFolderWords(out, text)).toMatch(/^the host folder \/srv\/shared\/c is behind a link that leads out of \/srv\/shared.*HOST_MOUNT_ROOTS/)
    for (const other of ['no space left on device', gone.replace(/p9m_host_\w+/g, 'p9m_sandboxes')]) expect(hostFolderWords(other, text)).toBeNull()
  })
})

describe('a sandbox made since 0.26, whose own files are subpaths too', () => {
  const made = () => yaml.dump({ ...RUNTIME.docker_compose as object, volumes: { ...(RUNTIME.docker_compose as { volumes: object }).volumes, p9m_files: { external: true, name: 'p9m_sandboxes' } } }, { lineWidth: -1 })
    .split('${sandbox_path}').join('admin/p9m-shop').split('${name}').join('p9m-shop')
  const a = { host: '/srv/shared/a', target: '/mnt/a', readonly: false }

  it('ownTargets: the same as for one with binds, with a host folder or without', () => {
    expect(ownTargets(made()).sort()).toEqual(ownTargets(compose()).sort())
    expect(ownTargets(withMounts(made(), [a])).sort()).toEqual(ownTargets(compose()).sort())
    expect(readMounts(made())).toEqual([])
  })
  it('validateMount: refused over its own files, taken beside them', () => {
    for (const target of ['/inner', '/certs', '/certs/server/a', '/root/x', '/var/lib/docker']) expect(validateMount({ host: '/srv/shared', target }, ctx([], made())), target).toMatch(/own mount/)
    expect(validateMount({ host: a.host, target: a.target }, ctx([], made()))).toEqual(a)
  })
  it('setMounts: added beside its files, taken away again without a trace; refused by Docker, the file is as it was', async () => {
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-made-')), 'docker-compose.yml'), before = made()
    fs.writeFileSync(f, before)
    const deps = { composePath: () => f, recreate: vi.fn(async () => {}), ownFolders: async () => [] }
    {
      expect(await setMounts('p9m-shop', 'running', [a], deps)).toEqual([a])
      const doc = yaml.load(fs.readFileSync(f, 'utf8')) as { services: { sandbox: { volumes: unknown[] } }; volumes: Record<string, unknown> }
      expect(doc.services.sandbox.volumes).toEqual([...(yaml.load(before) as typeof doc).services.sandbox.volumes, entry('/srv/shared', 'a', '/mnt/a', false)])
      expect(doc.volumes.p9m_files).toEqual({ external: true, name: 'p9m_sandboxes' })
      expect(await setMounts('p9m-shop', 'running', [], deps)).toEqual([])
      expect(yaml.load(fs.readFileSync(f, 'utf8'))).toEqual(yaml.load(before))
      fs.writeFileSync(f, before)
      await expect(setMounts('p9m-shop', 'running', [a], { ...deps, recreate: vi.fn().mockRejectedValueOnce(new Error('no')).mockResolvedValueOnce(undefined) })).rejects.toMatchObject({ status: 409 })
      expect(fs.readFileSync(f, 'utf8')).toBe(before)
    }
  })
})

describe('setMounts', () => {
  const file = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-mounts-'))
    fs.writeFileSync(`${dir}/docker-compose.yml`, compose())
    return `${dir}/docker-compose.yml`
  }
  const m1 = { host: '/srv/shared', target: '/mnt/shared', readonly: false }
  const ownFolders = async () => [{ path: '/srv/p9m', what: "Purgatorium's own folder" }]

  it('writes the compose file and recreates the sandbox container: started if it was running, else left stopped', async () => {
    for (const [status, start] of [['running', true], ['exited', false], ['created', false]] as const) {
      const f = file()
      const recreate = vi.fn(async () => {})
      expect(await setMounts('p9m-shop', status, [m1], { composePath: () => f, recreate, ownFolders })).toEqual([m1])
      expect(recreate).toHaveBeenCalledWith(f, start)
      expect(mountsOf('p9m-shop', f)).toEqual([m1])
    }
  })
  // The container goes before the new one is made, and one still laid out as before 0.12.23 would be refused
  it('a sandbox whose containers could not be made again: nothing changes', async () => {
    for (const status of ['running', 'exited']) {
      const f = file(), before = fs.readFileSync(f, 'utf8')
      const recreate = vi.fn(async () => {})
      await expect(setMounts('p9m-internal', status, [m1], { composePath: () => f, recreate, ownFolders })).rejects.toThrow('could not be made again')
      expect(fs.readFileSync(f, 'utf8')).toBe(before)
      expect(recreate).not.toHaveBeenCalled()
    }
  })
  it('whose delete began while its folder was looked at: nothing is changed or started', async () => {
    const f = file(), before = fs.readFileSync(f, 'utf8'), recreate = vi.fn(async () => {})
    let done = () => {}, gone: Promise<string> | null = null
    const look = async () => { gone = removeOnce('p9m-shop', () => new Promise<string>(r => { done = () => r('') })); return RW }
    await expect(setMounts('p9m-shop', 'running', [m1], { composePath: () => f, recreate, ownFolders, look })).rejects.toThrow('is being deleted')
    done(); await gone
    expect(fs.readFileSync(f, 'utf8')).toBe(before); expect(recreate).not.toHaveBeenCalled()
  })
  it('deep sleep: only the file (it applies when the sandbox wakes)', async () => {
    const f = file()
    const recreate = vi.fn(async () => {})
    await setMounts('p9m-shop', 'deep_sleep', [m1], { composePath: () => f, recreate, ownFolders })
    expect(recreate).not.toHaveBeenCalled()
    expect(mountsOf('p9m-shop', f)).toEqual([m1])
  })
  it("Docker refuses (e.g. the host folder does not exist): the file as it was, the container brought back, Docker's words in the error", async () => {
    const f = file()
    const before = fs.readFileSync(f, 'utf8')
    const recreate = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('Command failed: docker compose up'), { stderr: 'Error response from daemon: invalid mount config for type "bind": bind source path does not exist: /srv/shared\n' }))
      .mockResolvedValueOnce(undefined)
    await expect(setMounts('p9m-shop', 'running', [m1], { composePath: () => f, recreate, ownFolders })).rejects.toThrow(/bind source path does not exist: \/srv\/shared/)
    expect(fs.readFileSync(f, 'utf8')).toBe(before)
    expect(recreate).toHaveBeenCalledTimes(2)
    expect(recreate).toHaveBeenLastCalledWith(f, true)
  })
  it('neither the new container nor the old one can be made: says that the sandbox is in deep sleep, not that nothing changed', async () => {
    const f = file(), before = fs.readFileSync(f, 'utf8')
    const twice = () => vi.fn().mockRejectedValueOnce(new Error('first no')).mockRejectedValueOnce(new Error('second no'))
    const set = (after: () => Promise<string>) => setMounts('p9m-shop', 'running', [m1], { composePath: () => f, recreate: twice(), ownFolders, statusOf: after }).catch((e: Error) => e)
    const gone = await set(async () => 'deep_sleep')
    expect(gone).toMatchObject({ status: 409, message: expect.stringMatching(/first no.*second no.*now in deep sleep/s) })
    expect((gone as Error).message).not.toContain('nothing changed')
    // Its container is there (it did not start), or Docker does not say
    for (const after of [async () => 'exited', async () => { throw new Error('no Docker') }]) {
      const m = (await set(after) as Error).message
      expect(m).not.toMatch(/nothing changed|deep sleep/)
      expect(m).toContain('second no')
    }
    expect(fs.readFileSync(f, 'utf8')).toBe(before)
  })
  /** The look at a folder that Docker cannot mount */
  const missing = (host: string) => {
    const v = `/var/lib/docker/volumes/${hostRootVolume('p9m', '/srv/shared')}/_data`, sub = host.slice('/srv/shared/'.length)
    return Object.assign(new Error('Command failed: docker run'), { stderr: `docker: Error response from daemon: cannot access path ${v}/${sub}: lstat ${v}/${sub}: no such file or directory` })
  }
  const lookWithout = (...gone: string[]) => async (host: string) => { if (gone.includes(host)) throw missing(host); return RW }
  const x = { host: '/srv/shared/x', target: '/mnt/x', readonly: false }, y = { host: '/srv/shared/y', target: '/mnt/y', readonly: false }
  const having = (...mounts: HostMount[]) => { const f = file(); fs.writeFileSync(f, withMounts(compose(), mounts)); return f }

  it('a new folder is looked at before anything is changed, whatever the sandbox does: missing, or with a disk below it that would be left out', async () => {
    for (const status of ['running', 'exited', 'deep_sleep']) for (const [look, words] of [
      [lookWithout(x.host), /^the host folder \/srv\/shared\/x does not exist/], [async () => ({ options: [], below: ['/srv/shared/x/disk1'] }), /\/srv\/shared\/x\/disk1.*name \/srv\/shared\/x in HOST_MOUNT_ROOTS instead of \/srv\/shared/],
    ] as const) {
      const f = file(), before = fs.readFileSync(f, 'utf8'), recreate = vi.fn(async () => {})
      await expect(setMounts('p9m-shop', status, [x], { composePath: () => f, recreate, ownFolders, look })).rejects.toMatchObject({ status: 400, message: expect.stringMatching(words) })
      expect(fs.readFileSync(f, 'utf8')).toBe(before)
      expect(recreate).not.toHaveBeenCalled()
    }
  })
  it('one it has is gone: a running sandbox is not taken down, for another folder or without one; it is named, with the way out', async () => {
    for (const asked of [[x, y], [x]]) {
      const f = having(x, m1), before = fs.readFileSync(f, 'utf8'), recreate = vi.fn(async () => {})
      await expect(setMounts('p9m-shop', 'running', asked, { composePath: () => f, recreate, ownFolders, look: lookWithout(x.host) })).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/\/mnt\/x.*\/srv\/shared\/x does not exist.*unmount/) })
      expect(fs.readFileSync(f, 'utf8')).toBe(before)
      expect(recreate).not.toHaveBeenCalled()
    }
    // That one itself can go; and any while the sandbox does not run, so two of them are no trap
    const f = having(x, m1), g = having(x, y)
    expect(await setMounts('p9m-shop', 'running', [m1], { composePath: () => f, recreate: async () => {}, ownFolders, look: lookWithout(x.host) })).toEqual([m1])
    for (const status of ['exited', 'deep_sleep']) {
      fs.writeFileSync(g, withMounts(compose(), [x, y]))
      expect(await setMounts('p9m-shop', status, [y], { composePath: () => g, recreate: async () => {}, ownFolders, look: lookWithout(x.host, y.host) })).toEqual([y])
    }
  })
  describe('the root of some it has is not taken any more', () => {
    const inP = { host: '/data/projects/p', target: '/mnt/p', readonly: false }, inQ = { ...inP, host: '/data/projects/q', target: '/mnt/q' }
    /** Docker as docker-filter lets it be: no container, not even a stopped one, with a folder that no root holds */
    const docker = () => vi.fn(async (f: string) => { if (mountsOf('p9m-shop', f).some(m => m.host.startsWith('/srv/'))) throw new Error('docker-filter: refused') })
    beforeEach(() => { vi.stubEnv('HOST_MOUNT_ROOTS', '/data/projects,/srv') }) // /srv holds /srv/p9m
    it('another folder is added: refused before anything is changed, with what to unmount', async () => {
      for (const status of ['running', 'exited']) {
        const f = having(x, inP), before = fs.readFileSync(f, 'utf8'), recreate = docker()
        await expect(setMounts('p9m-shop', status, [x, inP, inQ], { composePath: () => f, recreate, ownFolders })).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/\/mnt\/x.*\/srv holds \/srv\/p9m.*unmount it first/) })
        expect(recreate).not.toHaveBeenCalled()
        expect(fs.readFileSync(f, 'utf8')).toBe(before)
      }
    })
    it('one is taken away: all of them go together, since no container is made with any; the rest stays', async () => {
      for (const status of ['running', 'exited']) for (const asked of [[y, inP], [x, y]]) {
        const f = having(x, y, inP)
        expect(await setMounts('p9m-shop', status, asked, { composePath: () => f, recreate: docker(), ownFolders })).toEqual(asked.filter(m => m === inP))
      }
    })
    it('in deep sleep there is no container to lose: only what is asked', async () => {
      const f = having(x, y, inP)
      expect(await setMounts('p9m-shop', 'deep_sleep', [y, inP], { composePath: () => f, recreate: docker(), ownFolders })).toEqual([y, inP])
    })
  })
  it("a root that holds Purgatorium's own folder: nothing below it is mounted, and what to name is said", async () => {
    vi.stubEnv('HOST_MOUNT_ROOTS', '/srv')
    const f = file()
    await expect(setMounts('p9m-shop', 'exited', [x], { composePath: () => f, recreate: async () => {}, ownFolders })).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/\/srv holds \/srv\/p9m.*name the folders themselves/) })
    expect(mountsOf('p9m-shop', f)).toEqual([])
  })
  describe("a folder with Purgatorium's own files", () => {
    const own1 = { host: '/srv', target: '/mnt/srv', readonly: true }, own2 = { host: '/srv/p9m/data', target: '/mnt/data', readonly: false }
    /** Docker as docker-filter lets it be: a container with one of those mounts is not made */
    const docker = () => vi.fn(async (f: string) => { if (mountsOf('p9m-shop', f).some(m => m.host !== m1.host)) throw new Error('docker-filter: refused') })
    const having = (mounts: HostMount[]) => { const f = file(); fs.writeFileSync(f, withMounts(fs.readFileSync(f, 'utf8'), mounts, ['/srv'])); return f }

    it('is not mounted: said before anything is done, whatever the sandbox does', async () => {
      for (const status of ['running', 'exited', 'deep_sleep']) for (const m of [own1, own2]) {
        const f = file(), before = fs.readFileSync(f, 'utf8'), recreate = docker()
        await expect(setMounts('p9m-shop', status, [m], { composePath: () => f, recreate, ownFolders })).rejects.toMatchObject({ status: 400, message: expect.stringContaining('/srv/p9m') })
        expect(fs.readFileSync(f, 'utf8')).toBe(before)
        expect(recreate).not.toHaveBeenCalled()
      }
    })
    it('mounted already: it is taken away, and the rest stays', async () => {
      for (const status of ['running', 'exited', 'deep_sleep']) {
        const f = having([m1, own1])
        expect(await setMounts('p9m-shop', status, [m1], { composePath: () => f, recreate: docker(), ownFolders })).toEqual([m1])
        expect(mountsOf('p9m-shop', f)).toEqual([m1])
      }
    })
    it('two of them: they go together, since no container is made with either', async () => {
      const f = having([own1, m1, own2])
      expect(await setMounts('p9m-shop', 'running', [m1, own2], { composePath: () => f, recreate: docker(), ownFolders })).toEqual([m1])
      expect(mountsOf('p9m-shop', f)).toEqual([m1])
    })
    it('another folder beside it: first unmount that one, and nothing was done', async () => {
      const f = having([own1]), recreate = docker()
      await expect(setMounts('p9m-shop', 'running', [own1, m1], { composePath: () => f, recreate, ownFolders })).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/\/mnt\/srv.*unmount/) })
      expect(mountsOf('p9m-shop', f)).toEqual([own1])
      expect(recreate).not.toHaveBeenCalled()
    })
    it('while Docker does not tell its folders nothing is mounted, but a mount can be taken away', async () => {
      const unknown = async () => { throw new Error('no Docker') }
      const f = having([m1])
      await expect(setMounts('p9m-shop', 'running', [m1, own1], { composePath: () => f, recreate: docker(), ownFolders: unknown })).rejects.toThrow('no Docker')
      expect(await setMounts('p9m-shop', 'running', [], { composePath: () => f, recreate: docker(), ownFolders: unknown })).toEqual([])
    })
  })
  it('mountsOf: none for a sandbox without a readable compose file', () => {
    expect(mountsOf('p9m-none', '/nonexistent/docker-compose.yml')).toEqual([])
  })
})

describe('qemu sandboxes: host mounts under the guest root', () => {
  // The runtime's guest root is /vm/rootfs in the container: the bind goes there, the mount stays /data for everything else
  const QEMU = yaml.load(fs.readFileSync(path.join(__dirname, '..', '..', 'runtimes', 'qemu.yaml'), 'utf8')) as { docker_compose: unknown }
  const qemuCompose = () => asBinds(yaml.dump(QEMU.docker_compose, { lineWidth: -1 }).split('${runtime_name}').join('qemu')).split('${name}').join('p9m-shop')
  type Bind = { type: string; source: string; target: string; read_only: boolean }
  const binds = (text: string) => (yaml.load(text) as { services: { sandbox: { volumes: Array<string | Bind> } } }).services.sandbox.volumes.filter((v): v is Bind => typeof v === 'object')
  const mount = { host: '/srv/shared/a', target: '/data', readonly: true }

  it('guestRootOf: the label, empty without it', () => {
    expect(guestRootOf(qemuCompose())).toBe('/vm/rootfs')
    expect(guestRootOf(compose())).toBe('')
    expect(guestRootOf('not: [valid')).toBe('')
  })
  it('withMounts mounts at /vm/rootfs/data; readMounts gives /data back', () => {
    const out = withMounts(qemuCompose(), [mount])
    expect(binds(out)).toEqual([entry('/srv/shared', 'a', '/vm/rootfs/data', true)])
    expect(readMounts(out)).toEqual([mount])
  })
  it('taking a mount away removes its bind and keeps the runtime volumes', () => {
    const own = ownTargets(qemuCompose())
    const out = withMounts(withMounts(qemuCompose(), [mount]), [])
    expect(binds(out)).toEqual([])
    expect(ownTargets(out)).toEqual(own)
    expect(readMounts(out)).toEqual([])
  })
  it('ownTargets: guest paths, and not the host mounts', () => {
    const own = ownTargets(withMounts(qemuCompose(), [mount]))
    expect(own).toEqual(expect.arrayContaining(['/var/lib/docker', '/root', '/opt', '/certs/server', '/etc/ssh/host-keys']))
    expect(own).not.toContain('/data')
    expect(own.some(t => t.startsWith('/vm'))).toBe(false)
  })
  it('a new mount is checked against the guest paths', () => {
    const own = ownTargets(qemuCompose())
    expect(validateMount({ host: '/srv/shared/a', target: '/root/x' }, { roots: ['/srv/shared'], existing: [], own })).toMatch("overlaps the sandbox's own mount /root")
    expect(validateMount({ host: '/srv/shared/a', target: '/data' }, { roots: ['/srv/shared'], existing: [], own })).toEqual({ host: '/srv/shared/a', target: '/data', readonly: false })
  })
  it('read-write on a nosuid,nodev host mount: at its guest path', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-qemu-mounts-'))
    const f = `${dir}/docker-compose.yml`
    fs.writeFileSync(f, qemuCompose())
    const recreate = vi.fn(async () => {})
    const result = await addMount('p9m-shop', 'running', { host: '/srv/shared/a', target: '/data' }, { env: { HOST_MOUNT_ROOTS: '/srv/shared' }, composePath: () => f, recreate })
    expect(result).toEqual([{ host: '/srv/shared/a', target: '/data', readonly: false }])
    expect(binds(fs.readFileSync(f, 'utf8'))[0].target).toBe('/vm/rootfs/data')
  })
})

describe('addMount: a read-write host folder, whatever the runtime', () => {
  // Programs in the sandbox could get rights on the host through it: only a nosuid,nodev host mount is taken
  const runtimeText = (file: string, label: string) => {
    const r = yaml.load(fs.readFileSync(path.join(__dirname, '..', '..', 'runtimes', `${file}.yaml`), 'utf8')) as { docker_compose: unknown }
    return asBinds(yaml.dump(r.docker_compose, { lineWidth: -1 }).split('${runtime_name}').join(label)).split('${name}').join('p9m-shop')
  }
  /** The shipped ones, one an operator wrote, a label nobody knows, an empty one and none */
  const RUNTIMES: [string, () => string][] = [
    ...['sysbox', 'sysbox-vm', 'kata', 'qemu', 'gvisor'].map((r): [string, () => string] => [r, () => runtimeText(r, r)]),
    ["an operator's own", () => runtimeText('sysbox', 'my-runtime')],
    ['unknown', () => runtimeText('sysbox', 'no-such-runtime')],
    ['an empty label', () => runtimeText('sysbox', '')],
    ['no label', () => { const doc = yaml.load(compose()) as { services: { sandbox: { labels: Record<string, string> } } }; delete doc.services.sandbox.labels['p9m.runtime']; return yaml.dump(doc) }],
  ]
  const kataCompose = () => runtimeText('kata', 'kata')
  const file = (text: string) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-rw-mounts-'))
    fs.writeFileSync(`${dir}/docker-compose.yml`, text)
    return `${dir}/docker-compose.yml`
  }
  const env = { HOST_MOUNT_ROOTS: '/srv/shared' }
  const rw = { host: '/srv/shared/a', target: '/mnt/a' }
  const run = (text: string, input: unknown, options: string[]) => {
    const f = file(text)
    const look = vi.fn(async () => ({ options, below: [] }))
    const recreate = vi.fn(async () => {})
    return { f, look, recreate, result: addMount('p9m-shop', 'running', input, { env, composePath: () => f, recreate, look }) }
  }
  const REFUSED = 'A sandbox gets a read-write host folder only where the host mounts it nosuid,nodev; mount it read-only, or mount it so on the host'
  beforeEach(() => { host.desktop = false })
  afterEach(() => { host.desktop = false })

  describe.each(RUNTIMES)('%s', (_runtime, text) => {
    it('on a host mount without nosuid and nodev: refused, nothing written', async () => {
      const { result, recreate, look, f } = run(text(), rw, ['rw', 'relatime'])
      await expect(result).rejects.toThrow(REFUSED)
      await expect(result).rejects.toMatchObject({ status: 400 })
      await expect(result).rejects.toBeInstanceOf(MountError)
      expect(look).toHaveBeenCalledWith('/srv/shared/a', '/srv/shared', 'p9m')
      expect(recreate).not.toHaveBeenCalled()
      expect(mountsOf('p9m-shop', f)).toEqual([])
    })
    it('on a nosuid,nodev host mount: added; read-only: added anywhere', async () => {
      expect(await run(text(), rw, ['rw', 'nosuid', 'nodev']).result).toEqual([{ ...rw, readonly: false }])
      expect(await run(text(), { ...rw, readonly: true }, ['rw']).result).toEqual([{ ...rw, readonly: true }])
    })
    it('on Docker Desktop: added whatever the host mount flags are; where Docker cannot say: refused', async () => {
      host.desktop = true
      expect(await run(text(), rw, ['rw']).result).toEqual([{ ...rw, readonly: false }])
      host.desktop = new Error('Docker did not say what host this is')
      await expect(run(text(), rw, ['rw']).result).rejects.toThrow(REFUSED)
    })
  })

  it.each(['nosuid', 'nodev'])('both flags are needed: %s alone is refused', async flag => {
    await expect(run(compose(), rw, ['rw', flag]).result).rejects.toThrow(REFUSED)
  })
  it('the read-write mounts it has already do not count again, also when one is taken away; a read-only one made read-write does', async () => {
    const f = file(withMounts(compose(), [{ ...rw, readonly: false }, { host: '/srv/shared/b', target: '/mnt/b', readonly: false }]))
    const deps = { composePath: () => f, recreate: async () => {}, look: async () => ({ options: ['rw'], below: [] }) }
    expect(await setMounts('p9m-shop', 'running', [{ ...rw, readonly: false }], deps)).toHaveLength(1)
    fs.writeFileSync(f, withMounts(compose(), [{ ...rw, readonly: true }]))
    await expect(setMounts('p9m-shop', 'running', [{ ...rw, readonly: false }], deps)).rejects.toThrow(REFUSED)
  })
  it('what is written into its compose file while the host is asked stays', async () => {
    const f = file(kataCompose())
    const look = async () => { fs.writeFileSync(f, fs.readFileSync(f, 'utf8') + '\nx-since: kept\n'); return { options: ['nosuid', 'nodev'], below: [] } }
    await setMounts('p9m-shop', 'running', [{ ...rw, readonly: false }], { composePath: () => f, recreate: async () => {}, look })
    expect(yaml.load(fs.readFileSync(f, 'utf8'))).toMatchObject({ 'x-since': 'kept' })
    expect(mountsOf('p9m-shop', f)).toHaveLength(1)
  })
  it('fails closed: if the host mount options cannot be read, nothing is added or recreated', async () => {
    const f = file(kataCompose())
    const recreate = vi.fn(async () => {})
    await expect(addMount('p9m-shop', 'running', rw, { env, composePath: () => f, recreate, look: async () => { throw new Error('docker unavailable') } })).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/could not read the mount options of \/srv\/shared\/a.*docker unavailable/) })
    expect(recreate).not.toHaveBeenCalled()
    expect(mountsOf('p9m-shop', f)).toEqual([])
  })
  it("says what Docker said when the host folder is missing, as a MountError", async () => {
    const f = file(kataCompose())
    const recreate = vi.fn(async () => {})
    const missing = Object.assign(new Error('Command failed: docker run'), { stderr: `docker: Error response from daemon: cannot access path /var/lib/docker/volumes/${hostRootVolume('p9m', '/srv/shared')}/_data/a: no such file or directory` })
    const err = await addMount('p9m-shop', 'running', rw, { env, composePath: () => f, recreate, look: async () => { throw missing } }).catch(e => e)
    expect(err).toBeInstanceOf(MountError)
    expect(err.message).toContain('/srv/shared/a does not exist')
    expect(err.message).not.toContain('Command failed')
    expect(recreate).not.toHaveBeenCalled()
  })
  it('a whole root with a disk below that lacks the options: refused, the disk named', async () => {
    const f = file(compose())
    const look = async () => ({ options: ['rw', 'nosuid', 'nodev'], below: [], bare: ['/srv/shared/disk'] })
    await expect(setMounts('p9m-shop', 'running', [{ ...rw, host: '/srv/shared', readonly: false }], { composePath: () => f, recreate: async () => {}, look })).rejects.toThrow(`${REFUSED} (/srv/shared/disk is not; a change counts once no running sandbox has a folder of /srv/shared)`)
  })
  it("a runtime file's own mount of a root, there before, does not count when another is added", async () => {
    const doc = yaml.load(compose()) as { services: Record<string, { volumes?: unknown[] }>; volumes?: Record<string, unknown> }
    doc.services.frps.volumes = [...(doc.services.frps.volumes ?? []), { type: 'volume', source: 'own', target: '/mnt/own', volume: { nocopy: true } }]
    doc.volumes = { ...doc.volumes, own: { external: true, name: hostRootVolume('p9m', '/srv/shared') } }
    const f = file(yaml.dump(doc, { lineWidth: -1 }))
    const look = vi.fn(async () => ({ options: ['rw', 'nosuid', 'nodev'], below: [] }))
    expect(await setMounts('p9m-shop', 'running', [{ ...rw, readonly: false }], { composePath: () => f, recreate: async () => {}, look })).toHaveLength(1)
    expect(look).not.toHaveBeenCalledWith('/srv/shared', '/srv/shared', 'p9m')
  })
})
