import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import yaml from 'js-yaml'
import { inventory, STACK_VOLUMES } from '../../../services/local/inventory'
import { runtimeImages } from '../../../services/dockerFilter/images'
import { hostRootVolume } from '../../../services/dockerFilter/volumeNames'
import { run } from '../../../services/local/run'

const root = path.join(__dirname, '..', '..', '..')
let top: string, dir: string, said: string[]

const write = (file: string, content: string) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
  fs.writeFileSync(path.join(dir, file), content)
}
beforeEach(() => {
  top = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-inventory-'))
  dir = path.join(top, 'p9m'); said = []
  write('.env', 'COMPOSE_FILE=docker-compose.yml:docker-compose.local.yml\nBACKUP_REPOSITORY=\n')
  for (const d of ['opt/sandboxes', 'opt/archive']) fs.mkdirSync(path.join(dir, d), { recursive: true })
})
afterEach(() => fs.rmSync(top, { recursive: true, force: true }))

type Doc = { services: Record<string, Record<string, unknown>>; volumes: Record<string, unknown>; networks: Record<string, unknown> }
/** A sandbox's compose file as the create writes it from the runtime's text */
function composeOf(name: string, runtime = 'gvisor'): Doc {
  const text = fs.readFileSync(path.join(root, 'runtimes', `${runtime}.yaml`), 'utf8').replaceAll('${name}', name).replaceAll('${files_volume}', 'p9m_sandboxes')
    .replaceAll('${system_base}', `/var/lib/docker/volumes/p9m_base_${BASE}/_data`)
    .replaceAll('${system_dir}', `/var/lib/docker/volumes/${name}_system/_data`).replace(/(?<!\$)\$\{\w+\}/g, '1')
  return (yaml.load(text) as { docker_compose: Doc }).docker_compose
}
const BASE = `sha256.${'ab'.repeat(32)}.100000.100000`
const sandbox = (name: string, change: (doc: Doc) => void = () => {}, owner = 'admin', runtime = 'gvisor') => {
  const doc = composeOf(name, runtime)
  change(doc)
  write(`opt/sandboxes/${owner}/${name}/docker-compose.yml`, yaml.dump(doc))
}
const shipped = runtimeImages(path.join(root, 'runtimes'))
const look = () => inventory(dir, line => said.push(line), shipped)
/** Beside those that are always there */
const own = (volumes: string[]) => volumes.filter(v => !STACK_VOLUMES.includes(v))
const NONE = { sandboxes: 0, archives: 0, backups: false, prefix: 'p9m', projects: [], unreadable: [], unread: [], rootsUnread: false }
const VOLUMES = ['docker_data', 'sandbox_home', 'sandbox_opt', 'sandbox_root', 'sandbox_srv']
const of = (name: string) => VOLUMES.map(v => `${name}_${v}`)

describe('what an uninstall finds', () => {
  it('a fresh install: nothing of the user, and the stack\'s own volumes', () => {
    expect(look()).toEqual({ ...NONE, volumes: STACK_VOLUMES, networks: [], containers: [], images: expect.arrayContaining(shipped) })
    expect(said).toEqual([])
  })
  it('the list of the stack\'s volumes has each one of the compose files', () => {
    const named = ['docker-compose.yml', 'docker-compose.desktop.yml'].flatMap(f => {
      // compose's own tags (!override) are of no matter here
      const doc = yaml.load(fs.readFileSync(path.join(root, f), 'utf8').replace(/ !(override|reset)\b/g, '')) as { volumes: Record<string, { name?: string } | null> }
      return Object.entries(doc.volumes).map(([key, v]) => v?.name ?? `p9m_${key}`)
    })
    expect(named.length).toBeGreaterThan(15)
    expect(STACK_VOLUMES).toEqual(expect.arrayContaining([...named, 'p9m_sandboxes']))
  })

  it('the launcher\'s own list of them is the same: it needs one before the image is there', () => {
    const list = /^STACK_VOLUMES="([^"]*)"$/m.exec(fs.readFileSync(path.join(root, 'install.sh'), 'utf8'))![1].split(/\s+/)
    expect([...list].sort()).toEqual([...STACK_VOLUMES].sort())
    const windows = /^\$StackVolumes = @'\r?\n([^']*?)\r?\n'@ -split '\\s\+'$/m.exec(fs.readFileSync(path.join(root, 'install.ps1'), 'utf8'))![1].split(/\s+/)
    expect(windows).toEqual(list)
  })

  it('a sandbox by what its own file names, in deep sleep too', () => {
    sandbox('p9m-a1b2c3')
    expect(look()).toEqual({
      ...NONE, sandboxes: 1, projects: ['p9m-a1b2c3'],
      volumes: [...STACK_VOLUMES, ...of('p9m-a1b2c3')],
      networks: ['p9m-a1b2c3_default'],
      containers: ['p9m-a1b2c3', 'p9m-a1b2c3-dns', 'p9m-a1b2c3-frps', 'p9m-a1b2c3-socat'],
      images: expect.arrayContaining([expect.stringMatching(/^ghcr\.io\/csakaszamok\/foxglove:/), expect.stringMatching(/^coredns\/coredns:/)]),
    })
    expect(said).toEqual([])
  })
  it('its egress gateway too, and the networks of others are not its own', () => {
    sandbox('p9m-a1b2c3', d => {
      d.services.egress = { image: 'ghcr.io/csakaszamok/p9m-egress:0.2.0', container_name: 'p9m-a1b2c3-egress', networks: { default: {}, 'egress-net': {} } }
      d.networks['egress-net'] = { external: true }
    })
    expect(look().containers).toContain('p9m-a1b2c3-egress')
    expect(look().networks).toEqual(['p9m-a1b2c3_default'])
  })
  it('images: an older release\'s too, and never one that is not Purgatorium\'s', () => {
    sandbox('p9m-a1b2c3', d => { d.services.sandbox.image = 'ghcr.io/csakaszamok/foxglove:0.12.0-gvisor'; d.services.dns.image = 'my-own/devbox:1' })
    expect(look().images).toContain('ghcr.io/csakaszamok/foxglove:0.12.0-gvisor')
    expect(look().images).not.toContain('my-own/devbox:1')
  })
  it('the default network also where the file does not name it', () => {
    sandbox('p9m-a1b2c3', d => { d.networks = { 'traefik-net': { external: true } } })
    expect(look().networks).toEqual(['p9m-a1b2c3_default'])
  })
  it('all volumes of its compose project, whatever its runtime: by them the launcher finds a measurement left behind, which holds each', () => {
    const runtimes = fs.readdirSync(path.join(root, 'runtimes')).filter(f => f.endsWith('.yaml')).map(f => f.replace('.yaml', ''))
    expect(runtimes).toContain('sysbox-vm')
    for (const [i, runtime] of runtimes.entries()) {
      sandbox(`p9m-a1b2c${i}`, undefined, 'admin', runtime)
      const volumes = Object.entries(composeOf(`p9m-a1b2c${i}`, runtime).volumes).flatMap(([key, v]) => (v as { external?: unknown } | null)?.external ? [] : [(v as { name?: string } | null)?.name ?? `p9m-a1b2c${i}_${key}`])
      expect(volumes.length).toBeGreaterThan(0)
      expect(look().volumes).toEqual(expect.arrayContaining(volumes))
    }
  })
  it('host folders and bases only where a sandbox names them', () => {
    // Two installs' or an old one's: no file says a word of p9m_host_other
    sandbox('p9m-a1b2c3', d => { d.volumes.p9m_host_0a1b2c3d4e5f = { external: true, name: 'p9m_host_0a1b2c3d4e5f' } })
    // As the create adds its own volume of system folders (executor/systemBase.ts)
    sandbox('p9m-vm2345', d => { d.volumes.system = { labels: { 'p9m.system': 'p9m' } } }, 'admin', 'sysbox-vm')
    const found = look()
    expect(found.volumes.filter(v => /_(host|base)_/.test(v))).toEqual([`p9m_base_${BASE}`, 'p9m_host_0a1b2c3d4e5f'])
    expect(found.volumes).toEqual(expect.arrayContaining(['p9m-vm2345_system', 'p9m-vm2345_system_etc']))
    // It holds the system folders, and stands in no file
    expect(found.containers).toContain('p9m-vm2345-holder')
    expect(found.containers).not.toContain('p9m-a1b2c3-holder')
    expect(said).toEqual([])
  })
  it('the volume of each folder of HOST_MOUNT_ROOTS too, which is there without a sandbox', () => {
    write('.env', 'COMPOSE_FILE=docker-compose.yml:docker-compose.local.yml\nHOST_MOUNT_ROOTS=/home/me/a, /srv/shared/,no-path,/\n')
    expect(own(look().volumes)).toEqual([hostRootVolume('p9m', '/home/me/a'), hostRootVolume('p9m', '/srv/shared')].sort())
    expect(said).toEqual([])
  })
  it('HOST_MOUNT_ROOTS that cannot be read as compose reads it: said, and all the others are on the list', () => {
    write('.env', 'COMPOSE_FILE=docker-compose.yml:docker-compose.local.yml\nHOST_MOUNT_ROOTS=$HOME/shared\n')
    sandbox('p9m-a1b2c3')
    const found = look()
    expect(own(found.volumes)).toEqual(of('p9m-a1b2c3'))
    expect(found.rootsUnread).toBe(true)
    expect(said).toEqual([expect.stringContaining('HOST_MOUNT_ROOTS')])
  })
  it('those that are ready for nobody yet: their names, but not as a sandbox of the user', () => {
    sandbox('p9m-ready1', undefined, 'Pool')
    write('opt/sandboxes/Pool/p9m-ready1/pool.json', '{}')
    sandbox('p9m-given1', undefined, 'Pool')
    const found = look()
    expect(found.sandboxes).toBe(1)
    expect(own(found.volumes)).toEqual([...of('p9m-given1'), ...of('p9m-ready1')])
  })

  it('archived ones, with and without their owner\'s folder; a save of volumes is none', () => {
    for (const a of ['admin/p9m-a1b2c3-2026-12-26T10-00-00Z', 'anna@example.com/p9m-x1-2026-12-26T10-00-00Z', 'p9m-old-2026-01-01T10-00-00Z']) {
      write(`opt/archive/${a}/manifest.json`, '{}')
      write(`opt/archive/${a}/config/docker-compose.yml`, yaml.dump(composeOf('p9m-gone')))
    }
    write('opt/archive/admin/p9m-orphan-2026-12-26T10-00-00Z/manifest.json', '{}')
    const found = look()
    expect(found.archives).toBe(3)
    expect(own(found.volumes)).toEqual([])
    expect(said).toEqual([])
  })
  it('backups in a folder of this computer, and what is needed to read them; elsewhere they are not here', () => {
    write('.env', 'COMPOSE_FILE=docker-compose.yml:docker-compose.local.yml\nBACKUP_REPOSITORY=/mnt/disk/backups\n')
    expect(look().backups).toBe(true)
    expect(said.join('\n')).toContain('/mnt/disk/backups')
    expect(said.join('\n')).toContain('BACKUP_PASSWORD')
    said = []
    write('.env', 'COMPOSE_FILE=docker-compose.yml:docker-compose.local.yml\nBACKUP_REPOSITORY=s3:https://host/bucket\n')
    expect(look().backups).toBe(false)
    expect(said).toEqual([])
  })
})

/** A list of ten, each of ten of the one before: 10^depth words, if somebody writes it out */
const nested = (depth: number, end: string) => [`a0: &a0 [x]`, ...Array.from({ length: depth }, (_, i) => `a${i + 1}: &a${i + 1} [${Array(10).fill(`*a${i}`).join(', ')}]`), end, ''].join('\n')

describe('less rather than more', () => {
  it('a name in a file that is not the sandbox\'s own is left out, and said', () => {
    sandbox('p9m-a1b2c3', d => {
      Object.assign(d.volumes, {
        theirs: { external: true, name: 'my-photos' }, renamed: { name: 'nextcloud_data' }, wild: { name: 'p9m-a1b2c3_*' }, flag: { name: '-f' },
        host: { external: true, name: 'p9m_host_other' }, 'a b': null, other: { name: 'p9m-zzz_docker_data' },
      })
      d.services.sandbox.container_name = 'postgres'
      d.services.dns.container_name = 'p9m-a1b2c3-dns postgres'
      d.services.dns.image = '-f'
      d.networks.lan = { name: 'home' }
    })
    const found = look()
    expect(own(found.volumes)).toEqual(of('p9m-a1b2c3'))
    expect(found.containers).toEqual(['p9m-a1b2c3-frps', 'p9m-a1b2c3-socat'])
    expect(found.networks).toEqual(['p9m-a1b2c3_default'])
    expect(found.images).not.toContain('-f')
    for (const n of ['my-photos', 'nextcloud_data', 'p9m-a1b2c3_*', 'p9m_host_other', 'p9m-zzz_docker_data', 'postgres', 'home']) expect(said.join('\n'), n).toContain(n)
  })
  it.each([
    ['no compose file', (d: string) => fs.rmSync(`${d}/docker-compose.yml`)],
    ['no YAML', (d: string) => fs.writeFileSync(`${d}/docker-compose.yml`, 'services: [\n')],
    ['another form', (d: string) => fs.writeFileSync(`${d}/docker-compose.yml`, 'services: 5\nvolumes: [p9m-b2_docker_data]\nnetworks: no\n')],
    ['an empty file', (d: string) => fs.writeFileSync(`${d}/docker-compose.yml`, '')],
    ['larger than a compose file is', (d: string) => fs.appendFileSync(`${d}/docker-compose.yml`, `# ${'x'.repeat(300_000)}\n`)],
    ['a container_name that is no text', (d: string) => fs.writeFileSync(`${d}/docker-compose.yml`, 'services: { a: { container_name: { x: 1 } } }\n')],
    ['a volume\'s name that is no text', (d: string) => fs.writeFileSync(`${d}/docker-compose.yml`, 'services: {}\nvolumes: { a: { name: { toString: 1 } } }\n')],
    ['an outer volume\'s name that is no text', (d: string) => fs.writeFileSync(`${d}/docker-compose.yml`, 'services: {}\nvolumes: { a: { external: { name: [1] } } }\n')],
    ['a volume\'s options that are no text', (d: string) => fs.writeFileSync(`${d}/docker-compose.yml`, 'services: {}\nvolumes: { a: { driver_opts: { o: { toString: 1 } } } }\n')],
    ['a network\'s name that is no text', (d: string) => fs.writeFileSync(`${d}/docker-compose.yml`, 'services: {}\nnetworks: { a: { name: { toString: 1 } } }\n')],
    ['aliases in aliases', (d: string) => fs.writeFileSync(`${d}/docker-compose.yml`, nested(9, 'services: { a: { container_name: *a9 } }'))],
    ['more aliases than a compose file has', (d: string) => fs.writeFileSync(`${d}/docker-compose.yml`, `x: &x { a: 1 }\ny: [${Array(200).fill('*x').join(', ')}]\nservices: {}\n`)],
    ['a folder in its place', (d: string) => { fs.rmSync(`${d}/docker-compose.yml`); fs.mkdirSync(`${d}/docker-compose.yml`) }],
    ['a link in its place', (d: string) => { fs.renameSync(`${d}/docker-compose.yml`, `${d}/other.yml`); fs.symlinkSync('other.yml', `${d}/docker-compose.yml`) }],
  ])('%s: that sandbox counts, nothing of it is listed, it is said, and the others are', (what, spoil) => {
    sandbox('p9m-a1b2c3'); sandbox('p9m-b2')
    try { spoil(path.join(dir, 'opt/sandboxes/admin/p9m-b2')) } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EPERM') return // Windows without the right to make links
      throw err
    }
    const found = look()
    expect(found.sandboxes, what).toBe(2)
    expect(own(found.volumes)).toEqual(of('p9m-a1b2c3'))
    expect(found.networks).toEqual(['p9m-a1b2c3_default'])
    expect(found.containers.some(c => c.startsWith('p9m-b2'))).toBe(false)
    // The launcher looks for it in Docker by its name
    expect(found.projects).toEqual(['p9m-a1b2c3', 'p9m-b2'])
    expect(found.unreadable).toEqual(['p9m-b2'])
    expect(said).toHaveLength(1)
    expect(said[0]).toContain('p9m-b2')
  })
  it('a folder without this server\'s prefix is no sandbox: its file may name a project of the user\'s', () => {
    sandbox('nextcloud')
    const found = look()
    expect(found.sandboxes).toBe(0)
    expect(found.volumes).toEqual(STACK_VOLUMES)
    expect(found.containers).toEqual([])
    // What Docker has under that name is not removed, but nobody says either that nothing is left
    expect(found.projects).toEqual(['nextcloud'])
    expect(said.join()).toContain('nextcloud')
  })
  it('the name of one sandbox may go on in another one\'s: the sign after it counts', () => {
    sandbox('p9m-a1b2c3', d => {
      Object.assign(d.volumes, { next: { name: 'p9m-a1b2c3x_data' }, dash: { name: 'p9m-a1b2c3-x_data' } })
      d.networks.next = { name: 'p9m-a1b2c3x_default' }
      d.services.dns.container_name = 'p9m-a1b2c3x-dns'
    })
    const found = look()
    expect(own(found.volumes)).toEqual(of('p9m-a1b2c3'))
    expect(found.networks).toEqual(['p9m-a1b2c3_default'])
    expect(found.containers).toEqual(['p9m-a1b2c3', 'p9m-a1b2c3-frps', 'p9m-a1b2c3-socat'])
  })
  it('aliases in aliases do not hold it up', () => {
    sandbox('p9m-a1b2c3')
    write('opt/sandboxes/admin/p9m-b2/docker-compose.yml', nested(7, 'services: { a: { container_name: *a7, image: *a7, networks: *a7 } }\nvolumes: { v: { name: *a7 } }'))
    const start = Date.now()
    expect(look().unreadable).toEqual(['p9m-b2'])
    expect(Date.now() - start).toBeLessThan(1000)
  })
  it('a folder of sandboxes that is a link: said, on one line whatever its name', () => {
    sandbox('p9m-a1b2c3')
    fs.mkdirSync(path.join(top, 'elsewhere'))
    try { fs.symlinkSync(path.join(top, 'elsewhere'), path.join(dir, 'opt/sandboxes/anna\nVOLUME=p9m_photos'), 'junction') } catch { return }
    expect(look().unread).toEqual(['opt/sandboxes/anna?VOLUME=p9m_photos'])
    expect(look().projects).toEqual(['p9m-a1b2c3'])
  })
  it('a link in place of a sandbox: not followed, and its name is looked for', () => {
    sandbox('p9m-a1b2c3')
    fs.mkdirSync(path.join(top, 'elsewhere'))
    try { fs.symlinkSync(path.join(top, 'elsewhere'), path.join(dir, 'opt/sandboxes/admin/p9m-b2'), 'junction') } catch { return }
    const found = look()
    expect(found.projects).toEqual(['p9m-a1b2c3', 'p9m-b2'])
    expect(found.unreadable).toEqual(['p9m-b2'])
    expect(said.join()).toContain('p9m-b2')
  })
  it.each(['box', 'box # mine', ' = box', 'export', '"box"', "'box'"])('SANDBOX_PREFIX as docker compose reads it: %s', form => {
    const line = form === 'export' ? 'export SANDBOX_PREFIX=box' : form.startsWith(' =') ? `SANDBOX_PREFIX${form}` : `SANDBOX_PREFIX=${form}`
    write('.env', `COMPOSE_FILE=docker-compose.yml:docker-compose.local.yml\n${line}\n`)
    sandbox('box-a1b2c3')
    expect(look().prefix).toBe('box')
    expect(own(look().volumes)).toEqual(of('box-a1b2c3'))
  })
  it('SANDBOX_PREFIX of .env is that prefix', () => {
    write('.env', 'COMPOSE_FILE=docker-compose.yml:docker-compose.local.yml\nSANDBOX_PREFIX=box\n')
    sandbox('box-a1b2c3')
    expect(own(look().volumes)).toEqual(of('box-a1b2c3'))
  })
  it('a link in place of the sandboxes\' folder is not followed', () => {
    fs.rmdirSync(path.join(dir, 'opt/sandboxes'))
    fs.mkdirSync(path.join(top, 'elsewhere'))
    try { fs.symlinkSync(path.join(top, 'elsewhere'), path.join(dir, 'opt/sandboxes'), 'junction') } catch { return }
    expect(look().sandboxes).toBe(0)
    expect(look().unread).toEqual(['opt/sandboxes'])
    expect(said.join()).toContain('opt/sandboxes')
  })
})

describe('run.ts inventory', () => {
  const at = async () => {
    const out: string[] = [], err: string[] = []
    return { code: await run(['inventory'], { env: { P9M_DIR: dir }, out: s => out.push(s), err: s => err.push(s) }), out, err: err.join('\n') }
  }
  it('counts, then a line for each name', async () => {
    sandbox('p9m-a1b2c3')
    const { code, out } = await at()
    expect(code).toBe(0)
    expect(out.slice(0, 5)).toEqual(['SANDBOXES=1', 'ARCHIVES=0', 'BACKUPS=no', 'PREFIX=p9m', 'PROJECT=p9m-a1b2c3'])
    expect(out).toEqual(expect.arrayContaining(['VOLUME=p9m_sandboxes', 'VOLUME=p9m_gvisor', 'VOLUME=p9m-a1b2c3_docker_data', 'NETWORK=p9m-a1b2c3_default', 'CONTAINER=p9m-a1b2c3-frps']))
    expect(out.slice(5).every(l => /^(VOLUME|NETWORK|CONTAINER|IMAGE)=[A-Za-z0-9][A-Za-z0-9._/:@-]*$/.test(l))).toBe(true)
  })
  it('a line of its own where HOST_MOUNT_ROOTS cannot be read, for the launcher to look what is left', async () => {
    write('.env', 'COMPOSE_FILE=docker-compose.yml:docker-compose.local.yml\nHOST_MOUNT_ROOTS=$HOME/shared\n')
    const { code, out } = await at()
    expect(code).toBe(0)
    expect(out).toContain('ROOTS=unread')
  })
  it('writes nothing, and a folder that is no install is refused', async () => {
    sandbox('p9m-a1b2c3')
    const all = () => (fs.readdirSync(dir, { recursive: true }) as string[]).sort()
    const before = all()
    await at()
    expect(all()).toEqual(before)
    fs.rmSync(path.join(dir, '.env'))
    const { code, out } = await at()
    expect(code).toBe(2)
    expect(out).toEqual([])
  })
})
