import fs from 'fs'
import path from 'path'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { createHash } from 'node:crypto'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const spawn = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', async original => ({ ...await original<object>(), spawn }))
vi.mock('../../../services/docker', () => ({
  resolveHostSandboxesDir: async () => '/srv/p9m/opt/sandboxes',
  ownMountSource: async (destination: string) => destination === '/app/backup' ? '/srv/p9m/backup' : null,
}))

const disk = vi.hoisted(() => ({ at: '' }))
vi.mock('../../../services/diskInFolder', () => ({ assertNoDiskIn: (dir: string) => { if (disk.at && dir.endsWith(disk.at)) throw new Error('a disk') } }))
vi.mock('../../../services/executor/ownFolders', () => ({ stackOfFiles: async () => 'p9m' }))

import { restic, ResticError, RESTIC_IMAGE, type Exec, type ExecResult } from '../../../services/backup/restic'
import { forgetSandboxDir, sandboxesDir } from '../../../services/sandboxPaths'
import type { BackupConfig } from '../../../services/backup/config'
import { DROP_DEVICES, isHelperCommand, isHelperEnv, isHelperTarget, newMachineIdScript, SYS_ADMIN_PROFILE } from '../../../services/helperCommands'
// @ts-expect-error a plain script, without types
import { unpackScript } from '../../../scripts/clone-sandbox.mjs'

const cfg = (over: Partial<BackupConfig> = {}): BackupConfig => ({
  repository: 's3:https://storage.example/bucket', password: 'the-password', minIntervalMs: 0, keep: 7, keepDeletedMs: 0, maxStopMs: 0,
  env: { AWS_ACCESS_KEY_ID: 'the-key-id', AWS_SECRET_ACCESS_KEY: 'the-secret-key' }, ...over,
})
const SECRETS = ['the-password', 'the-key-id', 'the-secret-key']
const REMEMBERED = process.env.BACKUP_REPOSITORIES_FILE!
const ID = 'a'.repeat(64)
const ID2 = 'b'.repeat(64)
const SUMMARY = JSON.stringify({ message_type: 'summary', data_added: 9000, data_added_packed: 1234, snapshot_id: ID })

type Answer = Partial<ExecResult> | undefined | void
type Call = { args: string[]; env?: Record<string, string> }

/** What docker-filter would refuse of all these tests run: nothing (looked at after each test, since restic.ts may catch) */
let refused: string[][] = []
const targets = (args: string[]) => [...values(args, '-v').map(v => v.split(':')[1]), ...values(args, '--mount').map(m => /(?:^|,)dst=([^,]*)/.exec(m)![1])]
const passesFilter = (args: string[], env: Record<string, string> = {}) =>
  isHelperCommand('restic', { entrypoint: isShell(args) ? values(args, '--entrypoint') : null, cmd: command(args) }) &&
  isHelperEnv('restic', isShell(args), values(args, '-e').map(n => `${n}=${env[n]}`)) && targets(args).every(t => isHelperTarget('restic', t))

/** What `docker info` says of a Docker's security */
const SECCOMP = { stdout: '["name=apparmor","name=seccomp,profile=builtin","name=cgroupns"]\n' }

/**
 * A docker that records every call; what `answer` leaves out is a success that prints nothing. `docker info`, which
 * `ready` asks first, has its own answer and record.
 */
function fake(answer: (args: string[]) => Answer | Promise<Answer> = () => undefined, info: Answer = SECCOMP) {
  const calls: Call[] = [], infos: string[][] = []
  const exec: Exec = async (args, env) => {
    if (args[0] === 'info') { infos.push(args); return { code: 0, stdout: '', stderr: '', ...info } }
    calls.push({ args, env })
    if (args[0] === 'run' && !passesFilter(args, env)) refused.push([...command(args), ...values(args, '-e'), ...targets(args)])
    // Docker's answer for plain volumes, unless the test gives its own
    const plain = args[0] === 'volume' && args[1] === 'inspect' ? JSON.stringify(args.slice(2).map(Name => ({ Name, Options: null }))) : ''
    return { code: 0, stdout: plain, stderr: '', ...await answer(args) }
  }
  /** What follows the image in each `docker run`: restic's command, or the shell's */
  const commands = () => calls.filter(c => c.args[0] === 'run').map(c => command(c.args))
  return { exec, calls, infos, commands }
}
const command = (args: string[]) => args.slice(args.indexOf(RESTIC_IMAGE) + 1)
const isShell = (args: string[]) => args.includes('--entrypoint')
const isRestic = (args: string[], name: string) => args[0] === 'run' && !isShell(args) && command(args)[0] === name
const runOf = (calls: Call[], name: string) => calls.find(c => isRestic(c.args, name))!
/** The values given to an option, in order */
const values = (args: string[], option: string) => args.flatMap((a, i) => a === option ? [args[i + 1]] : [])
const node = (p: string, over: object = {}) => JSON.stringify({ message_type: 'node', path: p, type: 'dir', ...over })
const caught = (p: Promise<unknown>) => p.then(() => { throw new Error('it did not fail') }, e => e as ResticError)

const backupOf = (over: object = {}) => ({ sandbox: 'p9m-shop', backupId: 'id1', volumes: ['p9m-shop_docker_data', 'p9m-shop_sandbox_srv'], tags: ['p9m:backup', 'name:p9m-shop', 'owner:a@b.c'], ...over })
const backedUp = (args: string[]): Answer => isRestic(args, 'backup') ? { stdout: SUMMARY } : undefined

beforeEach(() => {
  refused = []
  fs.mkdirSync(path.join(sandboxesDir(), 'a@b.c', 'p9m-shop'), { recursive: true })
})
afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(sandboxesDir(), { recursive: true, force: true })
  forgetSandboxDir()
  fs.rmSync(REMEMBERED, { recursive: true, force: true })
  expect(refused).toEqual([])
})

describe('every call', () => {
  const all = async (config: BackupConfig) => {
    const f = fake(args => {
      if (isRestic(args, 'ls')) return { stdout: `${node('/data/docker_data')}\n${node('/data/_config/x.json', { type: 'file', size: 2 })}` }
      if (isRestic(args, 'snapshots')) return { stdout: '[]' }
      return backedUp(args)
    })
    const r = restic(config, f.exec)
    await r.ready()
    await r.backup(backupOf())
    await r.snapshots()
    await r.restoreVolume({ snapshot: ID, suffix: 'docker_data', volume: 'p9m-new_docker_data' })
    await r.volumesIn(ID)
    await r.readConfig(ID, 'x.json')
    await r.forget([ID])
    await r.keepLast('id1', 7)
    await r.upkeep()
    await r.cleanUp()
    return f.calls
  }

  it('has no secret among its arguments; they are in the environment, passed on by name', async () => {
    const calls = await all(cfg({ repository: 'rest:https://me:url-password@storage.example/' }))
    for (const { args } of calls) for (const secret of [...SECRETS, 'url-password']) expect(args.join(' ')).not.toContain(secret)
    const { args, env } = runOf(calls, 'backup')
    expect(env).toMatchObject({ RESTIC_PASSWORD: 'the-password', RESTIC_REPOSITORY: 'rest:https://me:url-password@storage.example/', AWS_ACCESS_KEY_ID: 'the-key-id', AWS_SECRET_ACCESS_KEY: 'the-secret-key' })
    expect(values(args, '-e').sort()).toEqual(Object.keys(env!).sort())
  })

  it("lets the storage's settings replace neither the password nor the repository", async () => {
    const f = fake()
    await restic(cfg({ env: { RESTIC_PASSWORD: 'x', RESTIC_REPOSITORY: 'y' } }), f.exec).forget([ID])
    expect(f.calls[0].env).toMatchObject({ RESTIC_PASSWORD: 'the-password', RESTIC_REPOSITORY: 's3:https://storage.example/bucket' })
  })

  it('runs in a labelled container that removes itself, logs nothing and joins no network of the sandboxes', async () => {
    for (const { args } of (await all(cfg())).filter(c => c.args[0] === 'run')) {
      expect(args).toContain('--rm')
      expect(values(args, '--label')).toEqual(['p9m.helper=restic'])
      expect(values(args, '--log-driver')).toEqual(['none'])
      expect(args.join(' ')).not.toContain('traefik-net')
      expect(args).toContain(RESTIC_IMAGE)
    }
  })

  it('gives SYS_ADMIN only to the two that carry trusted.* attributes, and nothing more to any', async () => {
    const calls = await all(cfg())
    const capable = calls.filter(c => c.args.includes('--cap-add'))
    expect(capable.map(c => command(c.args)[0])).toEqual(['backup', 'restore'])
    for (const { args } of capable) expect(values(args, '--cap-add')).toEqual(['SYS_ADMIN'])
    for (const { args } of calls) expect(args.join(' ')).not.toMatch(/--privileged/)
  })

  it('gives those two the profile that takes mount and namespaces from SYS_ADMIN, and no other security option to any', async () => {
    for (const { args } of await all(cfg())) {
      expect(values(args, '--security-opt'), command(args)[0]).toEqual(args.includes('--cap-add') ? [`seccomp=${SYS_ADMIN_PROFILE}`] : [])
    }
  })

  it('gives a shell in a restored volume neither the credentials nor a network', async () => {
    const shells = (await all(cfg())).filter(c => isShell(c.args))
    expect(shells).toHaveLength(2)
    for (const { args, env } of shells) {
      expect(env).toBeUndefined()
      expect(values(args, '-e')).toEqual([])
      expect(values(args, '--network')).toEqual(['none'])
    }
  })

  it("keeps restic's cache in a volume of its own", async () => {
    const { args, env } = runOf(await all(cfg()), 'backup')
    expect(values(args, '-v')).toContain(`p9m-restic-cache:${env!.RESTIC_CACHE_DIR}`)
  })
})

describe('the repository', () => {
  it.each(['/mnt/backups', 'local:/mnt/backups'])('%s is a folder on the host: mounted, and no network', async repository => {
    const f = fake()
    await restic(cfg({ repository }), f.exec).forget([ID])
    const { args, env } = f.calls[0]
    expect(values(args, '--mount')).toEqual(['type=bind,src=/mnt/backups,dst=/repo'])
    expect(values(args, '--network')).toEqual(['none'])
    expect(env!.RESTIC_REPOSITORY).toBe('/repo')
  })

  it.each(['backups', './backups', 'ftp:x'])('%s is refused: it would be lost with the container', async repository => {
    const f = fake()
    const err = await caught(restic(cfg({ repository }), f.exec).ready())
    expect(err).toBeInstanceOf(ResticError)
    expect(err.message).toContain('BACKUP_REPOSITORY')
    expect(f.calls).toEqual([])
  })

  it('over sftp: with the SSH keys of ./backup/ssh, by its path on the host', async () => {
    vi.spyOn(fs, 'existsSync').mockImplementation(p => p === '/app/backup/ssh')
    const f = fake()
    await restic(cfg({ repository: 'sftp:me@host:/x' }), f.exec).forget([ID])
    expect(values(f.calls[0].args, '--mount')).toEqual(['type=bind,src=/srv/p9m/backup/ssh,dst=/root/.ssh,readonly'])
    const s3 = fake()
    await restic(cfg(), s3.exec).forget([ID])
    expect(s3.calls[0].args).not.toContain('--mount')
  })

  it('over sftp without that folder', async () => {
    const f = fake()
    await restic(cfg({ repository: 'sftp:me@host:/x' }), f.exec).forget([ID])
    expect(f.calls[0].args).not.toContain('--mount')
  })
})

describe('ready', () => {
  // The profile is all that keeps a helper with SYS_ADMIN from the host
  it.each([
    ['["name=apparmor","name=cgroupns"]\n'], ['[]\n'], ['null\n'], ['["name=noseccomp","name=seccompx"]\n'],
  ])('a Docker without seccomp (%s): no container is started, and it says why', async stdout => {
    const f = fake(undefined, { stdout })
    const err = await caught(restic(cfg(), f.exec).ready())
    expect(err).toBeInstanceOf(ResticError)
    expect(err.kind).toBe('other')
    expect(err.message).toBe("This host's Docker has no seccomp: a backup would run with rights Purgatorium does not give it. Backups stay off (docs: Security)")
    expect(f.calls).toEqual([])
  })

  it.each([
    ['rootless Docker', '["name=seccomp,profile=builtin","name=rootless","name=cgroupns"]'],
    // The daemon's own default is off there; a container's own profile is used all the same
    ['Docker Desktop', '["name=seccomp,profile=unconfined","name=cgroupns"]'],
    ['Podman', '["name=apparmor","name=seccomp,profile=default","name=rootless"]'],
  ])('%s has it', async (_, stdout) => {
    const f = fake(undefined, { stdout })
    await restic(cfg(), f.exec).ready()
    expect(f.infos).toEqual([['info', '--format', '{{json .SecurityOptions}}']])
    expect(f.commands().map(c => c[0])).toEqual(['cat'])
  })

  it.each([[{ code: 1, stderr: 'Cannot connect to the Docker daemon' }], [{ stdout: 'what?' }]])('a Docker that does not say (%j): no container is started', async info => {
    const f = fake(undefined, info)
    const err = await caught(restic(cfg(), f.exec).ready())
    expect(err).toBeInstanceOf(ResticError)
    expect(err.message).toContain('Docker did not say whether it has seccomp')
    expect(f.calls).toEqual([])
  })

  it('is there: nothing else runs', async () => {
    const f = fake()
    await restic(cfg(), f.exec).ready()
    expect(f.commands().map(c => c[0])).toEqual(['cat'])
  })

  it('a Docker that never answers: given up after 30 s, and the next backup asks again', async () => {
    vi.useFakeTimers()
    try {
      let hangs = true
      const f = fake()
      const r = restic(cfg(), (args, env, timeout) => (args[0] === 'info' && hangs ? new Promise(() => {}) : f.exec(args, env, timeout)))
      const failed = caught(r.ready())
      await vi.advanceTimersByTimeAsync(30_000)
      expect((await failed).message).toBe('Docker did not say whether it has seccomp: it did not answer in 30 s')
      expect(f.calls).toEqual([])
      expect(vi.getTimerCount()).toBe(0)
      hangs = false
      await r.ready()
      expect(f.commands().map(c => c[0])).toEqual(['cat'])
    } finally { vi.useRealTimers() }
  })

  it('no repository (10): makes it', async () => {
    const f = fake(args => isRestic(args, 'cat') ? { code: 10 } : undefined)
    await restic(cfg(), f.exec).ready()
    expect(f.commands().map(c => c[0])).toEqual(['cat', 'init'])
  })

  it('the wrong password (12): says so, makes none', async () => {
    const f = fake(() => ({ code: 12, stderr: 'Fatal: wrong password or no key found' }))
    const err = await caught(restic(cfg(), f.exec).ready())
    expect(err).toBeInstanceOf(ResticError)
    expect(err.kind).toBe('password')
    expect(err.message).toContain('BACKUP_PASSWORD')
    expect(f.commands()).toHaveLength(1)
  })

  it.each([
    [1, 'Fatal: unable to open config file: Head "https://storage.example/": dial tcp: lookup storage.example: no such host', 'unreachable'],
    [1, 'subprocess ssh: ssh: connect to host h port 22: Connection refused\nFatal: unable to open repository at sftp:x', 'unreachable'],
    [125, 'docker: Error response from daemon: invalid mount config for type "bind": bind source path does not exist: /mnt/x', 'unreachable'],
    [1, 'Fatal: something else', 'other'],
    [125, 'docker: no space left on device', 'other'],
    [137, '', 'other'],
  ])('fails with %i: no init (%s)', async (code, stderr, kind) => {
    const f = fake(() => ({ code, stderr }))
    const err = await caught(restic(cfg(), f.exec).ready())
    expect(err).toBeInstanceOf(ResticError)
    expect(err.kind).toBe(kind)
    expect(f.commands()).toHaveLength(1)
  })

  it('init fails: so does it', async () => {
    const f = fake(args => isRestic(args, 'cat') ? { code: 10 } : { code: 1, stderr: 'Fatal: create repository failed: Access Denied' })
    expect((await caught(restic(cfg(), f.exec).ready())).message).toContain('Access Denied')
  })

  it('several at once make one repository', async () => {
    const f = fake(async args => { await new Promise(r => setTimeout(r, 5)); return isRestic(args, 'cat') ? { code: 10 } : undefined })
    await Promise.all([restic(cfg(), f.exec).ready(), restic(cfg(), f.exec).ready()])
    expect(f.commands().map(c => c[0])).toEqual(['cat', 'init'])
  })

  it('a storage that does not answer: stopped, unreachable', async () => {
    const controller = new AbortController()
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal)
    let end!: (a: Answer) => void
    const f = fake(args => {
      if (args[0] === 'run') return new Promise<Answer>(r => { end = r })
      if (args[0] === 'stop') end({ code: 130, stderr: 'Stat(<config/>) returned error, retrying after 2s: dial tcp: i/o timeout' })
    })
    const failed = caught(restic(cfg(), f.exec).ready())
    await vi.waitFor(() => expect(f.calls).toHaveLength(1))
    controller.abort()
    const err = await failed
    expect(err.kind).toBe('unreachable')
    expect(err.message).toMatch(/did not answer.*i\/o timeout/s)
  })
})

describe('ready: a repository that was there before', () => {
  const none = () => fake(args => isRestic(args, 'cat') ? { code: 10, stderr: 'Fatal: repository does not exist' } : undefined)
  const sha = (s: string) => createHash('sha256').update(s).digest('hex')
  const A = 'rest:https://me:url-password@a.example/', B = 's3:https://b.example/bucket'
  const refused = async (repository: string) => {
    const f = none()
    const err = await caught(restic(cfg({ repository }), f.exec).ready())
    expect(err).toBeInstanceOf(ResticError)
    expect(err.kind).toBe('other')
    expect(err.message).toContain('data/executor/backup-repositories.json')
    expect(err.message).not.toMatch(/example|url-password/)
    expect(f.commands().map(c => c[0])).toEqual(['cat'])
    return err.message
  }

  it('reached, then gone: no init, and what to do', async () => {
    await restic(cfg({ repository: A }), fake().exec).ready()
    expect(await refused(A)).toMatch(/was there before.*empty or missing/)
  })

  it('made, then gone: no second init', async () => {
    const f = none()
    await restic(cfg({ repository: A }), f.exec).ready()
    expect(f.commands().map(c => c[0])).toEqual(['cat', 'init'])
    await refused(A)
  })

  it('is remembered by its hash, next to others', async () => {
    for (const repository of [A, B, A]) await restic(cfg({ repository }), fake().exec).ready()
    expect(JSON.parse(fs.readFileSync(REMEMBERED, 'utf8'))).toEqual([sha(A), sha(B)])
    await refused(A)
    await refused(B)
  })

  it('another one is made, and so is the same one once the file is deleted', async () => {
    await restic(cfg({ repository: A }), fake().exec).ready()
    const b = none()
    await restic(cfg({ repository: B }), b.exec).ready()
    expect(b.commands().at(-1)).toEqual(['init'])
    fs.rmSync(REMEMBERED)
    const a = none()
    await restic(cfg({ repository: A }), a.exec).ready()
    expect(a.commands().at(-1)).toEqual(['init'])
  })

  it.each([
    ['cannot be reached', { code: 1, stderr: 'dial tcp: i/o timeout' }],
    ['has another password', { code: 12 }],
  ])('one that %s is not remembered', async (_what, answer) => {
    await caught(restic(cfg(), fake(() => answer).exec).ready())
    expect(fs.existsSync(REMEMBERED)).toBe(false)
  })

  it('one that could not be made is not remembered', async () => {
    await caught(restic(cfg(), fake(args => ({ code: isRestic(args, 'cat') ? 10 : 1 })).exec).ready())
    expect(fs.existsSync(REMEMBERED)).toBe(false)
  })

  it.each(['', 'not JSON', '{}', 'null', '[1]'])('a damaged file (%j): no init; a repository that is there goes on, with a warning, the file kept', async text => {
    fs.writeFileSync(REMEMBERED, text)
    await refused(A)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await restic(cfg({ repository: A }), fake().exec).ready()
    expect(warn.mock.calls.flat().join(' ')).toContain('data/executor/backup-repositories.json')
    expect(warn.mock.calls.flat().join(' ')).not.toMatch(/example|url-password/)
    expect(fs.readFileSync(REMEMBERED, 'utf8')).toBe(text)
  })

  it('a file that cannot be read: no init', async () => {
    fs.mkdirSync(REMEMBERED)
    await refused(A)
  })

  it('a file that cannot be written: goes on, with a warning', async () => {
    vi.spyOn(fs, 'writeFileSync').mockImplementation(() => { throw new Error('ENOSPC: no space left on device') })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await restic(cfg(), fake().exec).ready()
    expect(warn.mock.calls.flat().join(' ')).toContain('ENOSPC')
  })
})

describe('a locked repository', () => {
  const WAIT = ['--retry-lock', '2m']
  /** Locked until unlocked (a stale lock), or for ever (a live one) */
  const locked = (name: string, stale: boolean) => {
    let held = true
    return fake(args => {
      if (isRestic(args, 'unlock') && stale) held = false
      if (isRestic(args, name) && held) return { code: 11, stderr: 'repository is already locked by PID 1' }
      if (isRestic(args, 'snapshots')) return { stdout: '[]' }
      return backedUp(args)
    })
  }
  const CALLS: Array<[string, (f: ReturnType<typeof fake>) => Promise<unknown>]> = [
    ['cat', f => restic(cfg(), f.exec).ready()],
    ['backup', f => restic(cfg(), f.exec).backup(backupOf())],
    ['snapshots', f => restic(cfg(), f.exec).snapshots()],
    ['forget', f => restic(cfg(), f.exec).forget([ID])],
    ['forget', f => restic(cfg(), f.exec).keepLast('id1', 7)],
    ['prune', f => restic(cfg(), f.exec).upkeep()],
    ['check', f => restic(cfg(), f.exec).upkeep()],
  ]

  it.each(CALLS)('%s: a lock left by a crash is removed, and it goes on', async (name, call) => {
    const f = locked(name, true)
    await call(f)
    const at = f.commands().findIndex(c => c[0] === 'unlock')
    expect(f.commands()[at]).toEqual(['unlock']) // without --remove-all: never one in use
    const [before, after] = [f.commands()[at - 1], f.commands()[at + 1]]
    expect(before[0]).toBe(name)
    expect(after).toEqual([name, ...WAIT, ...before.slice(1)])
  })

  it.each(CALLS)('%s: one in use is waited for once, then it is locked', async (name, call) => {
    const f = locked(name, false)
    expect((await caught(call(f))).kind).toBe('locked')
    expect(f.commands().slice(-3).map(c => c[0])).toEqual([name, 'unlock', name])
    expect(f.commands().some(c => c[0] === 'init')).toBe(false)
  })

  it('an abort meanwhile: not tried again', async () => {
    const controller = new AbortController()
    const reason = new Error('longer than 30m')
    const f = fake(args => {
      if (isRestic(args, 'backup')) return { code: 11 }
      if (isRestic(args, 'unlock')) controller.abort(reason)
    })
    expect(await caught(restic(cfg(), f.exec).backup(backupOf({ signal: controller.signal })))).toBe(reason)
    expect(f.commands().map(c => c[0])).toEqual(['backup', 'unlock'])
  })
})

describe('the docker command', () => {
  function proc() {
    const p = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() })
    spawn.mockReturnValue(p)
    return p
  }
  const close = async (p: ReturnType<typeof proc>, code: number) => {
    p.stdout.resume(); p.stderr.resume()
    await new Promise(r => setImmediate(r))
    p.emit('close', code)
  }
  const list = (p: ReturnType<typeof proc>) => { const r = restic(cfg()).snapshots(); return { r, p } }

  it('ends a `docker info` that takes too long, and no other command', async () => {
    const p = proc()
    const r = caught(restic(cfg()).ready())
    await close(p, 1)
    await r
    expect(spawn.mock.lastCall![1][0]).toBe('info')
    expect(spawn.mock.lastCall![2]).toMatchObject({ timeout: 30_000, killSignal: 'SIGKILL' })
    const l = list(proc())
    await close(l.p, 1)
    await caught(l.r)
    expect(spawn.mock.lastCall![2]).not.toHaveProperty('timeout')
  })

  it('gives what it prints', async () => {
    const { r, p } = list(proc())
    p.stdout.write('[{"id":"x","time":"t",')
    p.stdout.write('"hostname":"é"}]')
    await close(p, 0)
    expect(await r).toEqual([{ id: 'x', time: 't', host: 'é', tags: [], size: null, added: null }])
  })

  it('that prints without end: an error, with a limit on what is kept', async () => {
    const { r, p } = list(proc())
    const failed = caught(r)
    const chunk = 'x'.repeat(1024 * 1024)
    for (let i = 0; i < 20; i++) p.stdout.write(chunk)
    await close(p, 0)
    const err = await failed
    expect(err).toBeInstanceOf(ResticError)
    expect(err.message).toContain('too much')
    expect(err.message.length).toBeLessThan(600)
  })
})

describe('errors', () => {
  it('never hold a secret, however it is written', async () => {
    const secret = 'pa"ss/wörd'
    const stderr = `Fatal: the-password, ${secret}, ${encodeURIComponent(secret)}, ${JSON.stringify(secret)}, https://me:url-password@host/`
    const f = fake(() => ({ code: 1, stderr }))
    const err = await caught(restic(cfg({ env: { KEY: secret, EMPTY: '' } }), f.exec).forget([ID]))
    expect(err.message).toBe('restic: Fatal: ***, ***, ***, "***", https://me:***@host/')
    expect(JSON.stringify(err, Object.getOwnPropertyNames(err))).not.toMatch(/the-password|wörd|url-password/)
  })

  it('say what restic said, also in its JSON mode', async () => {
    const f = fake(() => ({ code: 1, stderr: 'not JSON\n{"message_type":"exit_error","code":1,"message":"Fatal: no luck"}\n' }))
    expect((await caught(restic(cfg(), f.exec).snapshots())).message).toBe('restic: not JSON\nFatal: no luck')
  })

  it('are short, and never empty', async () => {
    const f = fake(() => ({ code: 1, stderr: Array.from({ length: 900 }, (_, i) => `line ${i} ${'x'.repeat(300)} end ${i}`).join('\n') }))
    const { message } = await caught(restic(cfg(), f.exec).upkeep())
    expect(message.length).toBeLessThan(600)
    expect(message).toContain('end 899')
    expect((await caught(restic(cfg(), fake(() => ({ code: 137 })).exec).upkeep())).message).toContain('137')
  })
})

/** The sandbox's folder: a subpath of the volume docker-filter makes of opt/sandboxes */
const CONFIG = 'type=volume,src=p9m_sandboxes,dst=/data/_config,readonly,volume-nocopy,volume-subpath=a@b.c/p9m-shop'

describe('backup', () => {
  // What a snapshot of 0.25 has of the folder, by restic ls: the same files now, or nothing of it would be known again
  it("a path in a backup of 0.25 is the same file, and is read from it as before", async () => {
    const of025 = ['app-names.json', 'authorized_keys', 'backup-manifest.json', 'backup.json', 'certs/ca.pem', 'certs/client/key.pem', 'certs/server/cert.pem', 'daemon.json',
      'docker-compose.yml', 'egress.json', 'envoy.yaml', 'frps.toml', 'inner/docker-compose.yml', 'instance-name', 'system-base'].map(f => `/data/_config/${f}`)
    const f = fake(args => backedUp(args) ?? (isRestic(args, 'ls') ? { stdout: node(command(args).at(-1)!, { type: 'file', size: 2 }) } : isRestic(args, 'dump') ? { stdout: 'ok' } : undefined))
    const r = restic(cfg(), f.exec)
    await r.backup(backupOf())
    const parts = new Map(values(runOf(f.calls, 'backup').args, '--mount')[0].split(',').map(p => [p.split('=')[0], p.split('=')[1]]))
    const file = (p: string) => p.replace(parts.get('dst')!, `/srv/p9m/opt/sandboxes/${parts.get('volume-subpath')}`)
    expect(of025.map(file)).toEqual(of025.map(p => p.replace('/data/_config', '/srv/p9m/opt/sandboxes/a@b.c/p9m-shop')))
    for (const p of of025) expect(await r.readConfig(ID, p.slice('/data/_config/'.length)), p).toBe('ok')
  })
  it('a disk mounted in the folder would be left out without a word: no backup, and it is named', async () => {
    disk.at = 'p9m-shop'
    const f = fake(backedUp)
    try { await expect(restic(cfg(), f.exec).backup(backupOf())).rejects.toThrow(/a disk/) } finally { disk.at = '' }
    expect(f.calls.filter(c => isRestic(c.args, 'backup'))).toEqual([])
  })
  it('a restore, also of a backup of 0.25, mounts nothing of the folder: only the volume it writes', async () => {
    const f = fake(args => isRestic(args, 'ls') ? { stdout: node('/data/sandbox_srv') } : undefined)
    await restic(cfg(), f.exec).restoreVolume({ snapshot: ID, suffix: 'sandbox_srv', volume: 'p9m-shop_sandbox_srv' })
    expect(f.calls.flatMap(c => values(c.args, '--mount'))).toEqual([])
    expect(new Set(f.calls.flatMap(c => values(c.args, '-v')))).toEqual(new Set(['p9m-restic-cache:/cache', 'p9m-shop_sandbox_srv:/data/sandbox_srv']))
  })

  it('reads the volumes and the sandbox directory, read-only, under the backup id', async () => {
    const f = fake(backedUp)
    expect(await restic(cfg(), f.exec).backup(backupOf())).toEqual({ id: ID, added: 1234 })
    const { args } = runOf(f.calls, 'backup')
    expect(values(args, '-v').filter(v => v.includes(':/data/'))).toEqual(['p9m-shop_docker_data:/data/docker_data:ro', 'p9m-shop_sandbox_srv:/data/sandbox_srv:ro'])
    expect(values(args, '--mount')).toEqual([CONFIG])
    const cmd = command(args)
    expect(values(cmd, '--host')).toEqual(['id1'])
    expect(values(cmd, '--tag')).toEqual(['p9m:backup', 'name:p9m-shop', 'owner:a@b.c'])
    expect(values(cmd, '--exclude')).toEqual(['/data/docker_data/volumes/claude_secrets', '/data/sandbox_var/cache/apt/*', '/data/sandbox_var/tmp/*', '/data/sandbox_var/log/journal/*',
      '/data/system_var/cache/apt/*', '/data/system_var/tmp/*', '/data/system_var/log/journal/*', '/data/_config/ssh-host-keys', '/data/_config/hold.json', '/data/_config/lock.json', '/data/_config/system'])
    expect(cmd).not.toContain('--ignore-ctime')
    expect(cmd.at(-1)).toBe('/data')
  })

  // A sysbox-vm sandbox's system folders: overlays over a base the sandboxes of its image share
  describe('an overlay volume', () => {
    const OVERLAY = (args: string[]): Answer => args[0] === 'volume' && args[1] === 'inspect'
      ? { stdout: JSON.stringify(args.slice(2).map(Name => ({ Name, Options: Name.includes('_system_') ? { type: 'overlay', device: 'overlay', o: 'lowerdir=/elsewhere' } : null }))) } : undefined
    const OLD = 'type=volume,src=p9m_sandboxes,dst=/data/system_usr,readonly,volume-nocopy,volume-subpath=a@b.c/p9m-shop/system/usr/upper'

    it('is backed up as its upper folder, from where the sandbox\'s directory is (not its options), read-only', async () => {
      const f = fake(args => OVERLAY(args) ?? backedUp(args))
      await restic(cfg(), f.exec).backup(backupOf({ volumes: ['p9m-shop_system_usr', 'p9m-shop_sandbox_srv'] }))
      const { args } = runOf(f.calls, 'backup')
      expect(values(args, '-v').filter(v => v.includes(':/data/'))).toEqual(['p9m-shop_sandbox_srv:/data/sandbox_srv:ro'])
      expect(values(args, '--mount')).toEqual([OLD, CONFIG])
      // Its whiteouts are devices and its opaque folders trusted.* attributes: SYS_ADMIN reads them
      expect(values(args, '--cap-add')).toEqual(['SYS_ADMIN'])
    })

    it('a sandbox that still has them as before 0.26 is not restored into: said, and nothing is emptied', async () => {
      const f = fake(args => OVERLAY(args) ?? (isRestic(args, 'ls') ? { stdout: node('/data/system_usr') } : undefined))
      expect((await caught(restic(cfg(), f.exec).restoreVolume({ snapshot: ID, suffix: 'system_usr', volume: 'p9m-shop_system_usr' }))).message).toMatch(/still has its system folders as before 0\.26/)
      expect(f.calls.filter(c => c.args[0] === 'run' && !isRestic(c.args, 'ls'))).toEqual([])
    })

    it("of a sandbox made since 0.26: the upper folder in the sandbox's own volume, by its subpath, for both", async () => {
      const file = path.join(sandboxesDir(), 'a@b.c', 'p9m-shop', 'docker-compose.yml')
      fs.writeFileSync(file, 'volumes: { system: { labels: { p9m.system: p9m } } }\n')
      try {
        const f = fake(args => OVERLAY(args) ?? (isRestic(args, 'ls') ? { stdout: node('/data/system_usr') } : backedUp(args)))
        const r = restic(cfg(), f.exec), own = 'type=volume,src=p9m-shop_system,dst=/data/system_usr'
        await r.backup(backupOf({ volumes: ['p9m-shop_system_usr'] }))
        expect(values(runOf(f.calls, 'backup').args, '--mount')).toEqual([`${own},readonly,volume-nocopy,volume-subpath=usr/upper`, CONFIG])
        f.calls.length = 0
        await r.restoreVolume({ snapshot: ID, suffix: 'system_usr', volume: 'p9m-shop_system_usr' })
        const runs = f.calls.filter(c => c.args[0] === 'run' && !isRestic(c.args, 'ls'))
        expect(runs).toHaveLength(3)
        expect(command(runs[1].args).slice(0, 3)).toEqual(['restore', ID, '--target']); expect(values(runs[1].args, '--cap-add')).toEqual(['SYS_ADMIN'])
        for (const { args } of runs) expect(values(args, '--mount').filter(m => m.includes('/data/'))).toEqual([`${own},volume-nocopy,volume-subpath=usr/upper`])
      } finally { fs.rmSync(file) }
    })

    it("goes no further when Docker's answer does not tell what each volume is", async () => {
      for (const stdout of ['', 'not JSON', '[]', JSON.stringify([{ Name: 'p9m-shop_system_usr' }]), JSON.stringify([{ Name: 'p9m-shop_system_usr' }, { Options: null }])]) {
        const f = fake(args => args[0] === 'volume' && args[1] === 'inspect' ? { stdout } : backedUp(args))
        expect((await caught(restic(cfg(), f.exec).backup(backupOf({ volumes: ['p9m-shop_system_usr', 'p9m-shop_sandbox_srv'] })))).message).toMatch(/did not tell what the volumes are/)
        expect(f.calls.filter(c => c.args[0] === 'run')).toEqual([])
      }
    })

    it("refuses one that is not the sandbox's system folder", async () => {
      const f = fake(args => OVERLAY(args) ?? (isRestic(args, 'ls') ? { stdout: node('/data/system_usr') } : undefined))
      expect((await caught(restic(cfg(), f.exec).restoreVolume({ snapshot: ID, suffix: 'system_usr', volume: 'p9m-other_system_etc' }))).message).toMatch(/Not the volume of system_usr/)
      expect((await caught(restic(cfg(), f.exec).backup(backupOf({ volumes: ['p9m-shop_system_'] })))).message).toMatch(/Not a system folder/)
    })
  })

  it('finds the summary among other output', async () => {
    const f = fake(args => isRestic(args, 'backup') ? { stdout: `{"message_type":"status"}\nnot JSON\n${SUMMARY}\n\n` } : undefined)
    expect((await restic(cfg(), f.exec).backup(backupOf())).id).toBe(ID)
  })

  it('fails without a summary', async () => {
    const f = fake(args => isRestic(args, 'backup') ? { stdout: 'not JSON' } : undefined)
    expect((await caught(restic(cfg(), f.exec).backup(backupOf()))).kind).toBe('other')
  })

  it('some files unreadable (3), uploading ahead: fine, they come and go', async () => {
    const f = fake(args => isRestic(args, 'backup') ? { code: 3, stdout: SUMMARY } : undefined)
    expect((await restic(cfg(), f.exec).backup(backupOf({ tags: ['p9m:ahead'] }))).id).toBe(ID)
  })

  it.each(['p9m:backup', 'p9m:safety'])('some files unreadable (3), %s: fails, and the incomplete one does not stay among the backups', async tag => {
    const f = fake(args => isRestic(args, 'backup') ? { code: 3, stdout: SUMMARY, stderr: '{"message_type":"error","error":{"message":"read /data/x: input/output error"},"item":"/data/x"}' } : undefined)
    const err = await caught(restic(cfg(), f.exec).backup(backupOf({ tags: [tag] })))
    expect(err.kind).toBe('other')
    expect(err.message).toContain('input/output error')
    expect(f.commands().at(-1)).toEqual(['forget', ID])
  })

  describe('some files unreadable (3), and forgetting it takes long', () => {
    /** Both end with their container: the forget only once it is stopped */
    const slow = () => {
      let end!: (a: Answer) => void
      return fake(args => {
        if (isRestic(args, 'backup')) return { code: 3, stdout: SUMMARY, stderr: 'some file' }
        if (isRestic(args, 'forget')) return new Promise<Answer>(r => { end = r })
        if (args[0] === 'stop') end({ code: 130 })
      })
    }

    it('an abort ends it', async () => {
      const controller = new AbortController()
      const reason = new Error('longer than 30m')
      const f = slow()
      const failed = caught(restic(cfg(), f.exec).backup(backupOf({ signal: controller.signal })))
      await vi.waitFor(() => expect(runOf(f.calls, 'forget')).toBeDefined())
      controller.abort(reason)
      expect(await failed).toBe(reason)
    })

    it('so does a time limit, with or without a signal', async () => {
      for (const signal of [undefined, new AbortController().signal]) {
        const timeout = vi.spyOn(globalThis, 'setTimeout')
        const f = slow()
        const failed = caught(restic(cfg(), f.exec).backup(backupOf({ signal })))
        await vi.waitFor(() => expect(runOf(f.calls, 'forget')).toBeDefined())
        const [reached] = timeout.mock.calls.find(([, ms]) => ms === 30_000)!
        timeout.mockRestore()
        ;(reached as () => void)()
        expect((await failed).message).toContain('some file')
      }
    })

    it('a locked repository is not waited for', async () => {
      const f = fake(args => isRestic(args, 'backup') ? { code: 3, stdout: SUMMARY } : isRestic(args, 'forget') ? { code: 11 } : undefined)
      await caught(restic(cfg(), f.exec).backup(backupOf()))
      expect(f.commands().map(c => c[0])).toEqual(['backup', 'forget'])
    })
  })

  it.each([
    ['a volume that is gone', {}, (args: string[]): Answer => args[0] === 'volume' ? { code: 1, stderr: 'no such volume' } : undefined],
    ['no volumes', { volumes: [] }, backedUp],
    ["another sandbox's volume", { volumes: ['p9m-other_docker_data'] }, backedUp],
    ['a volume called like the directory', { volumes: ['p9m-shop__config'] }, backedUp],
    ['a sandbox that is gone', { sandbox: 'p9m-gone', volumes: ['p9m-gone_docker_data'] }, backedUp],
    ['no backup id', { backupId: '' }, backedUp],
    ['a tag that restic would split', { tags: ['p9m:ahead', 'owner:x,p9m:backup'] }, backedUp],
  ])('refuses %s', async (_what, over, answer) => {
    const f = fake(answer)
    expect(await caught(restic(cfg(), f.exec).backup(backupOf(over)))).toBeInstanceOf(ResticError)
    expect(f.commands()).toEqual([])
  })
})

describe('an abort', () => {
  const reason = new Error('longer than 30m')

  it('before it: nothing runs', async () => {
    const f = fake(backedUp)
    expect(await caught(restic(cfg(), f.exec).backup(backupOf({ signal: AbortSignal.abort(reason) })))).toBe(reason)
    expect(f.commands()).toEqual([])
  })

  it('during it: stops the container, again until it has ended (the first may come before it starts)', async () => {
    const controller = new AbortController()
    let end!: (a: Answer) => void
    let stops = 0
    const f = fake(args => {
      if (isRestic(args, 'backup')) return new Promise<Answer>(r => { end = r })
      if (args[0] !== 'stop') return
      if (++stops === 1) return { code: 1, stderr: 'No such container' }
      end({ code: 130 })
    })
    const failed = caught(restic(cfg(), f.exec).backup(backupOf({ signal: controller.signal })))
    await vi.waitFor(() => expect(runOf(f.calls, 'backup')).toBeDefined())
    controller.abort(reason)
    expect(await failed).toBe(reason)
    const name = values(runOf(f.calls, 'backup').args, '--name')[0]
    expect(f.calls.filter(c => c.args[0] === 'stop').map(c => c.args.at(-1))).toEqual([name, name])
  })

  it.each<[string, (r: ReturnType<typeof restic>, signal: AbortSignal) => Promise<unknown>]>([
    ['snapshots', (r, signal) => r.snapshots({ backupId: 'id1', signal })],
    ['forget', (r, signal) => r.forget([ID], signal)],
    ['forget', (r, signal) => r.keepLast('id1', 7, signal)],
    ['prune', (r, signal) => r.upkeep(signal)],
    ['check', (r, signal) => r.upkeep(signal)],
    ['stats', (r, signal) => r.size(signal)],
    ['ls', (r, signal) => r.volumesIn(ID, signal)],
    ['ls', (r, signal) => r.readConfig(ID, 'x.json', signal)],
    ['dump', (r, signal) => r.readConfig(ID, 'x.json', signal)],
  ])('of %s: the same', async (name, call) => {
    const controller = new AbortController()
    const f = fake(args => {
      if (args[0] === 'stop') return
      if (isRestic(args, name)) { controller.abort(reason); return { code: 130 } }
      if (isRestic(args, 'ls')) return { stdout: node('/data/_config/x.json', { type: 'file', size: 2 }) }
    })
    expect(await caught(call(restic(cfg(), f.exec), controller.signal))).toBe(reason)
    expect(f.calls.filter(c => c.args[0] === 'stop').map(c => c.args.at(-1))).toEqual(values(runOf(f.calls, name).args, '--name'))
  })

  it('as it ends: what was made counts', async () => {
    const controller = new AbortController()
    const f = fake(args => { if (isRestic(args, 'backup')) controller.abort(reason); return backedUp(args) })
    expect((await restic(cfg(), f.exec).backup(backupOf({ signal: controller.signal }))).id).toBe(ID)
  })

  it('after it: nothing to stop', async () => {
    const controller = new AbortController()
    const f = fake(backedUp)
    await restic(cfg(), f.exec).backup(backupOf({ signal: controller.signal }))
    controller.abort(reason)
    expect(f.calls.filter(c => c.args[0] === 'stop')).toEqual([])
  })

  it('of a restore: the devices go all the same', async () => {
    const controller = new AbortController()
    const f = fake(args => {
      if (isRestic(args, 'ls')) return { stdout: node('/data/docker_data') }
      if (isRestic(args, 'restore')) { controller.abort(reason); return { code: 130 } }
    })
    expect(await caught(restic(cfg(), f.exec).restoreVolume({ snapshot: ID, suffix: 'docker_data', volume: 'v', signal: controller.signal }))).toBe(reason)
    expect(f.commands().at(-1)!.join(' ')).toContain('-type b -o -type c')
  })
})

describe('snapshots', () => {
  const raw = { id: ID, short_id: 'aaaa', time: '2026-12-08T03:00:00Z', hostname: 'id1', tags: ['p9m:backup'], paths: ['/data'] }

  it("lists them, all or one sandbox's", async () => {
    const f = fake(() => ({ stdout: JSON.stringify([raw, { ...raw, id: ID2, tags: undefined }]) }))
    expect(await restic(cfg(), f.exec).snapshots()).toEqual([
      { id: ID, time: '2026-12-08T03:00:00Z', host: 'id1', tags: ['p9m:backup'], size: null, added: null },
      { id: ID2, time: '2026-12-08T03:00:00Z', host: 'id1', tags: [], size: null, added: null },
    ])
    await restic(cfg(), f.exec).snapshots({ backupId: 'id1' })
    expect(f.commands().map(c => values(c, '--host'))).toEqual([[], ['id1']])
  })

  it('with their sizes, from the summary of restic 0.17 on: the data, and what it added to the storage', async () => {
    const summary = { total_bytes_processed: 4_800_000_000, data_added_packed: 35_000_000, data_added: 90_000_000 }
    const f = fake(() => ({ stdout: JSON.stringify([{ ...raw, summary }, { ...raw, id: ID2, summary: { total_bytes_processed: 'x', data_added_packed: -1 } }]) }))
    expect((await restic(cfg(), f.exec).snapshots()).map(s => [s.size, s.added])).toEqual([[4_800_000_000, 35_000_000], [null, null]])
  })

  it("refuses an empty id: restic would list everyone's", async () => {
    const f = fake(() => ({ stdout: '[]' }))
    expect(await caught(restic(cfg(), f.exec).snapshots({ backupId: '' }))).toBeInstanceOf(ResticError)
  })

  it.each(['', 'not JSON', '{}', 'null'])('an answer that is no list: %j', async stdout => {
    const f = fake(() => ({ stdout }))
    expect(await caught(restic(cfg(), f.exec).snapshots())).toBeInstanceOf(ResticError)
  })
})

describe('restoreVolume', () => {
  const o = { snapshot: ID, suffix: 'docker_data', volume: 'p9m-new_docker_data' }
  const found = (args: string[]): Answer => isRestic(args, 'ls') ? { stdout: ['/data', '/data/_config', '/data/docker_data', '/data/sandbox_srv'].map(p => node(p)).join('\n') } : undefined

  it('looks for it in the backup, empties the volume, loads it, removes the devices', async () => {
    const f = fake(found)
    await restic(cfg(), f.exec).restoreVolume(o)
    const [ls, empty, load, devices] = f.calls.filter(c => c.args[0] === 'run')
    // /data, not the volume's own folder: what is listed there is up to the sandbox
    expect(command(ls.args)).toEqual(['ls', '--json', ID, '/data'])
    expect(isShell(empty.args)).toBe(true)
    expect(isRestic(load.args, 'restore')).toBe(true)
    expect(command(load.args)).toEqual(expect.arrayContaining([ID, '--target', '/', '--include', '/data/docker_data']))
    for (const { args } of [empty, load, devices]) expect(values(args, '-v')).toContain('p9m-new_docker_data:/data/docker_data')
    // The same clean-up as a copied sandbox's
    expect(unpackScript()).toContain(command(devices.args).at(-1))
  })

  it.each([
    ['ext4', 'write /data/docker_data/x: disk quota exceeded', "It does not fit into the sandbox's disk limit: the administrator can set a higher one"],
    ['XFS, or a full disk', 'write /data/docker_data/x: no space left on device', "It does not fit: the sandbox's disk limit is too low for it, or the server's disk is full. The administrator can tell"],
  ])('more than its disk limit (%s): said plainly', async (_what, stderr, message) => {
    const f = fake(args => isRestic(args, 'restore') ? { code: 1, stderr } : found(args))
    expect((await caught(restic(cfg(), f.exec).restoreVolume(o))).message).toBe(message)
  })

  it("keeps a sandbox's teleported secrets, in its Docker's data only", async () => {
    const f = fake(found)
    await restic(cfg(), f.exec).restoreVolume(o)
    expect(f.commands()[1].at(-1)).toContain('claude_secrets')
    const srv = fake(found)
    await restic(cfg(), srv.exec).restoreVolume({ ...o, suffix: 'sandbox_srv' })
    expect(srv.commands()[1].at(-1)).not.toContain('claude_secrets')
  })

  it.each([
    ['not in the backup', (args: string[]): Answer => isRestic(args, 'ls') ? { stdout: node('/data/other') } : undefined],
    ['a list that is too long', (args: string[]): Answer => isRestic(args, 'ls') ? { ...found(args), tooLong: true } : undefined],
    ['the storage is down', (args: string[]): Answer => isRestic(args, 'ls') ? { code: 1, stderr: 'dial tcp: no route to host' } : undefined],
    ['no such volume', (args: string[]): Answer => args[0] === 'volume' ? { code: 1 } : found(args)],
  ])('%s: nothing is emptied', async (_what, answer) => {
    const f = fake(answer)
    expect(await caught(restic(cfg(), f.exec).restoreVolume(o))).toBeInstanceOf(ResticError)
    expect(f.calls.filter(c => isShell(c.args))).toEqual([])
  })

  // Only the copy: the backup's own sandbox stays the machine it was
  it("a machine's /etc and /var for another sandbox: a machine-id of its own, last; not for its own sandbox, nor in another volume", async () => {
    const lastOf = async (suffix: string, another?: boolean) => {
      const f = fake(args => isRestic(args, 'ls') ? { stdout: node(`/data/${suffix}`) } : undefined)
      await restic(cfg(), f.exec).restoreVolume({ snapshot: ID, suffix, volume: `p9m-new_${suffix}`, another })
      return f.commands().at(-1)!.at(-1)
    }
    for (const s of ['sandbox_etc', 'sandbox_var']) {
      expect(await lastOf(s, true), s).toBe(newMachineIdScript(s, `/data/${s}`))
      expect(await lastOf(s), s).toBe(DROP_DEVICES)
    }
    expect(await lastOf('sandbox_srv', true)).toBe(DROP_DEVICES)
  })

  it('not emptied: nothing is loaded', async () => {
    const f = fake(args => isShell(args) ? { code: 1, stderr: 'rm: cannot remove' } : found(args))
    expect((await caught(restic(cfg(), f.exec).restoreVolume(o))).message).toContain('rm: cannot remove')
    expect(f.calls.some(c => isRestic(c.args, 'restore'))).toBe(false)
  })

  it('a failed load: the devices go, and it fails', async () => {
    const f = fake(args => isRestic(args, 'restore') ? { code: 1, stderr: 'Fatal: broken' } : found(args))
    expect((await caught(restic(cfg(), f.exec).restoreVolume(o))).message).toContain('broken')
    expect(f.commands()).toHaveLength(4)
  })

  it('devices that cannot be removed: it fails', async () => {
    let shells = 0
    const f = fake(args => isShell(args) && ++shells === 2 ? { code: 1, stderr: 'rm failed' } : found(args))
    expect((await caught(restic(cfg(), f.exec).restoreVolume(o))).message).toContain('rm failed')
  })

  it.each([{ snapshot: 'latest' }, { snapshot: '--help' }, { suffix: '../x' }, { suffix: '*' }, { suffix: 'x; y' }])('refuses %j', async over => {
    const f = fake(found)
    expect(await caught(restic(cfg(), f.exec).restoreVolume({ ...o, ...over }))).toBeInstanceOf(ResticError)
    expect(f.calls).toEqual([])
  })
})

describe('volumesIn', () => {
  it('lists the volumes of a backup, not its config', async () => {
    const f = fake(() => ({ stdout: ['{"message_type":"snapshot"}', node('/data'), node('/data/_config'), node('/data/docker_data'), node('/data/sandbox_srv'), node('/data/sandbox_srv/x'), node('/data/x', { type: 'file' })].join('\n') }))
    expect(await restic(cfg(), f.exec).volumesIn(ID)).toEqual(['docker_data', 'sandbox_srv'])
    expect(f.commands()).toEqual([['ls', '--json', ID, '/data']])
  })
  it('a storage that is down is not a backup without volumes', async () => {
    const f = fake(() => ({ code: 1, stderr: 'dial tcp: i/o timeout' }))
    expect((await caught(restic(cfg(), f.exec).volumesIn(ID))).kind).toBe('unreachable')
  })
  it('refuses what is no id', async () => {
    const f = fake()
    expect(await caught(restic(cfg(), f.exec).volumesIn('latest'))).toBeInstanceOf(ResticError)
    expect(f.calls).toEqual([])
  })
})

describe('readConfig', () => {
  const file = (over: object = {}) => (args: string[]): Answer => {
    if (isRestic(args, 'ls')) return { stdout: `{"message_type":"snapshot"}\n${node('/data/_config/inner/a.yml', { type: 'file', size: 5, ...over })}\n` }
    if (isRestic(args, 'dump')) return { stdout: 'text\n' }
  }

  it('gives a file of the sandbox directory', async () => {
    const f = fake(file())
    expect(await restic(cfg(), f.exec).readConfig(ID, 'inner/a.yml')).toBe('text\n')
    expect(f.commands().at(-1)!.slice(-2)).toEqual([ID, '/data/_config/inner/a.yml'])
  })

  it.each([
    ['not there', (): Answer => ({ stdout: '{"message_type":"snapshot"}' })],
    ['a symlink', file({ type: 'symlink' })],
    ['a folder (restic would give it as a tar)', file({ type: 'dir' })],
    ['larger than any of ours', file({ size: 2 ** 20 + 1 })],
  ])('null: %s', async (_what, answer) => {
    const f = fake(answer)
    expect(await restic(cfg(), f.exec).readConfig(ID, 'inner/a.yml')).toBeNull()
    expect(f.calls.some(c => isRestic(c.args, 'dump'))).toBe(false)
  })

  it('a storage that is down is not a missing file', async () => {
    const f = fake(() => ({ code: 1, stderr: 'dial tcp: i/o timeout' }))
    expect((await caught(restic(cfg(), f.exec).readConfig(ID, 'a.yml'))).kind).toBe('unreachable')
  })

  it.each(['../docker_data/x', '/etc/passwd', 'a/../../x', ''])('refuses %j', async p => {
    const f = fake()
    expect(await caught(restic(cfg(), f.exec).readConfig(ID, p))).toBeInstanceOf(ResticError)
    expect(f.calls).toEqual([])
  })
})

describe('retention', () => {
  it('forget: those ids, none without any', async () => {
    const f = fake()
    await restic(cfg(), f.exec).forget([])
    expect(f.calls).toEqual([])
    await restic(cfg(), f.exec).forget([ID, ID2])
    expect(f.commands()[0][0]).toBe('forget')
    expect(f.commands()[0].slice(-2)).toEqual([ID, ID2])
  })

  it('keepLast: of one sandbox, of its real backups', async () => {
    const f = fake()
    await restic(cfg(), f.exec).keepLast('id1', 7)
    const cmd = f.commands()[0]
    expect(cmd[0]).toBe('forget')
    expect(['--host', '--tag', '--group-by', '--keep-last'].map(o => values(cmd, o))).toEqual([['id1'], ['p9m:backup'], ['host'], ['7']])
  })

  it.each([['', 7], ['id1', 0], ['id1', NaN]])('keepLast(%j, %d) is refused', async (id, n) => {
    const f = fake()
    expect(await caught(restic(cfg(), f.exec).keepLast(id, n))).toBeInstanceOf(ResticError)
    expect(f.calls).toEqual([])
  })

  it('refuses what is not a snapshot id', async () => {
    const f = fake()
    expect(await caught(restic(cfg(), f.exec).forget([ID, 'latest']))).toBeInstanceOf(ResticError)
    expect(f.calls).toEqual([])
  })
})

describe('upkeep', () => {
  it('frees space, then reads a part of the data', async () => {
    const f = fake()
    await restic(cfg(), f.exec).upkeep()
    expect(f.commands().map(c => c[0])).toEqual(['prune', 'check'])
    expect(f.commands()[1]).toContain('--read-data-subset=5%')
  })

  it('a failed check is an error', async () => {
    const f = fake(args => isRestic(args, 'check') ? { code: 1, stderr: 'Fatal: repository contains errors' } : undefined)
    expect((await caught(restic(cfg(), f.exec).upkeep())).message).toContain('repository contains errors')
  })
})

describe('size', () => {
  it("is what the repository takes, as restic counts it: its packed data", async () => {
    const f = fake(args => isRestic(args, 'stats') ? { stdout: JSON.stringify({ total_size: 3_400_000_000, total_uncompressed_size: 9e9, snapshots_count: 4 }) } : undefined)
    expect(await restic(cfg(), f.exec).size()).toBe(3_400_000_000)
    expect(f.commands()).toEqual([['stats', '--mode', 'raw-data', '--json']])
  })

  it.each(['', 'not JSON', '{}', '{"total_size":-1}', '{"total_size":"3"}'])('an answer without it: %j', async stdout => {
    const f = fake(() => ({ stdout }))
    expect(await caught(restic(cfg(), f.exec).size())).toBeInstanceOf(ResticError)
  })

  it('a failure is an error', async () => {
    const f = fake(() => ({ code: 1, stderr: 'Fatal: no luck' }))
    expect((await caught(restic(cfg(), f.exec).size())).message).toBe('restic: Fatal: no luck')
  })
})

describe('cleanUp', () => {
  it('stops and removes the leftover containers, without the storage, which may be down', async () => {
    let gone = false
    const f = fake(args => {
      if (args[0] === 'rm') gone = true
      if (args[0] === 'ps' && !gone) return { stdout: 'p9m-restic-1\np9m-restic-2\n' }
    })
    await restic(cfg(), f.exec).cleanUp()
    expect(f.calls[0].args).toContain('label=p9m.helper=restic')
    expect(f.calls.find(c => c.args[0] === 'stop')!.args.slice(-2)).toEqual(['p9m-restic-1', 'p9m-restic-2'])
    expect(f.calls.find(c => c.args[0] === 'rm')!.args.slice(-2)).toEqual(['p9m-restic-1', 'p9m-restic-2'])
    expect(f.commands()).toEqual([])
  })

  it('none left over', async () => {
    const f = fake()
    await restic(cfg(), f.exec).cleanUp()
    expect(f.calls.map(c => c.args[0])).toEqual(['ps'])
  })

  it('one that goes on running is an error: it may be writing into a volume', async () => {
    const f = fake(args => args[0] === 'ps' ? { stdout: 'p9m-restic-1\n' } : undefined)
    expect((await caught(restic(cfg(), f.exec).cleanUp())).message).toContain('p9m-restic-1')
  })

  it('leaves alone what this Purgatorium is running', async () => {
    let end!: (a: Answer) => void
    const f = fake(args => {
      if (isRestic(args, 'backup')) return new Promise<Answer>(r => { end = r })
      if (args[0] === 'ps') return { stdout: `${values(runOf(f.calls, 'backup').args, '--name')[0]}\n` }
    })
    const backup = restic(cfg(), f.exec).backup(backupOf())
    await vi.waitFor(() => expect(runOf(f.calls, 'backup')).toBeDefined())
    await restic(cfg(), f.exec).cleanUp()
    expect(f.calls.some(c => c.args[0] === 'stop')).toBe(false)
    end({ stdout: SUMMARY })
    await backup
  })
})
