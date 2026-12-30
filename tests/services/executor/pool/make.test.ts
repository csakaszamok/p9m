import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { clean, d, fakeTime, mocks, POOL, root, run, text } from '../../../helpers/poolDocker'

vi.mock('../../../../services/dockerClient', () => mocks.dockerClient())
vi.mock('../../../../services/docker', orig => mocks.docker(orig))
vi.mock('../../../../services/compose', orig => mocks.compose(orig))
vi.mock('../../../../services/project', orig => mocks.project(orig))
vi.mock('../../../../services/executor/ownFolders', () => mocks.ownFolders())
vi.mock('../../../../services/executor/systemBase', orig => mocks.systemBase(orig))
vi.mock('../../../../services/egress/gateways', orig => mocks.gateways(orig))
vi.mock('../../../../services/sysboxVersion', orig => mocks.sysboxVersion(orig))

const { dropPoolSandbox, makeReady, newPoolDir, readMarker, writeMarker } = await import('../../../../services/executor/pool/marker')
const { announceStarted, announceStopped, announcedForTests } = await import('../../../../services/executor/events')
const { identityOf, NOBODY, writtenIdentity } = await import('../../../../services/sandboxIdentity')
const { allSandboxDirs, forgetSandboxDir, isNobodys, sandboxDir } = await import('../../../../services/sandboxPaths')
const { isCreating } = await import('../../../../services/executor/busy')
const { subnetsInCompose } = await import('../../../../services/subnetPool')

const real = fs.renameSync
beforeEach(() => {
  fakeTime()
  clean()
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
    // It starts with the weight of any other: a user's create goes before it
    expect(d.weighted).toEqual([])
    // And it is ready only with all of it started
    expect(d.answeredEarly).toEqual([])
    // A user of that name is nobody's either
    expect(identityOf(text(dir)).owner).toBe(NOBODY)
  })
  it('the marker says filling until socat is healthy, then ready', async () => {
    d.socatHealthyAfter = 10
    const states: string[] = []
    d.onUp = async () => { states.push(readMarker(allSandboxDirs().find(s => s.nobodys)!.dir)!.state) }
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
