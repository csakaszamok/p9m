import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import yaml from 'js-yaml'
import { sandboxMeta } from '../helpers/sandboxMeta'
import type { SandboxMeta } from '../../services/docker'

// Every wake Purgatorium makes is measured: Wake in the console and the terminal's (startSandbox), and a visit's (wakeByHost)
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-wake-start-'))
vi.stubEnv('SANDBOXES_DIR', root)
vi.stubEnv('WAKE_TIMES_FILE', path.join(root, 'wake-times.json'))
vi.stubEnv('ADMIN_TOKEN', 'admin-secret')
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

// The docker compose commands run; `fail`: they fail
const docker = vi.hoisted(() => ({ commands: [] as string[], fail: false }))
vi.mock('node:child_process', async orig => ({
  ...(await orig<typeof import('node:child_process')>()),
  exec: (cmd: string, _o: object, done: (err: Error | null, out: { stdout: string; stderr: string }) => void) => {
    docker.commands.push(cmd)
    setImmediate(() => docker.fail ? done(Object.assign(new Error('compose failed'), { stdout: '', stderr: 'compose failed' }), { stdout: '', stderr: 'compose failed' }) : done(null, { stdout: '', stderr: '' }))
  },
}))
// No container is made: compose starts them all itself
vi.mock('../../services/dockerClient', async orig => ({ ...(await orig<object>()), dockerode: () => ({ listContainers: async () => [] }) }))
let live: SandboxMeta[] = []
vi.mock('../../services/docker', async orig => ({
  ...(await orig<typeof import('../../services/docker')>()),
  listManagedContainers: vi.fn(async () => live), getSandboxState: vi.fn(async () => null), listedSandboxState: vi.fn(async () => null), restartIfRunning: vi.fn(async () => {}),
}))
vi.mock('../../services/executor/systemBase', async orig => ({ ...(await orig<object>()), removeHolder: vi.fn(async () => {}), removeSystemVolume: vi.fn(async () => {}), hasSystemVolume: vi.fn(async () => false), cleanUnusedBases: vi.fn(async () => []) }))
vi.mock('../../services/project', async orig => ({
  ...(await orig<typeof import('../../services/project')>()), removeProjectContainers: vi.fn(async () => {}), nudgeTraefik: vi.fn(async () => {}), listProjectVolumes: vi.fn(async () => []),
}))
vi.mock('../../services/sysboxVersion', async orig => ({ ...(await orig<typeof import('../../services/sysboxVersion')>()), sysboxVersion: async () => null }))
vi.mock('../../services/kataVersion', async orig => ({ ...(await orig<typeof import('../../services/kataVersion')>()), kataVersion: async () => null }))
vi.mock('../../services/gvisorVersion', async orig => ({ ...(await orig<typeof import('../../services/gvisorVersion')>()), gvisorVersion: async () => null }))
// The Sablier session probes after a visit's wake: frps answers at once
vi.mock('node:http', async () => {
  const { EventEmitter } = await import('node:events')
  const request = (_opts: unknown, cb: (res: unknown) => void) => {
    const res = Object.assign(new EventEmitter(), { statusCode: 404, setEncoding: () => {} })
    setImmediate(() => { cb(res); res.emit('end') })
    return Object.assign(new EventEmitter(), { destroy: () => {}, end: () => {} })
  }
  return { default: { request }, request }
})
// p9m-keys is told of a removal over a socket, which those requests are not
vi.mock('../../services/keys/web', async orig => ({ ...(await orig<typeof import('../../services/keys/web')>()), keys: () => ({ call: async () => true }) }))

const { sandboxService } = await import('../../services/sandbox')
const { wakeByHost } = await import('../../services/wake')
const { startInProgress } = await import('../../services/startClaim')
const { wakeTimesOf, reloadWakeTimes } = await import('../../services/wakeTimes')
const { _resetCounters, counterFamilies } = await import('../../services/metrics/counters')
const ADMIN = { sub: 'admin', role: 'admin', via: 'admin-token' } as const

const COMPOSE = (name: string) => yaml.dump({
  services: {
    sandbox: { image: 'ghcr.io/csakaszamok/foxglove:0.1.0-qemu', labels: { 'p9m.owner': 'u@x' } },
    socat: { labels: { 'traefik.http.routers.x.rule': `HostRegexp(\`^${name.slice(4)}-[a-z0-9-]+[.]lvh.me$\`)`, 'traefik.http.routers.x.entrypoints': 'web,websecure' } },
  },
}, { lineWidth: -1 })
const dirOf = (name: string) => path.join(root, 'u@x', name)

beforeEach(() => {
  fs.rmSync(path.join(root, 'wake-times.json'), { force: true })
  reloadWakeTimes()
  fs.rmSync(dirOf('p9m-a'), { recursive: true, force: true })
  fs.mkdirSync(dirOf('p9m-a'), { recursive: true })
  fs.writeFileSync(`${dirOf('p9m-a')}/docker-compose.yml`, COMPOSE('p9m-a'))
  live = []
  docker.commands.length = 0
  docker.fail = false
  _resetCounters()
})
/** What GET /metrics counts of the wakes: [from sleep, from deep sleep, failed] */
const counted = () => {
  const of = (name: string) => counterFamilies().find(f => f.name === name)!.samples
  const wakes = of('p9m_sandbox_wake_duration_seconds').filter(s => s.suffix === '_count')
  return [...['sleep', 'deep_sleep'].map(from => wakes.find(s => s.labels?.from === from)!.value), of('p9m_sandbox_wakes_failed_total')[0].value]
}

import { runEventWorker } from '../helpers/executorEvents'

// A delete waits for the web to forget it (services/executorEvents.ts)
runEventWorker()

describe('the time of a wake', () => {
  it('Wake (startSandbox) from sleep: recorded as one from sleep', async () => {
    live = [sandboxMeta({ name: 'p9m-a', owner: 'u@x', status: 'exited' })]
    await expect(sandboxService.startSandbox(ADMIN, 'p9m-a')).resolves.toBe('started')
    expect(wakeTimesOf('p9m-a')).toEqual({ sleep: 1 })
    expect(counted()).toEqual([1, 0, 0])
    expect(docker.commands.at(-1)).toMatch(/ start$/)
  })
  it('Wake from deep sleep: recorded apart', async () => {
    await expect(sandboxService.startSandbox(ADMIN, 'p9m-a')).resolves.toBe('started')
    expect(wakeTimesOf('p9m-a')).toEqual({ deep_sleep: 1 })
    expect(counted()).toEqual([0, 1, 0])
    expect(docker.commands.some(c => / up /.test(c) || c.endsWith(' up') || c.includes(' up -d'))).toBe(true)
  })
  it('a sandbox that runs already: no wake, nothing recorded', async () => {
    live = [sandboxMeta({ name: 'p9m-a', owner: 'u@x', status: 'running' })]
    await expect(sandboxService.startSandbox(ADMIN, 'p9m-a')).resolves.toBe('running')
    expect(wakeTimesOf('p9m-a')).toBeNull()
    expect(counted()).toEqual([0, 0, 0])
  })
  it('a wake that fails: not recorded', async () => {
    live = [sandboxMeta({ name: 'p9m-a', owner: 'u@x', status: 'exited' })]
    docker.fail = true
    await expect(sandboxService.startSandbox(ADMIN, 'p9m-a')).rejects.toThrow()
    expect(wakeTimesOf('p9m-a')).toBeNull()
    expect(counted()).toEqual([0, 0, 1])
  })
  it("a visit's wake (wakeByHost): recorded once its containers run", async () => {
    live = [sandboxMeta({ name: 'p9m-a', owner: 'u@x', status: 'exited' })]
    expect(await wakeByHost('a-web.lvh.me')).toMatchObject({ result: 'started', from: 'asleep' })
    await vi.waitFor(() => expect(wakeTimesOf('p9m-a')).toEqual({ sleep: 1 }))
    expect(counted()).toEqual([1, 0, 0])
    expect(startInProgress('p9m-a')).toBe(false)
  })
  it("a visit's wake that fails: not recorded", async () => {
    docker.fail = true
    expect(await wakeByHost('a-web.lvh.me')).toMatchObject({ result: 'started', from: 'deep_sleep' })
    await vi.waitFor(() => expect(startInProgress('p9m-a')).toBe(false))
    await new Promise(r => setTimeout(r, 20)) // told to the web a moment after
    expect(wakeTimesOf('p9m-a')).toBeNull()
    expect(counted()).toEqual([0, 0, 1])
  })
  it('the deleted sandbox is forgotten', async () => {
    live = [sandboxMeta({ name: 'p9m-a', owner: 'u@x', status: 'exited' })]
    await sandboxService.startSandbox(ADMIN, 'p9m-a')
    expect(wakeTimesOf('p9m-a')).toEqual({ sleep: 1 })
    live = []
    await sandboxService.discardSandbox(ADMIN, 'p9m-a')
    reloadWakeTimes()
    expect(wakeTimesOf('p9m-a')).toBeNull()
  })
})
