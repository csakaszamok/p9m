import { describe, it, expect, vi } from 'vitest'
import { promisify } from 'node:util'

const calls: unknown[][] = []
/** What the folder's container says instead, and what the look at its links prints */
let gone = '', links = ''
const MOUNTINFO = [
  '700 600 0:50 / / rw,relatime - overlay overlay rw',
  '701 700 8:1 /srv/media/a\\040b /m ro,nosuid,nodev,relatime - ext4 /dev/sda1 rw',
  '702 700 8:1 /srv/media /r ro,relatime - ext4 /dev/sda1 rw',
  '703 702 8:17 / /r/a\\040b/disk1 ro,relatime - ext4 /dev/sdb1 rw',
  '704 702 8:33 / /r/other/disk2 ro,relatime - ext4 /dev/sdc1 rw',
].join('\n')
vi.mock('node:child_process', async importOriginal => {
  const execFile = (() => {}) as unknown as Record<symbol, unknown>
  execFile[promisify.custom] = async (...args: unknown[]) => { calls.push(args)
    if ((args[1] as string[]).includes('-c')) return { stdout: links, stderr: '' }
    if (gone) throw Object.assign(new Error('Command failed'), { stderr: gone })
    return { stdout: MOUNTINFO, stderr: '' } }
  return { ...(await importOriginal<object>()), execFile }
})

import yaml from 'js-yaml'
import { hostRootVolume } from '../../../services/dockerFilter/volumeNames'
import { isHelperCommand } from '../../../services/helperCommands'
import { brokenMounts, noRootWords, leadsOut, lookAtFolder, lookOf, rememberLooks, type FolderLook } from '../../../services/executor/hostFolders'
import { withMounts, type HostMount } from '../../../services/hostMounts'

const V = (root: string) => `type=volume,src=${hostRootVolume('p9m', root)}`

describe('lookAtFolder: a container of its own mounts the folder as the sandbox would', () => {
  it("the folder as a subpath, and its root whole, which shows the disks below it; read-only, with a timeout", async () => {
    expect(await lookAtFolder('/srv/media/a b', '/srv/media', 'p9m')).toEqual({ options: ['ro', 'nosuid', 'nodev', 'relatime'], below: ['/srv/media/a b/disk1'] })
    expect(calls[0]).toEqual(['docker', ['run', '--rm', '--label', 'p9m.helper=mount-options', '--network', 'none',
      '--mount', `${V('/srv/media')},dst=/m,readonly,volume-nocopy,volume-subpath=a b`, '--mount', `${V('/srv/media')},dst=/r,readonly,volume-nocopy`,
      'ghcr.io/csakaszamok/alpine:3.22', 'cat', '/proc/self/mountinfo'], { timeout: 60_000 }])
  })
  it('a root is mounted whole, with its disks: one mount', async () => {
    calls.length = 0
    expect((await lookAtFolder('/srv/media', '/srv/media', 'p9m')).below).toEqual([])
    expect((calls[0][1] as string[]).filter(a => a.startsWith('type='))).toEqual([`${V('/srv/media')},dst=/m,readonly,volume-nocopy`])
  })
})

describe('a folder Docker does not find: gone, or behind a relative link that leads out', () => {
  const at = `/var/lib/docker/volumes/${hostRootVolume('p9m', '/srv/media')}/_data/a/b`
  it('is asked of the links on the way, in the root alone, by a command docker-filter knows', async () => {
    gone = `lstat ${at}: no such file or directory`; calls.length = 0
    try {
      links = '\n../../data/b\n'
      await expect(lookAtFolder('/srv/media/a/b', '/srv/media', 'p9m')).rejects.toThrow(/escapes the base directory/)
      const args = calls[1][1] as string[], image = args.indexOf('ghcr.io/csakaszamok/alpine:3.22')
      expect(args.filter(a => a.startsWith('type='))).toEqual([`${V('/srv/media')},dst=/r,readonly,volume-nocopy`])
      expect(args.slice(-2)).toEqual(['a', 'a/b'])
      expect(isHelperCommand('mount-options', { entrypoint: null, cmd: args.slice(image + 1) })).toBe(true)
      links = '\nc\n'
      await expect(lookAtFolder('/srv/media/a/b', '/srv/media', 'p9m')).rejects.toMatchObject({ stderr: gone })
    } finally { gone = ''; links = '' }
  })
  it('leadsOut: by where the first of them ends up', () => {
    expect(leadsOut(['a', 'a/b'], ['', '../x'])).toBe(false)
    expect(leadsOut(['a', 'a/b'], ['', '../../x'])).toBe(true)
    expect(leadsOut(['a'], ['/etc'])).toBe(true)
    expect(leadsOut(['a', 'a/b'], ['', ''])).toBe(false)
  })
})

describe('lookOf: the mounts of that container', () => {
  const line = (dev: string, root: string, at: string) => `1 1 ${dev} ${root} ${at} ro,relatime shared:1 - ext4 /dev/x rw`
  const below = (sub: string, ...lines: string[]) => lookOf(lines.join('\n'), '/srv', sub).below
  it('a disk below it, however deep; not one beside it, nor the folder being one itself', () => {
    expect(below('media', line('8:1', '/srv/media', '/m'), line('8:1', '/srv', '/r'), line('8:2', '/', '/r/media/a/b'), line('8:3', '/', '/r/media2'), line('8:4', '/', '/r/x'))).toEqual(['/srv/media/a/b'])
    expect(below('media', line('8:2', '/', '/m'), line('8:1', '/srv', '/r'), line('8:2', '/', '/r/media'))).toEqual([])
    expect(below('media', line('8:2', '/', '/m'), line('8:1', '/srv', '/r'), line('8:2', '/', '/r/media'), line('8:3', '/', '/r/media/d'))).toEqual(['/srv/media/d'])
  })
  it('behind a link that stays inside the root: the disks below where it leads', () => {
    expect(below('link', line('8:1', '/srv/media', '/m'), line('8:1', '/srv', '/r'), line('8:2', '/', '/r/media/d'))).toEqual(['/srv/link/d'])
    // The root is the disk's own top
    expect(below('link/x', line('8:1', '/media/x', '/m'), line('8:1', '/', '/r'), line('8:2', '/', '/r/media/x/d'))).toEqual(['/srv/link/x/d'])
  })
})

describe('rememberLooks: for the many sandboxes of one round', () => {
  const words = (stderr: string, more: object = {}) => Object.assign(new Error('Command failed'), { stderr, ...more })
  it('a folder is looked at once, until the look is old; another one by itself', async () => {
    let now = 0
    const ask = vi.fn(async (): Promise<FolderLook> => ({ options: [], below: [] })), look = rememberLooks(ask, () => now)
    await Promise.all([look('/srv/a', '/srv', 'p9m'), look('/srv/a', '/srv', 'p9m')])
    await look('/srv/b', '/srv', 'p9m')
    expect(ask).toHaveBeenCalledTimes(2)
    now = 5 * 60_000
    await look('/srv/a', '/srv', 'p9m')
    expect(ask).toHaveBeenCalledTimes(3)
  })
  it('an image that cannot be had, or a pull that hangs, costs its time once; a folder that is gone says nothing of the others', async () => {
    // Node's words for one it killed hold the whole command, with the volume's name
    const killed = Object.assign(new Error(`Command failed: docker run --mount type=volume,src=${hostRootVolume('p9m', '/srv')},dst=/m`), { stderr: '', killed: true })
    for (const err of [words('Unable to find image'), killed]) {
      const ask = vi.fn(async () => { throw err }), look = rememberLooks(ask)
      for (const f of ['/srv/a', '/srv/b', '/srv/c']) await expect(look(f, '/srv', 'p9m')).rejects.toBe(err)
      expect(ask).toHaveBeenCalledTimes(1)
    }
    const ask = vi.fn(async () => { throw words(`lstat /var/lib/docker/volumes/${hostRootVolume('p9m', '/srv')}/_data/a: no such file or directory`) }), look = rememberLooks(ask)
    for (const f of ['/srv/a', '/srv/b', '/srv/a']) await expect(look(f, '/srv', 'p9m')).rejects.toThrow()
    expect(ask).toHaveBeenCalledTimes(2)
  })
})

describe('brokenMounts: what a container made from this file would not have', () => {
  const FILE = yaml.dump({ services: { sandbox: { image: 'x' } } })
  const at = (host: string, target = '/mnt/x'): HostMount => ({ host, target, readonly: true })
  const text = (hosts: string[], roots: string[]) => withMounts(FILE, hosts.map((h, i) => at(h, `/mnt/${i}`)), { stack: 'p9m', roots })
  const bind = (host: string) => yaml.dump({ services: { sandbox: { image: 'x', volumes: [{ type: 'bind', source: host, target: '/mnt/0', read_only: true }], labels: { 'p9m.mounts': JSON.stringify([at(host, '/mnt/0')]) } } } })
  const OWN = [{ path: '/srv/p9m', what: "Purgatorium's own folder" }]
  const fine: FolderLook = { options: [], below: [] }
  const said = (words: string) => async () => { throw Object.assign(new Error('Command failed'), { stderr: words }) }
  const broken = async (t: string, roots: string[], look: () => Promise<FolderLook> = async () => fine, enforce = true) =>
    (await brokenMounts(t, { stack: 'p9m', roots, own: OWN, enforce, look })).map(b => [b.mount.host, b.problem])

  it('all is well: none', async () => { expect(await broken(text(['/srv/media/a', '/srv/media'], ['/srv/media']), ['/srv/media'])).toEqual([]) })
  it('its root has left the list; another that holds the folder does not help, since the file names the volume', async () => {
    const t = text(['/srv/media/a'], ['/srv/media'])
    for (const roots of [[], ['/data'], ['/srv/media/a']]) expect(await broken(t, roots)).toEqual([['/srv/media/a', expect.stringMatching(/^the host folder \/srv\/media\/a is not at or under a folder of HOST_MOUNT_ROOTS/)]])
  })
  it("its root is not taken, since it holds Purgatorium's own folder: says so, and what to name", async () => {
    expect(await broken(text(['/srv/media'], ['/srv']), ['/srv'])).toEqual([['/srv/media', expect.stringMatching(/\/srv holds \/srv\/p9m.*name the folders themselves/)]])
  })
  it('a disk mounted below it would silently be missing: named, with the way out', async () => {
    const look = async () => ({ options: [], below: ['/srv/media/a/disk1'] })
    expect(await broken(text(['/srv/media/a'], ['/srv/media']), ['/srv/media'], look)).toEqual([['/srv/media/a', expect.stringMatching(/\/srv\/media\/a\/disk1.*name \/srv\/media\/a in HOST_MOUNT_ROOTS instead of \/srv\/media.*one by one/)]])
  })
  it('a folder whose own entry is inside a wider one: mounted from the wider one; a file that still names the other volume says so', async () => {
    const roots = ['/srv/media/a', '/srv/media'], looks: string[][] = []
    const look = async (host: string, root: string) => { looks.push([host, root]); return fine }
    const b = (t: string) => brokenMounts(t, { stack: 'p9m', roots, own: OWN, enforce: true, look })
    expect(await b(bind('/srv/media/a/x'))).toEqual([])
    expect(await b(text(['/srv/media/a/x'], ['/srv/media']))).toEqual([])
    expect(looks).toEqual([['/srv/media/a/x', '/srv/media'], ['/srv/media/a/x', '/srv/media']])
    const [old] = await b(text(['/srv/media/a/x'], ['/srv/media/a']))
    expect(old.problem).toMatch(/\/srv\/media\/a\/x is mounted from \/srv\/media of HOST_MOUNT_ROOTS now/)
    expect(old.problem).not.toMatch(/not at or under|not taken/)
  })
  it('noRootWords: the entry that is not taken, never one inside another', () => {
    const o = { roots: ['/srv', '/srv/media/a', '/srv/media'], own: OWN }
    expect(noRootWords('/srv/x', o)).toMatch(/\/srv holds \/srv\/p9m/)
    expect(noRootWords('/srv/media/a/x', o)).toMatch(/mounted from \/srv\/media of/)
    expect(noRootWords('/etc', o)).toMatch(/not at or under/)
  })
  it('Docker cannot mount it, or docker-filter refuses it', async () => {
    const t = text(['/srv/media/a'], ['/srv/media']), v = `/var/lib/docker/volumes/${hostRootVolume('p9m', '/srv/media')}/_data`
    expect(await broken(t, ['/srv/media'], said(`cannot access path ${v}/a: lstat ${v}/a: no such file or directory`))).toEqual([['/srv/media/a', 'the host folder /srv/media/a does not exist, or is behind a link that leads out of /srv/media']])
    expect(await broken(t, ['/srv/media'], said('refused: HostConfig.Mounts[0] (rule: volume points elsewhere)'))).toEqual([['/srv/media/a', expect.stringContaining('volume points elsewhere')]])
  })
  it('the look itself fails (no image, a hung Docker): no reason to refuse', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try { expect(await broken(text(['/srv/media/a'], ['/srv/media']), ['/srv/media'], said('Unable to find image'))).toEqual([])
      expect(await broken(text(['/srv/media/a'], ['/srv/media']), ['/srv/media'], said('pull access denied for alpine, repository does not exist or may require docker login'))).toEqual([]) } finally { warn.mockRestore() }
  })
  it('a bind of 0.25 is judged as the subpath it becomes: a link that leads out, and a disk below it, too', async () => {
    const gone = said(`lstat /var/lib/docker/volumes/${hostRootVolume('p9m', '/srv/media')}/_data/a: no such file or directory`), out = said('path concatenation escapes the base directory')
    expect(await broken(bind('/srv/media/a'), ['/srv/media'], gone)).toEqual([['/srv/media/a', expect.stringContaining('does not exist')]])
    expect(await broken(bind('/srv/media/a'), ['/srv/media'], out)).toEqual([['/srv/media/a', expect.stringMatching(/behind a link that leads out/)]])
    expect(await broken(bind('/srv/media/a'), ['/srv/media'], async () => ({ options: [], below: ['/srv/media/a/d'] }))).toEqual([['/srv/media/a', expect.stringContaining('/srv/media/a/d')]])
    expect(await broken(bind('/etc'), ['/srv/media'])).toHaveLength(1)
    // DOCKER_RULES=report or off: docker-filter lets it through
    expect(await broken(bind('/etc'), ['/srv/media'], undefined, false)).toEqual([])
  })
})

describe('lookOf: a root mounted whole, with the disks below it', () => {
  const at = (path: string, options: string, id = 701) => `${id} 700 8:1 / ${path} ${options} - ext4 /dev/sda1 rw`
  const root = at('/m', 'ro,nosuid,nodev')
  it('names those mounted without nosuid or nodev, by their host path', () => {
    const info = [root, at('/m/a\\040b', 'ro,relatime'), at('/m/nodev', 'ro,nodev'), at('/m/nosuid', 'ro,nosuid'), at('/m/fine', 'ro,nosuid,nodev'), at('/m/fine/deeper', 'ro')].join('\n')
    expect(lookOf(info, '/srv/shared', '').bare).toEqual(['/srv/shared/a b', '/srv/shared/nodev', '/srv/shared/nosuid', '/srv/shared/fine/deeper'])
  })
  it('of two mounted at one place the upper one counts; all as they should be: none', () => {
    expect(lookOf([root, at('/m/d', 'ro'), at('/m/d', 'ro,nosuid,nodev')].join('\n'), '/srv/shared', '')).toEqual({ options: ['ro', 'nosuid', 'nodev'], below: [] })
  })
  it('a folder below a root is a plain bind: only its own mount counts', () => {
    expect(lookOf([root, at('/m/disk1', 'ro')].join('\n'), '/srv/shared', 'team').bare).toBeUndefined()
  })
})
