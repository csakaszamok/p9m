import fs from 'node:fs'
import yaml from 'js-yaml'
import os from 'node:os'
import path from 'node:path'
import { vi } from 'vitest'

/**
 * For the pool's tests: real files, and a small Docker in memory: what is there of a project, and what of it cannot be
 * removed (stuck). Each module of `mocks` goes into a vi.mock of the test file.
 */
export const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-pool-')).replace(/\\/g, '/')
export const POOL = `${root}/sb/Pool`
for (const [k, v] of Object.entries({ SANDBOXES_DIR: `${root}/sb`, DEFAULT_TEMPLATE: 'empty', DEFAULT_RUNTIME: 'sysbox', HOST_ADDRESS: '127.0.0.1', HOST_DOMAIN: 'lvh.me',
  TEMPLATES_DIR: './templates', RUNTIMES_DIR: './runtimes', EXECUTOR_DATA_DIR: `${root}/data`, SANDBOX_SUBNET_POOL: '10.99.0.0/24' })) vi.stubEnv(k, v)

const START = { stuck: '', egress: 'active', socatHealthyAfter: 3, asked: 0, dead: '', onUp: async (_name: string): Promise<void> => {}, onList: async (_name: string): Promise<void> => {}, started: [] as string[], stopped: [] as string[],
  /** What a VM shows of its keys' file; null: the file as it is */
  guest: null as ((name: string, dir: string) => string) | null, execs: [] as string[],
  /** Those that get more of the CPUs while they start */
  weighted: [] as string[], answeredEarly: [] as string[], images: {} as Record<string, string>,
  /** What Docker lists */
  runtimes: ['runc', 'sysbox-runc', 'kata'] }
export const d = {
  containers: new Map<string, { service: string; state: string }[]>(), networks: new Set<string>(), volumes: new Set<string>(), holders: new Set<string>(),
  /** Made by a compose file that names nobody: their label says so for ever. mounts: the volume their files are in */
  poolMade: new Set<string>(), mounts: 'p9m_sandboxes', ...START,
}
const refused = (what: string) => { if (d.stuck === what) throw new Error(`Docker says no to ${what}`) }
const ofFilter = (o?: { filters?: { label?: string[] } }) => o?.filters?.label?.[0].split('=')[1]
const list = async (o?: { filters?: { label?: string[] } }) => {
  if (o?.filters?.label?.[0] === 'p9m.owner=p9m-pool') {
    return [...d.containers.keys()].filter(n => d.poolMade.has(n)).map(name => ({ Id: name, State: 'running', Status: 'Up', Labels: { 'com.docker.compose.project': name, 'com.docker.compose.service': 'sandbox' }, Mounts: [{ Type: 'volume', Name: d.mounts }] }))
  }
  const one = ofFilter(o)
  if (one) { d.asked++; await d.onList(one) }
  return [...d.containers].filter(([name]) => !one || name === one).flatMap(([name, all]) => all.map(c => ({
    Id: `${name}-${c.service}`, State: c.state, Labels: { 'com.docker.compose.project': name, 'com.docker.compose.service': c.service }, Mounts: [],
    Status: c.state !== 'running' ? 'Exited (1) 2 seconds ago' : c.service !== 'socat' ? 'Up 3 seconds' : `Up 3 seconds (${d.asked >= d.socatHealthyAfter ? 'healthy' : 'health: starting'})`,
  })))
}
const nameOf = (file: string) => path.posix.basename(path.posix.dirname(file))

type Orig = () => Promise<object>
export const mocks = {
  dockerClient: () => ({ dockerode: () => ({
    listNetworks: async (o?: { filters?: { label: string[] } }) => [...d.networks].filter(n => !o || ofFilter(o) === n).map(n => ({ Id: n, Name: `${n}_default` })),
    getNetwork: (id: string) => ({ remove: async () => { refused('a network'); d.networks.delete(id) } }),
    getImage: (ref: string) => ({ inspect: async () => {
      if (d.images[ref] === '') throw Object.assign(new Error('No such image'), { statusCode: 404 })
      return { Id: d.images[ref] ?? `sha256:${ref}` }
    } }),
    listContainers: list,
  }) }),
  docker: async (orig: Orig) => ({ ...(await orig()),
    listManagedContainers: async () => [], resolveHostSandboxesDir: async () => '/host/opt/sandboxes', dockerRuntimes: async () => d.runtimes, dockerHostInfo: async () => ({ OperatingSystem: 'Ubuntu 24.04', KernelVersion: '6.8.0' }), engineApiVersion: async () => '1.48', dockerSubnets: async () => [], restartIfRunning: async () => {},
    hostResources: async () => ({ cpus: 1, memory: 2 ** 40 }),
    execRun: async (name: string, cmd: string[]) => {
      d.execs.push(`${name} ${cmd.join(' ')}`)
      return { code: 0, stdout: d.guest ? d.guest(name, `${POOL}/${name}`) : text(`${POOL}/${name}`, 'authorized_keys'), stderr: '' }
    },
  }),
  compose: async (orig: Orig) => ({ ...(await orig()),
    composeUp: async (file: string, _pull?: unknown, _sh?: unknown, o?: { made?: unknown; beforeSocat?: boolean }) => {
      const name = nameOf(file)
      if (o?.made) d.weighted.push(name)
      if (o?.beforeSocat) d.answeredEarly.push(name)
      await d.onUp(name)
      if (fs.readFileSync(file, 'utf8').match(/^\s*p9m\.owner: ["']?p9m-pool/m)) d.poolMade.add(name)
      d.containers.set(name, Object.keys((yaml.load(fs.readFileSync(file, 'utf8')) as { services: object }).services).map(service => ({ service, state: service === d.dead ? 'exited' : 'running' })))
      d.networks.add(name); d.volumes.add(`${name}_docker_data`); d.holders.add(name)
      refused('compose')
    },
    composeStop: async (file: string) => { const name = nameOf(file); d.stopped.push(name); refused('a stop'); for (const c of d.containers.get(name) ?? []) c.state = 'exited' },
    composeStart: async (file: string) => { const name = nameOf(file); d.started.push(name); refused('a start'); for (const c of d.containers.get(name) ?? []) c.state = c.service === d.dead ? 'exited' : 'running' },
  }),
  project: async (orig: Orig) => ({ ...(await orig()),
    removeProjectContainers: async (n: string) => { refused('a container'); d.containers.delete(n) },
    listProjectVolumes: async (n: string) => [...d.volumes].filter(v => v.startsWith(`${n}_`)),
    removeVolume: async (v: string) => { refused('a volume'); d.volumes.delete(v) },
  }),
  ownFolders: () => ({ stackOfFiles: async () => 'p9m', ownStack: async () => 'p9m' }),
  systemBase: async (orig: Orig) => ({ ...(await orig()),
    ensureBase: async () => ({ ref: 'x', key: 'k', shift: { uid: 165536, gid: 165536 }, mountpoint: '/b' }), makeSystem: async () => ({ system_base: '/b', system_dir: '/s' }),
    removeHolder: async (n: string) => { refused('the holder'); d.holders.delete(n) }, removeSystemVolume: async () => {}, hasSystemVolume: async () => false, cleanUnusedBases: async () => [] }),
  gateways: async (orig: Orig) => ({ ...(await orig()), egressStatusSettled: async () => d.egress }),
  sysboxVersion: async (orig: Orig) => ({ ...(await orig()), sysboxVersion: async () => [0, 7, 1] }),
  kataVersion: async (orig: Orig) => ({ ...(await orig()), kataVersion: async () => [9, 0, 0] }),
  qemuHost: async (orig: Orig) => ({ ...(await orig()), kvmProblem: async () => null }),
}

/** An empty Docker, and one ordinary sandbox's folder (without it, opt/sandboxes looks like a missing disk) */
export function clean(): void {
  for (const all of [d.containers, d.networks, d.volumes, d.holders, d.poolMade]) all.clear()
  Object.assign(d, START, { mounts: 'p9m_sandboxes', started: [], stopped: [], weighted: [], answeredEarly: [], images: {}, execs: [] })
  fs.rmSync(`${root}/sb`, { recursive: true, force: true })
  fs.mkdirSync(`${root}/sb/ann@x.test/p9m-anns`, { recursive: true })
  fs.writeFileSync(`${root}/sb/ann@x.test/p9m-anns/docker-compose.yml`, '      p9m.owner: ann@x.test\n')
}

/** With fake timers: time goes on by itself until it is over */
export async function run<T>(p: Promise<T>): Promise<T> {
  let over = false
  const done = p.finally(() => { over = true })
  done.catch(() => {})
  while (!over) { await new Promise(r => setImmediate(r)); await vi.advanceTimersByTimeAsync(250) }
  return done
}
export const fakeTime = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
export const text = (dir: string, f = 'docker-compose.yml') => fs.readFileSync(`${dir}/${f}`, 'utf8')
