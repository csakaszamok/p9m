import { describe, it, expect, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hostRootVolume } from '../../services/dockerFilter/volumeNames'
import { withMounts } from '../../services/hostMounts'
import { composeUp, containersByService, startDependencies, type ComposeShell } from '../../services/compose'

const FILE = '/s/p9m-a/docker-compose.yml'
const F = `docker compose -f "${FILE}"`
const ID: Record<string, string> = { egress: 'aaaaaaaaaaaa', sandbox: 'bbbbbbbbbbbb', frps: 'cccccccccccc', socat: 'dddddddddddd' }
const serviceOf = (cmd: string) => Object.keys(ID).find(s => cmd === `docker start ${ID[s]}`)

// What the runtimes give, with the egress gateway: the sandbox after its gateway, socat after frps
const SANDBOX = {
  services: {
    egress: {},
    sandbox: { depends_on: { egress: { condition: 'service_started', required: true } } },
    frps: {},
    socat: { depends_on: { frps: { condition: 'service_started', required: true } } },
  },
}
const PS = Object.entries(ID).map(([Service, i]) => JSON.stringify({ ID: i, Service, State: 'created' })).join('\n')

/** A shell whose `docker start`s end only when the test lets them (release). */
function fakeShell(config: unknown, opts: { failStart?: string; ps?: string } = {}) {
  const cmds: string[] = []
  const waiting = new Map<string, () => void>()
  const sh: ComposeShell = {
    async run(cmd) {
      cmds.push(cmd)
      const s = serviceOf(cmd)
      if (!s) return
      await new Promise<void>(resolve => waiting.set(s, resolve))
      if (opts.failStart === s) throw new Error(`cannot start ${s}`)
    },
    async out(cmd) {
      cmds.push(cmd)
      if (cmd === `${F} config --format json`) return JSON.stringify(config)
      if (cmd === `${F} ps -a --format json`) return opts.ps ?? PS
      throw new Error(`unexpected: ${cmd}`)
    },
  }
  const startsAsked = () => cmds.map(serviceOf).filter(Boolean)
  const release = async (s: string) => { waiting.get(s)!(); await new Promise(r => setTimeout(r, 0)) }
  return { sh, cmds, startsAsked, release, settle: () => new Promise(r => setTimeout(r, 0)) }
}

describe('composeUp', () => {
  it('creates every container, then starts those that wait for nothing at once, and each other once its own have started', async () => {
    const f = fakeShell(SANDBOX)
    const up = composeUp(FILE, 'missing', f.sh)
    await f.settle()
    expect(f.cmds.slice(0, 3)).toEqual([`${F} config --format json`, `${F} up --no-start --pull missing`, `${F} ps -a --format json`])
    // egress and frps together; the sandbox and socat not yet
    expect(f.startsAsked().sort()).toEqual(['egress', 'frps'])
    await f.release('frps')
    expect(f.startsAsked()).toEqual(['egress', 'frps', 'socat'])
    await f.release('egress')
    expect(f.startsAsked()).toEqual(['egress', 'frps', 'socat', 'sandbox'])
    await f.release('socat')
    await f.release('sandbox')
    await up
    expect(f.cmds).toHaveLength(7)
  })

  it('passes the pull mode on', async () => {
    const f = fakeShell({ services: { frps: {} } })
    const up = composeUp(FILE, 'never', f.sh)
    await f.settle()
    await f.release('frps')
    await up
    expect(f.cmds).toContain(`${F} up --no-start --pull never`)
  })

  it('leaves the whole start to compose when a service waits for more than a start', async () => {
    const f = fakeShell({ services: { db: { healthcheck: {} }, app: { depends_on: { db: { condition: 'service_healthy' } } } } })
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
    const failing = (stderr: string) => { const fail = async () => { throw Object.assign(new Error('Command failed: docker compose up'), { stderr }) }; return composeUp(file, 'missing', { run: fail, out: fail }) }
    await expect(failing(`Error response from daemon: cannot access path ${v}/shared/a: lstat ${v}/shared/a: no such file or directory`)).rejects.toMatchObject({ message: 'the host folder /srv/shared/a does not exist, or is behind a link that leads out of /srv' })
    const said = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(failing('Error response from daemon: path concatenation escapes the base directory, base: /var/lib/docker/volumes/p9m_sandboxes/_data, subpath: admin/p9m-a/ssh-host-keys')).rejects.toMatchObject({ message: 'a file of the sandbox was replaced by a link: ssh-host-keys' })
    expect(said).toHaveBeenCalledWith(expect.stringContaining('escapes the base directory'))
    await expect(failing('no space left on device')).rejects.toThrow('Command failed')
    fs.rmSync(dir, { recursive: true })
  })

  // A profile not chosen is no such service: `docker compose config` leaves it out
  it('a service without a container in the list, or an empty list: compose starts them all, no docker start before it', async () => {
    const row = (s: string) => JSON.stringify({ ID: ID[s], Service: s })
    for (const ps of [row('socat'), [row('egress'), row('sandbox'), row('socat')].join('\n'), '', '[]']) {
      const f = fakeShell(SANDBOX, { ps })
      let done = false
      void composeUp(FILE, 'never', f.sh).then(() => { done = true })
      await f.settle()
      expect(f.startsAsked(), ps).toEqual([])
      expect(f.cmds.slice(1), ps).toEqual([`${F} up --no-start --pull never`, `${F} ps -a --format json`, `${F} up -d --pull never`])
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

describe('containersByService', () => {
  it('reads one object per line and the older array', () => {
    const rows = [{ ID: 'aaaaaaaaaaaa', Service: 'egress' }, { ID: 'bbbbbbbbbbbb', Service: 'sandbox' }]
    const want = new Map([['egress', ['aaaaaaaaaaaa']], ['sandbox', ['bbbbbbbbbbbb']]])
    expect(containersByService(rows.map(r => JSON.stringify(r)).join('\n'))).toEqual(want)
    expect(containersByService(JSON.stringify(rows))).toEqual(want)
    expect(containersByService('')).toEqual(new Map())
  })

  it('passes over a row whose id is not a container id', () => {
    expect(containersByService(JSON.stringify({ ID: 'x; rm -rf /', Service: 'frps' }))).toEqual(new Map())
  })
})
