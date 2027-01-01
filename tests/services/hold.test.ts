import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import yaml from 'js-yaml'
import { sandboxMeta } from '../helpers/sandboxMeta'
import type { SandboxMeta } from '../../services/docker'
import { applyAnnounced, runEventWorker } from '../helpers/executorEvents'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-hold-'))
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
  // A create with no runtime named (a restore job's here): a Linux host with sysbox, as docker info says it
  dockerRuntimes: vi.fn(async () => ['runc', 'sysbox-runc']), dockerHostInfo: vi.fn(async () => ({ OperatingSystem: 'Ubuntu 24.04', KernelVersion: '6.8.0' })),
}))
vi.mock('../../services/executor/systemBase', async orig => ({ ...(await orig<object>()), removeHolder: vi.fn(async () => {}), removeSystemVolume: vi.fn(async () => {}), hasSystemVolume: vi.fn(async () => false), cleanUnusedBases: vi.fn(async () => []) }))
vi.mock('../../services/project', async orig => ({
  ...(await orig<typeof import('../../services/project')>()), removeProjectContainers: vi.fn(async () => {}), nudgeTraefik: vi.fn(async () => {}),
  stopProjectContainers: vi.fn(async () => { throw new Error('docker down') }), listProjectVolumes: vi.fn(),
}))
// A create (a restore job's): no egress firewall here
vi.mock('../../services/egress/gateways', async orig => ({ ...(await orig<typeof import('../../services/egress/gateways')>()), egressStatusSettled: vi.fn(async () => 'off') }))
vi.mock('../../services/executor/ownFolders', () => ({ ownFolders: async () => [], stackOfFiles: async () => 'p9m', assertMountsAllowed: async () => {} }))
// The same on any machine, with a Docker or without: a host folder that is refused
vi.mock('../../services/executor/hostFolders', async orig => ({ ...(await orig<object>()), lookAtFolder: async () => ({ options: [], below: ['/srv/x/disk'] }) }))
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

const { holdOf, resumingOf, assertNotHeld, HeldError } = await import('../../services/hold')
const { holdSandbox, changeHold, wakeAfterHold, failHold, releaseHold, resumeDone } = await import('../../services/holdWrite')
const { composeUp, composeStart, composeCreate, composeUpService, composeStop, composeDown } = await import('../../services/compose')
const { sandboxService } = await import('../../services/sandbox')
const project = await import('../../services/project')
const { deepSleepNow } = await import('../../services/executor/takeDown')
const { wakeByHost, primeSablierSession } = await import('../../services/wake')
const { getSandboxState } = await import('../../services/docker')
const { stopHeld, TooLateError } = await import('../../services/backup/run')
/** The module as a new Purgatorium has it, without what this one remembers; the other modules stay as they are */
let restarts = 0
const afterRestart = () => vi.importActual<typeof import('../../services/hold')>(`../../services/hold.ts?restart=${++restarts}`)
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
const holdFile = (name: string) => path.join(dirOf(name), 'hold.json')
const container = (name: string, status = 'exited') => sandboxMeta({ name, owner: 'u@x', status })
const u = (status: string, name: string, owner = 'u@x') => sandboxMeta({ name, owner, status })
const post = (p: string, body?: unknown) => new Request(`http://localhost${p}`, { method: 'POST', headers: { Authorization: 'Bearer admin-secret' }, ...(body ? { body: JSON.stringify(body) } : {}) })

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

// A delete waits for the web to forget it (services/executorEvents.ts)
runEventWorker()

describe('a hold', () => {
  it('is written next to the compose file, and says why and since when', () => {
    expect(holdOf('p9m-a')).toBeNull()
    expect(() => assertNotHeld(composeOf('p9m-a'))).not.toThrow()
    holdSandbox('p9m-a', 'backup', true)
    expect(holdOf('p9m-a')).toEqual({ reason: 'backup', since: expect.stringMatching(/^\d{4}-.*Z$/), wasRunning: true, wakeAfter: false })
    expect(JSON.parse(fs.readFileSync(holdFile('p9m-a'), 'utf8'))).toEqual(holdOf('p9m-a'))
    expect(fs.readdirSync(dirOf('p9m-a')).sort()).toEqual(['docker-compose.yml', 'hold.json'])
    expect(holdOf('p9m-b')).toBeNull()
  })
  it('only one at a time: the first one stays', () => {
    holdSandbox('p9m-a', 'restore', true)
    expect(() => holdSandbox('p9m-a', 'backup', false)).toThrow(HeldError)
    expect(holdOf('p9m-a')).toMatchObject({ reason: 'restore', wasRunning: true })
  })
  it('survives a restart of Purgatorium', async () => {
    holdSandbox('p9m-a', 'backup', true)
    const again = await afterRestart()
    expect(again.holdOf).not.toBe(holdOf)
    expect(again.holdOf('p9m-a')).toMatchObject({ reason: 'backup', wasRunning: true })
  })
  it('is released once, giving what it was', () => {
    holdSandbox('p9m-a', 'backup', true)
    wakeAfterHold('p9m-a')
    expect(releaseHold('p9m-a')).toMatchObject({ reason: 'backup', wasRunning: true, wakeAfter: true })
    expect(holdOf('p9m-a')).toBeNull()
    expect(fs.existsSync(holdFile('p9m-a'))).toBe(false)
    expect(releaseHold('p9m-a')).toBeNull()
  })
  it('changes its reason and keeps the rest; a failed one can be tried again', () => {
    holdSandbox('p9m-a', 'backup', true)
    wakeAfterHold('p9m-a')
    const { since } = holdOf('p9m-a')!
    failHold('p9m-a', 'the storage did not answer')
    expect(holdOf('p9m-a')).toMatchObject({ reason: 'backup', failed: 'the storage did not answer' })
    changeHold('p9m-a', 'restore')
    expect(holdOf('p9m-a')).toEqual({ reason: 'restore', since, wasRunning: true, wakeAfter: true })
    changeHold('p9m-a', 'restore', 'the-backup')
    failHold('p9m-a', 'no')
    changeHold('p9m-a', 'restore')
    expect(holdOf('p9m-a')).toEqual({ reason: 'restore', since, wasRunning: true, wakeAfter: true, safety: 'the-backup' })
  })
  it('of a sandbox not held: nothing to wake or fail, and changing it is an error', () => {
    wakeAfterHold('p9m-a')
    failHold('p9m-a', 'x')
    expect(holdOf('p9m-a')).toBeNull()
    expect(() => changeHold('p9m-a', 'restore')).toThrow('not held')
  })
  it('of an unknown sandbox: none, and none can be set', () => {
    expect(holdOf('p9m-none')).toBeNull()
    expect(releaseHold('p9m-none')).toBeNull()
    expect(() => holdSandbox('p9m-none', 'backup', true)).toThrow('Sandbox not found: p9m-none')
  })
  // E.g. a new one whose restore Purgatorium did not survive
  it.each(['failed', 'under way'])('keeps no sandbox from being deleted (%s)', async what => {
    holdSandbox('p9m-a', 'restore', false)
    if (what === 'failed') failHold('p9m-a', 'Purgatorium was stopped meanwhile')
    vi.mocked(project.stopProjectContainers).mockResolvedValueOnce()
    vi.mocked(project.listProjectVolumes).mockResolvedValueOnce([])
    const archive = await sandboxService.archiveSandbox(ADMIN, 'p9m-a')
    expect(fs.existsSync(dirOf('p9m-a'))).toBe(false)
    expect(fs.existsSync(path.join(archive, 'config', 'hold.json'))).toBe(false)
  })
  // Half-restored data must not be started because the file that says so is damaged
  it('that cannot be read still holds', () => {
    for (const text of ['', '{"reason":', 'null', '{"reason":"other"}']) {
      fs.writeFileSync(holdFile('p9m-a'), text)
      expect(holdOf('p9m-a')?.failed, text).toBeTruthy()
      expect(() => assertNotHeld(composeOf('p9m-a')), text).toThrow(HeldError)
    }
    expect(releaseHold('p9m-a')?.failed).toBeTruthy()
    expect(holdOf('p9m-a')).toBeNull()
  })
  it.skipIf(process.platform === 'win32')('a symlink in its place is not followed, and is replaced', () => {
    const other = path.join(root, 'other.json')
    fs.writeFileSync(other, JSON.stringify({ reason: 'backup', since: '', wasRunning: true, wakeAfter: false }))
    fs.symlinkSync(other, holdFile('p9m-a'))
    expect(holdOf('p9m-a')).toBeNull()
    holdSandbox('p9m-a', 'restore', false)
    expect(holdOf('p9m-a')?.reason).toBe('restore')
    expect(JSON.parse(fs.readFileSync(other, 'utf8')).reason).toBe('backup')
  })
})

describe('a hold released to be started again', () => {
  const resuming = () => { holdSandbox('p9m-a', 'backup', true); const { since } = holdOf('p9m-a')!; releaseHold('p9m-a', true); return since }
  it('holds nothing any more, and is remembered until it was started, also over a restart of Purgatorium', async () => {
    const since = resuming()
    expect(holdOf('p9m-a')).toBeNull()
    expect(() => assertNotHeld(composeOf('p9m-a'))).not.toThrow()
    expect(releaseHold('p9m-a')).toBeNull()
    expect((await afterRestart()).resumingOf('p9m-a')).toMatchObject({ since, wasRunning: true })
    // Another one is not done with
    resumeDone('p9m-a', 'another')
    expect(resumingOf('p9m-a')).not.toBeNull()
    resumeDone('p9m-a', since)
    expect(resumingOf('p9m-a')).toBeNull()
    expect(fs.existsSync(holdFile('p9m-a'))).toBe(false)
  })
  it('may be held again, and is still started after that', () => {
    const since = resuming()
    holdSandbox('p9m-a', 'restore', false)
    expect(holdOf('p9m-a')).toMatchObject({ reason: 'restore', wasRunning: true })
    expect(resumingOf('p9m-a')).toBeNull()
    resumeDone('p9m-a', since)
    resumeDone('p9m-a')
    expect(holdOf('p9m-a')).not.toBeNull()
  })
  it('on a full disk it is released all the same', () => {
    holdSandbox('p9m-a', 'backup', true)
    vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('ENOSPC') })
    expect(releaseHold('p9m-a', true)).not.toBeNull()
    expect([holdOf('p9m-a'), resumingOf('p9m-a')]).toEqual([null, null])
  })
  it.each<[string, () => Promise<unknown>]>([
    ['stopped', () => sandboxService.stopSandbox(ADMIN, 'p9m-a')],
    ['put to sleep for another one', () => sandboxService.startSandbox(ADMIN, 'p9m-b', { sleep: 'p9m-a' })],
    ['put into deep sleep', () => deepSleepNow('p9m-a')],
    ['deleted, which did not work', () => sandboxService.archiveSandbox(ADMIN, 'p9m-a').catch(() => {})],
  ])('%s on purpose: not started again', async (_, act) => {
    live = [container('p9m-a', 'running'), container('p9m-b')]
    vi.spyOn(console, 'log').mockImplementation(() => {})
    resuming()
    await act()
    expect(resumingOf('p9m-a')).toBeNull()
  })
})

describe('the stop of a hold', () => {
  it.each<[string, () => unknown]>([['started again', () => {}], ['held again', () => holdSandbox('p9m-a', 'backup', true)]])('does nothing once that hold is over (%s)', async (_, next) => {
    live = [container('p9m-a', 'running')]
    let up!: () => void
    docker.gate = new Promise(r => { up = r })
    const started = sandboxService.resumeSandbox(ADMIN, 'p9m-a')
    await vi.waitFor(() => expect(docker.commands).toHaveLength(1))
    holdSandbox('p9m-a', 'backup', true)
    const { since } = holdOf('p9m-a')!
    const stops = [stopHeld('p9m-a', since)] // waits for that start
    await new Promise(r => setTimeout(r, 20))
    releaseHold('p9m-a', true)
    next()
    stops.push(stopHeld('p9m-a', since))
    const ends = Promise.allSettled(stops)
    up()
    await started
    for (const end of await ends) expect(end).toMatchObject({ status: 'rejected', reason: { message: expect.stringContaining('no longer held') } })
    expect(docker.commands).toEqual([expect.stringMatching(/ start$/)])
    expect(fs.existsSync(holdFile('p9m-a'))).toBe(true) // it was no stop on purpose
  })
  it('stops it while it is held', async () => {
    live = [container('p9m-a', 'running')]
    holdSandbox('p9m-a', 'backup', true)
    await stopHeld('p9m-a', holdOf('p9m-a')!.since)
    expect(docker.commands).toEqual([expect.stringMatching(/ stop$/)])
  })
  it('a running one past its window is not stopped, however the quiet went (looked at again after the wait)', async () => {
    live = [container('p9m-a', 'running')]
    holdSandbox('p9m-a', 'backup', true)
    await expect(stopHeld('p9m-a', holdOf('p9m-a')!.since, new Date(Date.now() - 1))).rejects.toThrow(TooLateError)
    expect(docker.commands).toEqual([])

    releaseHold('p9m-a') // its end lifts the web's pause for it
  })
  it('an asleep one has no window: stopped (nothing runs that the stop could cut)', async () => {
    live = [container('p9m-a', 'exited')]
    holdSandbox('p9m-a', 'backup', false)
    await stopHeld('p9m-a', holdOf('p9m-a')!.since, new Date(Date.now() - 1))
    expect(holdOf('p9m-a')).not.toBeNull()

    releaseHold('p9m-a')
  })
})

describe('docker compose on a held sandbox', () => {
  const file = composeOf('p9m-a')
  it.each<[string, () => Promise<void>]>([
    ['composeUp', () => composeUp(file)],
    ['composeStart', () => composeStart(file)],
    ['composeCreate', () => composeCreate(file)],
    ['a starting composeUpService', () => composeUpService(file, 'socat', true)],
  ])('%s is refused, and runs nothing', async (_, start) => {
    holdSandbox('p9m-a', 'backup', true)
    await expect(start()).rejects.toThrow(HeldError)
    await expect(start()).rejects.toMatchObject({ code: 'HELD', message: expect.stringContaining('p9m-a is being backed up') })
    expect(docker.commands).toEqual([])
    releaseHold('p9m-a')
    await start()
    expect(docker.commands).not.toEqual([])
  })
  it('what starts nothing still runs', async () => {
    holdSandbox('p9m-a', 'restore', true)
    await composeUpService(file, 'socat', false)
    await composeStop(file)
    await composeDown(file)
    expect(docker.commands).toHaveLength(4)
  })
  // Otherwise the start that began before the hold would bring containers up after the stop
  it.each([['stop', composeStop], ['down', composeDown]])('%s waits for a start under way since before the hold', async (what, stop) => {
    let up!: () => void
    docker.gate = new Promise(r => { up = r })
    const started = composeUp(file)
    holdSandbox('p9m-a', 'backup', true)
    const stopped = stop(file)
    await new Promise(r => setTimeout(r, 20))
    expect(docker.commands).toEqual([expect.stringContaining(' up --no-start')])
    up()
    await started
    await stopped
    expect(docker.commands).toEqual([expect.stringContaining(' up --no-start'), expect.stringContaining(' up -d'), expect.stringContaining(` ${what}`)])
  })
})

describe('a visit to a held sandbox', () => {
  it('waits (held), starts nothing, and has it woken afterwards', async () => {
    live = [container('p9m-a')]
    holdSandbox('p9m-a', 'backup', false)
    expect(await wakeByHost('a-web.lvh.me')).toEqual({ result: 'held', name: 'p9m-a', reason: 'backup' })
    expect(docker.commands).toEqual([])
    expect(holdOf('p9m-a')).toMatchObject({ wakeAfter: true, wasRunning: false })
  })
  it('says when its restore did not finish', async () => {
    holdSandbox('p9m-a', 'restore', true)
    failHold('p9m-a', 'x')
    expect(await wakeByHost('a-web.lvh.me')).toEqual({ result: 'held', name: 'p9m-a', reason: 'restore', failed: true })
  })
  it('a hold set while the visit is being looked at counts too', async () => {
    const { listManagedContainers } = await import('../../services/docker')
    vi.mocked(listManagedContainers).mockImplementationOnce(async () => { holdSandbox('p9m-a', 'backup', false); return [container('p9m-a')] })
    expect(await wakeByHost('a-web.lvh.me')).toMatchObject({ result: 'held', name: 'p9m-a' })
    expect(holdOf('p9m-a')?.wakeAfter).toBe(true)
    expect(docker.commands).toEqual([])
  })
  it("Purgatorium's own session probe is no visit, and is not sent while it is held", async () => {
    live = [container('p9m-a')]
    holdSandbox('p9m-a', 'backup', false)
    expect(await wakeByHost('a-p9m-wake.lvh.me')).toEqual({ result: 'in_progress', name: 'p9m-a' })
    expect(holdOf('p9m-a')?.wakeAfter).toBe(false)
    expect(await primeSablierSession('p9m-a', 3, 1)).toBe(false)
    expect(probes).toEqual([])
    releaseHold('p9m-a')
    expect(await primeSablierSession('p9m-a', 3, 1)).toBe(true)
  })
})

describe('starting a held sandbox', () => {
  it.each(['running', 'exited', 'deep_sleep'])('start and restart are refused (%s)', async status => {
    live = status === 'deep_sleep' ? [] : [container('p9m-a', status)]
    holdSandbox('p9m-a', 'restore', true)
    await expect(sandboxService.startSandbox(ADMIN, 'p9m-a')).rejects.toMatchObject({ code: 'HELD' })
    await expect(sandboxService.restartSandbox(ADMIN, 'p9m-a')).rejects.toMatchObject({ code: 'HELD' })
    expect(docker.commands).toEqual([])
  })
  it('held between the two halves of a restart: started afterwards', async () => {
    live = [container('p9m-a', 'running')]
    let stopped!: () => void
    docker.gate = new Promise(r => { stopped = r })
    const restart = sandboxService.restartSandbox(ADMIN, 'p9m-a')
    await vi.waitFor(() => expect(docker.commands).toEqual([expect.stringMatching(/ stop$/)]))
    holdSandbox('p9m-a', 'backup', false)
    stopped()
    await expect(restart).rejects.toMatchObject({ code: 'HELD' })
    expect(holdOf('p9m-a')?.wakeAfter).toBe(true)
  })
  it('a swap for it puts nothing to sleep; a held one is not one to swap with', async () => {
    live = [container('p9m-a'), container('p9m-b', 'running')]
    holdSandbox('p9m-a', 'backup', false)
    await expect(sandboxService.startSandbox(ADMIN, 'p9m-a', { sleep: 'p9m-b' })).rejects.toMatchObject({ code: 'HELD' })
    releaseHold('p9m-a')
    holdSandbox('p9m-b', 'backup', true)
    await expect(sandboxService.startSandbox(ADMIN, 'p9m-a', { sleep: 'p9m-b' })).rejects.toMatchObject({ code: 'BAD_SWAP' })
    expect(docker.commands).toEqual([])
  })
  it.each([['backup', 'being backed up'], ['restore', 'being restored']] as const)('the API answers 409 (%s)', async (reason, says) => {
    live = [container('p9m-a')]
    holdSandbox('p9m-a', reason, true)
    for (const action of ['start', 'restart']) {
      const { default: handler } = await import(`../../routes/sandboxes/[name]/${action}/POST.ts`)
      const res = await handler(post(`/sandboxes/p9m-a/${action}`)) as Response
      expect(res.status, action).toBe(409)
      expect((await res.json()).error, action).toContain(says)
    }
  })
  it('new Docker keys, which restart it: 409, and the old ones stay', async () => {
    live = [container('p9m-a')]
    holdSandbox('p9m-a', 'backup', true)
    const { default: handler } = await import('../../routes/sandboxes/[name]/docker-keys/POST')
    const res = await handler(post('/sandboxes/p9m-a/docker-keys'))
    expect(res.status).toBe(409)
    expect((await res.json()).error).toContain('being backed up')
    expect(fs.existsSync(`${dirOf('p9m-a')}/certs`)).toBe(false)
  })
  it('a change that would start its containers (idle time, host mount): 409, and nothing changed', async () => {
    live = [container('p9m-a', 'running')] // not stopped yet
    holdSandbox('p9m-a', 'backup', true)
    const before = fs.readFileSync(composeOf('p9m-a'), 'utf8')
    const { default: patch } = await import('../../routes/sandboxes/[name]/PATCH')
    const { default: mount } = await import('../../routes/sandboxes/[name]/mounts/POST')
    vi.stubEnv('HOST_MOUNT_ROOTS', '/srv')
    const answers = [
      await patch(new Request('http://localhost/sandboxes/p9m-a', { method: 'PATCH', headers: { Authorization: 'Bearer admin-secret' }, body: JSON.stringify({ idle_timeout: '45m' }) })),
      await mount(post('/sandboxes/p9m-a/mounts', { host: '/srv/x' })),
    ]
    vi.stubEnv('HOST_MOUNT_ROOTS', '')
    for (const res of answers) {
      expect(res.status).toBe(409)
      expect((await res.json()).error).toMatch(/^p9m-a is being backed up/)
    }
    expect(fs.readFileSync(composeOf('p9m-a'), 'utf8')).toBe(before)
    expect(docker.commands).toEqual([])
  })
})

describe('resumeSandbox', () => {
  it('starts its containers, or makes them again when it has none, past the limits', async () => {
    vi.stubEnv('SANDBOX_QUOTA', '1')
    live = [container('p9m-a'), container('p9m-b', 'running')]
    await expect(sandboxService.startSandbox(ADMIN, 'p9m-a')).rejects.toMatchObject({ code: 'LIMIT' })
    await sandboxService.resumeSandbox(ADMIN, 'p9m-a')
    expect(docker.commands).toEqual([expect.stringMatching(/p9m-a.docker-compose\.yml" start$/)])
    docker.commands.length = 0
    live = [container('p9m-b', 'running')]
    await sandboxService.resumeSandbox(ADMIN, 'p9m-a')
    expect(docker.commands).toEqual([expect.stringContaining(' up --no-start'), expect.stringContaining(' up -d')])
    // It sleeps again by itself: the event worker opens its session
    await vi.waitFor(async () => { await applyAnnounced('p9m-a'); expect(probes).toContain('a-p9m-wake.lvh.me') })
    vi.stubEnv('SANDBOX_QUOTA', '')
  })
  it('not while it is held', async () => {
    live = [container('p9m-a')]
    holdSandbox('p9m-a', 'restore', true)
    await expect(sandboxService.resumeSandbox(ADMIN, 'p9m-a')).rejects.toThrow(HeldError)
    expect(docker.commands).toEqual([])
  })
})

describe('what Purgatorium does by itself leaves a held sandbox alone', () => {
  it('the deep-sleep round', async () => {
    const { runDeepSleepOnce } = await import('../../services/deepSleep')
    live = [container('p9m-a'), container('p9m-b')]
    vi.mocked(getSandboxState).mockImplementation(async name => ({ name, status: 'exited', finishedAt: '2026-01-01T00:00:00Z', deepSleepAfter: '1d', staleNetwork: false, error: '' }) as never)
    holdSandbox('p9m-a', 'backup', false)
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await runDeepSleepOnce()
    expect(docker.commands).toEqual([expect.stringMatching(/p9m-b.docker-compose\.yml" stop$/), expect.stringMatching(/p9m-b.docker-compose\.yml" down$/)])
  })
  it('the disk measurement', async () => {
    const { measureOnce } = await import('../../services/diskSampler')
    const measure = vi.fn(async (_: string) => ({ docker_data: 1 }))
    holdSandbox('p9m-a', 'backup', true)
    await measureOnce({ list: async () => [container('p9m-a'), container('p9m-b')], measure })
    expect(measure.mock.calls.map(c => c[0])).toEqual(['p9m-b'])
  })
  it.each<[string, () => Promise<string[]>]>([
    ['apps domain', async () => (await import('../../services/appsDomainMigration')).migrateAppsDomain(path.join(root, 'u@x'), 'new.example')],
    ['network', async () => (await import('../../services/networkMigration')).migrateIsolatedNetwork(path.join(root, 'u@x'), { registryHost: 'r', uiHost: 'u', images: {} })],
    ['image', async () => (await import('../../services/imageMigration')).migrateSandboxImage(path.join(root, 'u@x'), { qemu: 'ghcr.io/csakaszamok/foxglove:0.2.0-qemu' })],
    ['logs', async () => (await import('../../services/logMigration')).migrateLogLimits(path.join(root, 'u@x'))],
    ['timeout', async () => (await import('../../services/uploadTimeoutMigration')).migrateVhostTimeout(path.join(root, 'u@x'))],
  ])('the migration at start: %s', async (_, migrate) => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const errors = vi.spyOn(console, 'error')
    for (const name of ['p9m-a', 'p9m-b']) fs.writeFileSync(`${dirOf(name)}/frps.toml`, FRPS)
    vi.mocked(getSandboxState).mockResolvedValue({ status: 'running' } as never)
    holdSandbox('p9m-a', 'restore', true)
    expect(await migrate()).toEqual(['p9m-b'])
    expect(fs.readFileSync(composeOf('p9m-a'), 'utf8')).toBe(OLD_COMPOSE('p9m-a'))
    expect(fs.readFileSync(`${dirOf('p9m-a')}/frps.toml`, 'utf8')).toBe(FRPS)
    expect(docker.commands.filter(c => c.includes('p9m-a'))).toEqual([])
    expect(errors).not.toHaveBeenCalled()
    releaseHold('p9m-a', true)
    expect(await migrate()).toEqual(['p9m-a'])
  })
})

describe('the limits while a sandbox is held', () => {
  beforeEach(() => { vi.stubEnv('SANDBOX_QUOTA', '1') })
  it("one that was running keeps its owner's place, one that was not takes none", async () => {
    const { wakeRefusal } = await import('../../services/quota')
    live = [u('exited', 'p9m-a'), u('exited', 'p9m-b')]
    holdSandbox('p9m-a', 'backup', true)
    expect(await wakeRefusal('u@x', 'exited')).toMatchObject({ reason: 'running', running: ['p9m-a'] })
    releaseHold('p9m-a')
    holdSandbox('p9m-a', 'backup', false)
    expect(await wakeRefusal('u@x', 'exited')).toBeNull()
  })
  it('its place on the server, and in every other count', async () => {
    const { serverUsed, reservedFor, runningStatus, quotaStatus, reserveSandboxSlot } = await import('../../services/quota')
    const p = { sub: 'u@x', role: 'user', via: 'session' } as const
    live = [u('exited', 'p9m-a'), u('exited', 'p9m-b')]
    holdSandbox('p9m-a', 'restore', true)
    expect(await serverUsed()).toBe(1)
    expect(reservedFor('v@x', live, 1)).toBe(1) // the newcomer's; u@x has theirs
    expect(await runningStatus(p)).toEqual({ max_running: 1, running: 1 })
    expect(await quotaStatus(p)).toEqual({ quota: 1, sandbox_count: 1 })
    expect(await reserveSandboxSlot(p)).toEqual({ ok: false, limit: 1, scope: 'running' })
  })
})

describe('a sandbox made for a restore job', () => {
  it('is made (its folder, its compose up) and only then held for that job, before its create answers', async () => {
    const { sandboxOps } = await import('../../services/executor/sandboxOps')
    live = []
    docker.commands.length = 0
    vi.stubEnv('TEMPLATES_DIR', './templates')
    vi.stubEnv('RUNTIMES_DIR', './runtimes')
    vi.stubEnv('HOST_SANDBOXES_DIR', root)
    const { newJob } = await import('../../services/backup/restoreJobs')
    const job = newJob({ owner: 'u@x', backupId: 'b', entryId: 'e', raw: 'rj1', name: 'p9m-rj1' })
    job.phase = 'prepared'
    // A job id that is not a prepared job of this owner, for this name, makes nothing
    await expect(sandboxOps.createSandbox({ rawName: 'rj1', owner: 'other@x', innerStack: false, ownerKeys: [], restoreJob: job.id })).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(docker.commands).toEqual([])
    const made = await sandboxOps.createSandbox({ rawName: 'rj1', owner: 'u@x', innerStack: false, ownerKeys: [], restoreJob: job.id })
    expect(made.name).toBe('p9m-rj1')
    expect(docker.commands.some(c => / up\b/.test(c))).toBe(true)
    expect(holdOf('p9m-rj1')).toMatchObject({ reason: 'restore', restoreJob: job.id })
    expect(job.incarnation).toBeTruthy() // bound by this create
    // Held from here: nothing starts it
    await expect(composeStart(path.join(root, 'u@x', 'p9m-rj1', 'docker-compose.yml'))).rejects.toThrow(HeldError)
    releaseHold('p9m-rj1')
  }, 60_000)
})
