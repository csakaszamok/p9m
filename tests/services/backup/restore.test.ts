import fs from 'fs'
import os from 'os'
import path from 'path'
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest'
import { sandboxMeta } from '../../helpers/sandboxMeta'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-backup-restore-'))
vi.stubEnv('SANDBOXES_DIR', path.join(root, 'sandboxes'))
vi.stubEnv('BACKUPS_DELETED_FILE', path.join(root, 'backups-deleted.json'))
vi.stubEnv('RUNTIMES_DIR', path.resolve('runtimes'))
vi.stubEnv('TEMPLATES_DIR', path.resolve('templates'))
vi.stubEnv('OIDC_ADMIN_EMAILS', 'boss@x')
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

// What happened, in order
const log = vi.hoisted(() => [] as string[])
vi.mock('../../../services/holdWrite', async orig => {
  const real = await orig<typeof import('../../../services/holdWrite')>()
  return {
    ...real,
    holdSandbox: vi.fn((...a: Parameters<typeof real.holdSandbox>) => { const hold = real.holdSandbox(...a); log.push(`hold ${a[1]}`); return hold }),
    changeHold: vi.fn((...a: Parameters<typeof real.changeHold>) => { real.changeHold(...a); log.push(`hold ${a[1]}`) }),
    releaseHold: vi.fn((...a: Parameters<typeof real.releaseHold>) => { const hold = real.releaseHold(...a); if (hold) log.push('release'); return hold }),
    failHold: vi.fn(real.failHold),
  }
})

// Envoy's file of a restored sandbox behind a gateway (gateways.ts writes it); a made-up sandbox here has none
const gw = vi.hoisted(() => ({ gatewayOf: vi.fn((_name: string): string | null => null), applyMode: vi.fn(async (_name: string) => {}) }))
vi.mock('../../../services/egress/gateways', async orig => ({ ...await orig<typeof import('../../../services/egress/gateways')>(), gatewayOf: gw.gatewayOf }))
vi.mock('../../../services/executor/egressFiles', async orig => ({ ...await orig<typeof import('../../../services/executor/egressFiles')>(), applyMode: gw.applyMode }))

import { acceptCreated, commitRestore, abandonRestore, imageRefusal, restoreInPlace, runRestoreAsNew, type RestoreDeps } from '../../../services/backup/restore'
import { newJob, resetJobsForTests } from '../../../services/backup/restoreJobs'
import { newIncarnation } from '../../../services/executor/runs'
import { isAdminOwner } from '../../../services/allowlist'
import { sandboxName } from '../../../services/naming'
import { cancelBackup, jobOf, recoverHolds, stoppedBackup, uploadAhead, BusyError } from '../../../services/backup/run'
import { backupState, deletedSandboxes, newBackupState } from '../../../services/backup/state'
import { recordDeleted } from '../../../services/backup/stateWrite'
import { updateBackupState, writeBackupState } from '../../../services/backup/stateWrite'
import type { Restic, Snapshot } from '../../../services/backup/restic'
import { holdOf, NOTHING_HELD, resumingOf } from '../../../services/hold'
import { withMounts } from '../../../services/hostMounts'
import { changeHold, failHold, holdSandbox, releaseHold, wakeAfterHold } from '../../../services/holdWrite'
import { removeOnce } from '../../../services/removing'
import { measureOnce } from '../../../services/diskSampler'
import { forgetSandboxDir, sandboxDir } from '../../../services/sandboxPaths'
import { loadRuntime } from '../../../services/runtimeLoader'
import type { Principal } from '../../../services/principal'

const NAME = 'p9m-shop', NEW = 'p9m-new'
const OWNER = 'a@b.c'
const dirOf = (name: string, owner = OWNER) => path.join(root, 'sandboxes', owner, name)
const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const GB = 1024 ** 3
const IMAGE = (loadRuntime('sysbox', path.resolve('runtimes')).docker_compose.services as Record<string, { image: string }>).sandbox.image
const NEWER = IMAGE.replace(/:\d+/, ':99')
const compose = (name: string, owner: string) => `services:
  sandbox:
    image: ${IMAGE}
    cpus: 2
    mem_limit: 4096m
    labels:
      p9m.owner: "${owner}"
      p9m.deep_sleep_after: 7d
  socat:
    labels:
      traefik.http.middlewares.sablier-${name}.plugin.sablier.sessionDuration: 30m
`
const snap = (n: number | string) => String(n).padStart(64, '0')
const AT = '2026-12-08T03:00:00.000Z'
const DAILY = { cron: '0 3 * * *', timeZone: 'UTC' }
const VOLUMES = ['docker_data', 'sandbox_srv']

/** NAME's container; null in deep sleep */
let box: { status: string; startedAt: string } | null
let id: string
let made: { ahead: number; safety: number }
let manifest: Record<string, unknown>
/** What the repository holds */
let snapshots: Snapshot[]
const start = () => { box = { status: 'running', startedAt: '2026-12-09T02:00:00Z' } }
const asleep = () => { box = { status: 'exited', startedAt: '2026-12-01T00:00:00Z' } }
const snapshot = (n: number | string, tag = 'p9m:backup', host = id): Snapshot => ({ id: snap(n), time: AT, host, tags: [tag] })
const entry = (n: number | string) => ({ id: snap(n), at: AT, stoppedMs: 1 })

function make(name: string, owner = OWNER) {
  fs.mkdirSync(dirOf(name, owner), { recursive: true })
  fs.writeFileSync(path.join(dirOf(name, owner), 'docker-compose.yml'), compose(name, owner))
  forgetSandboxDir()
}

function fakes() {
  const restic = {
    ready: vi.fn<Restic['ready']>(async () => { log.push('ready') }),
    backup: vi.fn<Restic['backup']>(async o => {
      const ahead = o.tags[0] === 'p9m:ahead'
      log.push(ahead ? 'upload' : 'backup')
      const n = `${ahead ? 'b' : 'a'}${++made[ahead ? 'ahead' : 'safety']}`
      snapshots.push(snapshot(n, o.tags[0]))
      return { id: snap(n), added: 1 }
    }),
    snapshots: vi.fn<Restic['snapshots']>(async () => snapshots),
    restoreVolume: vi.fn<Restic['restoreVolume']>(async o => { log.push(`load ${o.volume}`) }),
    volumesIn: vi.fn<Restic['volumesIn']>(async () => [...VOLUMES]),
    // Its directory has the manifest; whatever else a test gives it
    readConfig: vi.fn<Restic['readConfig']>(async (_s, file) => file === 'backup-manifest.json' ? JSON.stringify(manifest) : null),
    forget: vi.fn<Restic['forget']>(),
    keepLast: vi.fn<Restic['keepLast']>(),
    upkeep: vi.fn<Restic['upkeep']>(),
    size: vi.fn<Restic['size']>(async () => 0),
    cleanUp: vi.fn<Restic['cleanUp']>(async () => {}),
  }
  return {
    config: { repository: '/mnt/backups', password: 'the-password', minIntervalMs: DAY, keep: 7, keepDeletedMs: 30 * DAY, maxStopMs: 30 * MIN, env: {} },
    restic,
    sandbox: vi.fn<RestoreDeps['sandbox']>(async name => sandboxMeta({ name, owner: OWNER, runtime: 'sysbox', template: 'starter', status: box?.status ?? 'deep_sleep' })),
    state: vi.fn<RestoreDeps['state']>(async () => box && { ...box }),
    volumes: vi.fn<RestoreDeps['volumes']>(async name => VOLUMES.map(v => `${name}_${v}`)),
    stop: vi.fn<RestoreDeps['stop']>(async () => { log.push('stop'); if (box) box.status = 'exited' }),
    resume: vi.fn<RestoreDeps['resume']>(async () => { log.push('resume'); start() }),
    down: vi.fn<RestoreDeps['down']>(async name => { log.push('down'); if (name === NAME) box = null }),
    create: vi.fn<CreateFn>(async (p: Principal, body: Record<string, unknown>) => {
      log.push('create')
      make(`p9m-${body.name as string}`, p.sub)
      return Response.json({ name: `p9m-${body.name as string}`, client_key: 'the-client-key' }, { status: 201 })
    }),
    discard: vi.fn<RestoreDeps['discard']>(async name => {
      log.push('discard')
      fs.rmSync(sandboxDir(name)!, { recursive: true, force: true })
      forgetSandboxDir()
    }),
    host: vi.fn<RestoreDeps['host']>(async () => ({ cpus: 16, memory: 64 * GB })),
  }
}
let d: ReturnType<typeof fakes>
const inPlace = (n: number | string = 1, backupId = id) => restoreInPlace(NAME, backupId, snap(n), d)
const asNew = (name = 'new', owner = OWNER, from = { backupId: id, entryId: snap(1) }) => restoreAsNew(from, name, owner, d)

/** POST /sandboxes, as the web's create: a test makes the sandbox (or not) */
type CreateFn = (p: Principal, body: Record<string, unknown>) => Promise<Response>

/**
 * A restore as new as the web drives it (services/restoreAsNew.ts), without its polling: the job, then the web's create
 * as the owner (held for the job, as sandbox.create with restoreJob), then created and commit. Its full name, as before.
 */
function restoreAsNew(from: { backupId: string; entryId: string }, newRawName: string, owner: string, deps: Partial<RestoreDeps> & { create?: CreateFn } = {}): Promise<string> {
  const raw = newRawName.trim().slice(0, 100), name = sandboxName(raw)
  const rj = newJob({ owner, backupId: from.backupId, entryId: from.entryId, raw, name, by: { sub: owner, role: owner === 'admin' ? 'admin' : 'user', via: 'session' } })
  const run = runRestoreAsNew(rj, deps)
  const p = { sub: owner, role: isAdminOwner(owner) ? 'admin' : 'user', via: 'session' } as Principal
  void (async () => {
    try { await rj.prepared.promise } catch { return }
    let made: Response
    try { made = await deps.create!(p, rj.settings!) } catch (err) { return abandonRestore(owner, rj.id, `${err instanceof Error ? err.message : String(err)}. The name ${name} may be taken now: if that sandbox is there, delete it`) }
    if (!made.ok) {
      const { error = `${name} could not be made` } = await made.json().catch(() => ({})) as { error?: string }
      return abandonRestore(owner, rj.id, made.status >= 500 ? `${error}. The name ${name} may be taken now: if that sandbox is there, delete it` : error)
    }
    // sandbox.create with restoreJob holds it from its first moment
    const dir = sandboxDir(name)
    if (dir && !holdOf(name)) {
      holdSandbox(name, 'restore', false, { restoreJob: rj.id })
      rj.incarnation = newIncarnation(dir) // bound by that create (sandboxOps.ts)
    }
    try { acceptCreated(owner, { jobId: rj.id, name }); commitRestore(owner, rj.id) } catch { /* the job failed meanwhile */ }
  })()
  return run.then(() => name)
}

const never = () => new Promise<never>(() => {})
/** Until it is aborted */
const endless = (o: { signal?: AbortSignal }) => new Promise<never>((_, reject) => o.signal!.addEventListener('abort', () => reject(o.signal!.reason)))
const caught = (p: Promise<unknown>) => p.then(() => { throw new Error('it did not fail') }, e => e as Error)
const reached = (fn: { mock: { calls: unknown[] } }) => vi.waitFor(() => expect(fn.mock.calls.length).toBeGreaterThan(0))
const deleted = (name: string) => removeOnce(name, async () => { await cancelBackup(name); log.push('deleted'); return '' })
/** Replaces the backup of what it holds, not the upload before it */
function whenSaved(what: Restic['backup']) {
  const other = d.restic.backup.getMockImplementation()!
  d.restic.backup.mockImplementation(o => o.tags[0] === 'p9m:safety' ? what(o) : other(o))
}
const tags = () => d.restic.backup.mock.calls.map(c => c[0].tags[0])
const loaded = () => d.restic.restoreVolume.mock.calls.map(c => c[0].volume)
const last = () => backupState(NAME)!.lastRestore
/** A time has passed, for what was aborted to end or be left to itself */
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: new Date('2026-12-09T03:00:00Z') })
  resetJobsForTests()
  for (const f of ['log', 'warn', 'error'] as const) vi.spyOn(console, f).mockImplementation(() => {})
  fs.rmSync(root, { recursive: true, force: true })
  make(NAME)
  fs.writeFileSync(process.env.BACKUPS_DELETED_FILE!, '[]')
  const state = newBackupState(DAILY)
  id = state.backupId
  writeBackupState(NAME, { ...state, backups: [1, 2].map(entry) })
  snapshots = [snapshot(1), snapshot(2)]
  manifest = {
    format: 1, source: NAME, owner: OWNER, runtime: 'sysbox', template: 'starter', image: IMAGE, limits: { cpus: 2, memory: 4 * GB },
    idle_timeout: '45m', deep_sleep_after: '3d', copied_at: AT, secrets_excluded: true, volumes: VOLUMES, backupId: id, schedule: DAILY,
  }
  made = { ahead: 0, safety: 0 }
  start()
  d = fakes()
  log.length = 0
})
afterEach(() => {
  expect([NAME, NEW].map(jobOf)).toEqual([null, null])
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it('one that sleeps on after its restore in place: its disk use is measured once more', async () => {
  asleep()
  const measure = vi.fn(async (_: string) => ({ docker_data: 1 }))
  const round = () => measureOnce({ list: async () => [{ name: NAME, status: 'exited' }], measure })
  await round()
  await round()
  expect(measure).toHaveBeenCalledTimes(1)
  await inPlace()
  await round()
  await round()
  expect(measure).toHaveBeenCalledTimes(2)
})

// A sandbox's outgoing rules (egress.json, in its directory and so in its backups)
const RULES = {
  mode: 'monitor', privateOpen: true, baseList: false, gateway: false,
  entries: [
    { host: 'example.org', by: OWNER, role: 'user', at: AT },
    { host: '10.0.0.5', port: 5432, by: 'boss@x', role: 'admin', at: AT },
  ],
}

describe('in place', () => {
  it('its outgoing rules are left as they are: the file is not read from the backup nor written', async () => {
    const file = path.join(dirOf(NAME), 'egress.json')
    fs.writeFileSync(file, JSON.stringify(RULES))
    d.restic.readConfig.mockImplementation(async (_s, f) => f === 'egress.json' ? JSON.stringify({ ...RULES, mode: 'block' }) : JSON.stringify(manifest))
    await inPlace()
    expect(fs.readFileSync(file, 'utf8')).toBe(JSON.stringify(RULES))
    expect(d.restic.readConfig.mock.calls.map(c => c[1])).not.toContain('egress.json')
  })
  it('a running sandbox: what it holds is saved first, then it is taken down, loaded and started again', async () => {
    await inPlace()
    expect(log).toEqual(['ready', 'ready', 'upload', 'ready', 'hold backup', 'stop', 'backup', 'hold restore', 'down', ...VOLUMES.map(v => `load ${NAME}_${v}`), 'release', 'resume'])
    expect(d.restic.restoreVolume.mock.calls[0][0]).toEqual({ snapshot: snap(1), suffix: 'docker_data', volume: `${NAME}_docker_data`, signal: expect.any(AbortSignal) })
    expect(tags()).toEqual(['p9m:ahead', 'p9m:safety'])
    expect(d.resume).toHaveBeenCalledWith(NAME, true)
    expect(holdOf(NAME)).toBeNull()
    expect(resumingOf(NAME)).toBeNull()
    expect(backupState(NAME)!.backups).toMatchObject([{ id: snap('a1'), safetyUntil: expect.any(String) }, { id: snap(1) }, { id: snap(2) }])
    expect(last()).toEqual({ at: expect.any(String), backupAt: AT, result: 'ok' })
  })
  it('while it is loaded it is held, and the backup of what it held before is known', async () => {
    d.restic.restoreVolume.mockImplementation(async () => {
      expect(holdOf(NAME)).toMatchObject({ reason: 'restore', wasRunning: true, safety: snap('a1') })
      expect(backupState(NAME)!.backups[0].id).toBe(snap('a1'))
    })
    await inPlace()
    expect(d.restic.restoreVolume).toHaveBeenCalledTimes(2)
  })
  it('one asleep or in deep sleep stays so, and is not "nothing new" at its next backup', async () => {
    for (const set of [asleep, () => { box = null }]) {
      set()
      updateBackupState(NAME, ({ ranSinceBackup: _, ...s }) => s)
      await inPlace()
      expect(d.resume).not.toHaveBeenCalled()
      expect(holdOf(NAME)).toBeNull()
      expect(backupState(NAME)!.ranSinceBackup).toBe(true)
    }
    expect(tags()).toEqual(['p9m:safety', 'p9m:safety'])
  })
  it('one asleep that was visited meanwhile is woken, within the limits', async () => {
    asleep()
    d.restic.restoreVolume.mockImplementation(async () => wakeAfterHold(NAME))
    await inPlace()
    expect(d.resume.mock.calls).toEqual([[NAME, false]])
  })
  it('a volume the backup does not have is left as it is', async () => {
    d.restic.volumesIn.mockResolvedValue(['sandbox_srv', 'from_the_future'])
    await inPlace()
    expect(loaded()).toEqual([`${NAME}_sandbox_srv`])
  })
  it('one that only the backup has is left out, and that is said', async () => {
    d.restic.volumesIn.mockResolvedValue([...VOLUMES, 'one_more', 'and_another'])
    await inPlace()
    expect(loaded()).toEqual(VOLUMES.map(v => `${NAME}_${v}`))
    expect(last()).toMatchObject({ result: 'ok', message: expect.stringMatching(/one_more, and_another/) })
    d.resume.mockRejectedValue(new Error('no such image'))
    start()
    const done = inPlace()
    await pass(MIN)
    await done
    expect(last()).toMatchObject({ result: 'ok', message: expect.stringMatching(/one_more, and_another.*no such image/) })
  })
  it('it did not start again: said so', async () => {
    d.resume.mockRejectedValue(new Error('no such image'))
    const done = inPlace()
    await pass(MIN)
    await done
    expect(d.resume).toHaveBeenCalledTimes(3)
    expect(last()).toMatchObject({ result: 'ok', message: expect.stringContaining('no such image') })
  })
  it('a backup under way does not give way', async () => {
    d.restic.backup.mockImplementationOnce(() => new Promise(r => setTimeout(() => r({ id: snap(7), added: 1 }), MIN)))
    const backup = stoppedBackup(NAME, {}, d)
    await reached(d.restic.backup)
    await expect(inPlace()).rejects.toBeInstanceOf(BusyError)
    expect(last()).toMatchObject({ result: 'failed', backupAt: AT, message: expect.stringContaining('being backed up') })
    await pass(MIN)
    await backup
  })
  it('one job at a time per sandbox, of whatever kind', async () => {
    let end!: () => void
    d.restic.restoreVolume.mockImplementationOnce(() => new Promise(r => { end = r }))
    const first = inPlace()
    await vi.waitFor(() => expect(end).toBeDefined())
    expect(jobOf(NAME)).toBe('restore')
    for (const other of [inPlace(), stoppedBackup(NAME, {}, d), uploadAhead(NAME, d)]) await expect(other).rejects.toThrow('being restored')
    end()
    await first
  })
  it('with backups off on this server: nothing', async () => {
    await expect(restoreInPlace(NAME, id, snap(1))).rejects.toThrow('Backups are off')
    expect(holdOf(NAME)).toBeNull()
    expect(last()).toMatchObject({ result: 'failed', message: expect.stringContaining('Backups are off') })
  })

  describe('a running one is uploaded first', () => {
    const notStopped = () => {
      expect(d.stop).not.toHaveBeenCalled()
      expect(loaded()).toEqual([])
      expect(holdOf(NAME)).toBeNull()
      expect(last()!.result).toBe('failed')
    }
    it('while it runs, after the look at the backup, however long that takes', async () => {
      let end!: () => void
      d.restic.backup.mockImplementationOnce(o => {
        expect(o.tags[0]).toBe('p9m:ahead')
        expect([holdOf(NAME), jobOf(NAME)]).toEqual([null, 'restore'])
        expect(d.restic.volumesIn).toHaveBeenCalled()
        return new Promise(r => { end = () => r({ id: snap('b1'), added: 1 }) })
      })
      const done = inPlace()
      await reached(d.restic.backup)
      await pass(5 * HOUR)
      expect(d.stop).not.toHaveBeenCalled()
      end()
      await done
      expect(backupState(NAME)!.aheadAt).toMatch(/^2026-12-09T08:/)
      expect(last()!.result).toBe('ok')
    })
    it('that fails: nothing is stopped', async () => {
      d.restic.backup.mockRejectedValueOnce(new Error('reason X'))
      expect((await caught(inPlace())).message).toBe('reason X')
      notStopped()
      expect(d.restic.backup).toHaveBeenCalledTimes(1)
    })
    it.each<[string, Restic['backup']]>([['', endless], [', also if it cannot be aborted', never]])('that takes 12 hours: the same%s', async (_, what) => {
      d.restic.backup.mockImplementationOnce(what)
      const err = caught(inPlace())
      await reached(d.restic.backup)
      await pass(12 * HOUR - MIN)
      expect(last()).toBeUndefined()
      await pass(3 * MIN)
      expect((await err).message).toContain('12h')
      notStopped()
    })
    it('that ends as it is given up: the same', async () => {
      d.restic.backup.mockImplementationOnce(o => new Promise(r => o.signal!.addEventListener('abort', () => r({ id: snap('b1'), added: 1 }))))
      const err = caught(inPlace())
      await reached(d.restic.backup)
      await pass(12 * HOUR)
      expect((await err).message).toContain('12h')
      notStopped()
    })

    describe('with an upload under way', () => {
      let end!: (err?: Error) => void
      let ahead: Promise<unknown>
      let signal: AbortSignal
      beforeEach(async () => {
        d.restic.backup.mockImplementationOnce(o => {
          signal = o.signal!
          return new Promise((r, reject) => {
            end = err => err ? reject(err) : r({ id: snap('b9'), added: 1 })
            signal.addEventListener('abort', () => reject(signal.reason))
          })
        })
        ahead = uploadAhead(NAME, d).then(() => 'done', e => e as Error)
        await reached(d.restic.backup)
      })
      /** The restore waits for it */
      const waiting = async () => {
        await reached(d.volumes)
        await vi.waitFor(() => expect(d.restic.volumesIn).toHaveBeenCalled())
        await pass(HOUR)
        expect(d.stop).not.toHaveBeenCalled()
        expect(d.restic.backup).toHaveBeenCalledTimes(1)
      }
      it.each<[string, Error | undefined]>([['ends', undefined], ['fails', new Error('reason Y')]])('it waits until that %s, and uploads the rest', async (_, err) => {
        const done = inPlace()
        await waiting()
        expect(jobOf(NAME)).toBe('restore')
        for (const other of [inPlace(), stoppedBackup(NAME, {}, d), uploadAhead(NAME, d)]) await expect(other).rejects.toThrow('being restored')
        expect(signal.aborted).toBe(false)
        whenSaved(async () => {
          expect(jobOf(NAME)).toBe('restore')
          return { id: snap('a1'), added: 1 }
        })
        end(err)
        await done
        expect(await ahead).toBe(err ?? 'done')
        expect(tags()).toEqual(['p9m:ahead', 'p9m:ahead', 'p9m:safety'])
        expect(last()!.result).toBe('ok')
      })
      it('at most 12 hours, and that goes on', async () => {
        const err = caught(inPlace())
        await waiting()
        await pass(11 * HOUR)
        expect((await err).message).toContain('12h')
        notStopped()
        expect(signal.aborted).toBe(false)
        expect(jobOf(NAME)).toBe('ahead')
        end()
        expect(await ahead).toBe('done')
      })
      it('one that is refused leaves it alone; it still gives way to a backup', async () => {
        snapshots = []
        await caught(inPlace())
        notStopped()
        expect([signal.aborted, jobOf(NAME)]).toEqual([false, 'ahead'])
        await stoppedBackup(NAME, {}, d)
        expect(await ahead).toBeInstanceOf(BusyError)
      })
      it('deleted meanwhile: both end', async () => {
        const job = caught(inPlace())
        await waiting()
        const gone = deleted(NAME)
        await pass(1000)
        await gone
        expect((await job).message).toContain('deleted')
        expect(await ahead).toBeInstanceOf(BusyError)
        expect(d.stop).not.toHaveBeenCalled()
        expect(d.restic.backup).toHaveBeenCalledTimes(1)
      })
      it('one asleep does not need it: it gives way', async () => {
        asleep()
        await inPlace()
        expect(await ahead).toBeInstanceOf(BusyError)
        expect(tags()).toEqual(['p9m:ahead', 'p9m:safety'])
      })
    })
  })

  // The create writes a $ as $$ in the compose file, from which a live sandbox's owner is read
  describe("of an owner with a $ in their address", () => {
    beforeEach(() => {
      fs.writeFileSync(path.join(dirOf(NAME), 'docker-compose.yml'), compose(NAME, 'a$$b@x'))
      forgetSandboxDir()
    })
    it.each([
      ['made awake, or in deep sleep since 0.26.0', 'a$b@x'],
      ['made in deep sleep before', 'a$$b@x'],
    ])('a backup %s is restored', async (_, owner) => {
      manifest.owner = owner
      await inPlace()
      expect(last()).toMatchObject({ result: 'ok' })
      expect(d.restic.restoreVolume).toHaveBeenCalledTimes(2)
    })
    it.each<[string, () => void]>([
      ["another sandbox's of the same owner", () => { manifest.owner = 'a$b@x'; manifest.backupId = 'another' }],
      ["another owner's", () => { manifest.owner = 'ab@x' }],
      ["one's whose address has the $$ (its file $$$$), and the manifest one $", () => {
        fs.writeFileSync(path.join(dirOf(NAME), 'docker-compose.yml'), compose(NAME, 'a$$$$b@x'))
        forgetSandboxDir()
        manifest.owner = 'a$b@x'
      }],
    ])('%s is refused', async (_, set) => {
      set()
      expect((await caught(inPlace())).message).toMatch(/another sandbox/)
      expect(d.stop).not.toHaveBeenCalled()
      expect(loaded()).toEqual([])
    })
  })

  describe('refused before it is stopped', () => {
    it.each<[string, () => unknown, RegExp]>([
      ['the storage does not answer', () => d.restic.ready.mockRejectedValue(new Error('reason X')), /reason X/],
      ['it is not in the storage any more', () => { snapshots = [snapshot(2)] }, /no longer in the storage/],
      ['in the storage it is of another sandbox', () => { snapshots = [snapshot(1, 'p9m:backup', 'another')] }, /no longer in the storage/],
      ['it is an upload ahead', () => { snapshots = [snapshot(1, 'p9m:ahead')] }, /no longer in the storage/],
      ['it has no manifest', () => d.restic.readConfig.mockResolvedValue(null), /manifest/],
      ['its manifest is damaged', () => d.restic.readConfig.mockResolvedValue('{"format":1'), /manifest/],
      ['its manifest is a list', () => d.restic.readConfig.mockResolvedValue('[]'), /manifest/],
      ['its manifest is of another format', () => { manifest.format = 2 }, /manifest/],
      ['its manifest has no image', () => { manifest.image = null }, /manifest/],
      ["its manifest is another owner's", () => { manifest.owner = 'eve@x' }, /another sandbox/],
      ["its manifest is another sandbox's", () => { manifest.backupId = 'another' }, /another sandbox/],
      ['it is of another runtime', () => { manifest.runtime = 'kata' }, /runtime/],
      ['it is of a newer image', () => { manifest.image = NEWER }, /99\.\d+\.\d+/],
      ['it has none of the volumes', () => d.restic.volumesIn.mockResolvedValue(['other']), /volumes/],
      ["the volumes are not the sandbox's", () => d.volumes.mockResolvedValue(['p9m-other_docker_data']), /volumes/],
      ['Docker does not answer', () => d.sandbox.mockRejectedValue(new Error('reason X')), /reason X/],
    ])('%s', async (_, set, why) => {
      set()
      expect((await caught(inPlace())).message).toMatch(why)
      expect(d.stop).not.toHaveBeenCalled()
      expect(d.restic.backup).not.toHaveBeenCalled()
      expect(loaded()).toEqual([])
      expect(holdOf(NAME)).toBeNull()
      expect(last()).toMatchObject({ result: 'failed', backupAt: AT, message: expect.stringMatching(why) })
    })
    it.each<[string, () => Promise<void>]>([
      ['that is not listed', () => inPlace(3)],
      ['of an id nobody has', () => inPlace(1, 'nobody')],
      ["of another sandbox's id", () => {
        make('p9m-other', 'b@x')
        writeBackupState('p9m-other', { ...newBackupState(DAILY), backupId: 'other', backups: [entry(5)] })
        return inPlace(5, 'other')
      }],
      ['of a deleted sandbox that had its name', () => {
        recordDeleted({ backupId: 'old', name: NAME, owner: OWNER, runtime: 'sysbox', deletedAt: AT, backups: [entry(9)] })
        return inPlace(9, 'old')
      }],
    ])('a backup %s', async (what, restore) => {
      expect((await caught(restore())).message).toContain('no such backup')
      expect(d.restic.ready).not.toHaveBeenCalled()
      expect(d.stop).not.toHaveBeenCalled()
      // Only with the one it is of
      if (what === 'that is not listed') expect(last()).toEqual({ at: expect.any(String), result: 'failed', message: expect.stringContaining('no such backup') })
      else expect(last()).toBeUndefined()
      if (sandboxDir('p9m-other')) expect(backupState('p9m-other')!.lastRestore).toBeUndefined()
      expect(deletedSandboxes().some(x => x.lastRestore)).toBe(false)
    })
    it('one held for a backup', async () => {
      holdSandbox(NAME, 'backup', true)
      await expect(inPlace()).rejects.toMatchObject({ code: 'HELD' })
      expect(holdOf(NAME)!.reason).toBe('backup')
      expect(d.stop).not.toHaveBeenCalled()
    })
    it('one being deleted', async () => {
      const gone = removeOnce(NAME, () => new Promise(r => setTimeout(() => r(''), MIN)))
      await expect(inPlace()).rejects.toThrow('being deleted')
      expect(d.restic.ready).not.toHaveBeenCalled()
      expect(last()).toBeUndefined()
      await pass(MIN)
      await gone
    })
    it('one brought back by restore-backups that was stopped before it could say so: deleted and restored again there', async () => {
      holdSandbox(NAME, 'restore', false, { remade: true })
      expect((await caught(inPlace())).message).toMatch(/delete it.*restore-backups again/)
      expect(loaded()).toEqual([])
      expect(holdOf(NAME)).toMatchObject({ reason: 'restore', remade: true })
    })
    it("one brought back from another server's backups, which may still make them: nothing saved here, nothing stopped", async () => {
      updateBackupState(NAME, s => ({ ...s, foreign: { enabled: true } }))
      for (const set of [start, asleep]) {
        set()
        expect((await caught(inPlace())).message).toMatch(/restore-backups/)
      }
      expect(tags()).toEqual([])
      expect(log.filter(l => l === 'stop' || l.startsWith('load'))).toEqual([])
      expect(holdOf(NAME)).toBeNull()
    })
    it('the same, whose restore by restore-backups failed: loaded again, nothing saved', async () => {
      updateBackupState(NAME, s => ({ ...s, foreign: { enabled: true } }))
      asleep()
      holdSandbox(NAME, 'restore', false, { remade: true })
      changeHold(NAME, 'restore', NOTHING_HELD)
      failHold(NAME, 'restic: disk full')
      await inPlace()
      expect(tags()).toEqual([])
      expect(loaded()).toEqual(VOLUMES.map(v => `${NAME}_${v}`))
      expect(holdOf(NAME)).toBeNull()
    })
    // Without its hold nobody can tell whether what it holds was saved
    it('one whose hold cannot be read', async () => {
      fs.writeFileSync(path.join(dirOf(NAME), 'hold.json'), '{')
      expect((await caught(inPlace())).message).toContain('saved')
      expect(loaded()).toEqual([])
      expect(holdOf(NAME)).not.toBeNull()
    })
  })

  describe('what fails before anything is emptied leaves it as it was', () => {
    const asBefore = () => {
      expect(loaded()).toEqual([])
      expect(holdOf(NAME)).toBeNull()
      expect(resumingOf(NAME)).toBeNull()
      expect(box!.status).toBe('running')
      expect(log.slice(-2)).toEqual(['release', 'resume'])
      expect(last()!.result).toBe('failed')
    }
    it.each<[string, () => unknown]>([
      ['the backup of what it holds', () => whenSaved(async () => { throw new Error('reason X') })],
      ['the hold (a full disk)', () => vi.mocked(changeHold).mockImplementationOnce(() => { throw new Error('reason X') })],
      ['taking it down', () => d.down.mockImplementation(async () => { box = null; throw new Error('reason X') })],
    ])('%s', async (_, set) => {
      set()
      expect((await caught(inPlace())).message).toBe('reason X')
      asBefore()
      expect(last()!.message).toBe('reason X')
    })
    // A sysbox-vm sandbox that could not be moved: its system folders are not volumes yet
    const unmoved = () => fs.appendFileSync(path.join(dirOf(NAME), 'docker-compose.yml'), '\nvolumes:\n  system_etc:\n    driver_opts: {type: overlay, device: overlay, o: "lowerdir=/opt/p9m/sandboxes/.Bases/sha256-aa/etc,upperdir=/opt/p9m/sandboxes/x/system/etc/upper,workdir=/opt/p9m/sandboxes/x/system/etc/work"}\n')
    it('its system folders as before 0.26: refused before anything of it is saved or stopped', async () => {
      unmoved()
      expect((await caught(inPlace())).message).toMatch(/before 0\.26.*as a new sandbox/)
      expect(loaded()).toEqual([]); expect(tags()).toEqual([]); expect(log).not.toContain('stop'); expect(log).not.toContain('down')
      expect(holdOf(NAME)).toBeNull(); expect(box!.status).toBe('running')
    })
    it('the same found out only once it is saved: nothing is emptied, it runs again', async () => {
      whenSaved(async () => { unmoved(); return { id: snap('a1'), files: 1, bytes: 1 } as never })
      expect((await caught(inPlace())).message).toMatch(/before 0\.26/)
      asBefore()
    })
    it('backup.json, where it would be noted that its data is another now', async () => {
      const rename = fs.renameSync
      vi.mocked(changeHold).mockImplementationOnce(() => {
        vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('ENOSPC') }).mockImplementation(rename)
      })
      expect((await caught(inPlace())).message).toBe('ENOSPC')
      asBefore()
    })
    it('one asleep stays so', async () => {
      asleep()
      d.down.mockRejectedValue(new Error('reason X'))
      await caught(inPlace())
      expect(holdOf(NAME)).toBeNull()
      expect(d.resume).not.toHaveBeenCalled()
    })
    it('a backup that takes too long, also if it was made at last', async () => {
      whenSaved(o => new Promise(r => o.signal!.addEventListener('abort', () => r({ id: snap('a1'), added: 1 }))))
      const err = caught(inPlace())
      await reached(d.stop)
      await pass(31 * MIN)
      expect((await err).message).toContain('BACKUP_MAX_STOP')
      expect(d.down).not.toHaveBeenCalled()
      asBefore()
    })
    it('taking it down that hangs: it is started once more when that has ended', async () => {
      let end!: () => void
      d.down.mockImplementation(() => new Promise(r => { end = r }))
      const err = caught(inPlace())
      await reached(d.down)
      await pass(12 * HOUR + 2 * MIN)
      expect((await err).message).toContain('12h')
      expect(loaded()).toEqual([])
      expect(d.resume).toHaveBeenCalledTimes(1)
      expect(jobOf(NAME)).toBe('restore')
      end()
      await vi.waitFor(() => expect(d.resume).toHaveBeenCalledTimes(2))
    })
  })

  describe('once something is emptied', () => {
    const isFailed = (why: string) => {
      expect(holdOf(NAME)).toMatchObject({ reason: 'restore', wasRunning: true, failed: expect.stringContaining(why), safety: snap('a1') })
      expect(d.resume).not.toHaveBeenCalled()
      expect(log).not.toContain('release')
      expect(last()).toMatchObject({ result: 'failed', message: expect.stringContaining(why) })
      expect(backupState(NAME)!.backups[0].id).toBe(snap('a1'))
    }
    const halfWay = async () => {
      d.restic.restoreVolume.mockImplementationOnce(async () => {}).mockRejectedValueOnce(new Error('reason X'))
      expect((await caught(inPlace())).message).toBe('reason X')
    }
    it.each([0, 1])('and volume %d fails, it stays down', async n => {
      for (let i = 0; i < n; i++) d.restic.restoreVolume.mockImplementationOnce(async () => {})
      d.restic.restoreVolume.mockRejectedValueOnce(new Error('reason X'))
      await caught(inPlace())
      isFailed('reason X')
      expect(d.restic.restoreVolume).toHaveBeenCalledTimes(n + 1)
    })
    it('also when that cannot be noted (a full disk); and it can be tried again', async () => {
      vi.mocked(failHold).mockImplementationOnce(() => { throw new Error('ENOSPC') })
      await halfWay()
      expect(holdOf(NAME)).toMatchObject({ reason: 'restore' })
      expect(holdOf(NAME)!.failed).toBeUndefined()
      expect(jobOf(NAME)).toBeNull()
      expect(d.resume).not.toHaveBeenCalled()
      await inPlace()
      expect(holdOf(NAME)).toBeNull()
      expect(tags()).toEqual(['p9m:ahead', 'p9m:safety'])
    })
    it('and Purgatorium is stopped, it stays down', async () => {
      d.restic.restoreVolume.mockImplementation(endless)
      const job = caught(inPlace())
      await reached(d.restic.restoreVolume)
      expect(await recoverHolds([NAME])).toEqual([])
      expect(holdOf(NAME)).toMatchObject({ reason: 'restore', failed: expect.stringContaining('Purgatorium'), safety: snap('a1') })
      await cancelBackup(NAME)
      await job
    })

    it('it is given up after 12 hours', async () => {
      d.restic.restoreVolume.mockImplementation(endless)
      const err = caught(inPlace())
      await reached(d.restic.restoreVolume)
      await pass(12 * HOUR - MIN)
      expect(holdOf(NAME)!.failed).toBeUndefined()
      await pass(MIN)
      expect((await err).message).toContain('12h')
      isFailed('12h')
    })
    it('also one that cannot be aborted; until that has ended nothing else is done with the sandbox', async () => {
      let end!: () => void
      d.restic.restoreVolume.mockImplementationOnce(() => new Promise(r => { end = r }))
      const err = caught(inPlace())
      await reached(d.restic.restoreVolume)
      await pass(12 * HOUR + 2 * MIN)
      expect((await err).message).toContain('12h')
      isFailed('12h')
      await expect(inPlace()).rejects.toBeInstanceOf(BusyError)
      expect(d.restic.restoreVolume).toHaveBeenCalledTimes(1)
      end()
      await vi.waitFor(() => expect(jobOf(NAME)).toBeNull())
      await inPlace()
      expect(holdOf(NAME)).toBeNull()
    })

    describe('again after a failed one', () => {
      beforeEach(async () => { await halfWay(); log.length = 0; d.restic.restoreVolume.mockClear() })

      it('it works, also from another backup: no second backup of what it holds', async () => {
        d.down.mockImplementationOnce(async () => { log.push('down'); expect(holdOf(NAME)!.failed).toBeUndefined() })
        await inPlace(2)
        expect(log).toEqual(['ready', 'hold restore', 'down', ...VOLUMES.map(v => `load ${NAME}_${v}`), 'release', 'resume'])
        expect(d.restic.restoreVolume.mock.calls[0][0].snapshot).toBe(snap(2))
        expect(tags()).toEqual(['p9m:ahead', 'p9m:safety'])
        expect(d.resume).toHaveBeenCalledWith(NAME, true)
        expect(holdOf(NAME)).toBeNull()
        expect(last()!.result).toBe('ok')
      })
      it('also one that runs, by whatever started it: its data is not uploaded', async () => {
        start()
        await inPlace()
        expect(tags()).toEqual(['p9m:ahead', 'p9m:safety'])
        expect(last()!.result).toBe('ok')
      })
      it('from the backup the first one began with', async () => {
        await restoreInPlace(NAME, id, snap('a1'), d)
        expect(d.restic.restoreVolume.mock.calls[0][0].snapshot).toBe(snap('a1'))
      })
      it.each<[string, () => unknown]>([
        ['it is refused', () => { snapshots = [] }],
        ['what an earlier Purgatorium left still loads it', () => d.restic.cleanUp.mockRejectedValue(new Error('could not be stopped'))],
      ])('%s: it stays as it was', async (_, set) => {
        set()
        const before = holdOf(NAME)
        await caught(inPlace())
        expect(holdOf(NAME)).toEqual(before)
        expect(loaded()).toEqual([])
      })
      it('taking it down fails: it stays down', async () => {
        d.down.mockRejectedValue(new Error('reason Y'))
        await caught(inPlace())
        isFailed('reason Y')
      })
    })
  })

  describe('a sandbox that is deleted meanwhile', () => {
    it('is let go first, half loaded, and not started', async () => {
      let ended = false
      d.restic.restoreVolume.mockImplementation(o => new Promise((_, reject) => o.signal!.addEventListener('abort', () => setTimeout(() => { ended = true; reject(o.signal!.reason) }, 10_000))))
      const job = caught(inPlace())
      await reached(d.restic.restoreVolume)
      const gone = deleted(NAME)
      await pass(9000)
      expect(log).not.toContain('deleted')
      await pass(1000)
      await gone
      expect(ended).toBe(true)
      expect((await job).message).toContain('deleted')
      expect(d.resume).not.toHaveBeenCalled()
      // If the delete fails, it must not start
      expect(holdOf(NAME)).toMatchObject({ reason: 'restore', failed: expect.any(String) })
    })
    it('while it is loaded by something that cannot be aborted: only when that has ended', async () => {
      let end!: () => void
      d.restic.restoreVolume.mockImplementationOnce(() => new Promise(r => { end = r }))
      const job = caught(inPlace())
      await reached(d.restic.restoreVolume)
      const gone = deleted(NAME)
      await pass(5 * MIN)
      await job
      expect(log).not.toContain('deleted')
      end()
      await gone
    })
    it('something that never ends: then it is not deleted', async () => {
      let end!: () => void
      d.restic.restoreVolume.mockImplementationOnce(() => new Promise(r => { end = r }))
      const job = caught(inPlace())
      await reached(d.restic.restoreVolume)
      const err = caught(deleted(NAME))
      await pass(20 * MIN)
      expect((await err).message).toContain('not deleted')
      await job
      end()
      await vi.waitFor(() => expect(jobOf(NAME)).toBeNull())
    })
    it.each<[string, () => { mock: { calls: unknown[] } }]>([
      ['while the storage is asked', () => d.restic.ready.mockImplementationOnce(never)],
      ['while its manifest is read', () => d.restic.readConfig.mockImplementationOnce(never)],
      ['while it is uploaded', () => d.restic.backup.mockImplementationOnce(endless)],
      ['while what it holds is saved', () => { whenSaved(endless); return d.stop }],
    ])('%s: nothing is emptied', async (_, hang) => {
      const fn = hang()
      const job = caught(inPlace())
      await reached(fn)
      const gone = deleted(NAME)
      await pass(1000)
      await gone
      expect((await job).message).toContain('deleted')
      expect(loaded()).toEqual([])
      expect(d.resume).not.toHaveBeenCalled()
      expect(holdOf(NAME)).toBeNull()
    })
    it('just before the next volume: that is not loaded', async () => {
      let gone!: Promise<unknown>
      d.restic.restoreVolume.mockImplementationOnce(async () => { gone = deleted(NAME) })
      await caught(inPlace())
      await gone
      expect(loaded()).toHaveLength(1)
    })
    it('just as it is done: it is let go, and not started', async () => {
      let gone!: Promise<unknown>
      d.restic.restoreVolume.mockImplementationOnce(async () => {}).mockImplementationOnce(async () => { gone = deleted(NAME) })
      await inPlace().catch(() => {})
      await gone
      expect(d.resume).not.toHaveBeenCalled()
    })
  })
})

describe('as a new sandbox', () => {
  const body = () => d.create.mock.calls[0][1]

  it('given up while its backup is looked at: never prepared after, nothing made', async () => {
    let read!: () => void
    d.restic.readConfig.mockImplementationOnce(async () => { await new Promise<void>(r => { read = r }); return JSON.stringify(manifest) })
    const rj = newJob({ owner: OWNER, backupId: id, entryId: snap(1), raw: 'given', name: 'p9m-given' })
    const run = runRestoreAsNew(rj, d)
    await vi.waitFor(() => expect(read).toBeTypeOf('function'))
    abandonRestore(OWNER, rj.id, 'the web gave up')
    read()
    await expect(run).rejects.toThrow('the web gave up')
    expect(rj.phase).toBe('failed')
    expect(rj.settings).toBeUndefined()
    expect(d.create).not.toHaveBeenCalled()
  })

  it('is made as the manifest says, loaded, and left stopped with backups off', async () => {
    expect(await asNew()).toBe(NEW)
    expect(log).toEqual(['ready', 'create', 'hold restore', 'down', ...VOLUMES.map(v => `load ${NEW}_${v}`), 'release'])
    expect(d.create).toHaveBeenCalledWith({ sub: OWNER, role: 'user', via: 'session' },
      { name: 'new', create_inner_stack: false, runtime: 'sysbox', template: 'starter', cpus: 2, memory: '4096m', idle_timeout: '45m', deep_sleep_after: '3d' })
    expect(d.restic.restoreVolume.mock.calls[0][0]).toMatchObject({ snapshot: snap(1), suffix: 'docker_data', volume: `${NEW}_docker_data`, another: true })
    expect(holdOf(NEW)).toBeNull()
    expect(resumingOf(NEW)).toBeNull()
    expect(backupState(NEW)).toBeNull()
    for (const f of [d.stop, d.resume, d.restic.backup, d.discard]) expect(f).not.toHaveBeenCalled()
    // The one it was made from is not touched
    expect(holdOf(NAME)).toBeNull()
    expect(last()).toEqual({ at: expect.any(String), backupAt: AT, as: NEW, result: 'ok' })
  })
  it('one visited meanwhile is not started either', async () => {
    d.restic.restoreVolume.mockImplementation(async () => { expect(holdOf(NEW)).toMatchObject({ reason: 'restore', wasRunning: false }); wakeAfterHold(NEW) })
    await asNew()
    expect(d.resume).not.toHaveBeenCalled()
    expect(resumingOf(NEW)).toBeNull()
  })
  it('of its directory only the manifest, its outgoing rules, its host folders and what its template generated are read', async () => {
    await asNew()
    expect(d.restic.readConfig.mock.calls.map(c => c[1])).toEqual(['backup-manifest.json', 'egress.json', 'docker-compose.yml', 'extras.json'])
  })
  it("its outgoing rules without what the admin gave: no admin entry, no private open, behind its gateway", async () => {
    d.restic.readConfig.mockImplementation(async (_s, f) => f === 'egress.json' ? JSON.stringify(RULES) : JSON.stringify(manifest))
    await asNew()
    expect(JSON.parse(fs.readFileSync(path.join(sandboxDir(NEW)!, 'egress.json'), 'utf8'))).toEqual({
      mode: 'monitor', baseList: false, gateway: true, entries: [{ host: 'example.org', by: OWNER, role: 'user', at: AT }],
    })
  })
  // M1 (ruling 27): an owner the admin keeps out of monitor mode does not get it back from a backup
  it("monitor mode only where its new owner may use it: else the admin's mode for new sandboxes", async () => {
    const { writeSettings } = await import('../../../services/egress/settings')
    vi.stubEnv('EGRESS_SETTINGS_FILE', path.join(root, 'egress-settings.json'))
    try {
      writeSettings({ base: [], never: [], newMode: 'block', ownersMayMonitor: false })
      d.restic.readConfig.mockImplementation(async (_s, f) => f === 'egress.json' ? JSON.stringify(RULES) : JSON.stringify(manifest))
      await asNew()
      expect(JSON.parse(fs.readFileSync(path.join(sandboxDir(NEW)!, 'egress.json'), 'utf8')).mode).toBe('block')
      await asNew('new3', 'admin')
      expect(JSON.parse(fs.readFileSync(path.join(sandboxDir('p9m-new3')!, 'egress.json'), 'utf8')).mode).toBe('monitor')
    } finally { writeSettings({ base: [], never: [], newMode: 'block', ownersMayMonitor: true }); vi.stubEnv('EGRESS_SETTINGS_FILE', '') }
  })
  it("behind a gateway: Envoy's file follows the rules, before it is first started; without one, nothing to write", async () => {
    d.restic.readConfig.mockImplementation(async (_s, f) => f === 'egress.json' ? JSON.stringify(RULES) : JSON.stringify(manifest))
    gw.applyMode.mockClear()
    await asNew()
    expect(gw.applyMode).not.toHaveBeenCalled()
    gw.gatewayOf.mockImplementation(name => name === 'p9m-new2' ? '10.214.1.0' : null)
    gw.applyMode.mockImplementationOnce(async name => { expect(JSON.parse(fs.readFileSync(path.join(sandboxDir(name)!, 'egress.json'), 'utf8')).mode).toBe('monitor') })
    await asNew('new2')
    expect(gw.applyMode).toHaveBeenCalledWith('p9m-new2')
    gw.gatewayOf.mockImplementation(() => null)
  })
  it('its title comes with it; one that cannot be a title is left out', async () => {
    const { titleOf } = await import('../../../services/title')
    Object.assign(manifest, { title: 'Webáruház' })
    await asNew()
    expect(titleOf(NEW)).toBe('Webáruház')
    Object.assign(manifest, { title: 'a\u202eb' })
    await asNew('new2')
    expect(titleOf('p9m-new2')).toBe('')
  })
  it('a backup without them, or with damaged ones: the new sandbox keeps its own', async () => {
    await asNew()
    expect(fs.existsSync(path.join(sandboxDir(NEW)!, 'egress.json'))).toBe(false)
    d.restic.readConfig.mockImplementation(async (_s, f) => f === 'egress.json' ? '{"mode":' : JSON.stringify(manifest))
    await asNew('new2')
    expect(fs.existsSync(path.join(sandboxDir('p9m-new2')!, 'egress.json'))).toBe(false)
    expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/p9m-new2: the outgoing rules in its backup cannot be read/))
  })
  // A VM sandbox's apps are its declared ports, kept in its folder: the new one gets them, under its own name
  it("of a VM sandbox: its declared ports too, and nothing else of its directory", async () => {
    const vmImage = (loadRuntime('sysbox-vm', path.resolve('runtimes')).docker_compose.services as Record<string, { image: string }>).sandbox.image
    Object.assign(manifest, { runtime: 'sysbox-vm', template: 'empty', image: vmImage })
    const ports = [{ port: 8080, name: 'web', type: 'http', access: 'owner' }]
    d.restic.readConfig.mockImplementation(async (_s, file) => file === 'ports.json' ? JSON.stringify(ports) : JSON.stringify(manifest))
    expect(await asNew()).toBe(NEW)
    expect(d.restic.readConfig.mock.calls.map(c => c[1])).toEqual(['backup-manifest.json', 'ports.json', 'egress.json', 'docker-compose.yml', 'extras.json'])
    expect(JSON.parse(fs.readFileSync(path.join(sandboxDir(NEW)!, 'ports.json'), 'utf8'))).toEqual(ports)
    expect(fs.readFileSync(path.join(sandboxDir(NEW)!, 'ports', 'p9m.toml'), 'utf8')).toContain(`name = "${NEW.replace(/^p9m-/, '')}-web"`)
  })
  it('its host folders do not come along: which, and where they were, is said with how it went', async () => {
    const mounts = [{ host: '/srv/shared', target: '/mnt/shared', readonly: true }, { host: '/srv/shared/shop', target: '/mnt/workspace', readonly: false }]
    const compose = withMounts('services:\n  sandbox:\n    image: x\n', mounts, { stack: 'p9m', roots: ['/srv/shared'] })
    d.restic.readConfig.mockImplementation(async (_s, f) => f === 'docker-compose.yml' ? compose : f !== 'backup-manifest.json' ? null : JSON.stringify(manifest))
    expect(await asNew()).toBe(NEW)
    const line = "Its host mounts were not made, since this server's folders may differ (Mounts in its panel): /srv/shared at /mnt/shared (read-only), /srv/shared/shop at /mnt/workspace"
    expect(last()).toMatchObject({ as: NEW, result: 'ok', message: line })
    expect(vi.mocked(console.log).mock.calls.join('\n')).toContain(line)
    expect(d.create.mock.lastCall![1]).not.toHaveProperty('mounts')
  })
  it('a compose file in it that cannot be read holds nothing up', async () => {
    d.restic.readConfig.mockImplementation(async (_s, f) => f === 'docker-compose.yml' ? 'services: [' : f === 'egress.json' ? null : JSON.stringify(manifest))
    expect(await asNew()).toBe(NEW)
    expect(last()).toMatchObject({ result: 'ok' })
  })
  describe('the passwords its template generated', () => {
    const SECRET = 'Lndr!s3cret'
    const has = (text: string | null) => d.restic.readConfig.mockImplementation(async (_s, f) => f === 'backup-manifest.json' ? JSON.stringify(manifest) : f === 'extras.json' ? text : null)
    const shown = (name = NEW) => { try { return JSON.parse(fs.readFileSync(path.join(sandboxDir(name)!, 'extras.json'), 'utf8')) } catch { return undefined } }
    const EXTRAS = { portainer_password: SECRET, portainer_url: 'http://shop-portainer.lvh.me' }
    beforeEach(() => { manifest.template = 'portainer' })

    it("are shown with the new one, with its own address: the data has them. Only the web's group may read the file", async () => {
      has(JSON.stringify(EXTRAS))
      await asNew()
      expect(shown()).toEqual({ portainer_password: SECRET, portainer_url: 'http://new-portainer.lvh.me' })
      if (process.platform !== 'win32') expect(fs.statSync(path.join(sandboxDir(NEW)!, 'extras.json')).mode & 0o777).toBe(0o640)
      // Only that its template was removed since
      expect(last()!.message).toMatch(/^The template it was made from \(portainer\) was removed since/)
      expect(last()!.message).not.toContain('does not hold the passwords')
    })
    it("not before its data is there", async () => {
      has(JSON.stringify(EXTRAS))
      d.restic.restoreVolume.mockImplementation(async () => { expect(shown()).toBeUndefined() })
      await asNew()
      expect(shown()).toBeDefined()
    })
    it('of a template that was removed since too; and for an admin who restores a user\'s', async () => {
      manifest.template = 'dind-standard'
      has(JSON.stringify(EXTRAS))
      await asNew('new', 'admin')
      expect(shown()).toMatchObject({ portainer_password: SECRET })
    })
    it.each([['none', null], ['none of them', '{}'], ['damaged ones', `{"portainer_password":"${SECRET}`]])('a backup with %s: that is said, and nothing is shown', async (_what, text) => {
      for (const [i, template] of ['portainer', 'dind-standard'].entries()) {
        manifest.template = template
        has(text)
        await asNew(`new${i}`)
        expect(shown(`p9m-new${i}`)).toBeUndefined()
        expect(last()).toMatchObject({ result: 'ok', message: expect.stringMatching(/does not hold the passwords/) })
      }
    })
    it('a template that generates none: nothing to say', async () => {
      manifest.template = 'empty'
      has('{}')
      await asNew()
      expect(last()).not.toHaveProperty('message')
    })
    it('are in no log, no note and no settings for the web', async () => {
      for (const [i, text] of [JSON.stringify(EXTRAS), `{"portainer_password":"${SECRET}`].entries()) {
        has(text)
        await asNew(`new${i}`)
      }
      for (const f of [console.log, console.warn, console.error]) expect(JSON.stringify(vi.mocked(f).mock.calls)).not.toContain(SECRET)
      expect(JSON.stringify([last(), d.create.mock.calls])).not.toContain(SECRET)
    })
  })
  it('nothing secret is logged', async () => {
    await asNew()
    for (const f of [console.log, console.warn, console.error]) expect(JSON.stringify(vi.mocked(f).mock.calls)).not.toContain('the-client-key')
  })
  it('of a deleted sandbox', async () => {
    recordDeleted({ backupId: 'old', name: NAME, owner: OWNER, runtime: 'sysbox', deletedAt: AT, backups: [entry(9)] })
    snapshots = [snapshot(9, 'p9m:backup', 'old')]
    manifest.backupId = 'old'
    expect(await asNew('new', OWNER, { backupId: 'old', entryId: snap(9) })).toBe(NEW)
    expect(deletedSandboxes()[0].lastRestore).toMatchObject({ as: NEW, result: 'ok' })
    expect(last()).toBeUndefined()
  })
  it('one whose sandbox was deleted meanwhile: how it went is noted there', async () => {
    d.restic.restoreVolume.mockImplementation(async () => {
      if (!sandboxDir(NAME)) return
      const { backups } = backupState(NAME)!
      fs.rmSync(dirOf(NAME), { recursive: true })
      forgetSandboxDir()
      recordDeleted({ backupId: id, name: NAME, owner: OWNER, runtime: 'sysbox', deletedAt: AT, backups })
    })
    await asNew()
    expect(deletedSandboxes()[0].lastRestore).toMatchObject({ as: NEW, result: 'ok' })
  })

  describe('whose', () => {
    it("never another user's, whoever asks", async () => {
      await expect(asNew('new', 'eve@x')).rejects.toThrow('no such backup')
      await expect(asNew('new', 'eve@x', { backupId: id, entryId: snap(3) })).rejects.toThrow('no such backup')
      await expect(restoreAsNew({ backupId: id, entryId: snap(1) }, 'new', 'eve@x')).rejects.toThrow('Backups are off')
      expect(d.restic.ready).not.toHaveBeenCalled()
      expect(last()).toBeUndefined()
    })
    it("the admin's of another's is not noted with that one", async () => {
      await asNew('new', 'admin')
      snapshots = []
      await caught(asNew('new2', 'admin'))
      expect(last()).toBeUndefined()
    })
    it("an admin's own is, whichever admin's it is; a user who asks for it is not", async () => {
      make('p9m-boss', 'boss@x')
      writeBackupState('p9m-boss', { ...newBackupState(DAILY), backupId: 'boss', backups: [entry(5)] })
      const from = { backupId: 'boss', entryId: snap(5) }
      await caught(asNew('new', 'eve@x', from))
      expect(backupState('p9m-boss')!.lastRestore).toBeUndefined()
      await caught(asNew('new', 'admin', from))
      expect(backupState('p9m-boss')!.lastRestore).toMatchObject({ as: NEW, result: 'failed' })
    })
    // With the owner's permission (claimRestore)
    it.each(['admin', 'boss@x'])('the admin may have it as theirs (%s)', async owner => {
      await asNew('new', owner)
      expect(d.create.mock.calls[0][0]).toEqual({ sub: owner, role: 'admin', via: 'session' })
    })
    it.each<[string, () => unknown]>([
      ['an id nobody has', () => ({ backupId: 'nobody', entryId: snap(1) })],
      ['one that is not listed', () => ({ backupId: id, entryId: snap(3) })],
    ])('not %s', async (what, from) => {
      await expect(asNew('new', OWNER, from() as { backupId: string; entryId: string })).rejects.toThrow('no such backup')
      if (what === 'one that is not listed') expect(last()).toEqual({ at: expect.any(String), as: NEW, result: 'failed', message: expect.stringContaining('no such backup') })
      else expect(last()).toBeUndefined()
    })
    it.each<[string, () => unknown]>([
      ["another owner's manifest", () => { manifest.owner = 'eve@x' }],
      ["another sandbox's manifest", () => { manifest.backupId = 'x' }],
      ["another id's snapshot", () => { snapshots = [snapshot(1, 'p9m:backup', 'x')] }],
    ])('not %s', async (_, set) => {
      set()
      await caught(asNew())
      expect(d.create).not.toHaveBeenCalled()
      expect(last()).toMatchObject({ as: NEW, result: 'failed' })
    })
  })

  describe('the manifest is not trusted', () => {
    it.each<[string, () => unknown, RegExp]>([
      ['a template this server does not have', () => { manifest.template = 'gone' }, /template "gone".*no longer/],
      ['a template outside the folder', () => { manifest.template = '../runtimes' }, /template/],
      ['a runtime this server does not have', () => { manifest.runtime = 'gone' }, /runtime "gone"/],
      ['a runtime outside the folder', () => { manifest.runtime = '../templates/x' }, /runtime/],
      ['an image of another kind', () => { manifest.image = IMAGE.replace('sysbox', 'kata') }, /image/],
      ['a newer image', () => { manifest.image = NEWER }, /99\./],
      ['a template that is no text', () => { manifest.template = { a: 1 } }, /manifest/],
      ['a runtime that is no text', () => { manifest.runtime = 5 }, /manifest/],
    ])('%s: refused', async (_, set, why) => {
      set()
      expect((await caught(asNew())).message).toMatch(why)
      expect(d.create).not.toHaveBeenCalled()
      expect(last()).toMatchObject({ result: 'failed', message: expect.stringMatching(why) })
    })
    it('a template that was removed since: made all the same, with all its volumes, and that is said', async () => {
      manifest.template = 'dind-standard'
      expect(await asNew()).toBe(NEW)
      expect(body()).toMatchObject({ create_inner_stack: false, template: 'dind-standard' })
      expect(log.filter(l => l.startsWith('load '))).toEqual(VOLUMES.map(v => `load ${NEW}_${v}`))
      expect(last()).toMatchObject({ result: 'ok', message: expect.stringMatching(/dind-standard.*removed since.*empty/) })
    })
    it.each<[unknown, unknown, unknown]>([[null, null, null], ['x', 5, {}], [{ cpus: '2', memory: 1 }, '30x', '1 day; rm'], [{ cpus: NaN, memory: -1 }, '', ''], [{ cpus: 2 }, '1h\nx', []]])('settings %j %j %j: the defaults', async (limits, idle_timeout, deep_sleep_after) => {
      Object.assign(manifest, { limits, idle_timeout, deep_sleep_after })
      await asNew()
      expect(body()).toEqual({ name: 'new', create_inner_stack: false, runtime: 'sysbox', template: 'starter' })
    })
    it('limits: at most what a user may ask for, or the host has', async () => {
      vi.stubEnv('SANDBOX_MAX_CPUS', '4')
      vi.stubEnv('SANDBOX_MAX_MEMORY', '8g')
      manifest.limits = { cpus: 64, memory: 500 * GB }
      await asNew()
      expect(body()).toMatchObject({ cpus: 4, memory: '8192m' })
      d.host.mockResolvedValue({ cpus: 1, memory: 2 * GB + 1 })
      await asNew('new2')
      expect(d.create.mock.calls[1][1]).toMatchObject({ cpus: 1, memory: '2048m' })
    })
    it("the admin's: the host's", async () => {
      manifest.limits = { cpus: 64, memory: 500 * GB }
      await asNew('new', 'admin')
      expect(body()).toMatchObject({ cpus: 16, memory: `${64 * 1024}m` })
    })
    it("the disk limit an admin gave: only when an admin restores it, and it is said", async () => {
      manifest.disk = 50 * GB
      await asNew()
      expect(body()).not.toHaveProperty('disk')
      expect(last()).toMatchObject({ result: 'ok', message: expect.stringContaining("this server's disk limit, not the 50 GB") })
      await asNew('new2', 'admin')
      expect(d.create.mock.calls[1][1]).toMatchObject({ disk: '51200m' })
    })
    it.each([['x'], [-1], [1024], [null]])('a disk limit of %j in the backup: none', async disk => {
      manifest.disk = disk
      await asNew('new', 'admin')
      expect(body()).not.toHaveProperty('disk')
    })
    it('sleep times: at most what the server allows a user', async () => {
      vi.stubEnv('SANDBOX_MAX_IDLE_TIMEOUT', '1h')
      vi.stubEnv('SANDBOX_MAX_DEEP_SLEEP_AFTER', '2d')
      try {
        Object.assign(manifest, { idle_timeout: 'off', deep_sleep_after: '9d' })
        await asNew()
        expect(body()).toMatchObject({ idle_timeout: '1h', deep_sleep_after: '2d' })
        await asNew('new2', 'admin')
        expect(d.create.mock.calls[1][1]).toMatchObject({ idle_timeout: 'off', deep_sleep_after: '9d' })
      } finally {
        vi.stubEnv('SANDBOX_MAX_IDLE_TIMEOUT', '')
        vi.stubEnv('SANDBOX_MAX_DEEP_SLEEP_AFTER', '')
      }
    })
  })

  describe('what goes wrong', () => {
    it('a name that is taken: nothing is made, and nothing removed', async () => {
      await expect(asNew('shop')).rejects.toThrow('already exists')
      expect(d.create).not.toHaveBeenCalled()
      expect(d.discard).not.toHaveBeenCalled()
      expect(fs.existsSync(dirOf(NAME))).toBe(true)
      expect(last()).toMatchObject({ as: NAME, result: 'failed' })
    })
    it('the create is refused (a limit, a bad name): the same', async () => {
      d.create.mockImplementation(async () => Response.json({ error: 'reason X' }, { status: 409 }))
      await expect(asNew()).rejects.toThrow('reason X')
      expect(d.discard).not.toHaveBeenCalled()
      expect(last()).toMatchObject({ as: NEW, result: 'failed', message: 'reason X' })
    })
    it.each<[string, () => unknown]>([
      ['answers that', () => d.create.mockImplementation(async () => { make(NEW); return Response.json({ error: 'reason X' }, { status: 500 }) })],
      ['throws', () => d.create.mockRejectedValue(new Error('reason X'))],
    ])('the create fails half way (%s): nothing is removed, and that is said', async (_, set) => {
      set()
      expect((await caught(asNew())).message).toMatch(/^reason X\. .*p9m-new may be taken now.*delete it/)
      expect(d.discard).not.toHaveBeenCalled()
      expect(last()).toMatchObject({ as: NEW, result: 'failed', message: expect.stringContaining('may be taken') })
    })
    it('the create takes over an hour: the job is given up, and what is made then stays held and failed', async () => {
      let end!: () => void
      d.create.mockImplementationOnce(() => new Promise(r => { end = () => { make(NEW); r(Response.json({ name: NEW }, { status: 201 })) } }))
      const err = caught(asNew())
      await reached(d.create)
      await pass(HOUR + MIN)
      expect((await err).message).toMatch(/within an hour.*may be taken now.*delete it/)
      expect(jobOf(NEW)).toBeNull()
      end()
      await vi.waitFor(() => expect(holdOf(NEW)).toMatchObject({ reason: 'restore', failed: expect.stringContaining('within an hour') }))
      expect(d.discard).not.toHaveBeenCalled()
    })
    it.each([[[...VOLUMES, 'one_more', 'and_another']], [['one_more', 'and_another']]])('the backup has volumes it lacks (%j): nothing is loaded, and it is removed', async volumes => {
      d.restic.volumesIn.mockResolvedValue(volumes)
      expect((await caught(asNew())).message).toMatch(/one_more, and_another/)
      expect(loaded()).toEqual([])
      expect(d.down).not.toHaveBeenCalled()
      expect(d.discard.mock.calls).toEqual([[NEW]])
      expect(last()).toMatchObject({ as: NEW, result: 'failed', message: expect.stringContaining('one_more') })
    })
    it.each<[string, () => unknown]>([
      ['taking it down', () => d.down.mockRejectedValue(new Error('reason X'))],
      ['Docker, asked for its volumes,', () => d.volumes.mockRejectedValue(new Error('reason X'))],
      ['a volume', () => d.restic.restoreVolume.mockImplementationOnce(async () => {}).mockRejectedValueOnce(new Error('reason X'))],
      ['letting it go', () => vi.mocked(releaseHold).mockImplementationOnce(() => { throw new Error('reason X') }).mockImplementationOnce(() => { throw new Error('reason X') }).mockImplementationOnce(() => { throw new Error('reason X') })],
    ])('%s fails: the new one is removed', async (_, set) => {
      set()
      const err = caught(asNew())
      await pass(MIN)
      expect((await err).message).toBe('reason X')
      expect(d.discard.mock.calls).toEqual([[NEW]])
      expect(fs.existsSync(dirOf(NEW))).toBe(false)
      expect(fs.existsSync(dirOf(NAME))).toBe(true)
      expect(last()).toMatchObject({ as: NEW, result: 'failed', message: 'reason X' })
    })
    it('it cannot be removed: it stays held, as failed, and that is said', async () => {
      d.restic.restoreVolume.mockRejectedValue(new Error('reason X'))
      d.discard.mockRejectedValue(new Error('in use'))
      expect((await caught(asNew())).message).toMatch(/reason X.*delete it/)
      expect(holdOf(NEW)).toMatchObject({ reason: 'restore', failed: 'reason X' })
    })
    it('it is given up after 12 hours, and removed', async () => {
      d.restic.restoreVolume.mockImplementation(endless)
      const err = caught(asNew())
      await reached(d.restic.restoreVolume)
      await pass(12 * HOUR)
      expect((await err).message).toContain('12h')
      expect(d.discard).toHaveBeenCalledTimes(1)
    })
    it('what still loads it keeps it from being removed: its owner does that', async () => {
      let end!: () => void
      d.restic.restoreVolume.mockImplementation(() => new Promise(r => { end = r }))
      const err = caught(asNew())
      await reached(d.restic.restoreVolume)
      await pass(12 * HOUR + 2 * MIN)
      expect((await err).message).toMatch(/12h.*delete it/)
      expect(d.discard).not.toHaveBeenCalled()
      expect(holdOf(NEW)).toMatchObject({ reason: 'restore', failed: expect.any(String) })
      const gone = deleted(NEW)
      await pass(MIN)
      expect(log).not.toContain('deleted')
      end()
      await gone
    })
    it('Purgatorium is stopped meanwhile: it stays held, as failed', async () => {
      d.restic.restoreVolume.mockImplementation(endless)
      const job = caught(asNew())
      await reached(d.restic.restoreVolume)
      expect(await recoverHolds([NEW])).toEqual([])
      expect(holdOf(NEW)).toMatchObject({ reason: 'restore', failed: expect.any(String) })
      await cancelBackup(NEW)
      await job
    })
    it('its owner deletes it meanwhile: that ends it, and removes it', async () => {
      d.restic.restoreVolume.mockImplementation(endless)
      const job = caught(asNew())
      await reached(d.restic.restoreVolume)
      await deleted(NEW)
      expect((await job).message).toContain('deleted')
      expect(d.discard).not.toHaveBeenCalled()
    })
    // The web's create is not the executor's job: a delete meanwhile ends the job at once; what the create makes after
    // that stays held and failed, for its owner to delete, and is never discarded unasked
    it.each([MIN / 2, 2 * MIN])('also while the web makes it (%d ms more): the job ends, what is made stays held and failed', async ms => {
      let end!: () => void
      d.create.mockImplementationOnce(() => new Promise(r => { end = () => { make(NEW); r(Response.json({ name: NEW }, { status: 201 })) } }))
      const job = caught(asNew())
      await reached(d.create)
      const gone = deleted(NEW)
      await pass(ms)
      await gone
      expect((await job).message).toContain('deleted')
      end()
      await vi.waitFor(() => expect(holdOf(NEW)).toMatchObject({ reason: 'restore', failed: expect.stringContaining('deleted') }))
      expect(loaded()).toEqual([])
      expect(d.discard).not.toHaveBeenCalled()
    })
    it('with backups off on this server: nothing', async () => {
      await expect(restoreAsNew({ backupId: id, entryId: snap(1) }, 'new', OWNER)).rejects.toThrow('Backups are off')
      expect(fs.existsSync(dirOf(NEW))).toBe(false)
      expect(last()).toMatchObject({ as: NEW, result: 'failed', message: expect.stringContaining('Backups are off') })
    })
    it('something is done with that name already', async () => {
      let end!: () => void
      d.create.mockImplementationOnce(() => new Promise(r => { end = () => { make(NEW); r(Response.json({ name: NEW }, { status: 201 })) } }))
      const first = asNew()
      await reached(d.create)
      await expect(asNew()).rejects.toBeInstanceOf(BusyError)
      expect(last()).toMatchObject({ as: NEW, result: 'failed', message: expect.stringContaining('already') })
      end()
      await first
    })
    it("a deleted sandbox's: with its record", async () => {
      recordDeleted({ backupId: 'old', name: 'p9m-old', owner: OWNER, runtime: 'sysbox', deletedAt: AT, backups: [entry(9)] })
      snapshots = []
      await caught(asNew('new', OWNER, { backupId: 'old', entryId: snap(9) }))
      expect(deletedSandboxes()[0].lastRestore).toMatchObject({ as: NEW, result: 'failed' })
    })
  })
})

describe('imageRefusal', () => {
  const fox = (tag: string) => `ghcr.io/csakaszamok/foxglove:${tag}`
  // The kind is the whole suffix: a sysbox-vm disk is not a sysbox sandbox's, nor one of a runtime ending in -vm
  it.each([['0.14.0-sysbox-vm', '0.14.1-vm'], ['0.14.0-sysbox-vm', '0.14.1-sysbox'], ['0.13.0-sysbox', '0.14.0-sysbox-vm']])('%s on %s: refused', (then, now) => {
    expect(imageRefusal(fox(then), fox(now))).toMatch(/cannot be used with/)
  })
  it('0.14.0-sysbox-vm on 0.14.1-sysbox-vm: fine', () => expect(imageRefusal(fox('0.14.0-sysbox-vm'), fox('0.14.1-sysbox-vm'))).toBeNull())
  it.each(['0.13.0-sysbox', '0.12.9-sysbox', '0.2.14-sysbox'])('%s on 0.13.0-sysbox: fine', tag => {
    expect(imageRefusal(fox(tag), fox('0.13.0-sysbox'))).toBeNull()
  })
  it.each(['0.13.1-sysbox', '0.14.0-sysbox', '1.0.0-sysbox'])('%s on 0.13.0-sysbox: refused, naming the version', tag => {
    expect(imageRefusal(fox(tag), fox('0.13.0-sysbox'))).toContain(tag.split('-')[0])
  })
  it.each([['0.12.0-kata', '0.13.0-sysbox'], ['0.13.0-dind', '0.13.0-sysbox'], ['latest', '0.13.0-sysbox'], ['0.12.0-sysbox', 'latest']])('%s on %s: refused', (backup, here) => {
    expect(imageRefusal(fox(backup), fox(here))).toContain(fox(backup))
  })
  it('the same one from another registry: fine', () => {
    expect(imageRefusal('registry.example/foxglove:0.13.0-sysbox', fox('0.13.0-sysbox'))).toBeNull()
  })
  it("a runtime of one's own: the same image only", () => {
    expect(imageRefusal('docker:27-dind', 'docker:27-dind')).toBeNull()
    expect(imageRefusal('docker:27-dind', 'docker:28-dind')).not.toBeNull()
    expect(imageRefusal(fox('0.13.0-sysbox'), null)).not.toBeNull()
  })
})
