import { afterEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { askEngine, engineProblem, EngineTooOld, looseSources, looseSourcesWarning, requireEngine, sayLooseSources } from '../../../services/executor/engine'
import { startExecutor } from '../../../services/executor/main'
import { testProofs } from '../../helpers/proofs'
import { testSocket } from '../../helpers/testSocket'

const v = (engine: string, api: string, compose = '2.39.1') => ({ engine, api, compose })
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs() })

describe('engineProblem', () => {
  it.each([['25.0.5', '1.44'], ['24', '1.43'], ['20.10.24+dfsg1', '1.41'], ['dev', '1.44'], ['', '1.44'], ['25.0.5', ''], ['24', '']])('Docker Engine %j, API %j: too old', (engine, api) => {
    expect(engineProblem(v(engine, api))).toMatch(/needs Docker Engine 26\.0\.2 \(API 1\.45\) and Docker Compose 2\.26\.0/)
  })
  it.each([['26.0.0', '1.45'], ['26.0.1', '1.45'], ['v26.0.1-ce', '1.45'], ['26.0.0+dfsg1', ''], ['26.0.0-rc.3', '1.45']])('Docker Engine %j, API %j: refused, with why and both ways on', (engine, api) => {
    const said = engineProblem(v(engine, api))!
    for (const part of [engine, 'needs Docker Engine 26.0.2', 'an open docker exec can hang', 'nothing was changed; update Docker, or go back to the newest 0.26', 'then docker compose up -d']) expect(said).toContain(part)
    expect(said).not.toContain('\n')
  })
  it.each([['26.0.2', '1.45'], ['26.0.10', '1.45'], ['26.1.0', '1.45'], ['26.1.1', '1.45'], ['26.1.4-ce', '1.45'], ['27.0.0-rc.1', '1.46'], ['29.1', '1.52'], ['26.1.5+dfsg1', '1.45'], ['28.2.2-0ubuntu1~24.04.1', '1.50'],
    // The API is the engine's own word on what it can do, whatever its version is called
    ['dev', '1.45'], ['', '1.48'], ['0.0.0-20251201', '1.52'], ['5f3e2a1', '1.47'], ['library-import', '1.51'], ['25.0.13', '1.45'], ['x', '2.0'],
    // No API version: then the engine's
    ['26.1.4-ce', ''], ['27.0.0-rc.1', ''], ['v29.1.0', 'x'],
    // Neither can be read: not known to be old
    ['dev', ''], ['', ''], ['0.0.0-dev', ''], ['5f3e2a1', '']])('Docker Engine %j, API %j: goes on', (engine, api) => {
    expect(engineProblem(v(engine, api))).toBeNull()
  })
  it.each(['v2.25.0', '2.25.0', '2.9.0', '1.29.2'])('Compose %s: too old', compose => { expect(engineProblem(v('29.1.0', '1.52', compose))).toContain(compose.replace('v', '')) })
  it.each(['2.26.0', 'v2.26.0', '5.8.1', '2.29.1-desktop.1', '2.33.1+ds1-0ubuntu1', 'dev', ''])('Compose %j: goes on', compose => { expect(engineProblem(v('29.1.0', '1.52', compose))).toBeNull() })
  it.each([['dev', '1.45'], ['', '1.45'], ['0.0.0-20251201', '1.45'], ['26.0', '1.45'], ['26', '1.45'], ['v26.0-ce', '1.45'], ['26.0', '']])('Docker Engine %j, API %j may be 26.0.0 or 26.0.1: goes on, and says so', async (engine, api) => {
    const log = vi.fn((_s: string) => {})
    await requireEngine(async () => v(engine, api), { log })
    expect(log).toHaveBeenCalledTimes(1)
    expect(log.mock.calls[0][0]).toMatch(/^\[executor\] WARNING: .*26\.0\.0 and 26\.0\.1 are not supported.*does not say which it is.*going on.*26\.0\.2/)
  })
  it.each([['26.0.2', '1.45'], ['26.1', '1.45'], ['26.1.4-ce', ''], ['25.0.13', '1.45'], ['dev', '1.46'], ['', '1.52'], ['26.0', '1.46'], ['27', '']])('Docker Engine %j, API %j is neither: not a word', async (engine, api) => {
    const log = vi.fn((_s: string) => {})
    await requireEngine(async () => v(engine, api), { log })
    expect(log).not.toHaveBeenCalled()
  })
  it('names both versions, what is needed, and both ways on, in one line', () => {
    const said = engineProblem(v('25.0.5', '1.44', 'v2.39.1'))!
    for (const part of ['25.0.5', '1.44', '2.39.1', 'nothing was changed; update Docker, or go back to the newest 0.25', 'then docker compose up -d']) expect(said).toContain(part)
    expect(said).not.toContain('\n')
  })
})

describe('looseSourcesWarning', () => {
  it.each(['26.0.1', '26.0.2', '26.1.0', '26.1.5+dfsg1', 'v26.1.4-ce', '26.1'])('Docker Engine %s, new containers with loose filtering: said', engine => {
    const said = looseSourcesWarning(engine, '2\n')!
    for (const part of [engine, 'WARNING', 'around their gateway', 'Update Docker to 27.0', 'net.core.devconf_inherit_init_net=2', 'stop and start']) expect(said).toContain(part)
    expect(said).not.toContain('\n')
  })
  it.each([['26.0.0', '2'], ['27.0.1', '2'], ['29.10.2', '2'], ['', '2'], ['dev', '2'], ['126.1.0', '2'], ['26.1.4', '1'], ['26.1.4', '0'], ['26.1.4', '']])('Docker Engine %j, %j: nothing', (engine, value) => {
    expect(looseSourcesWarning(engine, value)).toBeNull()
  })
  it("the executor's own value, as any new container has it; what cannot be read, and a server that filters nothing, says nothing", async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const ask = vi.fn(async () => v('26.1.4', '1.45'))
    await sayLooseSources({ ask, read: () => '2\n' })
    expect(warn).toHaveBeenCalledTimes(1)
    await sayLooseSources({ ask, read: () => { throw new Error('ENOENT') } })
    await sayLooseSources({ ask: async () => { throw new Error('no answer') }, read: () => '2' })
    vi.stubEnv('EGRESS_FIREWALL', 'off')
    await sayLooseSources({ ask, read: () => '2' })
    expect(warn).toHaveBeenCalledTimes(1)
    expect(ask).toHaveBeenCalledTimes(1)
  })
})

describe('looseSources', () => {
  it('for the line at the end of the migrations: the same, and also that Docker did not say its version on a host that filters loosely', async () => {
    const ask = async () => v('26.1.4', '1.45'), silent = async () => { throw new Error('no answer') }
    expect(await looseSources({ ask, read: () => '2\n' })).toMatch(/^with Docker Engine 26\.1\.4 .*Update Docker to 27\.0/)
    expect(await looseSources({ ask: silent, read: () => '2' })).toMatch(/no answer.*26\.0\.2 to 26\.1/)
    expect(await looseSources({ ask: async () => v('29.1.0', '1.52'), read: () => '2' })).toBeNull()
    expect(await looseSources({ ask: silent, read: () => '1' })).toBeNull()
    expect(await looseSources({ ask, read: () => { throw new Error('ENOENT') } })).toBeNull()
  })
})

describe('requireEngine', () => {
  const quiet = () => ({ sleep: vi.fn(async (_ms: number) => {}), log: vi.fn((_s: string) => {}) })
  it('an old engine: EngineTooOld; a new one: goes on', async () => {
    await expect(requireEngine(async () => v('25.0.5', '1.44'), quiet())).rejects.toBeInstanceOf(EngineTooOld)
    await expect(requireEngine(async () => v('26.0.1', '1.45'), quiet())).rejects.toBeInstanceOf(EngineTooOld)
    await requireEngine(async () => v('26.0.2', '1.45'), quiet())
  })
  it('Docker does not answer: waited for, said once in a while, not taken for old', async () => {
    let n = 0
    const o = quiet()
    await requireEngine(async () => { if (++n < 40) throw new Error('connect ENOENT /run/docker-filter/docker.sock'); return v('29.1.0', '1.52') }, o)
    expect(n).toBe(40)
    expect(o.sleep).toHaveBeenCalledTimes(39)
    expect(o.log).toHaveBeenCalledTimes(2)
    expect(o.log.mock.calls[0][0]).toMatch(/Docker does not answer.*ENOENT/)
  })
  it('an old one that answers late is still refused', async () => {
    let n = 0
    await expect(requireEngine(async () => { if (++n < 3) throw new Error('no'); return v('24.0.7', '1.43') }, quiet())).rejects.toBeInstanceOf(EngineTooOld)
  })
  it('with a time limit it gives up, and does not call Docker old', async () => {
    let clock = 0
    const err = await requireEngine(async () => { throw new Error('no daemon') }, { log: () => {}, sleep: async ms => { clock += ms }, now: () => clock, forMs: 10_000 }).then(() => null, (e: Error) => e)
    expect(clock).toBeLessThanOrEqual(10_000)
    expect(err).not.toBeInstanceOf(EngineTooOld)
    expect(err!.message).toMatch(/Docker does not answer.*no daemon.*[Nn]othing was changed/)
  })
  it('the limit is for all of it: a Docker that hangs does not make it longer', async () => {
    const started = Date.now()
    await expect(requireEngine(() => new Promise(() => {}), { log: () => {}, forMs: 60 })).rejects.toThrow(/Docker does not answer/)
    expect(Date.now() - started).toBeLessThan(5_000)
  })
  it.each(['', 'dev'])('a Compose that says %j: goes on, and says so', async compose => {
    const o = quiet()
    await requireEngine(async () => v('29.1.0', '1.52', compose), o)
    expect(o.log.mock.calls.flat().join()).toMatch(/WARNING.*Compose.*cannot be read.*2\.26\.0/)
  })
  it('both can be read: not a word', async () => {
    const o = quiet()
    await requireEngine(async () => v('29.1.0', '1.52'), o)
    expect(o.log).not.toHaveBeenCalled()
  })
  it('neither version can be read: goes on, and says so', async () => {
    const o = quiet()
    await requireEngine(async () => v('dev', ''), o)
    expect(o.log.mock.calls.flat().join()).toMatch(/WARNING.*cannot be read.*26\.0/)
  })
  it('asks Docker and its own compose; a compose that does not run is not an old one, a Docker that hangs is no answer', async () => {
    const docker = async () => ({ Version: '26.1.4', ApiVersion: '1.45' })
    expect(await askEngine({ docker, compose: async () => 'v2.39.1\n' })).toEqual({ engine: '26.1.4', api: '1.45', compose: '2.39.1' })
    expect(await askEngine({ docker, compose: async () => { throw new Error('ENOENT') } })).toEqual({ engine: '26.1.4', api: '1.45', compose: '' })
    expect(await askEngine({ docker: async () => ({}), compose: async () => '' })).toEqual({ engine: '', api: '', compose: '' })
    await expect(askEngine({ docker: () => new Promise(() => {}), compose: async () => '', timeoutMs: 20 })).rejects.toThrow('no answer')
  })
})

describe('the one-shot p9m-engine', () => {
  /** The entry itself, in this process, on a Docker of its own: its exit code, when, and what it said */
  async function run(ask: () => Promise<{ engine: string; api: string; compose: string }>) {
    vi.resetModules()
    vi.useFakeTimers()
    vi.doMock('../../../services/executor/engine', async load => {
      const real = await load() as typeof import('../../../services/executor/engine')
      return { ...real, requireEngine: (_: unknown, o: object) => real.requireEngine(ask, o) }
    })
    const said = vi.spyOn(console, 'error').mockImplementation(() => {}); vi.spyOn(console, 'warn').mockImplementation(() => {})
    const exits: Array<[unknown, number]> = [], started = Date.now()
    vi.spyOn(process, 'exit').mockImplementation(((code: unknown) => { exits.push([code, Date.now() - started]) }) as never)
    try {
      await import('../../../services/executor/askEngine')
      const at = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); return [...exits] }
      return { early: await at(9_000), later: await at(2_000), end: await at(10 * 60_000), said: said.mock.calls.flat().join('\n') }
    } finally { vi.useRealTimers(); vi.doUnmock('../../../services/executor/engine') }
  }
  it('Docker is new enough: 0, at once', async () => {
    const r = await run(async () => v('29.1.0', '1.52'))
    expect([r.early, r.end.length, r.said]).toEqual([[[0, 0]], 1, ''])
  })
  it('too old: says FATAL, and exits 1 ten seconds later (compose starts nothing more after it)', async () => {
    const r = await run(async () => v('25.0.5', '1.44'))
    expect([r.early, r.later]).toEqual([[], [[1, 10_000]]])
    expect(r.said).toMatch(/^FATAL: .*25\.0\.5.*then docker compose up -d/)
  })
  it('Docker does not answer, or hangs: 1 within about two minutes in all', async () => {
    for (const ask of [async () => { throw new Error('ENOENT') }, () => new Promise<never>(() => {})]) {
      const r = await run(ask)
      expect(r.end).toHaveLength(1)
      expect(r.end[0][0]).toBe(1)
      expect(r.end[0][1]).toBeLessThanOrEqual(130_000)
      expect(r.said).toMatch(/^FATAL: Docker does not answer/)
    }
  })
})

describe('the executor on an old Docker', () => {
  it('ends before it touches a file or listens', async () => {
    const top = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-engine-'))
    try {
      const box = path.join(top, 'sandboxes', 'u', 'demo')
      fs.mkdirSync(box, { recursive: true, mode: 0o700 }); fs.mkdirSync(path.join(top, 'executor'))
      fs.writeFileSync(path.join(box, 'docker-compose.yml'), 'services: {}\n', { mode: 0o600 })
      vi.stubEnv('SANDBOXES_DIR', path.join(top, 'sandboxes')); vi.stubEnv('EXECUTOR_DATA_DIR', path.join(top, 'executor')); vi.stubEnv('P9M_INNER_SOCKET', '/nowhere/inner.sock'); vi.stubEnv('AUDIT_DIR', path.join(top, 'executor', 'audit'))
      const state = () => ['.', ...fs.readdirSync(top, { recursive: true }) as string[]].sort().map(f => { const s = fs.lstatSync(path.join(top, f)); return `${f} ${s.mode} ${s.uid}:${s.gid} ${s.ino} ${s.mtimeMs} ${s.ctimeMs}` })
      const before = state(), at = testSocket()
      await expect(startExecutor({ path: at, proofs: testProofs().proofs, engine: () => requireEngine(async () => v('25.0.5', '1.44')) })).rejects.toBeInstanceOf(EngineTooOld)
      expect(state()).toEqual(before)
      expect(fs.existsSync(at)).toBe(false)
      // A new install's version: not on a Docker that is refused, at once on one that is not
      const [mark, record] = ['new-install', 'version.json'].map(f => path.join(top, 'executor', f))
      fs.writeFileSync(mark, ''); vi.stubEnv('P9M_PACKAGE_JSON', path.join(process.cwd(), 'package.json'))
      await expect(startExecutor({ path: at, proofs: testProofs().proofs, engine: () => requireEngine(async () => v('25.0.5', '1.44')) })).rejects.toBeInstanceOf(EngineTooOld)
      expect([fs.existsSync(mark), fs.existsSync(record)]).toEqual([true, false])
      const running = await startExecutor({ path: at, background: false, proofs: testProofs().proofs, engine: async () => {} })
      await running.close()
      expect([fs.existsSync(mark), fs.existsSync(record)]).toEqual([false, true])
    } finally { fs.rmSync(top, { recursive: true, force: true }) }
  })
})
