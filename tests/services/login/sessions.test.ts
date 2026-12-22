import { describe, it, expect, beforeEach, vi } from 'vitest'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { checkSessions, endHubSession, hubSessionIsVoid, sessionIsVoid, voidAll, voidSession } from '../../../services/login/sessions'
import { createHubSession, createSession, readHubSession, readSession, renewedSession, SESSION_MAX_AGE, signValue, signedSession } from '../../../services/session'

const T = 1_800_000_000_000
const S = T / 1000
const DAY = 86_400_000
let env: NodeJS.ProcessEnv
const file = () => path.join(env.LOGIN_DATA_DIR!, 'sessions.json')
const stored = () => JSON.parse(fs.readFileSync(file(), 'utf8'))
const isVoid = (value: string, now = T) => sessionIsVoid(signedSession(value, now, env)!, env)

beforeEach(() => {
  env = { SESSION_SECRET: 'the-sessions-test-secret', LOGIN_DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'login-sessions-')) }
  vi.stubEnv('SESSION_SECRET', env.SESSION_SECRET!) // the web's readSession
})

describe("a session's id", () => {
  it('is its own for each sign-in, with the time it was made', () => {
    const [a, b] = [createSession('ann@x.test', 'user', T, env), createSession('ann@x.test', 'user', T, env)].map(v => signedSession(v, T, env)!)
    expect(a.id).toMatch(/^[0-9a-f]{32}$/)
    expect(a.id).not.toBe(b.id)
    expect(a.iat).toBe(T)
  })

  it('from before the upgrade: worked out of what a renewal does not change', () => {
    const exp = S + 86_400
    const s = signedSession(signValue({ sub: 'ann@x.test', role: 'user', exp, seen: S - 100 }, env), T, env)!
    expect(s.id).toBe(`old:${crypto.createHash('sha256').update(JSON.stringify(['ann@x.test', 'user', exp])).digest('hex')}`)
    expect(s.iat).toBe((exp - SESSION_MAX_AGE) * 1000)
    expect(signedSession(signValue({ sub: 'ann@x.test', role: 'user', exp, seen: S }, env), T, env)!.id).toBe(s.id)
    expect(signedSession(signValue({ sub: 'ann@x.test', role: 'admin', exp, seen: S }, env), T, env)!.id).not.toBe(s.id)
  })

  it.each(['new', 'old'])('stays through renewals, and so does the time it was made (%s)', kind => {
    const first = kind === 'new' ? createSession('ann@x.test', 'user', T, env) : signValue({ sub: 'ann@x.test', role: 'user', exp: S + 86_400, seen: S }, env)
    const again = renewedSession(renewedSession(first, T + 60_000, env)!, T + 120_000, env)!
    const [a, b] = [first, again].map(v => signedSession(v, T, env)!)
    expect(again).not.toBe(first)
    expect([b.id, b.iat, b.exp]).toEqual([a.id, a.iat, a.exp])
  })

  it('is not in what the web reads of a session', () => {
    expect(readSession(createSession('ann@x.test', 'user', T, env), T, env)).toEqual({ sub: 'ann@x.test', role: 'user', exp: S + SESSION_MAX_AGE, seen: S })
  })
})

describe('signing out', () => {
  it('voids that session alone, in a file only its owner reads', () => {
    const mine = createSession('Ann@x.test', 'user', T, env), other = createSession('Ann@x.test', 'user', T, env)
    expect(voidSession(mine, T, env)).toBe('Ann@x.test')
    expect([isVoid(mine), isVoid(other)]).toEqual([true, false])
    expect(stored()).toEqual({ before: 0, voided: { [signedSession(mine, T, env)!.id]: S + SESSION_MAX_AGE }, signedOut: { 'ann@x.test': T } })
    if (process.platform !== 'win32') expect(fs.statSync(file()).mode & 0o777).toBe(0o600)
    expect(fs.readdirSync(env.LOGIN_DATA_DIR!)).toEqual(['sessions.json'])
  })

  it('works on a session past its idle time, not on one that is no session, forged, over or void already', () => {
    const idle = createSession('ann@x.test', 'user', T - 2 * 3_600_000, env)
    expect(readSession(idle, T, env)).toBeNull()
    expect(voidSession(idle, T, env)).toBe('ann@x.test')
    const before = fs.readFileSync(file(), 'utf8')
    for (const v of [idle, 'x.y', '', createSession('ann@x.test', 'user', T, { SESSION_SECRET: 'another' }), createSession('ann@x.test', 'user', T - 8 * DAY, env), createHubSession('ann@x.test', null, T, env)]) {
      expect(voidSession(v, T + 1, env)).toBeNull()
    }
    expect(fs.readFileSync(file(), 'utf8')).toBe(before)
  })

  it('keeps a void session until its own end, a sign-out for as long as a cookie lives', () => {
    const a = createSession('ann@x.test', 'user', T, env), b = createSession('bob@x.test', 'user', T + 6 * DAY, env)
    voidSession(a, T + DAY, env)
    voidSession(b, T + 7 * DAY - 1000, env)
    expect(Object.keys(stored().voided)).toHaveLength(2)
    voidSession(createSession('cat@x.test', 'user', T + 7 * DAY, env), T + 7 * DAY, env)
    expect(Object.keys(stored().voided)).toHaveLength(2)
    expect(Object.keys(stored().signedOut)).toEqual(['ann@x.test', 'bob@x.test', 'cat@x.test'])
    voidSession(createSession('cat@x.test', 'user', T + 9 * DAY, env), T + 9 * DAY, env)
    expect(Object.keys(stored().signedOut)).toEqual(['bob@x.test', 'cat@x.test'])
  })

  it('ends the Hub cookies the user had, not one made after, nor anyone else\'s', () => {
    const hub = (sub: string, at: number) => readHubSession(createHubSession(sub, null, at, env), at, env)!
    voidSession(createSession('Ann@x.test', 'user', T, env), T, env)
    expect(hubSessionIsVoid(hub('ann@x.test', T - 1), env)).toBe(true)
    expect(hubSessionIsVoid(hub('ann@x.test', T + 1), env)).toBe(false)
    expect(hubSessionIsVoid(hub('bob@x.test', T - 1), env)).toBe(false)
  })

  it('of the Hub: its cookies end, a Purgatorium session stays', () => {
    const session = createSession('ann@x.test', 'user', T, env), hub = createHubSession('ann@x.test', null, T, env)
    expect(endHubSession(session, T, env)).toBeNull()
    expect(endHubSession(hub, T + 5, env)).toBe('ann@x.test')
    expect(hubSessionIsVoid(readHubSession(hub, T + 5, env)!, env)).toBe(true)
    expect(endHubSession(hub, T + 9, env)).toBeNull()
    expect(isVoid(session)).toBe(false)
  })
})

describe('sign everyone out', () => {
  it('voids every session and Hub cookie made until then, old ones too; one made after is good', () => {
    const old = signValue({ sub: 'ann@x.test', role: 'user', exp: S + 86_400, seen: S }, env)
    const hub = readHubSession(createHubSession('ann@x.test', null, T, env), T, env)!
    const before = createSession('ann@x.test', 'user', T, env)
    voidAll(T, env)
    expect([isVoid(old), isVoid(before), hubSessionIsVoid(hub, env)]).toEqual([true, true, true])
    expect(isVoid(createSession('ann@x.test', 'user', T + 1, env), T + 1)).toBe(false)
  })

  it('a renewal does not carry a session over it', () => {
    const v = createSession('ann@x.test', 'user', T, env)
    voidAll(T + 10, env)
    expect(isVoid(renewedSession(v, T + 20, env)!, T + 20)).toBe(true)
  })

  it('never goes back, and keeps what single sign-outs wrote', () => {
    voidSession(createSession('ann@x.test', 'user', T, env), T, env)
    voidAll(T, env)
    voidAll(T - 5000, env)
    expect(stored()).toMatchObject({ before: T, signedOut: { 'ann@x.test': T } })
    expect(Object.keys(stored().voided)).toHaveLength(1)
  })
})

describe('sessions.json', () => {
  it('missing: nobody has signed out', () => {
    expect(() => checkSessions(env)).not.toThrow()
    expect(isVoid(createSession('ann@x.test', 'user', T, env))).toBe(false)
    expect(fs.existsSync(file())).toBe(false)
  })

  it.each(['', 'nope', 'null', '[]', '{}', '{"before":"1","voided":{},"signedOut":{}}', '{"before":0,"voided":{"a":"x"},"signedOut":{}}', '{"before":0,"voided":{},"signedOut":[]}'])('unreadable (%s): an error with its name, not its text, and it is left as it is', text => {
    const v = createSession('ann@x.test', 'user', T, env)
    fs.writeFileSync(file(), text)
    expect(() => checkSessions(env)).toThrow(/sessions\.json/)
    expect(() => isVoid(v)).toThrow(/sessions\.json/)
    expect(() => voidSession(v, T, env)).toThrow(/sessions\.json/)
    expect(() => voidAll(T, env)).toThrow(/sessions\.json/)
    expect(fs.readFileSync(file(), 'utf8')).toBe(text)
  })

  it('there, but not to be opened as a file: an error too', () => {
    fs.mkdirSync(file())
    expect(() => checkSessions(env)).toThrow(/sessions\.json/)
  })
})
