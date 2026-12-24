import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, describe, it, expect, vi } from 'vitest'
import { apiShell, composeStart, composeUp, composeUpService, type ComposeShell } from '../../services/compose'
import { removeOnce } from '../../services/removing'

const ready = vi.hoisted(() => vi.fn(async (_name: string) => {}))
vi.mock('../../services/executor/systemBase', () => ({ systemReady: ready }))

const SYSBOX = 'Error response from daemon: failed to create task for container: failed to create shim task: OCI runtime create failed: failed to pre-register with sysbox-fs: failed to pre-register container with sysbox-fs: rpc error: code = AlreadyExists desc = Container 2bdf already pre-registered: unknown'
// sysbox-fs lost the mount it had just made for the container: at its first start, or at each later one of the same ID
const LOST_MOUNT = 'Error response from daemon: failed to create task for container: failed to create shim task: OCI runtime create failed: failed to pre-register with sysbox-fs: failed to pre-register container with sysbox-fs: rpc error: code = Internal desc = Initialization error for container-id 47044e44afeb: unknown'
// Kata runtime-rs: its shim panicked on a shim-monitor.sock an earlier VM of the container left (Kata #14014), or its
// own socket under /run/containerd/s is still there from a failed start (Kata #14103)
const KATA_MONITOR = 'Error response from daemon: failed to create task for container: failed to create shim task: ttrpc: closed: unknown'
const KATA_SHIM_SOCKET = [
  'Error response from daemon: failed to create task for container: failed to start shim: start failed: failed to create TTRPC connection: dial unix Kata Containers containerd shim (Rust): id: io.containerd.kata.v2, version: 4.3.0',
  'ERROR: containerd-shim-kata-v2 failed: shim start', '', 'Caused by:', '    0: do start', '    1: bind address',
  '    2: Address in use (os error 98): connect: invalid argument: unknown',
].join(String.fromCharCode(10))

describe('composeStart', () => {
  it('starts the stopped containers', async () => {
    const exec = vi.fn(async () => {})
    await composeStart('/s/p9m-a/docker-compose.yml', exec)
    expect(exec.mock.calls).toEqual([['docker compose -f "/s/p9m-a/docker-compose.yml" start']])
  })

  it("a VM's own volume, base and holder are there first; without them it does not start", async () => {
    const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-start-')), 'p9m-vm'), file = path.join(dir, 'docker-compose.yml')
    fs.mkdirSync(dir)
    fs.writeFileSync(file, 'volumes: { system: { labels: { p9m.system: p9m } } }\n')
    const exec = vi.fn(async () => {})
    ready.mockImplementationOnce(async () => { expect(exec).not.toHaveBeenCalled() })
    await composeStart(file, exec)
    expect(ready.mock.calls).toEqual([['p9m-vm']]); expect(exec).toHaveBeenCalledTimes(1)
    ready.mockImplementationOnce(async () => { throw new Error('its volume is gone') })
    await expect(composeStart(file, exec)).rejects.toThrow('its volume is gone')
    expect(exec).toHaveBeenCalledTimes(1)
  })

  // sysbox refuses that container for good after one failed start: a wake would fail every time
  it('recreates the containers when sysbox refuses to start them again', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const exec = vi.fn(async (cmd: string) => { if (cmd.endsWith(' start')) throw new Error(`Command failed: ${cmd}\n${SYSBOX}`) })
    await composeStart('/s/p9m-a/docker-compose.yml', exec)
    expect(exec.mock.calls.map(c => c[0])).toEqual([
      'docker compose -f "/s/p9m-a/docker-compose.yml" start',
      'docker compose -f "/s/p9m-a/docker-compose.yml" up -d --force-recreate --pull never',
    ])
    warn.mockRestore()
  })

  describe('sysbox-fs lost the mount of a container', () => {
    const dirs: string[] = []
    afterEach(() => { vi.restoreAllMocks(); for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }) })
    /** A sandbox's folder with an empty compose file */
    function sandbox(): { dir: string; file: string } {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-lost-')), dir = path.join(root, 'p9m-a')
      dirs.push(root)
      fs.mkdirSync(dir)
      fs.writeFileSync(path.join(dir, 'docker-compose.yml'), 'services: {}\n')
      return { dir, file: path.join(dir, 'docker-compose.yml') }
    }
    const lost = (cmd: string) => new Error(`Command failed: ${cmd}\n${LOST_MOUNT}`)
    const anew = (file: string) => `docker compose -f "${file}" up -d --force-recreate --pull never`

    it('a start makes its containers anew, and says so in the log', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const { file } = sandbox()
      const exec = vi.fn(async (cmd: string) => { if (cmd.endsWith(' start')) throw lost(cmd) })
      await composeStart(file, exec)
      expect(exec.mock.calls.map(c => c[0])).toEqual([`docker compose -f "${file}" start`, anew(file)])
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/sysbox-fs lost its mount for a container, recreating/))
    })

    it('once only: a second failure is told as it is', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      const { file } = sandbox()
      const exec = vi.fn(async (cmd: string) => { throw lost(cmd) })
      await expect(composeStart(file, exec)).rejects.toThrow(/force-recreate[\s\S]*Initialization error/)
      expect(exec).toHaveBeenCalledTimes(2)
    })

    it('not one that is held, locked or being deleted since the start began', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      const since: [string, (dir: string) => void, RegExp][] = [
        ['held', dir => fs.writeFileSync(path.join(dir, 'hold.json'), JSON.stringify({ reason: 'backup', since: 'x', wasRunning: true, wakeAfter: false })), /being backed up/],
        ['locked', dir => fs.writeFileSync(path.join(dir, 'lock.json'), JSON.stringify({ by: 'admin', role: 'admin', at: 'x', asleep: true })), /locked/i],
      ]
      for (const [what, happen, said] of since) {
        const { dir, file } = sandbox()
        const exec = vi.fn(async (cmd: string) => { happen(dir); throw lost(cmd) })
        await expect(composeStart(file, exec), what).rejects.toThrow(said)
        expect(exec, what).toHaveBeenCalledTimes(1)
      }
      const { file } = sandbox()
      let end = () => {}
      let removed: Promise<string> | undefined
      const exec = vi.fn(async (cmd: string) => { removed = removeOnce('p9m-a', () => new Promise(r => { end = () => r('') })); throw lost(cmd) })
      await expect(composeStart(file, exec)).rejects.toThrow(/being deleted/)
      expect(exec).toHaveBeenCalledTimes(1)
      end(); await removed
    })

    // A new container meets it too: a create, or a wake from deep sleep
    const shell = (file: string, fail: (cmd: string) => Error | null) => {
      const cmds: string[] = []
      const run = async (cmd: string) => { cmds.push(cmd); const err = fail(cmd); if (err) throw err }
      const sh: ComposeShell = {
        run,
        out: async () => '{"name":"p9m-a","services":{"sandbox":{}}}',
        containers: async () => new Map([['sandbox', ['47044e44afeb']]]),
        start: id => run(`docker start ${id}`),
      }
      return { cmds, up: () => composeUp(file, 'missing', sh) }
    }
    it('a create makes them anew too, once; another failure of it does not', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      const { file } = sandbox()
      const first = [`docker compose -f "${file}" up --no-start --pull missing`, 'docker start 47044e44afeb']
      const once = shell(file, cmd => cmd.startsWith('docker start') ? lost(cmd) : null)
      await once.up()
      expect(once.cmds).toEqual([...first, anew(file)])
      const twice = shell(file, cmd => cmd.includes('--no-start') ? null : lost(cmd))
      await expect(twice.up()).rejects.toThrow('Initialization error')
      expect(twice.cmds).toEqual([...first, anew(file)])
      const other = shell(file, cmd => cmd.startsWith('docker start') ? new Error('no space left on device') : null)
      await expect(other.up()).rejects.toThrow('no space left')
      expect(other.cmds).toEqual(first)
    })

    it('as Docker\'s API says it, not compose: a create makes them anew too', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      const { file } = sandbox()
      const message = LOST_MOUNT.replace('Error response from daemon: ', '')
      const start = vi.fn(async () => { throw Object.assign(new Error(`(HTTP code 500) server error - ${message} `), { statusCode: 500, reason: 'server error', json: { message } }) })
      const listContainers = async () => [{ Id: '47044e44afeb', Labels: { 'com.docker.compose.service': 'sandbox' } }]
      const cmds: string[] = []
      const api = apiShell(1000, () => ({ listContainers, getContainer: () => ({ start }) }) as never)
      await composeUp(file, 'missing', { ...api, run: async cmd => { cmds.push(cmd) }, out: async () => '{"name":"p9m-a","services":{"sandbox":{}}}' })
      expect(start).toHaveBeenCalledTimes(1)
      expect(cmds).toEqual([`docker compose -f "${file}" up --no-start --pull missing`, anew(file)])
    })

    it('one service made anew after a change: once more, that one alone', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      const { file } = sandbox()
      let ups = 0
      const exec = vi.fn(async (cmd: string) => { if (cmd.includes(' up -d') && !ups++) throw lost(cmd) })
      await composeUpService(file, 'sandbox', true, exec)
      const rm = `docker compose -f "${file}" rm -s -f "sandbox"`, up = `docker compose -f "${file}" up -d --no-deps "sandbox"`
      expect(exec.mock.calls.map(c => c[0])).toEqual([rm, up, rm, up])
    })
  })

  // Both stay with that container ID, so every later wake would fail too; a recreated container gets a new one
  for (const [what, msg] of [['a stale shim-monitor.sock', KATA_MONITOR], ['a stale shim socket', KATA_SHIM_SOCKET]]) {
    it(`recreates the containers when Kata's shim fails on ${what}`, async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const exec = vi.fn(async (cmd: string) => { if (cmd.endsWith(' start')) throw new Error(`Command failed: ${cmd}
${msg}`) })
      await composeStart('/s/p9m-a/docker-compose.yml', exec)
      expect(exec.mock.calls.map(c => c[0])).toEqual([
        'docker compose -f "/s/p9m-a/docker-compose.yml" start',
        'docker compose -f "/s/p9m-a/docker-compose.yml" up -d --force-recreate --pull never',
      ])
      warn.mockRestore()
    })
  }

  it('does not recreate containers that could not be made again: says so instead', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    for (const msg of [SYSBOX, KATA_MONITOR]) {
      const exec = vi.fn(async () => { throw new Error(msg) })
      await expect(composeStart('/s/p9m-internal/docker-compose.yml', exec)).rejects.toThrow(/p9m-internal could not be made again.*clone-sandbox\.mjs pack p9m-internal/)
      expect(exec.mock.calls).toEqual([['docker compose -f "/s/p9m-internal/docker-compose.yml" start']])
    }
    warn.mockRestore()
  })

  it('passes on a shim failure that a new container would have too', async () => {
    const msg = 'Error response from daemon: failed to create task for container: failed to create shim task: OCI runtime create failed: runc create failed: unable to start container process: exec: "/entrypoint.sh": no such file or directory: unknown'
    const exec = vi.fn(async () => { throw new Error(msg) })
    await expect(composeStart('/s/p9m-a/docker-compose.yml', exec)).rejects.toThrow('no such file')
    expect(exec).toHaveBeenCalledTimes(1)
  })

  it('passes any other failure on', async () => {
    const exec = vi.fn(async () => { throw new Error('no such service') })
    await expect(composeStart('/s/p9m-a/docker-compose.yml', exec)).rejects.toThrow('no such service')
    expect(exec).toHaveBeenCalledTimes(1)
  })
})
