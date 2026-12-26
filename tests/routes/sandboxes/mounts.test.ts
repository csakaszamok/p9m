import { describe, it, expect, vi, beforeEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import yaml from 'js-yaml'

vi.stubEnv('SESSION_SECRET', 'test-secret')
vi.stubEnv('ADMIN_TOKEN', 'admin-secret')

const sandboxes = [
  { name: 'p9m-a1', owner: 'alice@example.com', status: 'running' },
  { name: 'p9m-b1', owner: 'bob@example.com', status: 'deep_sleep' },
]
vi.mock('../../../services/sandbox', () => ({
  sandboxService: {
    getSandbox: vi.fn(async (_caller: unknown, name: string) => {
      const s = sandboxes.find(x => x.name === name)
      if (!s) throw new Error(`Sandbox not found: ${name}`)
      return s
    }),
  },
}))
vi.mock('../../../services/tokens', () => ({
  resolveToken: vi.fn((t: string) => t === 'p9m_alice' ? { owner: 'alice@example.com', sandbox: null } : t === 'p9m_scoped' ? { owner: 'alice@example.com', sandbox: 'p9m-a1' } : null),
}))
// The compose files live in a temp dir; the container recreate is recorded, Docker never runs
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-mounts-route-'))
const recreate = vi.fn(async (_f: string, _start: boolean) => {})
vi.mock('../../../services/sandboxPaths', async orig => ({ ...(await orig<typeof import('../../../services/sandboxPaths')>()), sandboxParent: () => dir, sandboxDir: (n: string) => `${dir}/${n}` }))
vi.mock('../../../services/docker', async orig => ({ ...(await orig<typeof import('../../../services/docker')>()), listManagedContainers: vi.fn(async () => sandboxes.filter(s => s.status !== 'deep_sleep')) }))
const openSleepSession = vi.fn()
/** Where Purgatorium is */
const own = vi.hoisted(() => ({ path: '/h/p9m' }))
vi.mock('../../../services/executor/ownFolders', () => ({ ownFolders: async () => [{ path: own.path, what: "Purgatorium's own folder" }, { path: '/h/sandboxes', what: "the sandboxes' own files and keys" }], stackOfFiles: async () => 'p9m' }))
// What compose makes of a file
vi.mock('../../../services/compose', async orig => {
  const { configOf } = await import('../../helpers/composeBodies')
  return { ...(await orig<typeof import('../../../services/compose')>()), composeConfig: async (text: string, dir: string) => configOf(text, path.basename(dir)), composeUpService: vi.fn((f: string, _service: string, start: boolean) => recreate(f, start)) }
})
// What host this is: Docker is not asked
vi.mock('../../../services/qemuHost', async orig => ({ ...(await orig<typeof import('../../../services/qemuHost')>()), onDockerDesktop: async () => false }))
// The look at a new folder, for a sandbox that sleeps
vi.mock('../../../services/executor/settings', async orig => {
  const real = await orig<typeof import('../../../services/executor/settings')>()
  return { ...real, setMounts: (n: string, s: string, m: Parameters<typeof real.setMounts>[2]) => real.setMounts(n, s, m, { look: async () => ({ options: ['rw', 'nosuid', 'nodev'], below: [] }) }) }
})
vi.mock('../../../services/sleepSession', async orig => ({ ...(await orig<typeof import('../../../services/sleepSession')>()), openSleepSession: (n: string) => openSleepSession(n) }))
const { withMounts } = await import('../../../services/hostMounts')
/** As 0.26 wrote them while HOST_MOUNT_ROOTS had other folders */
const withThen = (text: string, mounts: Parameters<typeof withMounts>[1]) => withMounts(text, mounts, { stack: 'p9m', roots: ['/srv/shared', '/data/projects'] })
const { default: get } = await import('../../../routes/sandboxes/[name]/mounts/GET')
const { default: post } = await import('../../../routes/sandboxes/[name]/mounts/POST')
const { default: del } = await import('../../../routes/sandboxes/[name]/mounts/DELETE')

const COMPOSE = yaml.dump({
  services: { sandbox: { image: 'dind', volumes: ['docker_data:/var/lib/docker', 'sandbox_opt:/opt'], labels: { 'p9m.name': 'p9m-a1' } } },
  volumes: { docker_data: null, sandbox_opt: null },
})
const req = (method: string, name: string, token: string | null, body?: unknown, query = '') => new Request(`http://p9m.lvh.me/sandboxes/${name}/mounts${query}`, {
  method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
})
const composeOf = (n: string) => yaml.load(fs.readFileSync(`${dir}/${n}/docker-compose.yml`, 'utf8')) as { services: { sandbox: { volumes: unknown[]; labels: Record<string, string> } } }

describe('/sandboxes/<name>/mounts', () => {
  /** Purgatorium in one of the roots, which is not taken then; two folders beside it are named themselves */
  const inProjects = () => { own.path = '/data/projects/p9m'; vi.stubEnv('HOST_MOUNT_ROOTS', '/srv/shared,/data/projects,/data/projects/media,/data/projects/w') }
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv('HOST_MOUNT_ROOTS', '/srv/shared,/data/projects')
    own.path = '/h/p9m'
    for (const s of sandboxes) { fs.mkdirSync(`${dir}/${s.name}`, { recursive: true }); fs.writeFileSync(`${dir}/${s.name}/docker-compose.yml`, COMPOSE) }
  })

  it('the admin adds a mount: into the compose file and its label, the sandbox recreated (running: started)', async () => {
    const res = await post(req('POST', 'p9m-a1', 'admin-secret', { host: '/srv/shared/team', readonly: true }))
    expect(res.status).toBe(200)
    const m = { host: '/srv/shared/team', target: '/mnt/team', readonly: true }
    expect(await res.json()).toEqual({ name: 'p9m-a1', mounts: [m] })
    const sb = composeOf('p9m-a1').services.sandbox
    expect(sb.volumes).toContainEqual({ type: 'volume', source: expect.stringMatching(/^p9m_host_[0-9a-f]{12}$/), target: '/mnt/team', read_only: true, volume: { subpath: 'team', nocopy: true } })
    expect(JSON.parse(sb.labels['p9m.mounts'])).toEqual([m])
    expect(recreate).toHaveBeenCalledWith(`${dir}/p9m-a1/docker-compose.yml`, true)
    // A second one is added next to it; the same target again is refused
    expect((await post(req('POST', 'p9m-a1', 'admin-secret', { host: '/data/projects/w', target: '/work' }))).status).toBe(200)
    const dup = await post(req('POST', 'p9m-a1', 'admin-secret', { host: '/data/projects/x', target: '/work/' }))
    expect(dup.status).toBe(400)
    expect((await dup.json()).error).toMatch(/already/)
    expect((await (await get(req('GET', 'p9m-a1', 'admin-secret'))).json()).mounts).toHaveLength(2)
  })

  it('a folder in the sandboxes folder is refused, whatever the roots, and nothing is recreated', async () => {
    vi.stubEnv('HOST_MOUNT_ROOTS', '/h')
    const res = await post(req('POST', 'p9m-a1', 'admin-secret', { host: '/h/sandboxes/bob/p9m-b1/certs' }))
    expect(res.status).toBe(400)
    expect((await res.json()).error).toMatch(/sandboxes' own files/)
    expect(recreate).not.toHaveBeenCalled()
  })

  it("a folder that is, holds or is in Purgatorium's own is refused under a wide root (400, with the reason); one beside it is not", async () => {
    inProjects()
    for (const host of ['/data/projects', '/data/projects/p9m', '/data/projects/p9m/data']) {
      const res = await post(req('POST', 'p9m-a1', 'admin-secret', { host }))
      expect(res.status, host).toBe(400)
      expect((await res.json()).error).toContain('/data/projects')
    }
    expect(recreate).not.toHaveBeenCalled()
    expect((await post(req('POST', 'p9m-a1', 'admin-secret', { host: '/data/projects/media' }))).status).toBe(200)
  })

  it('one from before that was refused: DELETE takes it away, asleep or not', async () => {
    inProjects()
    const mounts = [{ host: '/data/projects', target: '/mnt/all', readonly: false }]
    for (const name of ['p9m-a1', 'p9m-b1']) {
      const file = `${dir}/${name}/docker-compose.yml`
      fs.writeFileSync(file, withThen(fs.readFileSync(file, 'utf8'), mounts))
      const res = await del(req('DELETE', name, 'admin-secret', undefined, '?target=/mnt/all'))
      expect(res.status, name).toBe(200)
      expect((await res.json()).mounts).toEqual([])
      expect(composeOf(name).services.sandbox.labels?.['p9m.mounts']).toBeUndefined()
    }
  })

  it('the others that go with it are named, in the answer and in the audit event', async () => {
    inProjects()
    const m = (host: string, target: string) => ({ host, target, readonly: false })
    const file = `${dir}/p9m-a1/docker-compose.yml`
    fs.writeFileSync(file, withThen(fs.readFileSync(file, 'utf8'), [m('/srv/shared', '/mnt/s'), m('/data/projects', '/mnt/all'), m('/data/projects/p9m/data', '/mnt/d'), m('/data/projects/w', '/mnt/w')]))
    const { cleanDetail } = await import('../../../services/audit/audited')
    const context = await import('../../../services/audit/context')
    const { ACTIONS } = await import('../../../services/audit/actions')
    const detail: Record<string, unknown> = {}
    const add = vi.spyOn(context, 'addAuditDetail').mockImplementation(d => { Object.assign(detail, d) })
    try {
      const res = await del(req('DELETE', 'p9m-a1', 'admin-secret', undefined, '?target=/mnt/s'))
      expect(await res.json()).toEqual({ name: 'p9m-a1', mounts: [m('/data/projects/w', '/mnt/w')], also_removed: [m('/data/projects', '/mnt/all'), m('/data/projects/p9m/data', '/mnt/d')] })
    } finally { add.mockRestore() }
    const entry = ACTIONS['DELETE sandboxes/[name]/mounts'] as { detail: string[] }
    expect(cleanDetail(detail, entry.detail)).toEqual({ target: '/mnt/s', also: '/mnt/all, /mnt/d' })
  })

  it('the admin removes one by its target; an unknown target is a 404', async () => {
    await post(req('POST', 'p9m-a1', 'admin-secret', { host: '/srv/shared' }))
    await post(req('POST', 'p9m-a1', 'admin-secret', { host: '/data/projects/w' }))
    recreate.mockClear()
    const res = await del(req('DELETE', 'p9m-a1', 'admin-secret', undefined, '?target=%2Fmnt%2Fshared'))
    expect(res.status).toBe(200)
    expect((await res.json()).mounts).toEqual([{ host: '/data/projects/w', target: '/mnt/w', readonly: false }])
    expect(recreate).toHaveBeenCalledWith(`${dir}/p9m-a1/docker-compose.yml`, true)
    expect(composeOf('p9m-a1').services.sandbox.volumes.filter(v => typeof v === 'object')).toHaveLength(1)
    expect((await del(req('DELETE', 'p9m-a1', 'admin-secret', undefined, '?target=/mnt/shared'))).status).toBe(404)
    expect((await del(req('DELETE', 'p9m-a1', 'admin-secret'))).status).toBe(400)
  })

  it('deep sleep: only the compose file changes', async () => {
    expect((await post(req('POST', 'p9m-b1', 'admin-secret', { host: '/srv/shared' }))).status).toBe(200)
    expect(recreate).not.toHaveBeenCalled()
    expect(composeOf('p9m-b1').services.sandbox.labels['p9m.mounts']).toBeDefined()
  })

  it('only the admin adds or removes; the owner (and a token for the sandbox) may list them', async () => {
    const add = await post(req('POST', 'p9m-a1', 'p9m_alice', { host: '/srv/shared' }))
    expect(add.status).toBe(403)
    expect((await add.json()).error).toMatch(/administrator/)
    expect((await post(req('POST', 'p9m-a1', 'p9m_scoped', { host: '/srv/shared' }))).status).toBe(403)
    expect((await del(req('DELETE', 'p9m-a1', 'p9m_alice', undefined, '?target=/mnt/shared'))).status).toBe(403)
    expect(recreate).not.toHaveBeenCalled()
    await post(req('POST', 'p9m-a1', 'admin-secret', { host: '/srv/shared' }))
    for (const t of ['p9m_alice', 'p9m_scoped']) {
      const list = await get(req('GET', 'p9m-a1', t))
      expect(list.status, t).toBe(200)
      expect(await list.json()).toEqual({ name: 'p9m-a1', enabled: true, mounts: [{ host: '/srv/shared', target: '/mnt/shared', readonly: false }] })
    }
    // Someone else's sandbox: as if it did not exist
    expect((await get(req('GET', 'p9m-b1', 'p9m_alice'))).status).toBe(404)
    expect((await get(req('GET', 'p9m-a1', null))).status).toBe(401)
  })

  it('the admin also sees the allowed roots', async () => {
    expect(await (await get(req('GET', 'p9m-a1', 'admin-secret'))).json()).toEqual({ name: 'p9m-a1', enabled: true, roots: ['/srv/shared', '/data/projects'], mounts: [] })
  })

  it('HOST_MOUNT_ROOTS unset: adding is refused (409); the ones already there can still be removed', async () => {
    await post(req('POST', 'p9m-a1', 'admin-secret', { host: '/srv/shared' }))
    vi.stubEnv('HOST_MOUNT_ROOTS', '')
    const res = await post(req('POST', 'p9m-a1', 'admin-secret', { host: '/srv/shared/x' }))
    expect(res.status).toBe(409)
    expect((await res.json()).error).toMatch(/HOST_MOUNT_ROOTS/)
    expect((await (await get(req('GET', 'p9m-a1', 'admin-secret'))).json()).enabled).toBe(false)
    expect((await del(req('DELETE', 'p9m-a1', 'admin-secret', undefined, '?target=/mnt/shared'))).status).toBe(200)
  })

  it('HOST_MOUNT_ROOTS is only /: not taken, and said as that, not as "off"', async () => {
    vi.stubEnv('HOST_MOUNT_ROOTS', '/')
    const res = await post(req('POST', 'p9m-a1', 'admin-secret', { host: '/srv/shared/x' }))
    expect(res.status).toBe(409)
    const { error } = await res.json()
    expect(error).toMatch(/HOST_MOUNT_ROOTS.* \/ .*name the folders themselves/)
    expect(error).not.toContain('off')
    expect(await (await get(req('GET', 'p9m-a1', 'admin-secret'))).json()).toMatchObject({ enabled: true, roots: [] })
  })

  it('400s a path outside the roots or a bad target, 404s a missing sandbox', async () => {
    expect((await post(req('POST', 'p9m-a1', 'admin-secret', { host: '/srv/shared2' }))).status).toBe(400)
    expect((await post(req('POST', 'p9m-a1', 'admin-secret', { host: '/srv/shared', target: '/var/lib/docker' }))).status).toBe(400)
    expect((await post(req('POST', 'p9m-a1', 'admin-secret', { host: '/srv/shared', target: '/etc/x' }))).status).toBe(400)
    expect((await post(req('POST', 'p9m-zz', 'admin-secret', { host: '/srv/shared' }))).status).toBe(404)
    expect(recreate).not.toHaveBeenCalled()
  })

  it("Docker refuses the mount: 409 with Docker's words, the compose file unchanged", async () => {
    recreate.mockRejectedValueOnce(Object.assign(new Error('Command failed'), { stderr: 'Error response from daemon: invalid mount config for type "bind": bind source path does not exist: /srv/shared/gone' }))
    const res = await post(req('POST', 'p9m-a1', 'admin-secret', { host: '/srv/shared/gone' }))
    expect(res.status).toBe(409)
    expect((await res.json()).error).toMatch(/bind source path does not exist: \/srv\/shared\/gone/)
    expect(fs.readFileSync(`${dir}/p9m-a1/docker-compose.yml`, 'utf8')).toBe(COMPOSE)
  })
})
