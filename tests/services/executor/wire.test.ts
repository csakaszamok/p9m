import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { describe, it, expect, vi } from 'vitest'
import { RefusedError } from '../../../services/backup/access'
import { BusyError, TooLateError } from '../../../services/backup/errors'
import { QuietTimeoutError } from '../../../services/backup/quiet'
import { ResticError } from '../../../services/backup/restic'
import { EgressError } from '../../../services/egress/rules'
import { ExecutorError } from '../../../services/executor/errors'
import { InnerError } from '../../../services/inner/carry'
import type { OpName } from '../../../services/executor/ops'
import { CleaningUpError } from '../../../services/executor/removals'
import type { Caller } from '../../../services/executor/types'
import { decodeSystem, encodeCaller, ERROR_CLASSES, fromWireError, keepsBack, OP_SCHEMAS, principalCheck, toWireError, type WireError } from '../../../services/executor/wire'
import { HeldError } from '../../../services/hold'
import { MountError } from '../../../services/hostMounts'
import { LockedError } from '../../../services/lock'
import { NO_DOCKER } from '../../../services/noDocker'

/** What the server sends, as the client reads it back */
const across = (err: unknown) => fromWireError(JSON.parse(JSON.stringify(toWireError(err))) as WireError)

describe('errors across the wire', () => {
  const cases: Array<[keyof typeof ERROR_CLASSES, Error]> = [
    ['HeldError', new HeldError('p9m-a', { reason: 'backup', since: '2026-12-21T00:00:00Z' } as never)],
    ['LockedError', new LockedError('p9m-a', { by: 'x', role: 'admin', at: '2026-12-21T00:00:00Z' } as never)],
    ['RefusedError', new RefusedError('CONSENT_REQUIRED', 'the owner has not allowed it', 'https://p9m.test/x')],
    ['TooLateError', new TooLateError('too late to stop it')],
    ['EgressError', new EgressError(422, 'bad rule', { field: 'host', max: 3 })],
    ['MountError', new MountError('not under a mount root', 403)],
    ['BusyError', new BusyError('a restore runs')],
    ['ExecutorError', new ExecutorError(403, 'system: wake may not sandbox.remove')],
    ['CleaningUpError', new CleaningUpError('p9m-a')],
    ['QuietTimeoutError', new QuietTimeoutError('p9m-a')],
    ['ResticError', new ResticError('locked', 'repository is locked')],
    ['InnerError', new InnerError('timeout', 'p9m-a')],
  ]

  it('every registered error class survives the wire', () => {
    expect(cases.map(([n]) => n).sort()).toEqual(Object.keys(ERROR_CLASSES).sort())
    for (const [cls, err] of cases) {
      const back = across(err) as Error & Record<string, unknown>
      expect(back, cls).toBeInstanceOf(ERROR_CLASSES[cls])
      expect(back.message, cls).toBe(err.message)
      expect(back.name, cls).toBe(cls)
      const own = err as Error & Record<string, unknown>
      expect(back.code, cls).toBe(own.code)
      for (const k of Object.keys(own)) if (k !== 'stack' && k !== 'name') expect(back[k], `${cls}.${k}`).toEqual(own[k])
    }
  })

  it('answers with the status the routes expect', () => {
    const status = (e: unknown) => toWireError(e).status
    expect(status(cases[0][1])).toBe(409)
    expect(status(cases[1][1])).toBe(409)
    expect([status(new InnerError('no web', 'p9m-a')), status(new InnerError('refused', 'p9m-a')), status(new InnerError('full', 'p9m-a'))]).toEqual([503, 502, 502])
    expect(status(new BusyError('x'))).toBe(409)
    expect(status(new CleaningUpError('p9m-a'))).toBe(409)
    expect(status(new ExecutorError(403, 'x'))).toBe(403)
    expect(status(new Error('Sandbox not found: p9m-x'))).toBe(404)
    expect(status(new Error(NO_DOCKER))).toBe(409)
    expect(status(new Error('boom'))).toBe(500)
  })

  it('a not found keeps its message, and coded plain errors their code and fields', () => {
    const nf = across(new Error('Sandbox not found: p9m-x'))
    expect(nf.message).toBe('Sandbox not found: p9m-x')
    expect(nf).toBeInstanceOf(Error)
    const limit = across(Object.assign(new Error('over your limit'), { code: 'LIMIT', refusal: { reason: 'running', max: 2 } })) as Error & { code: string; refusal: unknown }
    expect(limit.code).toBe('LIMIT')
    expect(limit.refusal).toEqual({ reason: 'running', max: 2 })
    const missing = across(Object.assign(new Error('no such container'), { statusCode: 404 })) as Error & { statusCode: number }
    expect(missing.statusCode).toBe(404)
  })

  it('an unknown name is a plain Error; what is not plain data stays behind', () => {
    const back = fromWireError({ name: 'Object', message: 'x', status: 500, fields: { constructor: 1 } as never })
    expect(Object.getPrototypeOf(back)).toBe(Error.prototype)
    const w = toWireError(Object.assign(new Error('x'), { cause: new Error('inner'), fn: () => 1, big: 'y'.repeat(20_000) }))
    expect(w.fields).toBeUndefined()
    expect(toWireError('just a string')).toEqual({ name: 'Error', message: 'just a string', status: 500 })
  })
})

describe('an error of none of our classes tells the web no path of the host, no command line and no stack', () => {
  const text = (err: unknown) => JSON.stringify(toWireError(err))
  it('a real command that fails: what it said, not how it was called, nor the rest of what it wrote', async () => {
    const err = await promisify(execFile)(process.execPath, ['-e', 'console.log("OUT"); console.error("no space left on device"); process.exit(3)', '--', '--password=s3cret']).catch((e: unknown) => e)
    expect((err as { cmd: string }).cmd).toContain('s3cret')
    expect(toWireError(err)).toEqual({ name: 'Error', message: 'no space left on device', status: 500 })
    expect(keepsBack(err)).toBe(true)
  })
  it('one that said nothing, and one of several lines without its cmd', () => {
    expect(toWireError(Object.assign(new Error('Command failed: docker run -e A=s3cret'), { cmd: 'docker run -e A=s3cret', stderr: '' })).message).toBe("a command failed without a word: see p9m-executor's log")
    expect(toWireError(new Error('Command failed: docker compose -f /srv/x up\nno such image')).message).toBe('no such image')
  })
  it('a real file that is not there: its name and its code, not its folder', () => {
    const file = path.join(os.tmpdir(), 'p9m-none', 'egress.json')
    let err: unknown
    try { fs.readFileSync(file) } catch (e) { err = e }
    expect(toWireError(err)).toEqual({ name: 'Error', message: "ENOENT: no such file or directory, open 'egress.json'", status: 500, code: 'ENOENT' })
  })
  it("Docker's own words stay, without the host's folders; its status too", () => {
    vi.stubEnv('HOST_SANDBOXES_DIR', '/data/boxes/')
    const said = 'mount /data/boxes/ann/p9m-a:/var/lib/docker/volumes/p9m-a_docker_data/_data/x: no such file, see /home/ann/p9m/opt/sandboxes/ann'
    const err = Object.assign(new Error(`(HTTP code 500) server error - ${said} `), { statusCode: 500, reason: 'server error', json: { message: said } })
    expect(toWireError(err)).toEqual({ name: 'Error', statusCode: 500, status: 500, message: '(HTTP code 500) server error - mount opt/sandboxes/ann/p9m-a:volume p9m-a_docker_data/x: no such file, see opt/sandboxes/ann ' })
    vi.unstubAllEnvs()
  })
  it('a message of a megabyte takes no time', () => {
    const start = performance.now()
    toWireError(new Error('/'.repeat(1_000_000)))
    toWireError(new Error('/volumes/x'.repeat(100_000)))
    expect(performance.now() - start).toBeLessThan(2000)
  })
  it('no stack, no cause, and the words kept for the log stay behind', () => {
    const err = Object.assign(new Error('other sandboxes', { cause: new Error('/srv/inner') }), { log: 'p9m-of-somebody-else' })
    expect(text(err)).toBe('{"name":"Error","message":"other sandboxes","status":500}')
  })
  it('a message of ours is as it was, a path in a sandbox too', () => {
    for (const m of ['No such folder: /root/project', 'Only /root/a and /opt/sandboxes-x can be used', 'over your limit']) {
      expect([toWireError(new Error(m)).message, keepsBack(new Error(m))]).toEqual([m, false])
    }
  })
})

describe("a system task's header", () => {
  const sys: Caller = { sub: 'system', role: 'system', via: 'system', task: 'wake' }
  it('round-trips', () => {
    expect(decodeSystem(encodeCaller(sys))).toEqual(sys)
  })
  it('names nobody else: whoever has another role needs a proof', () => {
    for (const c of [{ sub: 'admin', role: 'admin', via: 'admin-token' }, { sub: 'a@x.test', role: 'user', via: 'session' }, { ...sys, role: 'System' }, { ...sys, role: undefined }, null, [], 'system']) expect(decodeSystem(JSON.stringify(c))).toBeNull()
  })
  it('refuses what only looks like one, naming the rule only', () => {
    expect(decodeSystem('not json')).toEqual({ rule: 'principal: not JSON' })
    expect(decodeSystem(JSON.stringify({ ...sys, task: 'root' }))).toEqual({ rule: 'principal.task: not one of what it may be' })
    expect(decodeSystem(JSON.stringify({ ...sys, sub: 'admin' }))).toEqual({ rule: 'principal.sub: not one of what it may be' })
    expect(decodeSystem(JSON.stringify({ ...sys, creator: [] }))).toEqual({ rule: 'principal: an unknown key' })
  })
})

describe('what a proof must say', () => {
  const check = (v: unknown) => { const r = principalCheck(v, 'principal'); return r.ok || r.rule }
  it('a creator token with 1000 names, and the admin', () => {
    expect(check({ sub: 'a@x.test', role: 'user', via: 'token', tokenId: 'tok_1', creator: Array.from({ length: 1000 }, (_, i) => `p9m-${'a'.repeat(60)}-${i}`) })).toBe(true)
    expect(check({ sub: 'admin', role: 'admin', via: 'admin-token' })).toBe(true)
  })
  it('refuses what is no user or admin, naming the rule only', () => {
    expect(check({ sub: 'a', role: 'root', via: 'token' })).toBe('principal.role: not one of what it may be')
    expect(check({ sub: 'system', role: 'system', via: 'system', task: 'wake' })).toBe('principal: an unknown key')
    expect(check({ sub: 'a', role: 'user', via: 'token', extra: 1 })).toBe('principal: an unknown key')
    expect(check({ sub: 'a', role: 'user', via: 'token', sandbox: '../x' })).toBe('principal.sandbox: not of its form')
    expect(check({ sub: 'a\n', role: 'user', via: 'session' })).toBe('principal.sub: not of its form')
  })
})

describe('what each operation takes', () => {
  const check = (op: OpName, v: unknown) => OP_SCHEMAS[op](v, 'args')

  it('refuses an unknown key', () => {
    expect(check('sandbox.start', { name: 'p9m-a', cmd: ['sh'] })).toEqual({ ok: false, rule: 'args: an unknown key' })
  })

  it('refuses a backup entry that could be an option', () => {
    const r = check('backup.restore', { of: { sandbox: 'p9m-a' }, entryId: '--option=x', way: { how: 'restore_in_place', typed: null } })
    expect(r).toEqual({ ok: false, rule: 'args.entryId: not of its form' })
    expect(check('backup.restore', { of: { sandbox: 'p9m-a' }, entryId: 'a'.repeat(64), way: { how: 'restore_as_new' } }).ok).toBe(true)
    expect(check('backup.restore', { of: { backupId: '11111111-1111-4111-8111-111111111111' }, entryId: 'a'.repeat(64), way: { how: 'restore_as_new', underOldName: true } }).ok).toBe(true)
    for (const way of [{ how: 'restore_as_new', name: 'b' }, { how: 'restore_as_new', underOldName: 'b' }, { how: 'restore_as_new', underOldName: false }]) expect(check('backup.restore', { of: { sandbox: 'p9m-a' }, entryId: 'a'.repeat(64), way }).ok, JSON.stringify(way)).toBe(false)
  })

  it('refuses a path longer than 4096', () => {
    expect(check('files.list', { name: 'p9m-a', path: '/'.repeat(4097) })).toEqual({ ok: false, rule: 'args.path: longer than 4096' })
    expect(check('files.list', { name: 'p9m-a', path: '/root/x' }).ok).toBe(true)
  })

  it('refuses a name not of a sandbox, a missing key, a wrong type', () => {
    expect(check('sandbox.stop', { name: 'P9M A' })).toEqual({ ok: false, rule: 'args.name: not of its form' })
    expect(check('sandbox.remove', { name: 'p9m-a' })).toEqual({ ok: false, rule: 'args.archive: missing' })
    expect(check('sandbox.setDiskLimit', { name: 'p9m-a', bytes: '1' })).toEqual({ ok: false, rule: 'args.bytes: not a whole number' })
    expect(check('host.webNetworks', { x: 1 })).toEqual({ ok: false, rule: 'args: an unknown key' })
    expect(check('sandbox.stop', ['p9m-a'])).toEqual({ ok: false, rule: 'args: not an object' })
  })

  it('a union takes exactly one of its kinds', () => {
    expect(check('egress.change', { name: 'p9m-a', change: { expire: true } }).ok).toBe(true)
    expect(check('egress.change', { name: 'p9m-a', change: { allow: { host: 'x' }, remove: {} } })).toEqual({ ok: false, rule: 'args.change: not exactly one of its keys' })
    expect(check('egress.ping', { name: 'p9m-a', set: { flush: false } })).toEqual({ ok: false, rule: 'args.set.flush: not one of what it may be' })
    expect(check('backup.restore', { of: { sandbox: 'p9m-a' }, entryId: 'a'.repeat(64), way: { how: 'other' } })).toEqual({ ok: false, rule: 'args.way.how: not one of what it may be' })
  })

  it('who it is, or whose keys, is not said in the arguments', () => {
    expect(check('sandbox.lock', { name: 'p9m-a', by: 'a@x.test', role: 'admin' }).ok).toBe(false)
    expect(check('copyConsent.set', { name: 'p9m-a', grant: { by: 'a@x.test' } }).ok).toBe(false)
    expect(check('sandbox.setAuthorizedKeys', { name: 'p9m-a', ownerKeys: ['ssh-ed25519 AAAA a'] }).ok).toBe(false)
    for (const more of [{ by: 'a@x.test' }, { via: 'own' }, { mustConsent: false }, { record: { at: '1', by: 'admin', via: 'own' } }]) expect(check('copyConsent.take', { name: 'p9m-a', ...more }), JSON.stringify(more)).toEqual({ ok: false, rule: 'args: an unknown key' })
    // A copy without the owner's permission says why
    for (const reason of ['', '  ', 'a\nb', true]) expect(check('copyConsent.take', { name: 'p9m-a', reason }).ok, JSON.stringify(reason)).toBe(false)
  })

  it('takes what the web sends today', () => {
    const good: Partial<Record<OpName, unknown>> = {
      'host.info': { want: ['resources', 'runtimes'] },
      'sandbox.create': { rawName: 'a', innerStack: false, owner: 'a@x.test', ownerKeys: '{"owner":"a@x.test","lines":[]}.sig', limits: { cpus: 1.5, memory: 2 ** 30 }, restoreJob: crypto.randomUUID(), mounts: [{ host: '/srv/data', target: '/data', readonly: true }] },
      'sandbox.setLimits': { name: 'p9m-a', limits: { cpus: 2 } },
      'sandbox.setMounts': { name: 'p9m-a', mounts: [{ host: '/srv/data', target: '/data', readonly: true }] },
      'sandbox.setPorts': { name: 'p9m-a', ports: [{ port: 8080, name: 'web', type: 'http', access: 'public' }], reload: true },
      'claudeCode.keys': { name: 'p9m-a', move: { from: 'a', to: 'b' }, liveTokens: ['b'] },
      // A pasted key with a second line: its handler says what is wrong with it
      'sandbox.addExtraKey': { name: 'p9m-a', key: 'ssh-ed25519 AAAA a\nssh-ed25519 AAAA b', ownerKeys: '{}.sig' },
      'copyConsent.set': { name: 'p9m-a', grant: false },
      'copyConsent.take': { name: 'p9m-a', reason: 'left the company', what: 'an export' },
      'backup.setSchedule': { name: 'p9m-a', schedule: { cron: '0 3 * * *', timeZone: 'Europe/Budapest' }, own: true },
      'events.drain': { after: null, max: 100 },
      'audit.event': { event: { action: 'sandbox.start', outcome: 'ok', channel: 'api', actor: { sub: 'a@x.test', role: 'user', via: 'session' }, target: { kind: 'sandbox', name: 'p9m-a' }, detail: { ms: 3 } } },
    }
    for (const [op, v] of Object.entries(good)) expect(check(op as OpName, v), op).toEqual({ ok: true, value: v })
  })

  it('a large rule body is refused, and only optional keys may be left out', () => {
    expect(check('egress.change', { name: 'p9m-a', change: { allow: { host: 'x'.repeat(70_000) } } })).toEqual({ ok: false, rule: 'args.change.allow: larger than 65536 bytes' })
    expect(check('sandbox.start', { name: 'p9m-a' }).ok).toBe(true)
    expect(check('sandbox.start', { name: 'p9m-a', sleep: undefined }).ok).toBe(true)
  })
})

describe('review #2232 follow-ups', () => {
  const across2 = (err: unknown) => fromWireError(JSON.parse(JSON.stringify(toWireError(err))) as WireError)
  it("a big extra is left behind alone: the error's status still crosses", () => {
    const back = across2(new EgressError(422, 'not allowed', { list: 'x'.repeat(20_000) })) as EgressError
    expect(back).toBeInstanceOf(EgressError)
    expect(back.status).toBe(422)
    expect(back.extra).toBeUndefined()
    const small = across2(new EgressError(409, 'taken', { entry: 'a.example' })) as EgressError
    expect([small.status, small.extra]).toEqual([409, { entry: 'a.example' }])
  })
  it("a rule names no key the caller wrote: unknown keys and a record's keys alike", () => {
    expect(OP_SCHEMAS['sandbox.start']({ name: 'p9m-a', 'evil\u0000key': 1 }, 'args')).toEqual({ ok: false, rule: 'args: an unknown key' })
    const r = OP_SCHEMAS['audit.event']({ event: { action: 'backup.restore', outcome: 'ok', channel: 'api', actor: { sub: 'admin' }, detail: { secret_name: { deep: [1] } } } }, 'args')
    expect(r.ok).toBe(false)
    expect((r as { rule: string }).rule).not.toContain('secret_name')
  })
})

describe('review #2234: the caller header', () => {
  it('holds only ASCII, which Node takes in a header, and comes back the same, accents and emoji too', async () => {
    const { validateHeaderValue } = await import('node:http')
    for (const sub of ['ann@x.test', 'Kovács.Ödön@példa.hu', 'ő@x.test', '名前@x.test', 'a😀b@x.test']) {
      const c = { sub, role: 'user', via: 'session' } as Caller
      const h = encodeCaller(c)
      expect(h, sub).toMatch(/^[\x20-\x7e]*$/)
      expect(() => validateHeaderValue('x-p9m-principal', h)).not.toThrow()
      expect(JSON.parse(h)).toEqual(c)
    }
  })
})

describe('a path outside what is kept', () => {
  it('crosses as a refusal (400), not a failure', async () => {
    const { PathOutsideError, safePath } = await import('../../../services/sandboxFiles')
    let err: unknown
    try { safePath('../../etc') } catch (e) { err = e }
    expect(err).toBeInstanceOf(PathOutsideError)
    expect(toWireError(err).status).toBe(400)
  })
})
