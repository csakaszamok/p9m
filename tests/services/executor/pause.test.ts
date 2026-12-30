import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { sandboxMeta } from '../../helpers/sandboxMeta'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-pause-'))
const sandboxes = path.join(root, 'sandboxes'), LIST = path.join(root, 'executor', 'paused.json')
vi.stubEnv('SANDBOXES_DIR', sandboxes); vi.stubEnv('EXECUTOR_DATA_DIR', path.join(root, 'executor'))
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

/** The sandboxes' containers as Docker has them, and what compose is asked to do with them; the starts and stops themselves are the real ones (sandboxOps.ts) */
const world = vi.hoisted(() => ({
  status: new Map<string, string>(), did: [] as string[], atOnce: 0, most: 0, gates: new Map<string, Promise<void>>(), fails: new Set<string>(),
  onStop: null as null | ((name: string) => void), onStart: null as null | ((name: string) => void),
  /** Once it is down */
  onStopped: null as null | ((name: string) => void),
  /** Docker's list is slow: what happens after it was made */
  onList: null as null | (() => Promise<void>),
  /** Those whose containers compose is making or starting, whoever asked it to; other containers of a sandbox that run */
  up: new Set<string>(), beside: new Set<string>(),
}))
const nameIn = (composePath: string) => path.basename(path.dirname(composePath))
const doing = vi.hoisted(() => async (what: string, name: string, end: () => void) => {
  world.did.push(`${what} ${name}`)
  world.most = Math.max(world.most, ++world.atOnce)
  try {
    await new Promise(r => setTimeout(r, 2))
    await world.gates.get(`${what} ${name}`)
    if (world.fails.has(`${what} ${name}`)) throw new Error(`${what}: no space left on device`)
    end()
  } finally { world.atOnce-- }
})
vi.mock('../../../services/compose', () => ({
  startUnderWay: (p: string) => world.up.has(nameIn(p)), startsNow: () => [...world.up],
  composeStop: (p: string) => { world.onStop?.(nameIn(p)); return doing('stop', nameIn(p), () => { world.status.set(nameIn(p), 'exited'); world.beside.delete(nameIn(p)); world.onStopped?.(nameIn(p)) }) },
  composeStart: (p: string) => { world.onStart?.(nameIn(p)); return doing('start', nameIn(p), () => world.status.set(nameIn(p), 'running')) },
  composeUp: vi.fn(), composeDown: vi.fn(), composeUpInner: vi.fn(),
}))
vi.mock('../../../services/docker', async orig => ({
  ...(await orig<typeof import('../../../services/docker')>()),
  // The pool's too, so that a pause is seen to leave them alone by itself
  listManagedContainers: async () => { const all = [...world.status].map(([name, status]) => sandboxMeta({ name, status, owner: 'admin' })); await world.onList?.(); return all },
  getSandboxState: async (n: string) => world.status.has(n) ? { name: n, status: world.status.get(n) } : null,
  projectContainers: async (n: string) => [...(world.status.has(n) ? [{ service: 'sandbox', state: world.status.get(n) }] : []), { service: 'egress', state: world.beside.has(n) ? 'running' : 'exited' }],
  containerRunState: async (n: string) => world.status.has(n) ? { running: world.status.get(n) === 'running', startedAt: '', finishedAt: '' } : null,
}))
vi.mock('../../../services/subpathMigration', async orig => ({ ...(await orig<object>()), moveSandbox: async () => 'as it is' }))
vi.mock('../../../services/egress/beforeStart', () => ({ envoyBeforeStart: async (n: string) => { await world.gates.get(`envoy ${n}`) }, imageBeforeStop: async () => null }))
vi.mock('../../../services/sleepPrune', () => ({ keepLastPrune: async () => {}, recreateIfSleepPruneChanged: async () => {} }))
vi.mock('../../../services/project', async orig => ({ ...(await orig<object>()), removeProjectContainers: async (n: string) => { world.status.delete(n) }, nudgeTraefik: async () => {} }))
vi.mock('../../../services/executor/innerLink', () => ({ dropInner: async () => {} }))
vi.mock('../../../services/executor/systemBase', async orig => ({ ...(await orig<object>()), dropOldSystem: async () => {} }))

const { isPaused, pauseAll, resumeAfterStart, resumePaused, _resetPause } = await import('../../../services/executor/pause')
const { sandboxOps } = await import('../../../services/executor/sandboxOps')
const { deepSleepNow } = await import('../../../services/executor/takeDown')
const { busyOf, creatingDone, markCreating } = await import('../../../services/executor/busy')
const { sleptByHand } = await import('../../../services/sleptByHand')
const { lockOf } = await import('../../../services/lock')
const { setLock, markAsleep } = await import('../../../services/lockWrite')
const { holdSandbox, releaseHold } = await import('../../../services/holdWrite')
const { POOL_DIR, POOL_MARKER } = await import('../../../services/sandboxPaths')
const { enforceLockOnce } = await import('../../../services/executor/timerOps')
const { claimStart } = await import('../../../services/startClaim')
const { announceStarted } = await import('../../../services/executor/events')
const { fileTurn, noteBarred, noteMoving, roundAhead, setProblem, settled, forgetMove } = await import('../../../services/executor/moveState')
const { bringBack, resumeHeld } = await import('../../../services/backup/run')
const { failHold, wakeAfterHold } = await import('../../../services/holdWrite')
const { lifecycle } = await import('../../../services/executor/inProcess/lifecycle')
const { systemCaller } = await import('../../../services/executor')

const dirOf = (name: string) => path.join(sandboxes, 'admin', name)
const listed = () => fs.existsSync(LIST) ? JSON.parse(fs.readFileSync(LIST, 'utf8')) as string[] : null
const statuses = () => Object.fromEntries(world.status)
function sandbox(name: string, status: string): void {
  fs.mkdirSync(dirOf(name), { recursive: true })
  fs.writeFileSync(path.join(dirOf(name), 'docker-compose.yml'), 'services: {sandbox: {image: x, labels: {p9m.owner: admin}}}\n')
  world.status.set(name, status)
}
/** A ready one of the pool: nobody's yet */
function readyOne(name: string): void {
  const dir = path.join(sandboxes, POOL_DIR, name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'docker-compose.yml'), 'services: {sandbox: {image: x}}\n')
  fs.writeFileSync(path.join(dir, POOL_MARKER), '{"state":"ready","key":"k","madeAt":""}')
  world.status.set(name, 'running')
}
const soon = (ms = 20) => new Promise<void>(r => setTimeout(r, ms))
/** Purgatorium started again: only what is on the disk is left */
const again = () => { _resetPause(); world.did.length = 0 }
const gate = (what: string) => { let open!: () => void; world.gates.set(what, new Promise<void>(r => { open = r })); return open }
const quick = { waitMs: 100, lookMs: 1 }, long = { waitMs: 5000, lookMs: 1 }
let said: string[] = []

beforeEach(() => {
  fs.rmSync(root, { recursive: true, force: true }); fs.mkdirSync(sandboxes, { recursive: true })
  world.status.clear(); world.gates.clear(); world.fails.clear(); world.up.clear(); world.beside.clear(); world.onStop = world.onStart = world.onStopped = null; world.onList = null; world.most = 0
  again(); said = []
  for (const kind of ['log', 'warn', 'error'] as const) vi.spyOn(console, kind).mockImplementation((...a: unknown[]) => { said.push(a.map(String).join(' ')) })
})

describe('pauseAll', () => {
  it('writes the whole list before the first stop, and puts to sleep what runs, 4 at a time', async () => {
    for (const n of ['a', 'b', 'c', 'd', 'e', 'f', 'g']) sandbox(`p9m-${n}`, 'running')
    sandbox('p9m-asleep', 'exited')
    let atFirst: string[] | null = null
    world.onStop = () => { atFirst ??= listed() }
    const { paused, failed } = await pauseAll(quick)
    const ran = ['p9m-a', 'p9m-b', 'p9m-c', 'p9m-d', 'p9m-e', 'p9m-f', 'p9m-g']
    expect(atFirst).toEqual(ran)
    expect([paused.sort(), failed, listed()]).toEqual([ran, [], ran])
    expect(world.most).toBe(4)
    expect(Object.values(statuses())).not.toContain('running')
    expect([isPaused('p9m-a'), isPaused('p9m-asleep')]).toEqual([true, false])
  })
  it('it is no Sleep: nobody is marked as put to sleep by hand, and a lock does not take hold', async () => {
    sandbox('p9m-a', 'running'); setLock('p9m-a', 'u@x', 'user')
    await pauseAll(quick)
    expect(sleptByHand('p9m-a')).toBe(false)
    expect(lockOf('p9m-a')!.asleep).toBeUndefined()
    // The watch sees it stopped: that is for a moment, as at a backup
    expect(await enforceLockOnce('p9m-a')).toEqual({ enforced: false })
    expect(lockOf('p9m-a')!.asleep).toBeUndefined()
    again()
    expect(await resumePaused()).toEqual({ started: ['p9m-a'], failed: [] })
  })
  it('the list cannot be written: nothing is stopped', async () => {
    sandbox('p9m-a', 'running')
    fs.writeFileSync(path.join(root, 'executor'), 'a file where the folder should be')
    await expect(pauseAll(quick)).rejects.toThrow()
    expect(world.did).toEqual([])
    // And a visit wakes as ever
    sandbox('p9m-b', 'exited')
    expect((await sandboxOps.wakeSandbox('p9m-b')).result).toBe('started')
    await sandboxOps.wakeEnded('p9m-b')
  })
  it('one that does not stop is named, and the others sleep', async () => {
    sandbox('p9m-a', 'running'); sandbox('p9m-b', 'running')
    world.fails.add('stop p9m-a')
    expect(await pauseAll(quick)).toEqual({ paused: ['p9m-b'], failed: ['p9m-a'] })
    expect(said.join('\n')).toMatch(/p9m-a.*no space left on device/)
  })
  it('a second call adds to the list, and does not forget who is on it', async () => {
    sandbox('p9m-a', 'running'); sandbox('p9m-b', 'exited')
    await pauseAll(quick)
    world.status.set('p9m-b', 'running')
    expect(await pauseAll(quick)).toEqual({ paused: ['p9m-b'], failed: [] })
    expect(listed()).toEqual(['p9m-a', 'p9m-b'])
  })
  it('two at once are one: each sandbox is stopped once', async () => {
    sandbox('p9m-a', 'running'); sandbox('p9m-b', 'running')
    const [x, y] = await Promise.all([pauseAll(quick), pauseAll(quick)])
    expect(y).toEqual(x)
    expect(world.did.sort()).toEqual(['stop p9m-a', 'stop p9m-b'])
  })
  it("the pool's ready ones sleep too, after the others: neither listed nor counted, its upkeep starts them", async () => {
    sandbox('p9m-a', 'running'); readyOne('p9m-ready')
    expect(await pauseAll(quick)).toEqual({ paused: ['p9m-a'], failed: [] })
    expect(listed()).toEqual(['p9m-a'])
    expect(world.did).toEqual(['stop p9m-a', 'stop p9m-ready'])
  })
  it("one that a person starts while the pool's are being stopped runs on, and is off the list; a visit still starts nothing", async () => {
    sandbox('p9m-a', 'running'); sandbox('p9m-b', 'running'); readyOne('p9m-ready')
    const open = gate('stop p9m-ready'), p = pauseAll(quick)
    await vi.waitFor(() => expect(world.did).toContain('stop p9m-ready'))
    expect((await sandboxOps.startSandbox('p9m-a')).result).toBe('started')
    expect((await sandboxOps.wakeSandbox('p9m-b')).result).toBe('in_progress')
    expect(listed()).toEqual(['p9m-b'])
    open(); await p
    expect([listed(), statuses()]).toEqual([['p9m-b'], { 'p9m-a': 'running', 'p9m-b': 'exited', 'p9m-ready': 'exited' }])
  })
  it('one that is being made is waited for, then sleeps too', async () => {
    sandbox('p9m-a', 'running'); sandbox('p9m-new', 'running')
    markCreating('p9m-new')
    let made = false, stoppedMade = false
    setTimeout(() => { made = true; creatingDone('p9m-new') }, 30)
    world.onStop = n => { if (n === 'p9m-new') stoppedMade = made }
    const { paused } = await pauseAll({ waitMs: 5000, lookMs: 1 })
    expect([paused.sort(), stoppedMade]).toEqual([['p9m-a', 'p9m-new'], true])
    expect(listed()!.sort()).toEqual(['p9m-a', 'p9m-new'])
  })
  it('one whose making takes too long is named and not cut off', async () => {
    sandbox('p9m-new', 'running'); markCreating('p9m-new')
    try {
      expect(await pauseAll(quick)).toEqual({ paused: [], failed: ['p9m-new'] })
      expect(world.did).toEqual([])
    } finally { creatingDone('p9m-new') }
  })
  describe('one whose containers something else is making or starting', () => {
    it('it is not up yet: waited for, then it sleeps, and is on the list', async () => {
      sandbox('p9m-a', 'created'); world.up.add('p9m-a')
      setTimeout(() => { world.status.set('p9m-a', 'running'); world.up.delete('p9m-a') }, 30)
      expect(await pauseAll(long)).toEqual({ paused: ['p9m-a'], failed: [] })
      expect([listed(), statuses()]).toEqual([['p9m-a'], { 'p9m-a': 'exited' }])
    })
    it('it still runs: not stopped before that is over, and what announces its start late does not take it off the list', async () => {
      sandbox('p9m-a', 'running'); world.up.add('p9m-a')
      let over = false, early = false
      world.onStop = () => { early ||= !over; setTimeout(() => announceStarted('p9m-a', dirOf('p9m-a')), 1) }
      setTimeout(() => { over = true; world.up.delete('p9m-a') }, 30)
      expect(await pauseAll({ waitMs: 5000, lookMs: 10 })).toEqual({ paused: ['p9m-a'], failed: [] })
      expect([early, listed()]).toEqual([false, ['p9m-a']])
    })
    it('between its take-down and its start again', async () => {
      sandbox('p9m-a', 'exited')
      const made = fileTurn('p9m-a', async () => { await new Promise(r => setTimeout(r, 30)); world.status.set('p9m-a', 'running') })
      expect(await pauseAll(long)).toEqual({ paused: ['p9m-a'], failed: [] })
      await made
      expect(listed()).toEqual(['p9m-a'])
    })
    it('its start begins while it waits for its turn: that ends first, then it sleeps', async () => {
      const slow = ['p9m-a', 'p9m-b', 'p9m-c', 'p9m-d'], opens = slow.map(n => gate(`stop ${n}`))
      for (const n of [...slow, 'p9m-e']) sandbox(n, 'running')
      const started = gate('start p9m-e'), p = pauseAll(long)
      await vi.waitFor(() => expect(world.did).toHaveLength(4))
      const start = sandboxOps.startSandbox('p9m-e')
      await vi.waitFor(() => expect(world.did).toContain('start p9m-e'))
      opens.forEach(o => o())
      await soon()
      expect(world.did).not.toContain('stop p9m-e')
      started(); await start
      expect(await p).toEqual({ paused: expect.arrayContaining([...slow, 'p9m-e']), failed: [] })
      expect(world.status.get('p9m-e')).toBe('exited')
    })
    it('its start beside a visit that held the claim: the pause waits for that one too', async () => {
      sandbox('p9m-a', 'exited')
      const visit = claimStart('p9m-a')!, ready = gate('envoy p9m-a'), pressed = sandboxOps.startSandbox('p9m-a')
      visit.release()
      const p = pauseAll(long)
      await soon()
      ready(); await pressed
      expect(await p).toEqual({ paused: ['p9m-a'], failed: [] })
      expect([world.status.get('p9m-a'), listed()]).toEqual(['exited', ['p9m-a']])
    })
    it('a start by hand while its containers are made anew or go: after that, by what it finds then', async () => {
      sandbox('p9m-a', 'exited')
      const renewing = claimStart('p9m-a')!
      let end = () => {}
      const made = fileTurn('p9m-a', () => new Promise<void>(r => { end = r }))
      const pressed = sandboxOps.startSandbox('p9m-a')
      await soon()
      expect(world.did).toEqual([])
      end(); await made; renewing.release()
      expect((await pressed).result).toBe('started')
      expect(world.did).toEqual(['start p9m-a'])
    })
    it('it takes too long: named', async () => {
      sandbox('p9m-a', 'created'); world.up.add('p9m-a')
      expect(await pauseAll(quick)).toEqual({ paused: [], failed: ['p9m-a'] })
      expect(said.join('\n')).toMatch(/p9m-a.*still being made or started/)
    })
    it('taken down to be made anew, its turn not come: named; one that could not be made anew is nobody\'s to wait for', async () => {
      sandbox('p9m-a', 'exited'); sandbox('p9m-b', 'exited')
      noteMoving('p9m-a', 'running'); noteMoving('p9m-b', 'running'); setProblem('p9m-b', { why: 'no image', state: 'down' }); roundAhead()
      try { expect(await pauseAll(quick)).toEqual({ paused: [], failed: ['p9m-a'] }) } finally { roundAhead(false); forgetMove('p9m-a'); forgetMove('p9m-b') }
    })
    it('noted, and no round is under way that would come to it: nobody\'s to wait for', async () => {
      sandbox('p9m-a', 'exited'); sandbox('p9m-b', 'exited'); noteBarred('p9m-a'); noteMoving('p9m-b', 'running')
      try { expect(await pauseAll(quick)).toEqual({ paused: [], failed: [] }) } finally { forgetMove('p9m-a'); forgetMove('p9m-b') }
    })
    it('stopped until its containers may be started: its turn not come, named; found right and not started, nobody\'s to wait for', async () => {
      sandbox('p9m-a', 'exited'); sandbox('p9m-b', 'exited')
      noteBarred('p9m-a'); noteBarred('p9m-b'); settled.set('p9m-b', 'its file'); roundAhead()
      try { expect(await pauseAll(quick)).toEqual({ paused: [], failed: ['p9m-a'] }) } finally { roundAhead(false); forgetMove('p9m-a'); forgetMove('p9m-b') }
    })
  })
  describe('one held for a backup or a restore', () => {
    const job = { cancelled: false } as Parameters<typeof bringBack>[3]
    /** Its backup stopped it, and is over now */
    const backedUp = (name: string, ran = true) => bringBack(name, 'admin', { ran }, job, { resume: resumeHeld })
    it.each([['it ran', true], ['someone visited it meanwhile', false]])('its hold ends during the pause: not started but listed (%s), and the next start wakes it', async (_, ran) => {
      sandbox('p9m-a', 'exited'); sandbox('p9m-b', 'running'); holdSandbox('p9m-a', 'backup', ran)
      if (!ran) wakeAfterHold('p9m-a')
      const p = pauseAll(long)
      await vi.waitFor(() => expect(world.status.get('p9m-b')).toBe('exited'))
      expect(await backedUp('p9m-a', ran)).toBeNull()
      const { paused, failed } = await p
      expect([paused.sort(), failed, listed()!.sort()]).toEqual([['p9m-a', 'p9m-b'], [], ['p9m-a', 'p9m-b']])
      expect(world.did).toEqual(['stop p9m-b'])
      again()
      expect((await resumePaused()).started.sort()).toEqual(['p9m-a', 'p9m-b'])
    })
    it('its hold ends just after the pause: the same', async () => {
      sandbox('p9m-a', 'exited'); holdSandbox('p9m-a', 'backup', true)
      expect(await pauseAll(quick)).toEqual({ paused: [], failed: ['p9m-a'] })
      expect(await backedUp('p9m-a')).toBeNull()
      expect([world.did, listed()]).toEqual([[], ['p9m-a']])
      expect(await resumePaused()).toEqual({ started: ['p9m-a'], failed: [] })
      // The server runs on: a backup starts its sandbox as ever
      holdSandbox('p9m-a', 'backup', true); world.status.set('p9m-a', 'exited'); world.did.length = 0
      expect(await backedUp('p9m-a')).toBeNull()
      expect([world.did, listed()]).toEqual([['start p9m-a'], null])
    })
    it('its hold does not end in time: named, and not stopped', async () => {
      sandbox('p9m-a', 'running'); holdSandbox('p9m-a', 'backup', true)
      try { expect(await pauseAll(quick)).toEqual({ paused: [], failed: ['p9m-a'] }) } finally { releaseHold('p9m-a') }
      expect(world.did).toEqual([])
      expect(said.join('\n')).toMatch(/p9m-a.*backup.*next start/)
    })
    it('let go before the pause, its start still to come: waited for too', async () => {
      sandbox('p9m-a', 'exited'); holdSandbox('p9m-a', 'backup', true); releaseHold('p9m-a', true)
      expect(await pauseAll(quick)).toEqual({ paused: [], failed: ['p9m-a'] })
    })
    it.each(['backup', 'restore'] as const)('one that slept before its %s: waited for too, and not on the list', async reason => {
      sandbox('p9m-a', 'exited'); holdSandbox('p9m-a', reason, false)
      let over = false
      const p = pauseAll(long).then(r => { expect(over).toBe(true); return r })
      await soon()
      over = true; releaseHold('p9m-a')
      expect(await p).toEqual({ paused: [], failed: [] })
      expect([world.did, listed(), said]).toEqual([[], null, []])
    })
    it.each([['backup', /its backup.*sleeps on/], ['restore', /its restore.*restored again/]] as const)('one that slept before its %s, which does not end in time: named, and not on the list', async (reason, why) => {
      sandbox('p9m-a', 'exited'); holdSandbox('p9m-a', reason, false)
      try { expect(await pauseAll(quick)).toEqual({ paused: [], failed: ['p9m-a'] }) } finally { releaseHold('p9m-a') }
      expect([world.did, listed()]).toEqual([[], null])
      expect(said.join('\n')).toMatch(why)
    })
    it('one that a failed restore keeps is not waited for', async () => {
      sandbox('p9m-b', 'exited')
      holdSandbox('p9m-b', 'restore', true); failHold('p9m-b', 'no space')
      const began = Date.now()
      try { expect(await pauseAll(long)).toEqual({ paused: [], failed: [] }) } finally { releaseHold('p9m-b') }
      expect(Date.now() - began).toBeLessThan(3000)
    })
  })
  it('one that could not be stopped and runs on is off the list: the watch and its lock hold for it as ever', async () => {
    sandbox('p9m-a', 'running'); sandbox('p9m-b', 'running')
    world.fails.add('stop p9m-a')
    await pauseAll(quick)
    expect(listed()).toEqual(['p9m-b'])
  })
  it("no start of the server's own gets through, whoever asks and without saying so; a person's does", async () => {
    sandbox('p9m-a', 'running')
    await pauseAll(quick)
    const start = lifecycle['sandbox.start']
    for (const task of ['wake', 'tcp'] as const) expect(await start(systemCaller(task), { name: 'p9m-a' })).toEqual({ result: 'under_way' })
    expect([world.did, listed()]).toEqual([['stop p9m-a'], ['p9m-a']])
    expect(await start({ sub: 'admin', role: 'admin', via: 'session' }, { name: 'p9m-a' })).toMatchObject({ result: 'started' })
  })
  it('one that something starts again meanwhile is stopped again; one that always comes back is named', async () => {
    sandbox('p9m-a', 'running'); sandbox('p9m-b', 'running')
    const stopped: string[] = []
    // Sablier, by a request on a router Traefik has not dropped yet
    world.onStopped = n => { if (n === 'p9m-b' || !stopped.includes(n)) world.status.set(n, 'running'); stopped.push(n) }
    expect(await pauseAll(long)).toEqual({ paused: ['p9m-a'], failed: ['p9m-b'] })
    expect(stopped.sort()).toEqual(['p9m-a', 'p9m-a', 'p9m-b', 'p9m-b', 'p9m-b'])
  })
  it('while it lasts and a little after, a visit and a watch start nothing; whoever presses Start does, and it is off the list', async () => {
    sandbox('p9m-a', 'running'); sandbox('p9m-b', 'exited'); sandbox('p9m-c', 'running')
    const open = gate('stop p9m-a')
    const p = pauseAll(quick)
    await vi.waitFor(() => expect(world.status.get('p9m-c')).toBe('exited'))
    const nothingStarts = async () => {
      expect((await sandboxOps.wakeSandbox('p9m-b')).result).toBe('in_progress')
      expect((await sandboxOps.wakeSandbox('p9m-c')).result).toBe('in_progress')
      expect(await sandboxOps.startSandbox('p9m-c', { unlessUnderWay: true })).toEqual({ result: 'under_way' })
    }
    await nothingStarts()
    open(); await p
    await nothingStarts()
    expect(world.did.filter(d => d.startsWith('start'))).toEqual([])
    expect((await sandboxOps.startSandbox('p9m-c')).result).toBe('started')
    expect([isPaused('p9m-c'), listed()]).toEqual([false, ['p9m-a']])
  })
  it('nobody stops the server after it: a visit wakes again after a few minutes', async () => {
    sandbox('p9m-a', 'running')
    await pauseAll(quick)
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 3 * 60_000 })
    try {
      expect((await sandboxOps.wakeSandbox('p9m-a')).result).toBe('started')
      await sandboxOps.wakeEnded('p9m-a')
    } finally { vi.useRealTimers() }
    expect(isPaused('p9m-a')).toBe(false)
  })
  it('the web is told of it, so that the session watch leaves it alone', async () => {
    sandbox('p9m-a', 'running'); sandbox('p9m-b', 'exited')
    await pauseAll(quick)
    expect([(await busyOf('p9m-a'))?.paused, (await busyOf('p9m-b'))?.paused]).toEqual([true, undefined])
  })
  it('a deep sleep by hand that begins while the pause waits for the list of what runs: the next start does not wake it', async () => {
    sandbox('p9m-a', 'running'); sandbox('p9m-b', 'running')
    const open = gate('stop p9m-a')
    let deep: Promise<void> | undefined
    world.onList = async () => {
      if (deep) return
      deep = deepSleepNow('p9m-a')
      await vi.waitFor(() => expect(world.did).toEqual(['stop p9m-a']))
    }
    const p = pauseAll(long)
    try { await vi.waitFor(() => expect(listed()).toEqual(['p9m-a', 'p9m-b'])) } finally { open(); await deep }
    expect(await p).toEqual({ paused: ['p9m-b'], failed: [] })
    expect(listed()).toEqual(['p9m-b'])
    sandbox('p9m-a', 'exited'); again()
    expect(await resumePaused()).toEqual({ started: ['p9m-b'], failed: [] })
  })
})

describe('resumePaused', () => {
  it('wakes those that ran, 4 at a time, and not the others; then the list is gone', async () => {
    const ran = ['p9m-a', 'p9m-b', 'p9m-c', 'p9m-d', 'p9m-e', 'p9m-f']
    for (const n of ran) sandbox(n, 'running')
    sandbox('p9m-asleep', 'exited')
    await pauseAll(quick)
    again(); world.most = 0
    const { started, failed } = await resumePaused()
    expect([started.sort(), failed]).toEqual([ran, []])
    expect(world.most).toBe(4)
    expect(statuses()).toEqual({ ...Object.fromEntries(ran.map(n => [n, 'running'])), 'p9m-asleep': 'exited' })
    expect(fs.existsSync(LIST)).toBe(false)
  })
  it('nothing listed: nothing is done', async () => {
    sandbox('p9m-a', 'exited')
    expect(await resumePaused()).toEqual({ started: [], failed: [] })
    expect([world.did, said]).toEqual([[], []])
  })
  it('one put to sleep by hand stays asleep, and stays marked so', async () => {
    sandbox('p9m-a', 'running'); sandbox('p9m-b', 'running')
    await sandboxOps.stopSandbox('p9m-b')
    await pauseAll(quick)
    await sandboxOps.stopSandbox('p9m-a') // Sleep, after the pause
    again()
    expect(await resumePaused()).toEqual({ started: [], failed: [] })
    expect([sleptByHand('p9m-a'), sleptByHand('p9m-b'), fs.existsSync(LIST)]).toEqual([true, true, false])
  })
  it('one locked since, asleep, stays so', async () => {
    sandbox('p9m-a', 'running')
    await pauseAll(quick)
    setLock('p9m-a', 'u@x', 'user'); markAsleep('p9m-a')
    again()
    expect(await resumePaused()).toEqual({ started: [], failed: [] })
    expect(world.did).toEqual([])
  })
  it('one deleted since is passed over', async () => {
    sandbox('p9m-a', 'running'); sandbox('p9m-b', 'running')
    await pauseAll(quick)
    fs.rmSync(dirOf('p9m-a'), { recursive: true }); world.status.delete('p9m-a')
    again()
    expect(await resumePaused()).toEqual({ started: ['p9m-b'], failed: [] })
    expect(said.filter(l => l.includes('p9m-a'))).toEqual([])
  })
  it('one that does not start is named and left asleep; the others start, and nobody is tried for ever', async () => {
    for (const n of ['p9m-a', 'p9m-b', 'p9m-c']) sandbox(n, 'running')
    await pauseAll(quick)
    again(); world.fails.add('start p9m-b')
    const { started, failed } = await resumePaused()
    expect([started.sort(), failed]).toEqual([['p9m-a', 'p9m-c'], ['p9m-b']])
    expect(said.join('\n')).toMatch(/p9m-b.*no space left on device/)
    expect([world.status.get('p9m-b'), fs.existsSync(LIST)]).toEqual(['exited', false])
  })
  it('one that was stopped until its containers may be started comes after those that ran before the stop, wherever it is on the list', async () => {
    sandbox('p9m-a', 'running'); await pauseAll(quick)
    sandbox('p9m-b', 'running'); await pauseAll(quick)
    expect(listed()).toEqual(['p9m-a', 'p9m-b'])
    again(); noteBarred('p9m-a'); const open = gate('start p9m-b')
    const r = resumePaused()
    try {
      await vi.waitFor(() => expect(world.did).toContain('start p9m-b'))
      await soon(); expect(world.did).toEqual(['start p9m-b'])
    } finally { open(); await r; forgetMove('p9m-a') }
    expect(await r).toEqual({ started: ['p9m-b', 'p9m-a'], failed: [] })
  })
  it('one put into deep sleep by hand while others are still being woken: not woken when its turn comes', async () => {
    const ran = ['p9m-a', 'p9m-b', 'p9m-c', 'p9m-d', 'p9m-e']
    for (const n of ran) sandbox(n, 'running')
    await pauseAll(quick)
    again()
    const open = ran.slice(0, 4).map(n => gate(`start ${n}`)), r = resumePaused()
    try {
      await vi.waitFor(() => expect(world.did).toHaveLength(4))
      await deepSleepNow('p9m-e'); sandbox('p9m-e', 'exited')
    } finally { open.forEach(o => o()); await r }
    expect((await r).started.sort()).toEqual(ran.slice(0, 4))
    expect(world.did).not.toContain('start p9m-e')
  })
  it('the list cannot be read any more when the turn of one comes: it is woken all the same', async () => {
    const ran = ['p9m-a', 'p9m-b', 'p9m-c', 'p9m-d', 'p9m-e']
    for (const n of ran) sandbox(n, 'running')
    await pauseAll(quick)
    again()
    const open = ran.slice(0, 4).map(n => gate(`start ${n}`)), r = resumePaused()
    try {
      await vi.waitFor(() => expect(world.did).toHaveLength(4))
      fs.writeFileSync(LIST, '["p9m-e",')
    } finally { open.forEach(o => o()); await r }
    expect((await r).started.sort()).toEqual(ran)
  })
  it('a start cut off half way: those not begun yet are still on the list', async () => {
    const ran = ['p9m-a', 'p9m-b', 'p9m-c', 'p9m-d', 'p9m-e', 'p9m-f']
    for (const n of ran) sandbox(n, 'running')
    await pauseAll(quick)
    again()
    const open = ran.map(n => gate(`start ${n}`))
    const p = resumePaused()
    await vi.waitFor(() => expect(world.did).toHaveLength(4))
    expect(listed()).toEqual(ran)
    open[0]()
    await vi.waitFor(() => expect(listed()).toEqual(ran.slice(1)))
    open.forEach(o => o()); await p
  })
  it.each([['broken', '["p9m-a",'], ['empty', ''], ['no list', '{"a":1}'], ['with what is no name', '["../../etc", 7, null]']])('a list that is %s: nobody is woken, and it is not in the way of the next', async (_, text) => {
    sandbox('p9m-a', 'exited')
    fs.mkdirSync(path.dirname(LIST), { recursive: true }); fs.writeFileSync(LIST, text)
    expect(isPaused('p9m-a')).toBe(false)
    expect(await resumePaused()).toEqual({ started: [], failed: [] })
    expect(world.did).toEqual([])
    expect(fs.existsSync(LIST)).toBe(false)
    if (!text.includes('etc')) expect(said.join('\n')).toMatch(/paused\.json/)
    world.status.set('p9m-a', 'running'); fs.writeFileSync(LIST, text)
    await pauseAll(quick)
    expect(listed()).toEqual(['p9m-a'])
  })
  it('two at once are one', async () => {
    sandbox('p9m-a', 'running')
    await pauseAll(quick)
    again()
    const [x, y] = await Promise.all([resumePaused(), resumePaused()])
    expect([x, y]).toEqual([{ started: ['p9m-a'], failed: [] }, x])
    expect(world.did).toEqual(['start p9m-a'])
  })
  it('asked for during a pause: once that is over', async () => {
    sandbox('p9m-a', 'running')
    const open = gate('stop p9m-a')
    const p = pauseAll(quick), r = resumePaused()
    await vi.waitFor(() => expect(world.did).toEqual(['stop p9m-a']))
    open()
    expect(await p).toEqual({ paused: ['p9m-a'], failed: [] })
    expect(await r).toEqual({ started: ['p9m-a'], failed: [] })
    expect(world.status.get('p9m-a')).toBe('running')
  })
  it('a pause during it: no other is woken, and all that ran are on the list again', async () => {
    const ran = ['p9m-a', 'p9m-b', 'p9m-c', 'p9m-d', 'p9m-e', 'p9m-f']
    for (const n of ran) sandbox(n, 'running')
    await pauseAll(quick)
    again()
    const open = ran.slice(0, 4).map(n => gate(`start ${n}`))
    const r = resumePaused()
    await vi.waitFor(() => expect(world.did).toHaveLength(4))
    const p = pauseAll(quick)
    open.forEach(o => o())
    expect((await r).started.sort()).toEqual(ran.slice(0, 4))
    expect((await p).paused.sort()).toEqual(ran.slice(0, 4))
    expect(listed()!.sort()).toEqual(ran)
    expect(world.did).not.toContain('start p9m-e')
    expect(Object.values(statuses())).not.toContain('running')
  })
})

describe("the executor's own start", () => {
  describe('a stop that was cut off: the executor was killed meanwhile', () => {
    const cutOff = (...names: string[]) => { fs.mkdirSync(path.dirname(LIST), { recursive: true }); fs.writeFileSync(LIST, JSON.stringify(names)) }
    const start = async () => {
      const s = resumeAfterStart()
      await s.settle()
      const migrated = statuses(), done = resumePaused()
      s.go()
      return { migrated, ...await done }
    }
    it('Docker goes on with it, and the container goes down after the first look: that stop ends first, then it is woken', async () => {
      sandbox('p9m-a', 'exited'); sandbox('p9m-b', 'running')
      cutOff('p9m-a', 'p9m-b')
      const down = new Promise<void>(r => setTimeout(() => { world.status.set('p9m-b', 'exited'); r() }, 30))
      world.gates.set('stop p9m-b', down) // a second stop waits for the first
      const { migrated, started, failed } = await start()
      await down
      expect([started.sort(), failed]).toEqual([['p9m-a', 'p9m-b'], []])
      expect(migrated['p9m-b']).toBe('exited') // no migration meets it on its way down
      expect([statuses(), listed()]).toEqual([{ 'p9m-a': 'running', 'p9m-b': 'running' }, null])
    })
    it('cut between its containers: the sandbox itself is down, another one of it is not yet', async () => {
      sandbox('p9m-a', 'exited'); world.beside.add('p9m-a')
      cutOff('p9m-a')
      expect((await start()).started).toEqual(['p9m-a'])
      expect(world.did).toEqual(['stop p9m-a', 'start p9m-a'])
    })
    it('that stop fails: said, and all of its containers are started again', async () => {
      sandbox('p9m-a', 'running'); world.fails.add('stop p9m-a')
      cutOff('p9m-a')
      expect((await start()).failed).toEqual([])
      expect(world.did).toEqual(['stop p9m-a', 'start p9m-a'])
      expect(said.join('\n')).toMatch(/p9m-a.*no space left on device/)
    })
    it('nothing else is stopped: not one that is not on the list, nor one that is gone or held', async () => {
      sandbox('p9m-a', 'running'); sandbox('p9m-b', 'running'); holdSandbox('p9m-b', 'backup', true)
      cutOff('p9m-b', 'p9m-gone')
      const s = resumeAfterStart()
      try { await s.settle() } finally { releaseHold('p9m-b') }
      expect(world.did).toEqual([])
    })
    describe('someone starts one of them meanwhile', () => {
      const slow = ['p9m-a', 'p9m-b', 'p9m-c', 'p9m-d']
      /** Four slow stops at work, and p9m-e, asleep, waits for its turn */
      const fifth = async () => {
        for (const n of slow) sandbox(n, 'running')
        sandbox('p9m-e', 'exited'); cutOff(...slow, 'p9m-e')
        const opens = slow.map(n => gate(`stop ${n}`)), s = resumeAfterStart(), settled = s.settle({ waitMs: 5000, lookMs: 1 })
        await vi.waitFor(() => expect(world.did).toHaveLength(4))
        const wakes = async () => {
          const woken = resumePaused()
          s.go()
          expect(await woken).toEqual({ started: expect.arrayContaining(slow), failed: [] })
          expect([new Set(Object.values(statuses())), listed()]).toEqual([new Set(['running']), null])
          expect(world.did).not.toContain('stop p9m-e')
        }
        return { open: () => opens.forEach(o => o()), settled, wakes }
      }
      it('a person starts one whose turn has not come: it is not stopped', async () => {
        const { open, settled, wakes } = await fifth()
        expect((await sandboxOps.startSandbox('p9m-e')).result).toBe('started')
        open(); await settled
        expect(world.status.get('p9m-e')).toBe('running')
        await wakes()
      })
      it('a visit does, and its start is still under way at its turn: the same', async () => {
        const { open, settled, wakes } = await fifth(), started = gate('start p9m-e')
        expect((await sandboxOps.wakeSandbox('p9m-e')).result).toBe('started')
        world.status.set('p9m-e', 'running') // as far as Docker is; compose still starts the others
        open(); await soon()
        expect(world.did).not.toContain('stop p9m-e')
        started(); await settled
        await wakes()
      })
      it.each([['Start', () => sandboxOps.startSandbox('p9m-a')], ['Restart', () => sandboxOps.restartSandbox('p9m-a')], ["The backup's start", () => sandboxOps.resumeSandbox('p9m-a')]])('%s of the one whose stop is being ended: started once that is over', async (_, press) => {
        sandbox('p9m-a', 'running'); cutOff('p9m-a')
        const open = gate('stop p9m-a'), s = resumeAfterStart(), settled = s.settle()
        await vi.waitFor(() => expect(world.did).toEqual(['stop p9m-a']))
        const pressed = press()
        // It is down, and another container of it is not yet: a start now would meet the end of that stop
        world.status.set('p9m-a', 'exited'); await soon(200)
        expect(world.did).toEqual(['stop p9m-a'])
        open(); await settled
        await pressed
        expect([world.did, listed()]).toEqual([['stop p9m-a', 'start p9m-a'], null])
        s.go(); await soon()
        expect(statuses()).toEqual({ 'p9m-a': 'running' })
      })
      it('Restart of one that still runs meanwhile: no second stop beside that one', async () => {
        sandbox('p9m-a', 'running'); cutOff('p9m-a')
        const open = gate('stop p9m-a'), settled = resumeAfterStart().settle()
        await vi.waitFor(() => expect(world.did).toEqual(['stop p9m-a']))
        const pressed = sandboxOps.restartSandbox('p9m-a')
        await soon(200)
        open(); await settled; await pressed
        expect([world.did, statuses(), listed()]).toEqual([['stop p9m-a', 'start p9m-a'], { 'p9m-a': 'running' }, null])
      })
      it('a visit to the one whose stop is being ended, or its own wake: waits, and it is woken with the others', async () => {
        sandbox('p9m-a', 'running'); cutOff('p9m-a')
        const open = gate('stop p9m-a'), s = resumeAfterStart(), settled = s.settle()
        await vi.waitFor(() => expect(world.did).toEqual(['stop p9m-a']))
        expect(await sandboxOps.wakeSandbox('p9m-a')).toEqual({ result: 'in_progress', from: 'asleep' })
        expect(await sandboxOps.startSandbox('p9m-a', { unlessUnderWay: true })).toEqual({ result: 'under_way' })
        open(); await settled
        expect([statuses(), listed()]).toEqual([{ 'p9m-a': 'exited' }, ['p9m-a']])
        const woken = resumePaused()
        s.go()
        expect((await woken).started).toEqual(['p9m-a'])
      })
      it('Start of one that Docker is still stopping finds it running: that stop is ended after it, and it is woken', async () => {
        sandbox('p9m-a', 'running'); cutOff('p9m-a')
        const started = gate('start p9m-a'), pressed = sandboxOps.startSandbox('p9m-a')
        await vi.waitFor(() => expect(world.did).toEqual(['start p9m-a']))
        const s = resumeAfterStart(), settled = s.settle({ waitMs: 5000, lookMs: 1 })
        await soon()
        expect(world.did).toEqual(['start p9m-a'])
        started()
        expect(await pressed).toEqual({ result: 'running' })
        await settled
        expect([statuses(), listed()]).toEqual([{ 'p9m-a': 'exited' }, ['p9m-a']])
        const woken = resumePaused()
        s.go()
        expect((await woken).started).toEqual(['p9m-a'])
        expect([statuses(), listed()]).toEqual([{ 'p9m-a': 'running' }, null])
      })
      it('its start ends after the look at its list, while its stop waits for its turn: not stopped, since nothing would wake it', async () => {
        sandbox('p9m-a', 'running')
        expect(await sandboxOps.pauseSandbox('p9m-a')).toBe(false)
        expect(world.did).toEqual([])
      })
      it.each([['Start', () => sandboxOps.startSandbox('p9m-a')], ['Restart', () => sandboxOps.restartSandbox('p9m-a')], ["The backup's start", () => sandboxOps.resumeSandbox('p9m-a')]])('%s beside a visit that held the claim and has started nothing: not stopped, although no claim tells of it and compose is not at work yet', async (_, press) => {
        sandbox('p9m-a', 'exited'); world.beside.add('p9m-a'); cutOff('p9m-a')
        const visit = claimStart('p9m-a')!, ready = gate('envoy p9m-a'), pressed = press()
        visit.release()
        const settled = resumeAfterStart().settle({ waitMs: 5000, lookMs: 1 })
        await soon(200)
        expect(world.did).toEqual([])
        ready(); await pressed; await settled
        // The stop is the start's own: one beside it still ran, and would have been left stopped (stopUnderWay.ts)
        expect([world.did, statuses(), listed()]).toEqual([['stop p9m-a', 'start p9m-a'], { 'p9m-a': 'running' }, null])
      })
      it('its start does not end: said, and not stopped', async () => {
        sandbox('p9m-a', 'running'); world.up.add('p9m-a'); cutOff('p9m-a')
        await resumeAfterStart().settle(quick)
        expect([world.did, listed()]).toEqual([[], ['p9m-a']])
        expect(said.join('\n')).toMatch(/p9m-a.*start.*under way/)
      })
    })
    it('a pause asked for meanwhile: the one on its way down is named, and stays on the list', async () => {
      sandbox('p9m-a', 'running'); cutOff('p9m-a')
      const open = gate('stop p9m-a'), settled = resumeAfterStart().settle()
      await vi.waitFor(() => expect(world.did).toEqual(['stop p9m-a']))
      expect(await pauseAll(quick)).toEqual({ paused: [], failed: ['p9m-a'] })
      expect(listed()).toEqual(['p9m-a'])
      expect(said.join('\n')).toMatch(/p9m-a is still on its way down/)
      open(); await settled
      expect([statuses(), listed()]).toEqual([{ 'p9m-a': 'exited' }, ['p9m-a']])
      again()
      expect(await resumePaused()).toEqual({ started: ['p9m-a'], failed: [] })
    })
    it('that stop ends during the last look of the pause, whose list still has it running: the same', async () => {
      sandbox('p9m-a', 'running'); cutOff('p9m-a')
      const open = gate('stop p9m-a'), settled = resumeAfterStart().settle()
      await vi.waitFor(() => expect(world.did).toEqual(['stop p9m-a']))
      world.onList = async () => { open(); await settled }
      expect(await pauseAll({ waitMs: 0, lookMs: 1 })).toEqual({ paused: [], failed: ['p9m-a'] })
      expect([statuses(), listed()]).toEqual([{ 'p9m-a': 'exited' }, ['p9m-a']])
    })
  })
  it('nothing is woken before its migrations are through, also when a script asks; then once', async () => {
    sandbox('p9m-a', 'running')
    await pauseAll(quick)
    again()
    const start = resumeAfterStart()
    const asked = resumePaused()
    await new Promise(r => setTimeout(r, 20))
    expect(world.did).toEqual([])
    start.go()
    expect(await asked).toEqual({ started: ['p9m-a'], failed: [] })
    start.go()
    await new Promise(r => setTimeout(r, 20))
    expect(world.did).toEqual(['start p9m-a'])
  })
  it('a pause during the migrations does not wait for them, and what it stopped stays asleep after them', async () => {
    sandbox('p9m-a', 'running')
    const start = resumeAfterStart()
    expect(await pauseAll(quick)).toEqual({ paused: ['p9m-a'], failed: [] })
    start.go()
    await new Promise(r => setTimeout(r, 20))
    expect([world.did, listed()]).toEqual([['stop p9m-a'], ['p9m-a']])
  })
  it('a start that does not go through wakes nobody, says why to who asks, and keeps the list', async () => {
    sandbox('p9m-a', 'running')
    await pauseAll(quick)
    again()
    resumeAfterStart().never('another Purgatorium runs here')
    await expect(resumePaused()).rejects.toMatchObject({ status: 409, message: expect.stringContaining('another Purgatorium runs here') })
    expect([world.did, listed()]).toEqual([[], ['p9m-a']])
  })
})
