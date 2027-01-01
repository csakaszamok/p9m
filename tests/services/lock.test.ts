import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import yaml from 'js-yaml'
import { sandboxMeta } from '../helpers/sandboxMeta'
import type { SandboxMeta } from '../../services/docker'

import { announced, applyAnnounced, runEventWorker } from '../helpers/executorEvents'
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-lock-'))
vi.stubEnv('SANDBOXES_DIR', root)
vi.stubEnv('ADMIN_TOKEN', 'admin-secret')
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

// The docker compose commands run; `gate`: what they wait for
const docker = vi.hoisted(() => ({ commands: [] as string[], gate: undefined as Promise<void> | undefined }))
vi.mock('node:child_process', async orig => ({
  ...(await orig<typeof import('node:child_process')>()),
  exec: (cmd: string, _o: object, done: (err: null, out: { stdout: string; stderr: string }) => void) => {
    docker.commands.push(cmd)
    void Promise.resolve(docker.gate).then(() => done(null, { stdout: '', stderr: '' }))
  },
}))
// It lists no container, so composeUp has compose start them all (up -d)
vi.mock('../../services/dockerClient', async orig => ({ ...(await orig<object>()), dockerode: () => ({ listContainers: async () => [] }) }))
let live: SandboxMeta[] = []
vi.mock('../../services/docker', async orig => ({
  ...(await orig<typeof import('../../services/docker')>()),
  listManagedContainers: vi.fn(async () => live), getSandboxState: vi.fn(async () => null), listedSandboxState: vi.fn(async () => null), restartIfRunning: vi.fn(async () => {}),
}))
vi.mock('../../services/executor/systemBase', async orig => ({ ...(await orig<object>()), removeHolder: vi.fn(async () => {}), removeSystemVolume: vi.fn(async () => {}), hasSystemVolume: vi.fn(async () => false), cleanUnusedBases: vi.fn(async () => []) }))
vi.mock('../../services/project', async orig => ({
  ...(await orig<typeof import('../../services/project')>()), removeProjectContainers: vi.fn(async () => {}), nudgeTraefik: vi.fn(async () => {}),
  stopProjectContainers: vi.fn(async () => { throw new Error('docker down') }), listProjectVolumes: vi.fn(),
}))
// Without a console.yml it would count as strict, and ask the login service for a certificate of its own
vi.mock('../../services/consoleTls', async orig => ({ ...(await orig<typeof import('../../services/consoleTls')>()), strictNow: () => false }))
vi.mock('../../services/sysboxVersion', async orig => ({ ...(await orig<typeof import('../../services/sysboxVersion')>()), sysboxVersion: async () => null }))
vi.mock('../../services/kataVersion', async orig => ({ ...(await orig<typeof import('../../services/kataVersion')>()), kataVersion: async () => null }))
vi.mock('../../services/gvisorVersion', async orig => ({ ...(await orig<typeof import('../../services/gvisorVersion')>()), gvisorVersion: async () => null }))
// Requests through Traefik (the Sablier session probes): frps answers, so the first one is enough
const probes = vi.hoisted(() => [] as string[])
vi.mock('node:http', async () => {
  const { EventEmitter } = await import('node:events')
  const request = (opts: { headers: Record<string, string> }, cb: (res: unknown) => void) => {
    probes.push(opts.headers.host)
    const res = Object.assign(new EventEmitter(), { statusCode: 404, setEncoding: () => {} })
    setImmediate(() => { cb(res); res.emit('end') })
    return Object.assign(new EventEmitter(), { destroy: () => {}, end: () => {} })
  }
  return { default: { request }, request }
})
// p9m-keys is told of a removal over a socket, which those requests are not
vi.mock('../../services/keys/web', async orig => ({ ...(await orig<typeof import('../../services/keys/web')>()), keys: () => ({ call: async () => true }) }))

const { lockOf, assertNotSealed, lockedNames, LockedError } = await import('../../services/lock')
const { setLock, markAsleep, removeLock } = await import('../../services/lockWrite')
const { composeUp, composeStart, composeCreate, composeUpService, composeStop, startUnderWay } = await import('../../services/compose')
const { sandboxService } = await import('../../services/sandbox')
const { holdOf } = await import('../../services/hold')
const { holdSandbox, releaseHold } = await import('../../services/holdWrite')
const { wakeByHost, primeSablierSession } = await import('../../services/wake')
const { claimStart, startInProgress } = await import('../../services/startClaim')
const project = await import('../../services/project')
const { deepSleepNow } = await import('../../services/executor/takeDown')
const { stopHeld } = await import('../../services/backup/run')
const ADMIN = { sub: 'admin', role: 'admin', via: 'admin-token' } as const

// A sandbox as made before every migration at Purgatorium's start
const OLD_COMPOSE = (name: string) => yaml.dump({
  services: {
    sandbox: {
      // qemu: a kind the image migration moves on any host (sysbox and kata need the host's version)
      image: 'ghcr.io/csakaszamok/foxglove:0.1.0-qemu', environment: { FRP_SERVER_PORT: '7000', BASE_DOMAIN: 'old.example' }, networks: ['default', 'traefik-net'],
      labels: { 'p9m.owner': 'u@x', 'p9m.deep_sleep_after': '7d' }, volumes: ['docker_data:/var/lib/docker'],
    },
    frps: { networks: ['default'] },
    socat: {
      networks: ['default', 'traefik-net'],
      labels: {
        'traefik.http.routers.x.rule': `HostRegexp(\`^${name.slice(4)}-[a-z0-9-]+[.]old.example$\`)`, 'traefik.http.routers.x.entrypoints': 'web,websecure',
        [`traefik.http.middlewares.sablier-${name}.plugin.sablier.sessionDuration`]: '30m',
      },
    },
  },
}, { lineWidth: -1 })
const FRPS = 'bindPort = 7000\nvhostHTTPPort = 8080\n'
const dirOf = (name: string) => path.join(root, 'u@x', name)
const composeOf = (name: string) => `${dirOf(name)}/docker-compose.yml`
const lockFile = (name: string) => path.join(dirOf(name), 'lock.json')
const post = (p: string, body?: unknown) => new Request(`http://localhost${p}`, { method: 'POST', headers: { Authorization: 'Bearer admin-secret' }, ...(body ? { body: JSON.stringify(body) } : {}) })
const container = (name: string, status = 'exited') => sandboxMeta({ name, owner: 'u@x', status })

beforeEach(() => {
  for (const name of ['p9m-a', 'p9m-b']) {
    fs.rmSync(dirOf(name), { recursive: true, force: true })
    fs.mkdirSync(dirOf(name), { recursive: true })
    fs.writeFileSync(composeOf(name), OLD_COMPOSE(name))
  }
  live = []
  docker.commands.length = 0
  docker.gate = undefined
  probes.length = 0
})

const seal = (name: string) => { setLock(name, 'u@x', 'user'); markAsleep(name) }

// A delete waits for the web to forget it (services/executorEvents.ts)
runEventWorker()

describe('a lock', () => {
  it('is written next to the compose file, and says who and since when', () => {
    expect(lockOf('p9m-a')).toBeNull()
    expect(lockedNames()).toEqual([])
    const lock = setLock('p9m-a', 'u@x', 'user')
    expect(lock).toEqual({ by: 'u@x', role: 'user', at: expect.stringMatching(/^\d{4}-.*Z$/) })
    expect(lockOf('p9m-a')).toEqual(lock)
    expect(JSON.parse(fs.readFileSync(lockFile('p9m-a'), 'utf8'))).toEqual(lock)
    expect(lockOf('p9m-b')).toBeNull()
    expect(lockedNames()).toEqual(['p9m-a'])
  })
  it.skipIf(process.platform === 'win32')('is for Purgatorium only to read: the web through its group', () => {
    setLock('p9m-a', 'u@x', 'user')
    expect(fs.statSync(lockFile('p9m-a')).mode & 0o777).toBe(0o640)
  })
  it('remembers that the sandbox was seen asleep, and keeps the rest', () => {
    const lock = setLock('p9m-a', 'u@x', 'user')
    markAsleep('p9m-a')
    expect(lockOf('p9m-a')).toEqual({ ...lock, asleep: true })
    markAsleep('p9m-b')
    expect(lockOf('p9m-b')).toBeNull()
  })
  it('set again by the owner: as it was', () => {
    seal('p9m-a')
    const was = lockOf('p9m-a')
    expect(setLock('p9m-a', 'u@x', 'user')).toEqual(was)
  })
  it("an admin's takes the place of the owner's, asleep as it was; the owner's never that of an admin's", () => {
    seal('p9m-a')
    expect(setLock('p9m-a', 'root@x', 'admin')).toMatchObject({ by: 'root@x', role: 'admin', asleep: true })
    expect(() => setLock('p9m-a', 'u@x', 'user')).toThrow(LockedError)
    expect(lockOf('p9m-a')).toMatchObject({ by: 'root@x', role: 'admin' })
  })
  it('is removed, also twice', () => {
    setLock('p9m-a', 'u@x', 'user')
    removeLock('p9m-a')
    removeLock('p9m-a')
    expect(lockOf('p9m-a')).toBeNull()
  })
  it('of an unknown sandbox: none, and none can be set', () => {
    expect(lockOf('p9m-none')).toBeNull()
    expect(() => setLock('p9m-none', 'u@x', 'user')).toThrow('Sandbox not found: p9m-none')
    expect(() => { removeLock('p9m-none'); markAsleep('p9m-none') }).not.toThrow()
  })
  // A damaged file must not unlock what someone locked
  it("that cannot be read counts as an admin's, asleep", () => {
    for (const text of ['', '{"by":', 'null', '[]', '{"by":"u@x","role":"other","at":""}']) {
      fs.writeFileSync(lockFile('p9m-a'), text)
      expect(lockOf('p9m-a'), text).toMatchObject({ role: 'admin', asleep: true })
      expect(() => assertNotSealed(composeOf('p9m-a')), text).toThrow(LockedError)
    }
  })
  it.skipIf(process.platform === 'win32')('a symlink in its place counts as one that cannot be read', () => {
    fs.symlinkSync(path.join(root, 'nowhere.json'), lockFile('p9m-a'))
    expect(lockOf('p9m-a')).toMatchObject({ role: 'admin', asleep: true })
    removeLock('p9m-a')
    expect(lockOf('p9m-a')).toBeNull()
  })
  it('its error says who unlocks it, without naming the admin', () => {
    expect(new LockedError('p9m-a', { by: 'u@x', role: 'user', at: '' }).message).toBe('p9m-a is locked: its owner or an admin unlocks it in Purgatorium')
    const e = new LockedError('p9m-a', { by: 'root@x', role: 'admin', at: '' })
    expect(e.message).toBe('p9m-a is locked by an admin: only an admin unlocks it in Purgatorium')
    expect(e.code).toBe('LOCKED')
  })
  it('does not go with the sandbox into the archive', async () => {
    seal('p9m-a')
    vi.mocked(project.stopProjectContainers).mockResolvedValueOnce()
    vi.mocked(project.listProjectVolumes).mockResolvedValueOnce([])
    const archive = await sandboxService.archiveSandbox(ADMIN, 'p9m-a')
    expect(fs.existsSync(path.join(archive, 'config', 'docker-compose.yml'))).toBe(true)
    expect(fs.existsSync(path.join(archive, 'config', 'lock.json'))).toBe(false)
  })
})

describe('starting a locked sandbox', () => {
  const starts: Array<[string, (c: string) => Promise<void>]> = [
    ['composeUp', c => composeUp(c)], ['composeStart', c => composeStart(c)], ['composeCreate', c => composeCreate(c)],
    ['composeUpService', c => composeUpService(c, 'socat', true)],
  ]
  it.each(starts)('%s: refused once it sleeps, as ever while it runs', async (_, start) => {
    setLock('p9m-a', 'u@x', 'user')
    await start(composeOf('p9m-a'))
    expect(docker.commands.length).toBeGreaterThan(0)
    docker.commands.length = 0
    markAsleep('p9m-a')
    await expect(start(composeOf('p9m-a'))).rejects.toMatchObject({ code: 'LOCKED' })
    expect(docker.commands).toEqual([])
  })
  it('stopping it is never refused', async () => {
    seal('p9m-a')
    await composeStop(composeOf('p9m-a'))
    expect(docker.commands).toHaveLength(1)
  })
  it('a start under way can be seen', async () => {
    let go!: () => void
    docker.gate = new Promise<void>(r => { go = r })
    expect(startUnderWay(composeOf('p9m-a'))).toBe(false)
    const p = composeStart(composeOf('p9m-a'))
    expect(startUnderWay(composeOf('p9m-a'))).toBe(true)
    expect(startUnderWay(composeOf('p9m-b'))).toBe(false)
    go()
    await p
    expect(startUnderWay(composeOf('p9m-a'))).toBe(false)
  })
  // Before the watch has seen it asleep too
  it.each(['exited', 'created'])('startSandbox: refused when it is %s', async status => {
    setLock('p9m-a', 'u@x', 'user')
    live = [container('p9m-a', status)]
    await expect(sandboxService.startSandbox(ADMIN, 'p9m-a')).rejects.toMatchObject({ code: 'LOCKED' })
    await expect(sandboxService.restartSandbox(ADMIN, 'p9m-a')).rejects.toMatchObject({ code: 'LOCKED' })
    expect(docker.commands).toEqual([])
  })
  it('startSandbox: refused in deep sleep', async () => {
    setLock('p9m-a', 'u@x', 'user')
    await expect(sandboxService.startSandbox(ADMIN, 'p9m-a')).rejects.toMatchObject({ code: 'LOCKED' })
    expect(docker.commands).toEqual([])
  })
  it('one that runs is started and restarted as ever', async () => {
    setLock('p9m-a', 'u@x', 'user')
    live = [container('p9m-a', 'running')]
    await expect(sandboxService.startSandbox(ADMIN, 'p9m-a')).resolves.toBe('running')
    await sandboxService.restartSandbox(ADMIN, 'p9m-a')
    expect(docker.commands.filter(c => c.endsWith(' stop'))).toHaveLength(1)
    expect(docker.commands.at(-1)).toMatch(/ start$/)
  })
})

describe('putting a locked sandbox to sleep by hand', () => {
  it('Sleep: asleep at once, and its containers go, so that Sablier has nothing to start', async () => {
    live = [container('p9m-a', 'running')]
    setLock('p9m-a', 'u@x', 'user')
    const { getSandboxState } = await import('../../services/docker')
    vi.mocked(getSandboxState).mockResolvedValue({ name: 'p9m-a', status: 'exited' } as never)
    await announced() // earlier tests' sandboxes of this name
    await sandboxService.stopSandbox(ADMIN, 'p9m-a')
    expect(lockOf('p9m-a')?.asleep).toBe(true)
    // The lock watch looks once the web has its stop's event
    expect(await applyAnnounced()).toContainEqual(expect.objectContaining({ kind: 'sandbox.stopped', name: 'p9m-a' }))
    await vi.waitFor(() => expect(docker.commands.some(c => c.endsWith(' down'))).toBe(true))
    vi.mocked(getSandboxState).mockResolvedValue(null)
  })
  it('Deep sleep: asleep at once', async () => {
    live = [container('p9m-a', 'running')]
    setLock('p9m-a', 'u@x', 'user')
    await deepSleepNow('p9m-a')
    expect(lockOf('p9m-a')?.asleep).toBe(true)
  })
  it('the stop of a backup is no sleep', async () => {
    live = [container('p9m-a', 'running')]
    setLock('p9m-a', 'u@x', 'user')
    const { since } = holdSandbox('p9m-a', 'backup', true)
    await stopHeld('p9m-a', since)
    expect(lockOf('p9m-a')?.asleep).toBeUndefined()
    // Its end lets the web probe it again
    releaseHold('p9m-a')
    await applyAnnounced('p9m-a')
  })
})

describe('a visit to a locked sandbox', () => {
  const LOCKED = { result: 'locked', name: 'p9m-a' }
  it.each(['exited', 'deep_sleep'])('asleep (%s): locked, also before the watch has seen it; nothing starts, no claim stays', async status => {
    live = status === 'deep_sleep' ? [] : [container('p9m-a', status)]
    setLock('p9m-a', 'u@x', 'user')
    expect(await wakeByHost('a-web.lvh.me')).toEqual(LOCKED)
    expect(startInProgress('p9m-a')).toBe(false)
    markAsleep('p9m-a')
    expect(await wakeByHost('a-web.lvh.me')).toEqual(LOCKED)
    expect(docker.commands).toEqual([])
  })
  it('while it runs: as ever', async () => {
    live = [container('p9m-a', 'running')]
    setLock('p9m-a', 'u@x', 'user')
    // Its router may be on its way still (a wake of an earlier test)
    expect(['no_route', 'in_progress']).toContain((await wakeByHost('a-web.lvh.me')).result)
  })
  it('while a start or a restart is under way: waits for it', async () => {
    live = [container('p9m-a')]
    setLock('p9m-a', 'u@x', 'user')
    const claim = claimStart('p9m-a')!
    expect(await wakeByHost('a-web.lvh.me')).toMatchObject({ result: 'in_progress' })
    claim.release()
  })
  // A settings change takes its container away for a moment
  it('while its container is made anew: waits for that', async () => {
    live = []
    setLock('p9m-a', 'u@x', 'user')
    let go!: () => void
    docker.gate = new Promise<void>(r => { go = r })
    const p = composeUpService(composeOf('p9m-a'), 'sandbox', true)
    expect(await wakeByHost('a-web.lvh.me')).toMatchObject({ result: 'in_progress' })
    expect(startInProgress('p9m-a')).toBe(false)
    go()
    await p
  })
  it('asleep and being backed up: locked, and not woken after the backup', async () => {
    live = [container('p9m-a')]
    seal('p9m-a')
    holdSandbox('p9m-a', 'backup', false)
    expect(await wakeByHost('a-web.lvh.me')).toEqual(LOCKED)
    expect(holdOf('p9m-a')?.wakeAfter).toBe(false)
  })
  it('stopped for a backup, and started again after it: the backup page', async () => {
    live = [container('p9m-a')]
    setLock('p9m-a', 'u@x', 'user')
    holdSandbox('p9m-a', 'backup', true)
    expect(await wakeByHost('a-web.lvh.me')).toEqual({ result: 'held', name: 'p9m-a', reason: 'backup' })
  })
  it('locked while the visit is being looked at: locked', async () => {
    const { reserveWake } = await import('../../services/quota')
    expect(reserveWake).toBeTypeOf('function')
    const { listManagedContainers } = await import('../../services/docker')
    vi.mocked(listManagedContainers).mockImplementationOnce(async () => { setLock('p9m-a', 'u@x', 'user'); return [container('p9m-a')] })
    expect(await wakeByHost('a-web.lvh.me')).toEqual(LOCKED)
    expect(docker.commands).toEqual([])
  })
  // A request to a router Traefik has not dropped yet would have Sablier start it
  it("Purgatorium's own session probe is not sent once it sleeps", async () => {
    live = [container('p9m-a')]
    seal('p9m-a')
    expect(await primeSablierSession('p9m-a', 3, 1)).toBe(false)
    expect(probes).toEqual([])
    removeLock('p9m-a')
    expect(await primeSablierSession('p9m-a', 3, 1)).toBe(true)
  })
})

describe('the API of a locked, sleeping sandbox', () => {
  it.each(['start', 'restart', 'docker-keys', 'claude-code'])('%s: 423, says why', async action => {
    live = [container('p9m-a')]
    seal('p9m-a')
    const { default: handler } = await import(`../../routes/sandboxes/[name]/${action}/POST.ts`)
    const res = await handler(post(`/sandboxes/p9m-a/${action}`)) as Response
    expect(res.status).toBe(423)
    expect(await res.json()).toEqual({ error: 'p9m-a is locked: its owner or an admin unlocks it in Purgatorium', reason: 'locked' })
    expect(docker.commands).toEqual([])
    expect(fs.existsSync(`${dirOf('p9m-a')}/certs`)).toBe(false)
  })
})

describe('what starts a sandbox by itself', () => {
  // Never sleeps (idle_timeout off), and stopped by something else than a Sleep: the session watch starts it again
  it('the session watch leaves a locked one alone', async () => {
    const { stoppedNeverSleep } = await import('../../services/sessionWatch')
    fs.writeFileSync(composeOf('p9m-a'), fs.readFileSync(composeOf('p9m-a'), 'utf8').replace('sessionDuration: 30m', 'sessionDuration: 87600h'))
    live = [container('p9m-a')]
    const { getSandboxState } = await import('../../services/docker')
    vi.mocked(getSandboxState).mockResolvedValue({ status: 'exited', finishedAt: 'x' } as never)
    expect((await stoppedNeverSleep()).map(s => s.name)).toEqual(['p9m-a'])
    setLock('p9m-a', 'u@x', 'user')
    expect(await stoppedNeverSleep()).toEqual([])
    vi.mocked(getSandboxState).mockResolvedValue(null)
  })
  it('... and one that sleeps since the whole server is being stopped', async () => {
    const { stoppedNeverSleep } = await import('../../services/sessionWatch')
    const { addPaused, dropPaused } = await import('../../services/executor/pausedList')
    fs.writeFileSync(composeOf('p9m-a'), fs.readFileSync(composeOf('p9m-a'), 'utf8').replace('sessionDuration: 30m', 'sessionDuration: 87600h'))
    live = [container('p9m-a')]
    const { getSandboxState } = await import('../../services/docker')
    vi.mocked(getSandboxState).mockResolvedValue({ name: 'p9m-a', status: 'exited', finishedAt: 'x' } as never)
    addPaused(['p9m-a'])
    expect(await stoppedNeverSleep()).toEqual([])
    dropPaused('p9m-a')
    expect((await stoppedNeverSleep()).map(s => s.name)).toEqual(['p9m-a'])
    vi.mocked(getSandboxState).mockResolvedValue(null)
  })
  it('an export asks no Portainer token of one that sleeps', async () => {
    const { portainerAccess } = await import('../../services/portainerToken')
    seal('p9m-a')
    const call = vi.fn()
    const res = await portainerAccess({ name: 'p9m-a', status: 'exited', tunnel_urls: ['a-portainer.lvh.me'], extras: { portainer_url: 'https://a-portainer.lvh.me', portainer_password: 'x' } } as never, 'x', { call, wake: async () => {} } as never)
    expect(res).toEqual({ skipped: expect.stringContaining('is locked') })
    expect(call).not.toHaveBeenCalled()
  })
})

describe('a start while a running locked sandbox is down for a moment', () => {
  it('its backup: the backup is what it says', async () => {
    live = [container('p9m-a')]
    setLock('p9m-a', 'u@x', 'user')
    holdSandbox('p9m-a', 'backup', true)
    await expect(sandboxService.startSandbox(ADMIN, 'p9m-a')).rejects.toMatchObject({ code: 'HELD' })
  })
  it('its container being made anew: not refused as locked', async () => {
    live = []
    setLock('p9m-a', 'u@x', 'user')
    let go!: () => void
    docker.gate = new Promise<void>(r => { go = r })
    await import('../../services/executor/sandboxOps') // loaded, so that the start looks at once
    const p = composeUpService(composeOf('p9m-a'), 'sandbox', true)
    const start = sandboxService.startSandbox(ADMIN, 'p9m-a')
    start.catch(() => {})
    await new Promise(r => setTimeout(r, 50)) // it has seen the container being made
    go(); await p
    await expect(start).resolves.toBe('started')
  })
})

describe('a full disk', () => {
  it('Sleep and Deep sleep are done all the same', async () => {
    const full = vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw new Error('ENOSPC') })
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      live = [container('p9m-a', 'running')]
      fs.writeFileSync(path.join(dirOf('p9m-a'), 'lock.json'), JSON.stringify({ by: 'u@x', role: 'user', at: 'x' }))
      await expect(sandboxService.stopSandbox(ADMIN, 'p9m-a')).resolves.toBeUndefined()
      await expect(deepSleepNow('p9m-a')).resolves.toBeUndefined()
      expect(err).toHaveBeenCalledWith(expect.stringContaining('ENOSPC'))
    } finally { full.mockRestore(); err.mockRestore() }
  })
})
