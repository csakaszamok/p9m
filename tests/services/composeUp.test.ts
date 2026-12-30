import { describe, it, expect, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hostRootVolume } from '../../services/dockerFilter/volumeNames'
import { withMounts } from '../../services/hostMounts'
import { apiShell, composeDown, composeStop, composeUp, composeUpService, shellWithin, startDependencies, startUnderWay, type ComposeShell } from '../../services/compose'

// Asked only for a file that says no user for frps and socat (besideUsers.test.ts): none there
vi.mock('../../services/docker', () => ({ projectContainers: async () => [] }))

const FILE = '/s/p9m-a/docker-compose.yml'
const F = `docker compose -f "${FILE}"`
const ID: Record<string, string> = { egress: 'aaaaaaaaaaaa', sandbox: 'bbbbbbbbbbbb', frps: 'cccccccccccc', socat: 'dddddddddddd' }
const serviceOf = (cmd: string) => Object.keys(ID).find(s => cmd === `start ${ID[s]}`)

// What the runtimes give, with the egress gateway: the sandbox after its gateway, socat after frps
const SANDBOX = {
  name: 'p9m-a',
  services: {
    egress: {},
    sandbox: { depends_on: { egress: { condition: 'service_started', required: true } } },
    frps: {},
    socat: { depends_on: { frps: { condition: 'service_started', required: true } } },
  },
}
const LISTED = Object.keys(ID)

/** A shell whose starts end only when the test lets them (release). */
function fakeShell(config: unknown, opts: { failStart?: string; listed?: string[]; says?: string[] } = {}) {
  const cmds: string[] = [], inputs: (string | undefined)[] = []
  const waiting = new Map<string, () => void>()
  const sh: ComposeShell = {
    async run(cmd, io) { cmds.push(cmd); inputs.push(io?.input); for (const text of opts.says ?? []) io?.said?.(text) },
    async start(id) {
      const cmd = `start ${id}`, s = serviceOf(cmd)!
      cmds.push(cmd)
      await new Promise<void>(resolve => waiting.set(s, resolve))
      if (opts.failStart === s) throw new Error(`cannot start ${s}`)
    },
    async out(cmd) {
      cmds.push(cmd)
      if (cmd.endsWith(' config --format json')) return JSON.stringify(config)
      throw new Error(`unexpected: ${cmd}`)
    },
    async containers(project) {
      cmds.push(`list ${project}`)
      return new Map((opts.listed ?? LISTED).map(s => [s, [ID[s]]]))
    },
  }
  const startsAsked = () => cmds.map(serviceOf).filter(Boolean)
  const release = async (s: string) => { waiting.get(s)!(); await new Promise(r => setTimeout(r, 0)) }
  return { sh, cmds, inputs, startsAsked, release, settle: () => new Promise(r => setTimeout(r, 0)) }
}

describe('composeUp', () => {
  it('creates every container, then starts those that wait for nothing at once, and each other once its own have started', async () => {
    const f = fakeShell(SANDBOX)
    const up = composeUp(FILE, 'missing', f.sh)
    await f.settle()
    expect(f.cmds.slice(0, 3)).toEqual([`${F} config --format json`, `${F} up --no-start --pull missing`, 'list p9m-a'])
    // egress and frps together; the sandbox and socat not yet
    expect(f.startsAsked().sort()).toEqual(['egress', 'frps'])
    // socat also after the sandbox, whose start it would slow down
    await f.release('frps')
    expect(f.startsAsked()).toEqual(['egress', 'frps'])
    await f.release('egress')
    expect(f.startsAsked()).toEqual(['egress', 'frps', 'sandbox'])
    await f.release('sandbox')
    expect(f.startsAsked()).toEqual(['egress', 'frps', 'sandbox', 'socat'])
    await f.release('socat')
    await up
    expect(f.cmds).toHaveLength(7)
  })

  it('a socat that fails is an error, though it is last; one the sandbox waits for goes first', async () => {
    const f = fakeShell(SANDBOX, { failStart: 'socat' })
    const up = composeUp(FILE, 'missing', f.sh)
    const failed = expect(up).rejects.toThrow('cannot start socat')
    await f.settle()
    for (const s of ['frps', 'egress', 'sandbox', 'socat']) await f.release(s)
    await failed
    const g = fakeShell({ name: 'p9m-a', services: { sandbox: { depends_on: ['frps'] }, frps: { depends_on: ['socat'] }, socat: {} } })
    const other = composeUp(FILE, 'missing', g.sh)
    await g.settle()
    for (const s of ['socat', 'frps', 'sandbox']) await g.release(s)
    await other
  })

  it('what is done with the containers comes before the first start, and not when compose starts them', async () => {
    const f = fakeShell(SANDBOX), seen: unknown[] = []
    const up = composeUp(FILE, 'missing', f.sh, { made: async ids => { seen.push(ids.get('sandbox'), f.startsAsked().length) } })
    await f.settle()
    expect(seen).toEqual([[ID.sandbox], 0])
    for (const s of ['frps', 'egress', 'sandbox', 'socat']) await f.release(s)
    await up
    await composeUp(FILE, 'missing', fakeShell(SANDBOX, { listed: [] }).sh, { made: async () => { seen.push('no') } })
    expect(seen).toHaveLength(2)
  })

  it('passes the pull mode on', async () => {
    const f = fakeShell({ name: 'p9m-a', services: { frps: {} } })
    const up = composeUp(FILE, 'never', f.sh)
    await f.settle()
    await f.release('frps')
    await up
    expect(f.cmds).toContain(`${F} up --no-start --pull never`)
  })

  it('leaves the whole start to compose when a service waits for more than a start', async () => {
    const f = fakeShell({ name: 'p9m-a', services: { db: { healthcheck: {} }, app: { depends_on: { db: { condition: 'service_healthy' } } } } })
    await composeUp(FILE, 'missing', f.sh)
    expect(f.cmds).toEqual([`${F} config --format json`, `${F} up -d --pull missing`])
  })

  it('a start that fails: what waits for it is not started, the rest is, and the failure is passed on once all have ended', async () => {
    const f = fakeShell(SANDBOX, { failStart: 'egress' })
    const up = composeUp(FILE, 'missing', f.sh)
    let failed: unknown
    up.catch(e => { failed = e })
    await f.settle()
    await f.release('egress')
    expect(failed).toBeUndefined() // frps (and socat after it) still under way
    await f.release('frps')
    await f.release('socat')
    await expect(up).rejects.toThrow('cannot start egress')
    expect(f.startsAsked()).not.toContain('sandbox')
  })

  it('a host folder that is gone by now: the failure names it, not Docker\'s path of its volume', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-up-')), file = path.join(dir, 'docker-compose.yml')
    fs.writeFileSync(file, withMounts('services: {sandbox: {image: x}}', [{ host: '/srv/shared/a', target: '/mnt/a', readonly: true }], { stack: 'p9m', roots: ['/srv'] }))
    const v = `/var/lib/docker/volumes/${hostRootVolume('p9m', '/srv')}/_data`
    const failing = (stderr: string) => { const fail = async () => { throw Object.assign(new Error('Command failed: docker compose up'), { stderr }) }; return composeUp(file, 'missing', { run: fail, out: fail, containers: fail, start: fail }) }
    await expect(failing(`Error response from daemon: cannot access path ${v}/shared/a: lstat ${v}/shared/a: no such file or directory`)).rejects.toMatchObject({ message: 'the host folder /srv/shared/a does not exist, or is behind a link that leads out of /srv' })
    const said = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(failing('Error response from daemon: path concatenation escapes the base directory, base: /var/lib/docker/volumes/p9m_sandboxes/_data, subpath: admin/p9m-a/ssh-host-keys')).rejects.toMatchObject({ message: 'a file of the sandbox was replaced by a link: ssh-host-keys' })
    expect(said).toHaveBeenCalledWith(expect.stringContaining('escapes the base directory'))
    await expect(failing('Error response from daemon: unknown or invalid runtime name: gvisor')).rejects.toMatchObject({ message: expect.stringContaining('gVisor is not registered with Docker') })
    await expect(failing('no space left on device')).rejects.toThrow('Command failed')
    fs.rmSync(dir, { recursive: true })
  })

  // A profile not chosen is no such service: `docker compose config` leaves it out
  it('a service without a container in the list, or an empty list: compose starts them all, no start before it', async () => {
    for (const listed of [['socat'], ['egress', 'sandbox', 'socat'], []]) {
      const f = fakeShell(SANDBOX, { listed })
      let done = false
      void composeUp(FILE, 'never', f.sh).then(() => { done = true })
      await f.settle()
      expect(f.startsAsked()).toEqual([])
      expect(f.cmds.slice(1)).toEqual([`${F} up --no-start --pull never`, 'list p9m-a', `${F} up -d --pull never`])
      expect(done).toBe(true)
    }
  })

  it('a compose file that `config` refuses is an error, nothing is started', async () => {
    const f = fakeShell(SANDBOX)
    const sh: ComposeShell = { ...f.sh, out: async () => { throw new Error('bad file') } }
    await expect(composeUp(FILE, 'missing', sh)).rejects.toThrow('bad file')
    expect(f.cmds).toEqual([])
  })
})

describe('composeUp that answers before socat', () => {
  /** Up to its answer, or its failure: only socat is still to start */
  const upTo = async (opts: { failStart?: string } = {}) => {
    const f = fakeShell(SANDBOX, opts)
    let answered = false
    const up = composeUp(FILE, 'missing', f.sh, { beforeSocat: true })
    up.then(() => { answered = true }, () => { answered = true })
    await f.settle()
    await f.release('frps'); await f.release('egress')
    if (opts.failStart !== 'egress') { expect(answered).toBe(false); await f.release('sandbox') }
    return { ...f, up, answered: () => answered }
  }

  it('once the sandbox and the rest have started; socat goes on, and counts as a start under way until it ends', async () => {
    const f = await upTo()
    await f.up
    expect(f.startsAsked()).toEqual(['egress', 'frps', 'sandbox', 'socat'])
    expect(startUnderWay(FILE)).toBe(true)
    await f.release('socat')
    expect(startUnderWay(FILE)).toBe(false)
  })

  it('a socat that fails then is said in the log, with whose it is', async () => {
    const said = vi.spyOn(console, 'error').mockImplementation(() => {})
    const f = await upTo({ failStart: 'socat' })
    await f.up
    expect(said).not.toHaveBeenCalled()
    await f.release('socat')
    expect(said.mock.calls.map(c => c.join(' '))).toEqual([expect.stringMatching(/^\[start\] p9m-a: .*socat.*cannot start socat/)])
    expect(startUnderWay(FILE)).toBe(false)
    said.mockRestore()
  })

  it('another one that fails is an error as before, and only once socat has ended too', async () => {
    const f = await upTo({ failStart: 'egress' })
    expect(f.startsAsked()).toEqual(['egress', 'frps', 'socat'])
    expect(f.answered()).toBe(false)
    await f.release('socat')
    await expect(f.up).rejects.toThrow('cannot start egress')
    expect(startUnderWay(FILE)).toBe(false)
  })

  // Otherwise socat would come up beside a sandbox that sleeps, or is gone
  it.each<[string, (exec: (cmd: string) => Promise<void>) => Promise<void>]>([
    ['a stop', exec => composeStop(FILE, undefined, exec)],
    ['a down', exec => composeDown(FILE, { exec })],
    ['one made anew', exec => composeUpService(path.resolve(FILE), 'sandbox', true, exec)],
  ])('%s right after the answer waits for socat', async (_, act) => {
    const f = await upTo()
    await f.up
    const ran: string[] = []
    const acted = act(async cmd => { ran.push(cmd) })
    await f.settle()
    expect(ran).toEqual([])
    await f.release('socat')
    await acted
    expect(ran).not.toEqual([])
  })
})

describe('where the time of composeUp goes', () => {
  const lapsOf = async (says: string[]) => {
    const laps: string[] = []
    const f = fakeShell(SANDBOX, { says })
    const up = composeUp(FILE, 'missing', f.sh, { lap: step => laps.push(step) })
    await f.settle()
    const before = [...laps]
    for (const s of ['frps', 'egress', 'sandbox', 'socat']) await f.release(s)
    await up
    return { before, laps }
  }

  it('until compose says something, until its first container, until all are made, until they run', async () => {
    const { before, laps } = await lapsOf([' Network p9m-a_default Creating \n', ' Volume p9m-a_x Created \n Contai', 'ner p9m-a-frps Creating \n', ' Container p9m-a-egress Creating \n'])
    expect(before).toEqual(['compose', 'network and volumes', 'containers'])
    expect(laps).toEqual([...before, 'starts'])
  })

  it('a compose that says nothing (all of it is there): one step', async () => {
    expect((await lapsOf([])).laps).toEqual(['containers', 'starts'])
  })
})

describe('a command of the shell', () => {
  it('gets its input, and what it says is passed on as it comes', async () => {
    const said: string[] = [], out = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    try { await shellWithin(30_000).run('node -e "process.stdin.on(\'data\', d => process.stderr.write(\'got \' + d))"', { input: 'the text', said: text => said.push(text) }) } finally { out.mockRestore() }
    expect(said.join('')).toBe('got the text')
  })
})

describe('startDependencies', () => {
  it('takes the list form and the map form', () => {
    expect(startDependencies({ services: { a: {}, b: { depends_on: ['a'] }, c: { depends_on: { a: {} } } } }))
      .toEqual(new Map([['a', []], ['b', ['a']], ['c', ['a']]]))
  })

  it('null for a condition beyond the start, a dependency not in the file, a cycle or a file it cannot read', () => {
    expect(startDependencies({ services: { a: {}, b: { depends_on: { a: { condition: 'service_completed_successfully' } } } } })).toBeNull()
    expect(startDependencies({ services: { b: { depends_on: ['a'] } } })).toBeNull()
    expect(startDependencies({ services: { a: { depends_on: ['b'] }, b: { depends_on: ['a'] } } })).toBeNull()
    expect(startDependencies({ services: { a: { depends_on: 'b' } } })).toBeNull()
    expect(startDependencies({})).toBeNull()
    expect(startDependencies(null)).toBeNull()
  })
})

describe('the file itself, read in place of `docker compose config`', () => {
  const TEXT = 'services: {sandbox: {image: x, cpus: "${CPUS}"}, frps: {}, socat: {depends_on: [frps]}}'
  const upOf = async (text: string, folder = 'p9m-a') => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-up-')), folder, 'docker-compose.yml')
    fs.mkdirSync(path.dirname(file)); fs.writeFileSync(file, text)
    const f = fakeShell(SANDBOX, { listed: [] })
    await composeUp(file, 'never', f.sh)
    return { cmds: f.cmds.map(c => c.replaceAll(`docker compose -f "${file}" `, '')), inputs: f.inputs }
  }

  it('one start of compose less; the project is the folder\'s name, or the file\'s', async () => {
    expect((await upOf(TEXT)).cmds).toEqual(['-f - up --no-start --pull never', 'list p9m-a', 'up -d --pull never'])
    expect((await upOf(`name: other\n${TEXT}`)).cmds).toContain('list other')
  })

  // Compose makes a container only once those it depends on are made. When they start is not left to it
  it('its containers are made without an order: all at the same time', async () => {
    expect((await upOf(TEXT)).inputs).toEqual(['services: {"sandbox": {depends_on: !reset null}, "frps": {depends_on: !reset null}, "socat": {depends_on: !reset null}}\n', undefined])
  })

  it('what only compose can say is asked of it, as before', async () => {
    for (const text of [
      'services: {a: {extends: {service: b}}, b: {}}', `include: [more.yml]\n${TEXT}`, 'services: {a: {network_mode: "service:b"}, b: {}}',
      'services: {a: {pid: "service:b"}, b: {}}', 'services: {a: {links: [b]}, b: {}}', 'services: {a: {volumes_from: [b]}, b: {}}', 'services: {a: {profiles: [x]}, b: {}}',
      'services: {a: {depends_on: {b: {condition: "${C}"}}}, b: {}}', `name: "\${N}"\n${TEXT}`, 'services: {}', '{', 'services: {a: {}, a: {}}',
    ]) {
      const { cmds, inputs } = await upOf(text)
      expect(cmds[0], text).toBe('config --format json')
      expect([cmds.join(), inputs.join('')], text).toEqual([expect.not.stringContaining('-f -'), ''])
    }
    expect((await upOf(TEXT, 'P9m.A')).cmds[0]).toBe('config --format json')
    vi.stubEnv('COMPOSE_PROJECT_NAME', 'x')
    try { expect((await upOf(TEXT)).cmds[0]).toBe('config --format json') } finally { vi.unstubAllEnvs() }
  })
})

describe('the containers through Docker\'s API', () => {
  const docker = (start: () => Promise<unknown>, list: unknown[] = []) => {
    const listContainers = vi.fn(async (_: unknown) => list)
    return { listContainers, api: apiShell(1000, () => ({ listContainers, getContainer: () => ({ start }) }) as never) }
  }

  it('lists the project\'s, by service, those of `docker compose run` left out', async () => {
    const of = (Id: string, service?: string) => ({ Id, Labels: service ? { 'com.docker.compose.service': service } : {} })
    const d = docker(async () => {}, [of('a1', 'egress'), of('b1', 'sandbox'), of('b2', 'sandbox'), of('c1')])
    expect(await d.api.containers('p9m-a')).toEqual(new Map([['egress', ['a1']], ['sandbox', ['b1', 'b2']]]))
    expect(d.listContainers).toHaveBeenCalledWith({ all: true, filters: { label: ['com.docker.compose.project=p9m-a', 'com.docker.compose.oneoff=False'] } })
  })

  it('one that runs already is started, as `docker start` has it', async () => {
    await docker(async () => { throw Object.assign(new Error('(HTTP code 304) container already started'), { statusCode: 304 }) }).api.start('a1')
  })

  it('Docker\'s words of a failure are where compose\'s are read', async () => {
    const said = 'OCI runtime create failed: ttrpc: closed'
    await expect(docker(async () => { throw Object.assign(new Error(`(HTTP code 500) server error - ${said} `), { statusCode: 500, json: { message: said } }) }).api.start('a1'))
      .rejects.toMatchObject({ message: `Error response from daemon: ${said}`, stderr: `Error response from daemon: ${said}` })
    await expect(docker(async () => { throw new Error('connect ECONNREFUSED') }).api.start('a1')).rejects.toThrow('connect ECONNREFUSED')
  })

  it('a Docker that hangs: it ends with its time', async () => {
    const api = apiShell(50, () => ({ listContainers: () => new Promise(() => {}), getContainer: () => ({ start: () => new Promise(() => {}) }) }) as never)
    await expect(api.start('a1')).rejects.toThrow('did not end within 50 ms: Docker may hang')
    await expect(api.containers('p9m-a')).rejects.toThrow('did not end within 50 ms: Docker may hang')
  })
})
