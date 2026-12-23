import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// Real files, a small Docker in memory: what is there of a project, and what of it cannot be removed
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-pool-')).replace(/\\/g, '/')
const POOL = `${root}/sb/Pool`
for (const [k, v] of Object.entries({ SANDBOXES_DIR: `${root}/sb`, DEFAULT_TEMPLATE: 'empty', DEFAULT_RUNTIME: 'sysbox', HOST_ADDRESS: '127.0.0.1', HOST_DOMAIN: 'lvh.me',
  TEMPLATES_DIR: './templates', RUNTIMES_DIR: './runtimes', EXECUTOR_DATA_DIR: `${root}/data`, SANDBOX_SUBNET_POOL: '10.99.0.0/24' })) vi.stubEnv(k, v)
const d = vi.hoisted(() => ({ containers: new Map<string, { service: string; state: string }[]>(), networks: new Set<string>(), volumes: new Set<string>(), holders: new Set<string>(), stuck: '', socatHealthyAfter: 3, asked: 0, dead: '', onUp: () => {} }))
const refused = vi.hoisted(() => (what: string) => { if (d.stuck === what) throw new Error(`Docker says no to ${what}`) })
vi.mock('../../../../services/dockerClient', () => ({ dockerode: () => ({
  listNetworks: async (o?: { filters?: { label: string[] } }) => [...d.networks].filter(n => !o || o.filters!.label[0].endsWith(`=${n}`)).map(n => ({ Id: n, Name: `${n}_default` })),
  getNetwork: (id: string) => ({ remove: async () => { refused('a network'); d.networks.delete(id) } }),
  listContainers: async (o: { filters?: { label: string[] } }) => {
    const name = o?.filters?.label[0].split('=')[1] ?? ''
    d.asked++
    return (d.containers.get(name) ?? []).map(c => ({ State: c.state, Labels: { 'com.docker.compose.project': name, 'com.docker.compose.service': c.service },
      Status: c.state !== 'running' ? 'Exited (1) 2 seconds ago' : c.service !== 'socat' ? 'Up 3 seconds' : `Up 3 seconds (${d.asked >= d.socatHealthyAfter ? 'healthy' : 'health: starting'})` }))
  },
}) }))
vi.mock('../../../../services/docker', async orig => ({ ...(await orig<object>()),
  listManagedContainers: async () => [], resolveHostSandboxesDir: async () => '/host/opt/sandboxes', engineApiVersion: async () => '1.48', dockerSubnets: async () => [], restartIfRunning: async () => {},
  hostResources: async () => ({ cpus: 1, memory: 2 ** 40 }),
}))
vi.mock('../../../../services/compose', async orig => ({ ...(await orig<object>()), composeUp: async (file: string) => {
  const name = path.posix.basename(path.posix.dirname(file))
  d.onUp()
  d.containers.set(name, ['sandbox', 'frps', 'socat', 'egress'].map(service => ({ service, state: service === d.dead ? 'exited' : 'running' })))
  d.networks.add(name); d.volumes.add(`${name}_docker_data`); d.holders.add(name)
  refused('compose')
} }))
vi.mock('../../../../services/project', async orig => ({ ...(await orig<object>()),
  removeProjectContainers: async (n: string) => { refused('a container'); d.containers.delete(n) },
  listProjectVolumes: async (n: string) => [...d.volumes].filter(v => v.startsWith(`${n}_`)),
  removeVolume: async (v: string) => { refused('a volume'); d.volumes.delete(v) },
}))
vi.mock('../../../../services/executor/ownFolders', () => ({ stackOfFiles: async () => 'p9m', ownStack: async () => null }))
vi.mock('../../../../services/executor/systemBase', async orig => ({ ...(await orig<object>()),
  ensureBase: async () => ({ ref: 'x', key: 'k', shift: { uid: 165536, gid: 165536 }, mountpoint: '/b' }), makeSystem: async () => ({ system_base: '/b', system_dir: '/s' }),
  removeHolder: async (n: string) => { refused('the holder'); d.holders.delete(n) }, removeSystemVolume: async () => {}, hasSystemVolume: async () => false, cleanUnusedBases: async () => [] }))
vi.mock('../../../../services/egress/gateways', async orig => ({ ...(await orig<object>()), egressStatusSettled: async () => 'active' }))

const { dropPoolSandbox, makeReady, newPoolDir, readMarker, writeMarker } = await import('../../../../services/executor/pool/marker')
const { announceStarted, announceStopped, announcedForTests } = await import('../../../../services/executor/events')
const { identityOf, NOBODY, writtenIdentity } = await import('../../../../services/sandboxIdentity')
const { allSandboxDirs, forgetSandboxDir, isNobodys, sandboxDir } = await import('../../../../services/sandboxPaths')
const { isCreating } = await import('../../../../services/executor/busy')
const { subnetsInCompose } = await import('../../../../services/subnetPool')

const text = (dir: string, f = 'docker-compose.yml') => fs.readFileSync(`${dir}/${f}`, 'utf8')
/** Time goes on by itself: what waits for a second does not */
const run = async <T>(p: Promise<T>): Promise<T> => {
  let over = false
  const done = p.finally(() => { over = true })
  done.catch(() => {})
  while (!over) { await new Promise(r => setImmediate(r)); await vi.advanceTimersByTimeAsync(250) }
  return done
}
const real = fs.renameSync
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  for (const all of [d.containers, d.networks, d.volumes, d.holders]) all.clear()
  Object.assign(d, { stuck: '', socatHealthyAfter: 3, asked: 0, dead: '', onUp: () => {} })
  fs.rmSync(`${root}/sb`, { recursive: true, force: true }); fs.mkdirSync(`${root}/sb/ann@x.test/p9m-anns`, { recursive: true })
  fs.writeFileSync(`${root}/sb/ann@x.test/p9m-anns/docker-compose.yml`, '      p9m.owner: ann@x.test\n')
  forgetSandboxDir()
})
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })
afterAll(() => { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }) })

describe('makeReady', () => {
  it('owner label p9m-pool, no x-p9m, empty authorized_keys, no ssh-key, no registry.hash, no incarnation', async () => {
    const name = await run(makeReady('k1')), dir = `${POOL}/${name}`
    expect(sandboxDir(name)).toBe(dir)
    expect(isNobodys(name)).toBe(true)
    expect(writtenIdentity(text(dir)).owner).toBe(NOBODY)
    expect(text(dir)).not.toContain('x-p9m')
    expect(text(dir)).toContain(`Pool/${name}`)
    expect(text(dir, 'authorized_keys')).toBe('')
    expect(fs.readdirSync(dir)).toEqual(expect.arrayContaining(['certs', 'egress.json', 'envoy.yaml', 'frps.toml', 'pool.json', 'ssh-host-keys']))
    for (const f of ['ssh-key', 'ssh-key.pub', 'ssh-extra-keys', 'registry.hash', 'incarnation', 'extras.json']) expect(fs.existsSync(`${dir}/${f}`), f).toBe(false)
    // The host has one CPU: as a create of a user, cut to it
    expect(text(dir)).toMatch(/cpus: '?1'?\n/)
    // A user of that name is nobody's either
    expect(identityOf(text(dir)).owner).toBe(NOBODY)
  })
  it('the marker says filling until socat is healthy, then ready', async () => {
    d.socatHealthyAfter = 10
    const states: string[] = []
    d.onUp = () => { states.push(readMarker(allSandboxDirs().find(s => s.nobodys)!.dir)!.state) }
    const made = makeReady('k2')
    let name = ''
    made.then(n => { name = n }, () => {})
    while (!name) {
      const dir = allSandboxDirs().find(s => s.nobodys)?.dir
      if (dir && d.asked > 0 && d.asked < 10) { states.push(readMarker(dir)!.state); expect(isCreating(path.basename(dir))).toBe(true) }
      await new Promise(r => setImmediate(r)); await vi.advanceTimersByTimeAsync(250)
    }
    expect(states.length).toBeGreaterThan(5)
    expect(new Set(states)).toEqual(new Set(['filling']))
    expect(readMarker(`${POOL}/${name}`)).toMatchObject({ state: 'ready', key: 'k2', madeAt: expect.stringMatching(/^\d{4}-.*Z$/) })
    expect(isCreating(name)).toBe(false)
  })
  it.each([
    ['socat is not healthy in 120 s', () => { d.socatHealthyAfter = 1e9 }, /not ready after 120 s.*socat: Up 3 seconds \(health: starting\)/],
    ['one container does not run', () => { d.dead = 'sandbox'; d.socatHealthyAfter = 0 }, /sandbox: Exited \(1\)/],
    ['compose up fails', () => { d.stuck = 'compose' }, /Docker says no to compose/],
  ])('%s: containers, volumes, network and folder are gone, and the error says why', async (_what, set, why) => {
    set()
    await expect(run(makeReady('k3'))).rejects.toThrow(why)
    expect([d.containers.size, d.networks.size, d.volumes.size, d.holders.size]).toEqual([0, 0, 0, 0])
    expect(fs.readdirSync(POOL)).toEqual([])
    expect(allSandboxDirs().map(s => s.name)).toEqual(['p9m-anns'])
  })
  it('no opt/sandboxes there: nothing is made in its place', async () => {
    fs.rmSync(`${root}/sb`, { recursive: true, force: true })
    vi.stubEnv('SANDBOXES_DIR', '')
    try { await expect(run(makeReady('k4'))).rejects.toThrow(/not mounted|missing/) } finally { vi.stubEnv('SANDBOXES_DIR', `${root}/sb`) }
    expect(fs.existsSync(`${root}/sb`)).toBe(false)
  })
  it('killed at each step: there is never a folder in Pool with a sandbox\'s name and without a marker', async () => {
    let looked = 0
    const look = () => {
      looked++
      for (const f of fs.existsSync(POOL) ? fs.readdirSync(POOL) : []) if (!f.startsWith('.')) expect(readMarker(`${POOL}/${f}`), f).not.toBeNull()
    }
    for (const op of ['mkdirSync', 'writeFileSync', 'renameSync', 'rmSync'] as const) {
      const as = fs[op] as (...a: unknown[]) => unknown
      vi.spyOn(fs, op).mockImplementation(((...a: unknown[]) => {
        // One that is taken away under its own name could lose its marker first
        if (op === 'rmSync' && path.posix.dirname(String(a[0])) === POOL) expect(path.basename(String(a[0]))).toMatch(/^\./)
        look(); try { return as(...a) } finally { look() }
      }) as never)
    }
    const name = await run(makeReady('k5'))
    await run(dropPoolSandbox(name))
    d.stuck = 'compose'
    await expect(run(makeReady('k5'))).rejects.toThrow()
    expect(looked).toBeGreaterThan(60)
    expect(fs.readdirSync(POOL)).toEqual([])
  })
  it('no started event and no line in the journal for a ready one', async () => {
    const before = (await announcedForTests(null)).length
    const name = await run(makeReady('k6')), dir = `${POOL}/${name}`
    // Started again by the pool's round, or stopped
    expect(announceStarted(name, dir)).toBeNull()
    announceStopped(name, dir)
    await run(dropPoolSandbox(name))
    expect((await announcedForTests(null)).length).toBe(before)
    expect(fs.existsSync(`${dir}/incarnation`)).toBe(false)
  })
})

describe('dropPoolSandbox', () => {
  it.each(['a container', 'a network', 'a volume', 'the holder', 'the folder'])('%s cannot be removed: dropping, failures 1, the error kept, the /28 still taken; the second call ends it', async what => {
    const name = await run(makeReady('k7')), dir = `${POOL}/${name}`
    const block = subnetsInCompose(text(dir))
    expect(block.length).toBeGreaterThan(0)
    d.stuck = what
    if (what === 'the folder') vi.spyOn(fs, 'renameSync').mockImplementation(((a: string, b: string) => { if (d.stuck && String(b).includes('.gone-')) throw new Error('Docker says no to the folder'); real(a, b) }) as never)
    for (const failures of [1, 2]) {
      await expect(run(dropPoolSandbox(name))).rejects.toThrow(`Docker says no to ${what}`)
      expect(readMarker(dir)).toMatchObject({ state: 'dropping', key: 'k7', failures, error: `Docker says no to ${what}` })
    }
    expect(subnetsInCompose(text(allSandboxDirs().find(s => s.name === name)!.dir))).toEqual(block)
    d.stuck = ''
    await run(dropPoolSandbox(name))
    expect([d.containers.size, d.networks.size, d.volumes.size, d.holders.size, fs.readdirSync(POOL).length]).toEqual([0, 0, 0, 0, 0])
    await run(dropPoolSandbox(name)) // gone: nothing to do
  })
  it('one that is somebody\'s is not touched', async () => {
    d.containers.set('p9m-anns', [])
    await expect(run(dropPoolSandbox('p9m-anns'))).rejects.toThrow(/somebody/)
    const name = await run(makeReady('k8')), dir = `${POOL}/${name}`
    fs.writeFileSync(`${dir}/docker-compose.yml`, text(dir).replaceAll(NOBODY, 'ann@x.test'))
    fs.rmSync(`${dir}/pool.json`)
    await expect(run(dropPoolSandbox(name))).rejects.toThrow(/somebody/)
    expect([d.containers.has('p9m-anns'), d.containers.has(name), fs.existsSync(dir)]).toEqual([true, true, true])
  })
  it('one that lost its marker and has no owner goes too', async () => {
    const name = await run(makeReady('k9'))
    fs.rmSync(`${POOL}/${name}/pool.json`)
    await run(dropPoolSandbox(name))
    expect(fs.readdirSync(POOL)).toEqual([])
  })
})

describe('the marker', () => {
  it('a new folder has it from the start; what an earlier try left under the other name goes', () => {
    fs.mkdirSync(`${POOL}/.new-p9m-a`, { recursive: true }); fs.writeFileSync(`${POOL}/.new-p9m-a/old`, 'x')
    const dir = newPoolDir('p9m-a', 'k')
    expect([dir, fs.readdirSync(dir), readMarker(dir)!.state]).toEqual([`${POOL}/p9m-a`, ['pool.json'], 'filling'])
  })
  it('none, or one that cannot be read: null; and it makes no folder that is gone', () => {
    const dir = newPoolDir('p9m-b', 'k')
    fs.writeFileSync(`${dir}/pool.json`, '{"state":')
    expect(readMarker(dir)).toBeNull()
    expect(readMarker(`${POOL}/p9m-none`)).toBeNull()
    expect(() => writeMarker(`${POOL}/p9m-none`, { state: 'ready', key: 'k', madeAt: '' })).toThrow()
    expect(fs.existsSync(`${POOL}/p9m-none`)).toBe(false)
  })
})
