import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { readEnv, writeEnv } from '../../../services/local/envFile'
import { setup, password, setPorts, show, type SetupOptions } from '../../../services/local/setup'
import { run } from '../../../services/local/run'
import { capacity, vmOverhead } from '../../../services/capacity'

const root = path.join(__dirname, '..', '..', '..')
const G = 1024 ** 3
const DIGEST = `sha256:${'a'.repeat(64)}`
let top: string, dir: string, assets: string

beforeEach(() => {
  top = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-local-'))
  dir = path.join(top, 'p9m'); assets = path.join(top, 'release')
  fs.mkdirSync(dir); fs.mkdirSync(assets)
  // As the Dockerfile lays them out
  for (const [from, to] of [['docker-compose.yml'], ['docker-compose.desktop.yml'], ['docker-compose.local.yml'], ['scripts/install-gvisor.sh', 'install-gvisor.sh'], ['.env.example', 'env.example']]) {
    fs.copyFileSync(path.join(root, from), path.join(assets, to ?? from))
  }
})
afterEach(() => fs.rmSync(top, { recursive: true, force: true }))

const opts = (more: Partial<SetupOptions> = {}): SetupOptions => ({
  engine: 'linux', http: 80, https: 443, api: 8081, addresses: ['192.168.1.5', '10.0.0.0/8'],
  version: '0.28.0', digest: DIGEST, gvisor: true, assets, host: { cpus: 8, memory: 16 * G, disk: 500 * G }, ...more,
})
const envText = () => fs.readFileSync(path.join(dir, '.env'), 'utf8')
const env = () => readEnv(envText())
const SECRETS = ['ADMIN_TOKEN', 'SESSION_SECRET', 'ADMIN_PASSWORD']
const secrets = () => SECRETS.map(k => env().get(k))
/** Every file and folder under the install folder, with its content */
const everything = (at = dir): string[] => fs.readdirSync(at, { withFileTypes: true }).flatMap(e => {
  const p = path.join(at, e.name)
  return e.isDirectory() ? [`${p}/`, ...everything(p)] : [`${p}: ${fs.readFileSync(p, 'utf8')}`]
}).sort()
const FILES = ['.env', 'docker-compose.yml', 'docker-compose.desktop.yml', 'docker-compose.local.yml', 'install-gvisor.sh']
const FOLDERS = ['data', 'data/executor', 'opt/sandboxes', 'opt/archive', 'certs', 'dynamic']
const whole = () => {
  for (const f of FILES) expect(fs.existsSync(path.join(dir, f)), f).toBe(true)
  for (const f of FOLDERS) expect(fs.statSync(path.join(dir, f)).isDirectory(), f).toBe(true)
}

/** run.ts on the test's folders */
const at = async (...argv: string[]) => {
  const out: string[] = [], err: string[] = []
  const code = await run(argv, { env: { P9M_DIR: dir, P9M_ASSETS_DIR: assets }, out: s => out.push(s), err: s => err.push(s) })
  return { code, out, err: err.join('\n') }
}

describe('setup', () => {
  it('makes a whole install: the example with the local values', () => {
    expect(setup(dir, opts())).toEqual({ url: 'http://p9m.lvh.me', isNew: true })
    whole()
    const e = env()
    expect(Object.fromEntries(['ADMIN_LOGIN', 'USER_HOST', 'HOST_ADDRESS', 'HOST_ADDRESSES', 'HOST_DOMAIN', 'PUBLIC_URL', 'REGISTRY_TOKEN_URL',
      'HTTP_PORT', 'HTTPS_PORT', 'P9M_API_PORT', 'P9M_VERSION', 'COMPOSE_PATH_SEPARATOR', 'COMPOSE_FILE', 'ADMIN_USER'].map(k => [k, e.get(k)]))).toEqual({
      ADMIN_LOGIN: 'on', USER_HOST: 'off', HOST_ADDRESS: '127.0.0.1', HOST_ADDRESSES: '192.168.1.5,10.0.0.0/8', HOST_DOMAIN: 'lvh.me',
      PUBLIC_URL: 'http://p9m.lvh.me', REGISTRY_TOKEN_URL: 'http://p9m.lvh.me', HTTP_PORT: '80', HTTPS_PORT: '443', P9M_API_PORT: '8081',
      P9M_VERSION: `0.28.0@${DIGEST}`, COMPOSE_PATH_SEPARATOR: ':', COMPOSE_FILE: 'docker-compose.yml:docker-compose.local.yml', ADMIN_USER: 'admin',
    })
    expect(e.get('ADMIN_TOKEN')).toMatch(/^[0-9a-f]{64}$/)
    expect(e.get('SESSION_SECRET')).toMatch(/^[0-9a-f]{64}$/)
    expect(e.get('ADMIN_PASSWORD')).toMatch(/^[0-9a-f]{24}$/)
    const suggested = capacity({ cpus: 8, memory: 16 * G, disk: 500 * G }, { cpus: 2, memory: 4 * G, disk: 20 * G }).suggested
    expect(e.get('SANDBOX_MAX_TOTAL')).toBe(String(suggested))
    expect(fs.readFileSync(path.join(dir, 'docker-compose.yml'), 'utf8')).toBe(fs.readFileSync(path.join(root, 'docker-compose.yml'), 'utf8'))
    // Every comment of the example is kept
    for (const line of fs.readFileSync(path.join(root, '.env.example'), 'utf8').split('\n').filter(l => l.startsWith('#'))) expect(envText()).toContain(line)
  })
  it('puts the port into PUBLIC_URL, not into the registry token address; the desktop file only for gVisor on Docker Desktop', () => {
    expect(setup(dir, opts({ engine: 'desktop', http: 8080, https: 8443, api: 8181, digest: undefined })).url).toBe('http://p9m.lvh.me:8080')
    const e = env()
    expect(e.get('REGISTRY_TOKEN_URL')).toBe('http://p9m.lvh.me')
    expect(e.get('COMPOSE_FILE')).toBe('docker-compose.yml:docker-compose.desktop.yml:docker-compose.local.yml')
    expect(e.get('P9M_VERSION')).toBe('0.28.0')
  })
  it('leaves the desktop file out on Docker Desktop without gVisor', () => {
    setup(dir, opts({ engine: 'desktop', gvisor: false }))
    expect(env().get('COMPOSE_FILE')).toBe('docker-compose.yml:docker-compose.local.yml')
  })
  it('a second run keeps secrets, own values and comments, and adds what the example got since', () => {
    setup(dir, opts())
    const before = secrets()
    fs.writeFileSync(path.join(dir, '.env'), writeEnv(envText(), { SANDBOX_MAX_TOTAL: '7', UI_TITLE: 'Mine' }) + '# my own note\nMY_OWN=1\n')
    const own = envText()
    fs.appendFileSync(path.join(assets, 'env.example'), '\n# new in this release\nNEW_SETTING=fresh\n# NOT_SET=1\n')
    expect(setup(dir, opts({ http: 8080, addresses: ['10.9.9.9'], version: '0.28.1', gvisor: false }))).toEqual({ url: 'http://p9m.lvh.me', isNew: false })
    expect(secrets()).toEqual(before)
    // Only the version moved, and the new setting came: ports and addresses are the ones chosen
    expect(envText()).toBe(own.replace(`0.28.0@${DIGEST}`, `0.28.1@${DIGEST}`) + 'NEW_SETTING=fresh\n')
  })
  it('fills an empty secret or one of the example again', () => {
    setup(dir, opts())
    fs.writeFileSync(path.join(dir, '.env'), writeEnv(envText(), { SESSION_SECRET: '', ADMIN_PASSWORD: 'change-me' }))
    setup(dir, opts())
    expect(env().get('SESSION_SECRET')).toMatch(/^[0-9a-f]{64}$/)
    expect(env().get('ADMIN_PASSWORD')).toMatch(/^[0-9a-f]{24}$/)
  })
  const lines = (name: string) => envText().split('\n').filter(l => !l.startsWith(`${name}=`)).join('\n')
  it('adds a key that is missing with the local value, not the placeholder of the example', () => {
    setup(dir, opts({ http: 8080 }))
    const gone = ['HOST_ADDRESS', 'ADMIN_LOGIN', 'USER_HOST', 'HOST_DOMAIN', 'PUBLIC_URL', 'REGISTRY_TOKEN_URL']
    for (const key of gone) fs.writeFileSync(path.join(dir, '.env'), lines(key))
    // An example that has the port and the token address; a port that .env lacks is what compose takes without it
    fs.appendFileSync(path.join(assets, 'env.example'), 'HTTPS_PORT=999\nREGISTRY_TOKEN_URL=\n')
    fs.writeFileSync(path.join(dir, '.env'), lines('HTTPS_PORT'))
    fs.appendFileSync(path.join(assets, 'env.example'), 'USER_HOST=sbx.example.com\n')
    setup(dir, opts({ http: 9999 }))
    expect(Object.fromEntries([...gone, 'HTTPS_PORT'].map(k => [k, env().get(k)]))).toEqual({
      HOST_ADDRESS: '127.0.0.1', ADMIN_LOGIN: 'on', USER_HOST: 'off', HOST_DOMAIN: 'lvh.me',
      PUBLIC_URL: 'http://p9m.lvh.me:8080', REGISTRY_TOKEN_URL: 'http://p9m.lvh.me', HTTPS_PORT: '443',
    })
  })
  const composeFile = () => env().get('COMPOSE_FILE')
  const withDesktop = 'docker-compose.yml:docker-compose.desktop.yml:docker-compose.local.yml:mine.yml'
  it('--gvisor no takes the desktop file out of an install that is there, yes puts it back, no answer leaves it', () => {
    const said: string[] = []
    const say = (line: string) => said.push(line)
    const desktop = (gvisor: boolean | undefined) => { said.length = 0; setup(dir, opts({ engine: 'desktop', gvisor, say })) }
    setup(dir, opts({ engine: 'desktop' }))
    fs.writeFileSync(path.join(dir, '.env'), writeEnv(envText(), { COMPOSE_FILE: withDesktop }))
    const before = envText()
    for (const same of [true, undefined]) {
      desktop(same)
      expect(envText()).toBe(before)
      expect(said).toEqual([])
    }
    desktop(false)
    expect(envText()).toBe(before.replace(withDesktop, 'docker-compose.yml:docker-compose.local.yml:mine.yml'))
    expect(said).toEqual([expect.stringMatching(/docker-compose\.desktop\.yml/)])
    const without = envText()
    for (const same of [false, undefined]) {
      desktop(same)
      expect(envText()).toBe(without)
      expect(said).toEqual([])
    }
    desktop(true)
    expect(envText()).toBe(before)
    expect(said).toEqual([expect.stringMatching(/docker-compose\.desktop\.yml/)])
  })
  it('--gvisor yes adds nothing on a Linux engine; the list keeps its own separator', () => {
    setup(dir, opts())
    setup(dir, opts({ gvisor: true }))
    expect(composeFile()).toBe('docker-compose.yml:docker-compose.local.yml')
    fs.writeFileSync(path.join(dir, '.env'), writeEnv(envText(), { COMPOSE_PATH_SEPARATOR: ';', COMPOSE_FILE: 'docker-compose.yml;C:\\x\\mine.yml;docker-compose.local.yml' }))
    setup(dir, opts({ engine: 'desktop', gvisor: true }))
    expect(composeFile()).toBe('docker-compose.yml;C:\\x\\mine.yml;docker-compose.desktop.yml;docker-compose.local.yml')
    setup(dir, opts({ engine: 'desktop', gvisor: false }))
    expect(composeFile()).toBe('docker-compose.yml;C:\\x\\mine.yml;docker-compose.local.yml')
  })
  it('the command line: --gvisor is needed for a new install only', async () => {
    const none = SETUP.slice(0, -2)
    expect(await at(...none)).toMatchObject({ code: 2, out: [], err: expect.stringContaining('--gvisor') })
    expect(fs.readdirSync(dir)).toEqual([])
    await at(...SETUP)
    expect((await at(...none)).code).toBe(0)
  })
  it.each(['0.29.0-rc.1', '0.29.0-rc.1@sha256:' + 'b'.repeat(64)])('counts the pre-release %s as its version', async installed => {
    setup(dir, opts())
    fs.writeFileSync(path.join(dir, '.env'), writeEnv(envText(), { P9M_VERSION: installed }))
    const before = everything()
    expect((await at(...SETUP)).err).toMatch(/older/)
    expect(everything()).toEqual(before)
    expect((await at(...SETUP.map(a => a === '0.28.0' ? '0.29.0' : a))).code).toBe(0)
  })
  it.each(['', 'latest', '0.28', null])('refuses an install whose version cannot be read: %j', async installed => {
    setup(dir, opts())
    fs.writeFileSync(path.join(dir, '.env'), installed === null ? lines('P9M_VERSION') : writeEnv(envText(), { P9M_VERSION: installed }))
    const before = everything()
    const r = await at(...SETUP)
    expect(r).toMatchObject({ code: 2, out: [] })
    expect(r.err).toContain('P9M_VERSION')
    expect(everything()).toEqual(before)
  })
  it.each(['http://p9m.${HOST_DOMAIN}', "'http://p9m.${HOST_DOMAIN}'", 'p9m.lvh.me', 'p9m.lvh.me:8080'])('a PUBLIC_URL that is no address is refused by name: %s', async url => {
    setup(dir, opts())
    fs.writeFileSync(path.join(dir, '.env'), envText().replace(/^PUBLIC_URL=.*$/m, () => `PUBLIC_URL=${url}`))
    const before = envText()
    const r = await at('ports', '--http', '8080', '--https', '8443', '--api', '8181')
    expect(r).toMatchObject({ code: 2, out: [] })
    expect(r.err).toContain('PUBLIC_URL')
    expect(envText()).toBe(before)
  })
  it.each(['http://p9m.${HOST_DOMAIN}', '"http://p9m.${HOST_DOMAIN}"', "'http://p9m.${HOST_DOMAIN}'"])('setup on an install with the PUBLIC_URL %s: refused before anything changes', async url => {
    setup(dir, opts())
    fs.writeFileSync(path.join(dir, '.env'), envText().replace(/^PUBLIC_URL=.*$/m, () => `PUBLIC_URL=${url}`))
    // Something for the run to do: a file of the release and a folder that are gone
    fs.rmSync(path.join(dir, 'docker-compose.yml')); fs.rmdirSync(path.join(dir, 'dynamic'))
    const before = everything()
    const r = await at(...SETUP.map(a => a === '0.28.0' ? '0.28.1' : a))
    expect(r).toMatchObject({ code: 2, out: [] })
    expect(r.err).toContain('PUBLIC_URL')
    expect(everything()).toEqual(before)
  })
  it.each(['qemu', 'kata'])('counts what a %s sandbox takes beside its limit', runtime => {
    const host = { cpus: 32, memory: 18 * G, disk: 500 * G }
    const per = { cpus: 2, memory: 4 * G, disk: 20 * G }
    setup(dir, opts({ host }))
    fs.writeFileSync(path.join(dir, '.env'), writeEnv(envText(), { DEFAULT_RUNTIME: runtime, SANDBOX_MAX_TOTAL: '200' }))
    setup(dir, opts({ host }))
    const suggested = capacity(host, per, vmOverhead(runtime)).suggested
    expect(suggested).toBeLessThan(capacity(host, per).suggested)
    expect(env().get('SANDBOX_MAX_TOTAL')).toBe(String(suggested))
  })
  it('.env is on the disk before it is renamed', () => {
    setup(dir, opts())
    const sync = vi.spyOn(fs, 'fsyncSync')
    try {
      password(dir)
      expect(sync).toHaveBeenCalled()
    } finally { sync.mockRestore() }
  })
  it.skipIf(process.platform === 'win32')('install-gvisor.sh can be run', () => {
    setup(dir, opts())
    expect(fs.statSync(path.join(dir, 'install-gvisor.sh')).mode & 0o777).toBe(0o755)
  })
  it('cut off after any file and run again ends in a whole install, with the secrets written first', () => {
    for (let at = 1; at <= FILES.length; at++) {
      fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir)
      let n = 0
      expect(() => setup(dir, opts({ wrote: () => { if (++n === at) throw new Error('cut off') } })), `write ${at}`).toThrow('cut off')
      const first = secrets()
      expect(setup(dir, opts()).isNew).toBe(false)
      whole()
      expect(secrets(), `write ${at}`).toEqual(first)
    }
  })
  it('an update cut off before .env still says the old version', () => {
    setup(dir, opts())
    expect(() => setup(dir, opts({ version: '0.28.1', wrote: () => { throw new Error('cut off') } }))).toThrow('cut off')
    expect(show(dir).VERSION).toBe('0.28.0')
  })
  it('writes .env beside and renames it, readable by its owner only', () => {
    // What a run cut off in the middle of the write leaves
    fs.writeFileSync(path.join(dir, '.env.123.tmp'), 'half')
    setup(dir, opts())
    const before = fs.statSync(path.join(dir, '.env')).ino
    // The old file is not written into: a second name of it keeps the old content
    fs.linkSync(path.join(dir, '.env'), path.join(top, 'old'))
    password(dir)
    expect(fs.statSync(path.join(dir, '.env')).ino).not.toBe(before)
    expect(fs.readFileSync(path.join(top, 'old'), 'utf8')).not.toBe(envText())
    if (process.platform !== 'win32') expect(fs.statSync(path.join(dir, '.env')).mode & 0o777).toBe(0o600)
  })
  const SETUP = ['setup', '--engine', 'linux', '--http', '80', '--https', '443', '--api', '8081', '--addresses', '10.0.0.1', '--version', '0.28.0', '--gvisor', 'yes']
  it('takes no folder with files that are not its own: exit 2, nothing changed', async () => {
    fs.writeFileSync(path.join(dir, 'docker-compose.yml'), 'services: {}\n')
    const before = everything()
    const r = await at(...SETUP)
    expect(r).toMatchObject({ code: 2, out: [] })
    expect(r.err).toContain('docker-compose.yml')
    expect(everything()).toEqual(before)
  })
  it('takes no install that setup.sh made, and names its upgrade page', async () => {
    fs.copyFileSync(path.join(root, '.env.example'), path.join(dir, '.env'))
    fs.mkdirSync(path.join(dir, 'data'))
    const before = everything()
    const r = await at(...SETUP)
    expect(r).toMatchObject({ code: 2, out: [] })
    expect(r.err).toContain('docs/upgrading.md')
    expect(everything()).toEqual(before)
    for (const argv of [['password'], ['show'], ['ports', '--http', '8080', '--https', '8443', '--api', '8181']]) expect((await at(...argv)).code, argv[0]).toBe(2)
    expect(everything()).toEqual(before)
  })
  it.each([['0.27.0', /older/], ['0.30.0', /one minor version/]])('refuses to go from 0.28.0 to %s', async (version, why) => {
    setup(dir, opts())
    const before = everything()
    const r = await at(...SETUP.slice(0, -3), version, '--gvisor', 'yes')
    expect(r.code).toBe(2)
    expect(r.err).toMatch(why)
    expect(everything()).toEqual(before)
  })
})

describe('password, ports, show', () => {
  it('password: a new one, and nothing else changes', () => {
    setup(dir, opts())
    const before = envText(), old = env().get('ADMIN_PASSWORD')!
    const fresh = password(dir)
    expect(fresh).toMatch(/^[0-9a-f]{24}$/)
    expect(fresh).not.toBe(old)
    expect(envText()).toBe(before.replace(`ADMIN_PASSWORD=${old}`, `ADMIN_PASSWORD=${fresh}`))
  })
  it('ports: writes them, PUBLIC_URL keeps its name and takes the port of its scheme', () => {
    setup(dir, opts())
    expect(setPorts(dir, { http: 8180, https: 8543, api: 8281 })).toBe('http://p9m.lvh.me:8180')
    expect(show(dir)).toMatchObject({ URL: 'http://p9m.lvh.me:8180', HTTP_PORT: '8180', HTTPS_PORT: '8543', P9M_API_PORT: '8281' })
    fs.writeFileSync(path.join(dir, '.env'), writeEnv(envText(), { PUBLIC_URL: 'https://p9m.lvh.me:8543' }))
    expect(setPorts(dir, { http: 80, https: 8643, api: 8081 })).toBe('https://p9m.lvh.me:8643')
  })
  it('show: what the launcher prints and looks at', () => {
    setup(dir, opts())
    expect(show(dir)).toEqual({
      URL: 'http://p9m.lvh.me', USER: 'admin', PASSWORD: env().get('ADMIN_PASSWORD'), VERSION: '0.28.0',
      HTTP_PORT: '80', HTTPS_PORT: '443', P9M_API_PORT: '8081',
    })
  })
})

describe('run.ts', () => {
  // PowerShell 5.1 leaves an empty argument out: --addresses then has no value
  const args = ['setup', '--engine', 'desktop', '--http', '80', '--https', '443', '--api', '8081', '--addresses', '--version', '0.28.0', '--digest', DIGEST, '--gvisor', 'yes']
  it('prints KEY=value lines only on stdout', async () => {
    expect(await at(...args)).toMatchObject({ code: 0, out: ['URL=http://p9m.lvh.me', 'NEW=yes'] })
    expect(env().get('HOST_ADDRESSES')).toBe('')
    expect((await at(...args)).out).toEqual(['URL=http://p9m.lvh.me', 'NEW=no'])
    expect((await at('password')).out).toEqual([`PASSWORD=${env().get('ADMIN_PASSWORD')}`])
    expect((await at('ports', '--http', '8080', '--https', '8443', '--api', '8181')).out).toEqual(['URL=http://p9m.lvh.me:8080'])
    expect((await at('show')).out.map(l => l.split('=')[0])).toEqual(['URL', 'USER', 'PASSWORD', 'VERSION', 'HTTP_PORT', 'HTTPS_PORT', 'P9M_API_PORT'])
  })
  it.each([
    [['frobnicate']], [['password', '--yes']], [['ports', '--http', '0', '--https', '443', '--api', '8081']],
    [['ports', '--http', '80', '--https', '80', '--api', '8081']], [args.map(a => a === 'desktop' ? 'podman' : a)], [[...args, '--os', 'linux']],
    [args.map(a => a === DIGEST ? 'sha256:12' : a)], [args.map(a => a === '0.28.0' ? '0.28' : a)],
    [args.flatMap(a => a === '--addresses' ? [a, '$(id)'] : [a])],
  ])('refuses %j: exit 2, nothing made', async argv => {
    const r = await at(...argv)
    expect(r).toMatchObject({ code: 2, out: [] })
    expect(r.err).not.toBe('')
    expect(fs.readdirSync(dir)).toEqual([])
  })
  it('a fault is exit 1', async () => {
    fs.rmSync(path.join(assets, 'env.example'))
    expect((await at(...args)).code).toBe(1)
  })
})

describe('run.ts folder: may this folder go into a sandbox', () => {
  const ask = (os: string, folder: string, home = '/home/anna', p9m = '/home/anna/p9m', docker = '/var/lib/docker') => at('folder', '--os', os, '--path', folder, '--home', home, '--p9m', p9m, '--docker', docker)
  it('prints it as Docker names it, without an install too', async () => {
    expect(await ask('windows', "C:\\Users\\Kovács Éva\\it's # 5", 'C:\\Users\\Kovács Éva', 'C:\\Users\\Kovács Éva\\p9m'))
      .toEqual({ code: 0, out: ["SOURCE=/run/desktop/mnt/host/c/Users/Kovács Éva/it's # 5"], err: '' })
    expect((await ask('linux', '/home/anna/projects')).out).toEqual(['SOURCE=/home/anna/projects'])
  })
  it('refused: exit 2, why on stderr, nothing on stdout', async () => {
    const r = await ask('linux', '/home/anna')
    expect(r).toMatchObject({ code: 2, out: [] })
    expect(r.err).toMatch(/home folder/)
  })
  it("Docker's own folder, wherever this Docker has it, and what holds it: refused before anything is asked", async () => {
    for (const s of ['/mnt/ssd/docker', '/mnt/ssd/docker/volumes/x', '/mnt/ssd']) {
      expect(await ask('linux', s, undefined, undefined, '/mnt/ssd/docker'), s).toMatchObject({ code: 2, out: [], err: expect.stringMatching(/^\/mnt\/ssd.*Docker's own folder/) })
      expect((await ask('linux', s)).code, s).toBe(0)
    }
    expect((await ask('linux', '/mnt/ssd/shop', undefined, undefined, '/mnt/ssd/docker')).out).toEqual(['SOURCE=/mnt/ssd/shop'])
  })
  it.each([[['--os', 'beos', '--path', '/a', '--home', '/h', '--p9m', '/h/p9m']], [['--os', 'linux', '--path', '/a', '--home', '/h']], [['--os', 'linux', '--path', '/a', '--p9m', '/h/p9m', '--home']],
    [['--os', 'linux', '--path', '/a', '--home', '/h', '--p9m', '/h/p9m']], [['--os', 'linux', '--path', '/a', '--home', '/h', '--p9m', '/h/p9m', '--docker', '/']],
    [['--os', 'linux', '--home', '/h', '--p9m', '/h/p9m']]])('something not said, %j: exit 2', async args => {
    expect(await at('folder', ...args)).toMatchObject({ code: 2, out: [], err: expect.stringMatching(/^--(os|home|p9m|path|docker): /) })
  })
})

describe('run.ts allow: exactly this folder into HOST_MOUNT_ROOTS', () => {
  const roots = () => env().get('HOST_MOUNT_ROOTS')
  const allow = (source: string, p9m = '/home/anna/p9m', docker = '/var/lib/docker') => at('allow', '--source', source, '--p9m', p9m, '--docker', docker)
  beforeEach(() => { setup(dir, opts()) })
  it('adds it, keeps the others, and changes nothing else', async () => {
    const before = everything()
    expect(await allow("/run/desktop/mnt/host/c/Kovács Éva/it's")).toEqual({ code: 0, out: ['ADDED=yes'], err: '' })
    expect(roots()).toBe("/run/desktop/mnt/host/c/Kovács Éva/it's")
    expect(everything().filter(f => !before.includes(f)).map(f => f.split(': ')[0])).toEqual([path.join(dir, '.env')])
    expect((await allow('/srv/b')).out).toEqual(['ADDED=yes'])
    expect(roots()).toBe("/run/desktop/mnt/host/c/Kovács Éva/it's,/srv/b")
  })
  it('none twice, and none that a wider one of the admin covers', async () => {
    fs.writeFileSync(path.join(dir, '.env'), writeEnv(envText(), { HOST_MOUNT_ROOTS: '/srv/shared, /data/' }))
    const before = envText()
    for (const s of ['/srv/shared', '/srv/shared/team', '/data', '/data/x']) expect(await allow(s), s).toEqual({ code: 0, out: ['ADDED=no'], err: '' })
    expect(envText()).toBe(before)
    // Beside it, not in it; and in another case it is not what the server compares with
    expect((await allow('/srv/shared2')).out).toEqual(['ADDED=yes'])
    expect((await allow('/data2/X')).out).toEqual(['ADDED=yes'])
    expect(roots()).toBe('/srv/shared, /data/,/srv/shared2,/data2/X')
  })
  it('a wider one takes out the narrower ones it holds, and says so; the others stay as they are written', async () => {
    const wide = '/run/desktop/mnt/host/c/Work'
    fs.writeFileSync(path.join(dir, '.env'), writeEnv(envText(), { HOST_MOUNT_ROOTS: `${wide}/app, /data/ ,/host_mnt/c/work/x/,/srv/a` }))
    const r = await allow(wide)
    expect(r).toMatchObject({ code: 0, out: ['ADDED=yes'] })
    expect(r.err).toBe(`Took ${wide}/app, /host_mnt/c/work/x/ out of HOST_MOUNT_ROOTS in .env: ${wide} holds what was named there`)
    expect(roots()).toBe(`/data/ ,/srv/a,${wide}`)
    // One it holds by another name is there already
    for (const s of [`${wide}/app`, '/host_mnt/c/Work/app']) expect(await allow(s), s).toEqual({ code: 0, out: ['ADDED=no'], err: '' })
  })
  it('under a wider one that the server does not take: the folder itself is added, and why is said', async () => {
    fs.writeFileSync(path.join(dir, '.env'), writeEnv(envText(), { HOST_MOUNT_ROOTS: '/home/anna' }))
    expect(await allow('/home/anna/shop')).toEqual({ code: 0, out: ['ADDED=yes'], err: "/home/anna in HOST_MOUNT_ROOTS is not taken, since /home/anna holds /home/anna/p9m (Purgatorium's own folder): name the folders themselves there, for example /srv/shared" })
    expect(roots()).toBe('/home/anna,/home/anna/shop')
    expect(await allow('/home/anna/shop')).toEqual({ code: 0, out: ['ADDED=no'], err: '' })
    // A wider one elsewhere that is not taken has nothing to do with the folder
    expect(await allow('/srv/b')).toEqual({ code: 0, out: ['ADDED=yes'], err: '' })
  })
  it("the same on Windows, and with Docker's folder", async () => {
    fs.writeFileSync(path.join(dir, '.env'), writeEnv(envText(), { HOST_MOUNT_ROOTS: '/run/desktop/mnt/host/c/Users,/var' }))
    const r = await allow('/run/desktop/mnt/host/c/Users/anna/shop', 'C:\\Users\\anna\\p9m')
    expect(r).toMatchObject({ code: 0, out: ['ADDED=yes'], err: expect.stringMatching(/^\/run\/desktop\/mnt\/host\/c\/Users in HOST_MOUNT_ROOTS is not taken, since .*Purgatorium's own folder/) })
    expect(await allow('/var/shop')).toMatchObject({ code: 0, out: ['ADDED=yes'], err: expect.stringMatching(/^\/var in HOST_MOUNT_ROOTS is not taken, since \/var holds .*Docker/) })
  })
  it('a folder that the server does not take itself: exit 2 and why, .env as it was', async () => {
    const before = envText()
    for (const s of ['/home/anna', '/home/anna/p9m/data', '/var/lib/docker/volumes']) expect(await allow(s), s).toMatchObject({ code: 2, out: [], err: expect.stringMatching(/^--source: .* (holds|is in) /) })
    for (const s of ['/c/Users', '/c/Users/anna/p9m/data']) expect(await allow(s, 'C:\\Users\\anna\\p9m'), s).toMatchObject({ code: 2, out: [], err: expect.stringMatching(/^--source: .* (holds|is in) /) })
    expect(envText()).toBe(before)
  })
  it('a Docker with its folder elsewhere: that one is not taken', async () => {
    const before = envText()
    for (const s of ['/mnt/ssd', '/mnt/ssd/docker/volumes']) expect(await allow(s, undefined, '/mnt/ssd/docker'), s).toMatchObject({ code: 2, out: [], err: expect.stringMatching(/^--source: .*Docker's own folder/) })
    expect(envText()).toBe(before)
  })
  it("without the install folder or Docker's, or with one that is not whole: exit 2, since it could not tell", async () => {
    expect(await at('allow', '--source', '/srv/a')).toMatchObject({ code: 2, err: expect.stringMatching(/^--p9m: /) })
    expect(await at('allow', '--source', '/srv/a', '--p9m', '/home/anna/p9m')).toMatchObject({ code: 2, err: expect.stringMatching(/^--docker: /) })
    for (const docker of ['', '/', 'docker']) expect(await allow('/srv/a', undefined, docker), docker).toMatchObject({ code: 2, err: expect.stringMatching(/^--docker: /) })
    expect(await allow('/srv/a', 'p9m')).toMatchObject({ code: 2, err: expect.stringMatching(/^--p9m: /) })
  })
  it('a / there covers nothing: the server does not take it', async () => {
    fs.writeFileSync(path.join(dir, '.env'), writeEnv(envText(), { HOST_MOUNT_ROOTS: '/' }))
    expect((await allow('/srv/a')).out).toEqual(['ADDED=yes'])
    expect(roots()).toBe('/,/srv/a')
  })
  it.each(['/', '/srv/a,/etc', '/srv/$HOME', '/srv/../etc', '/srv/a\nX=1', 'srv', '/run/desktop/mnt/host/c', ''])('%j is no folder of run.ts folder: exit 2, .env as it was', async source => {
    const before = envText()
    expect(await allow(source)).toMatchObject({ code: 2, out: [], err: expect.stringMatching(/^--source: /) })
    expect(envText()).toBe(before)
  })
  it('no install, or a server\'s .env: exit 2', async () => {
    fs.writeFileSync(path.join(dir, '.env'), 'HOST_MOUNT_ROOTS=/a\n')
    expect((await allow('/srv/a')).code).toBe(2)
    expect(envText()).toBe('HOST_MOUNT_ROOTS=/a\n')
    fs.rmSync(path.join(dir, '.env'))
    expect((await allow('/srv/a')).code).toBe(2)
    expect(fs.existsSync(path.join(dir, '.env'))).toBe(false)
  })
})

describe('run.ts root: which folder of HOST_MOUNT_ROOTS a sandbox gets this one from', () => {
  const root = (source: string, p9m = '/home/anna/p9m', docker = '/var/lib/docker') => at('root', '--source', source, '--p9m', p9m, '--docker', docker)
  const roots = (value: string) => fs.writeFileSync(path.join(dir, '.env'), writeEnv(envText(), { HOST_MOUNT_ROOTS: value }))
  beforeEach(() => { setup(dir, opts()) })
  it('itself, or the wider one that holds it, as the server mounts it; else nothing. .env stays as it was', async () => {
    roots('/srv/shared, /data/,/srv/shared/team')
    const before = envText()
    for (const [source, out] of [['/srv/shared', ['ROOT=/srv/shared']], ['/srv/shared/team/x', ['ROOT=/srv/shared']], ['/data/x', ['ROOT=/data']], ['/srv/shared2', []], ['/srv', []]] as const) {
      expect(await root(source), source).toEqual({ code: 0, out, err: '' })
    }
    expect(envText()).toBe(before)
  })
  it('a wider one that the server does not take holds nothing', async () => {
    roots('/home/anna')
    expect(await root('/home/anna/shop')).toEqual({ code: 0, out: [], err: '' })
    roots('/mnt/ssd')
    expect((await root('/mnt/ssd/shop')).out).toEqual(['ROOT=/mnt/ssd'])
    expect((await root('/mnt/ssd/shop', undefined, '/mnt/ssd/docker')).out).toEqual([])
  })
  it('what allow refuses: exit 2', async () => {
    for (const s of ['/', 'srv', '/home/anna']) expect(await root(s), s).toMatchObject({ code: 2, out: [], err: expect.stringMatching(/^--source: /) })
    expect(await root('/srv/a', 'p9m')).toMatchObject({ code: 2, err: expect.stringMatching(/^--p9m: /) })
    fs.rmSync(path.join(dir, '.env'))
    expect((await root('/srv/a')).code).toBe(2)
  })
})
