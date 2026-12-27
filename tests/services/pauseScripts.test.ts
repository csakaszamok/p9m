import { spawn } from 'node:child_process'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { fakeWeb, scriptLogin } from '../helpers/fakeWeb'
import { ROOT } from '../helpers/importGraph'

// The launchers (p9m stop, start, status, password) read what these print

let asked: string[]
let answers: Record<string, [number, unknown]>
let env: NodeJS.ProcessEnv
const closers: Array<() => Promise<void>> = []
beforeEach(async () => {
  asked = []; answers = {}
  const web = await fakeWeb(req => { asked.push(`${req.method} ${req.url}`); return answers[`${req.method} ${req.url}`] ?? [404, { error: 'not here' }] })
  const login = await scriptLogin()
  closers.push(web.close, login.close)
  env = { ...process.env, P9M_WEB_SOCKET: web.socket, P9M_LOGIN_SCRIPTS_SOCKET: login.socket }
})
afterEach(async () => { while (closers.length) await closers.pop()!() })
const run = (script: string, ...args: string[]) => new Promise<{ code: number | null; out: string; err: string }>(resolve => {
  const p = spawn(process.execPath, [path.join(ROOT, 'scripts', script), ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = '', err = ''
  p.stdout.on('data', d => { out += d }); p.stderr.on('data', d => { err += d })
  p.on('close', code => resolve({ code, out, err }))
})

describe('pause.mjs', () => {
  it('stop: how many sleep now, and each that does not', async () => {
    answers['POST /pause'] = [200, { paused: ['p9m-a', 'p9m-b'], failed: ['p9m-c', 'p9m-d'] }]
    expect(await run('pause.mjs', 'stop')).toEqual({ code: 0, out: 'PAUSED=2\nFAILED=p9m-c\nFAILED=p9m-d\n', err: '' })
    expect(asked).toEqual(['POST /pause'])
  })
  it('start: how many were woken, and each that was not', async () => {
    answers['POST /resume'] = [200, { started: ['p9m-a'], failed: ['p9m-c'] }]
    expect(await run('pause.mjs', 'start')).toEqual({ code: 0, out: 'RESUMED=1\nFAILED=p9m-c\n', err: '' })
  })
  it('count: those that run and those that sleep, one being made is neither', async () => {
    answers['GET /sandboxes'] = [200, ['running', 'running', 'exited', 'deep_sleep', 'creating'].map((status, i) => ({ name: `p9m-${i}`, status }))]
    expect(await run('pause.mjs', 'count')).toEqual({ code: 0, out: 'RUNNING=2\nASLEEP=2\n', err: '' })
    expect(asked).toEqual(['GET /sandboxes'])
  })
  it('refused: one line on stderr, nothing on stdout, exit code 1', async () => {
    answers['POST /pause'] = [500, { error: 'no space left on device' }]
    expect(await run('pause.mjs', 'stop')).toEqual({ code: 1, out: '', err: 'pause: no space left on device\n' })
  })
  it('an error without words: where to look', async () => {
    answers['POST /pause'] = [500, null]
    expect(await run('pause.mjs', 'stop')).toEqual({ code: 1, out: '', err: 'pause: Purgatorium answered 500: docker compose logs p9m p9m-executor says why\n' })
  })
  it('anything else asked of it: how it is used, exit code 2, and nothing is done', async () => {
    for (const args of [[], ['pause'], ['stop', 'now']]) {
      const r = await run('pause.mjs', ...args)
      expect([r.code, r.out], args.join(' ')).toEqual([2, ''])
      expect(r.err).toMatch(/^Usage: .*pause\.mjs stop\|start\|count\n$/)
    }
    expect(asked).toEqual([])
  })
})

describe('sign-out-all.mjs', () => {
  it('says that it is done', async () => {
    answers['POST /users/sign-out-all'] = [200, { at: 1 }]
    expect(await run('sign-out-all.mjs')).toEqual({ code: 0, out: 'Everyone is signed out of Purgatorium, the Hub and the apps.\n', err: '' })
    expect(asked).toEqual(['POST /users/sign-out-all'])
  })
  it('not done, or not for the apps: one line on stderr, exit code 1', async () => {
    answers['POST /users/sign-out-all'] = [500, { error: 'Everyone is signed out, but for the apps this could not be saved' }]
    expect(await run('sign-out-all.mjs')).toEqual({ code: 1, out: '', err: 'sign-out-all: Everyone is signed out, but for the apps this could not be saved\n' })
  })
})

describe('certificates.mjs', () => {
  it('off: the switch, and nothing else', async () => {
    answers['PUT /certificates/required'] = [200, { required: false }]
    expect(await run('certificates.mjs', 'off')).toEqual({ code: 0, out: 'The server no longer asks for a certificate. Turn it on again on its mTLS certificates page.\n', err: '' })
    expect(asked).toEqual(['PUT /certificates/required'])
  })
  it('anything else, or a refusal: one line on stderr, exit code 1', async () => {
    for (const args of [[], ['on'], ['off', 'x']]) expect(await run('certificates.mjs', ...args)).toEqual({ code: 1, out: '', err: 'certificates: usage: certificates.mjs off\n' })
    expect(asked).toEqual([])
    answers['PUT /certificates/required'] = [500, { error: 'Certificate store unreadable' }]
    expect(await run('certificates.mjs', 'off')).toEqual({ code: 1, out: '', err: 'certificates: Certificate store unreadable\n' })
  })
})
