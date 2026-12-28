import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import yaml from 'js-yaml'
import { DOORS, LOGIN_ONLY } from '../../../services/executor/boundary'
import { REFUSED_HOLD_MS, RETRIES, type SelectDeps } from '../../../services/executor/select'
import { createLoginCore } from '../../../services/login/core'
import { initLogin, login, setLoginForTests } from '../../../services/login/index'
import { NO_GATEWAY, NO_LOGIN, NO_USERS, notRoot, refuseWebUser, refuseWithoutLogin, WEB_USER_ONLY } from '../../../services/login/select'
import { startLoginServer } from '../../../services/login/server'
import { WEB_GID, WEB_UID } from '../../../services/webUser'
import { importGraph, parseImports, ROOT } from '../../helpers/importGraph'
import { testSocket } from '../../helpers/testSocket'

/** Each by its entry in docker-compose.yml: its program, the file that refuses for it, and the setting only this release's compose file has */
const PARTS = {
  web: { service: 'p9m', entry: 'server.ts', required: 'services/login/required.ts', setting: 'P9M_LOGIN_SOCKET', hold: REFUSED_HOLD_MS },
  executor: { service: 'p9m-executor', entry: 'services/executor/run.ts', required: 'services/login/requiredExecutor.ts', setting: 'P9M_LOGIN_KEY', hold: REFUSED_HOLD_MS },
  'p9m-web-data': { service: 'p9m-web-data', entry: 'services/webDataRun.ts', required: 'services/login/requiredOnce.ts', setting: 'P9M_COMPOSE', hold: 0 },
  'p9m-executor-data': { service: 'p9m-executor-data', entry: 'services/executor/moveData.ts', required: 'services/login/requiredOnce.ts', setting: 'P9M_COMPOSE', hold: 0 },
  'p9m-login-data': { service: 'p9m-login-data', entry: 'services/login/moveData.ts', required: 'services/login/requiredOnce.ts', setting: 'P9M_COMPOSE', hold: 0 },
}
type Part = keyof typeof PARTS
const REFUSE_WEB_USER: Part[] = ['web', 'p9m-web-data', 'p9m-executor-data', 'p9m-login-data']
const ONE_SHOTS: Part[] = ['p9m-web-data', 'p9m-executor-data', 'p9m-login-data']
const compose = yaml.load(fs.readFileSync(path.join(ROOT, 'docker-compose.yml'), 'utf8')) as { services: Record<string, { environment?: Record<string, string> }> }

class Exit extends Error { constructor(readonly code: unknown) { super(`exit ${code}`) } }

/** Loads a file as its process does, with these variables and as this user; what it said, how long it waited, and its exit code (null: it goes on) */
async function load(file: string, env: Record<string, string | undefined>, uid = 0): Promise<{ said: string; held: number[]; code: unknown }> {
  vi.resetModules()
  // The web's other setting is there unless a test takes it away
  const all: typeof env = { P9M_GATEWAY_SOCKET: '/run/p9m-gateway/gateway.sock', ...env }
  for (const k of ['P9M_LOGIN_SOCKET', 'P9M_GATEWAY_SOCKET', 'P9M_LOGIN_KEY', 'P9M_COMPOSE', 'WEB_USER', 'SANDBOX_PREFIX', 'TOKEN']) vi.stubEnv(k, all[k])
  const said = vi.spyOn(console, 'error').mockImplementation(() => {})
  const held: number[] = []
  vi.spyOn(Atomics, 'wait').mockImplementation(((_a: unknown, _i: number, _v: number, ms: number) => { held.push(ms); return 'timed-out' }) as never)
  vi.spyOn(process, 'exit').mockImplementation(((code: unknown) => { throw new Exit(code) }) as never)
  // Windows has none
  const getuid = process.getuid
  process.getuid = () => uid
  let code: unknown = null
  try { await import(path.join(ROOT, file)) } catch (err) {
    if (!(err instanceof Exit)) throw err
    code = err.code
  } finally { process.getuid = getuid }
  const text = said.mock.calls.flat().join('\n')
  vi.restoreAllMocks()
  return { said: text, held, code }
}
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.doUnmock('../../../services/webData') })

describe('a docker-compose.yml from before 0.26.0', () => {
  it.each(Object.keys(PARTS) as Part[])('%s without its setting says NO_LOGIN and exits 1', async part => {
    const { required, setting, service, hold } = PARTS[part]
    // The compose file gives it, by a fixed value
    const given = compose.services[service].environment?.[setting]
    expect(given).toMatch(/^[^$]+$/)
    for (const v of [undefined, '']) {
      // An old file has WEB_USER too: what is said is what to do first
      expect(await load(required, { [setting]: v, WEB_USER: '0:0' })).toEqual({ said: `FATAL: ${NO_LOGIN}`, held: hold ? [hold] : [], code: 1 })
    }
    expect(await load(required, { [setting]: given })).toEqual({ said: '', held: [], code: null })
  })

  it('says it in one line: what is missing, what to do, and that nothing was changed', () => {
    expect(NO_LOGIN).not.toContain('\n')
    for (const part of ['0.26.0', 'p9m-login', 'docker-compose.yml', 'docker compose up -d', 'Nothing in data/ was changed']) expect(NO_LOGIN).toContain(part)
  })

  it('the refusal comes before any other module: first import of run.ts, moveData.ts and webDataRun.ts, second of server.ts; it imports nothing but select.ts', () => {
    const firsts = (f: string) => parseImports(fs.readFileSync(path.join(ROOT, f), 'utf8')).slice(0, 2)
    const resolved = (f: string, spec: string | null) => path.posix.join(path.posix.dirname(f), spec!) + '.ts'
    for (const [part, { entry, required }] of Object.entries(PARTS)) {
      const imports = firsts(entry)
      if (part === 'web') expect(imports[0]).toEqual({ spec: './services/executor/required', names: [] })
      const mine = imports[part === 'web' ? 1 : 0]
      expect([resolved(entry, mine.spec), mine.names], part).toEqual([required, []])
      expect([...new Set(importGraph([required]).map(e => e.to).filter(t => !t?.startsWith('pkg:')))].sort(), part).toEqual(['services/executor/select.ts', 'services/login/select.ts'])
    }
    // Its constants and the way it says it are the executor's: the one module of that side besides the doors
    expect(DOORS).toContain('services/executor/select.ts')
  })

  it('p9m-executor-data, which alone has data/executor wherever it is, then looks at which version the data is from; the others wait for it', () => {
    expect(parseImports(fs.readFileSync(path.join(ROOT, 'services/executor/moveData.ts'), 'utf8'))[1]).toEqual({ spec: './requiredVersion', names: [] })
    const waits = (s: string) => (compose.services[s] as { depends_on?: Record<string, unknown> }).depends_on
    const done = { condition: 'service_completed_successfully' }
    expect(waits('p9m-executor-data')).toBeUndefined()
    expect(waits('p9m-login-data')).toEqual({ 'p9m-executor-data': done, 'p9m-engine': done })
    expect(waits('p9m-web-data')).toEqual({ 'p9m-login-data': done })
  })

  it("no module of the web's import graph is the login core", { timeout: 60_000 }, () => {
    const reached = importGraph(['server.ts', 'routes/**']).map(e => e.to)
    expect(reached).toContain('services/login/client.ts')
    expect(LOGIN_ONLY.filter(m => reached.includes(m))).toEqual([])
  })
})

describe('a docker-compose.yml from before p9m-gateway', () => {
  it('the web refuses it, and exits 1: nobody would get to the TCP, SSH and Docker addresses', async () => {
    const given = compose.services.p9m.environment?.P9M_GATEWAY_SOCKET
    expect(given).toBe(compose.services['p9m-gateway'].environment?.P9M_GATEWAY_SOCKET)
    expect(given).toMatch(/^[^$]+$/)
    for (const v of [undefined, '']) expect(await load(PARTS.web.required, { P9M_LOGIN_SOCKET: 'x', P9M_GATEWAY_SOCKET: v })).toEqual({ said: `FATAL: ${NO_GATEWAY}`, held: [REFUSED_HOLD_MS], code: 1 })
    // A still older one: what it lacks first is said first
    expect((await load(PARTS.web.required, { P9M_GATEWAY_SOCKET: '' })).said).toBe(`FATAL: ${NO_LOGIN}`)
  })
  it('says it in one line: what is missing and what to do', () => {
    expect(NO_GATEWAY).not.toContain('\n')
    for (const part of ['p9m-gateway', 'docker-compose.yml', 'docker compose up -d']) expect(NO_GATEWAY).toContain(part)
  })
})

describe("0.26's docker-compose.yml, whose services do not say which of them are root", () => {
  it.each(ONE_SHOTS)('%s refuses it, before WEB_USER, and exits 1', async part => {
    expect(await load(PARTS[part].required, { P9M_COMPOSE: '0.26', WEB_USER: '0:0' })).toEqual({ said: `FATAL: ${NO_USERS}`, held: [], code: 1 })
  })
  it('says it in one line: what is missing, what to do, and that nothing was changed', () => {
    expect(NO_USERS).not.toContain('\n')
    for (const part of ['0.27.0', 'docker-compose.yml', 'docker compose up -d', 'Nothing in data/ was changed']) expect(NO_USERS).toContain(part)
  })
})

describe("this release's docker-compose.yml that lost a one-shot's user line (merged by hand)", () => {
  it.each(ONE_SHOTS)('%s refuses to run as another user than root, names the line, and exits 1', async part => {
    const r = await load(PARTS[part].required, { P9M_COMPOSE: '0.27' }, 10001)
    expect(r).toEqual({ said: `FATAL: ${notRoot(10001)}`, held: [], code: 1 })
    expect(await load(PARTS[part].required, { P9M_COMPOSE: '0.27' }, 0)).toEqual({ said: '', held: [], code: null })
  })
  it('an older file is said first; the services that always run without root are not asked', async () => {
    expect((await load(PARTS['p9m-web-data'].required, { P9M_COMPOSE: '0.26' }, 10001)).said).toBe(`FATAL: ${NO_USERS}`)
    expect(await load(PARTS.web.required, { [PARTS.web.setting]: 'x' }, 10001)).toEqual({ said: '', held: [], code: null })
  })
  it('says it in one line: who it runs as, which line is missing and in which services, and that it changed nothing', () => {
    const said = notRoot(10001)
    expect(said).not.toContain('\n')
    for (const part of ['10001', 'user: "0:0"', 'docker-compose.yml', 'docker compose up -d', 'This service changed nothing']) expect(said).toContain(part)
    // Every service of the shipped file that has the line
    const root = Object.entries(compose.services as Record<string, { user?: string }>).filter(([, s]) => s.user === '0:0').map(([n]) => n)
    expect(root).toEqual(expect.arrayContaining(ONE_SHOTS))
    for (const service of root) expect(said).toContain(service)
  })
})

describe('WEB_USER: the web service always runs without root', () => {
  it.each([['0:0', false], ['1000:1000', false], ['', true], [undefined, true], ['10001:10001', true]])('WEB_USER=%s: starts %s; refused before any file is touched, naming the line to remove', async (v, starts) => {
    for (const part of REFUSE_WEB_USER) {
      const { required, setting, hold } = PARTS[part]
      const r = await load(required, { [setting]: 'x', WEB_USER: v })
      if (starts) { expect(r, part).toEqual({ said: '', held: [], code: null }); continue }
      expect([r.code, r.held], part).toEqual([1, hold ? [hold] : []])
      expect(r.said, part).toMatch(new RegExp(`^FATAL: WEB_USER=${v} .*[Rr]emove the WEB_USER line from \\.env, then docker compose up -d`))
      expect(r.said).not.toContain('\n')
    }
  })
  it('each of them is told it; the executor, which does not care, is not', () => {
    for (const part of REFUSE_WEB_USER) expect(compose.services[PARTS[part].service].environment?.WEB_USER, part).toBe('${WEB_USER:-}')
    expect(compose.services['p9m-executor'].environment).not.toHaveProperty('WEB_USER')
  })
  it('the one it may name is the user the web runs as', () => { expect(WEB_USER_ONLY).toBe(`${WEB_UID}:${WEB_GID}`) })
  it('the functions themselves, with what they do given', () => {
    const did: unknown[] = []
    const deps = { log: (s: string) => did.push(s), hold: (ms: number) => did.push(ms), exit: (c: number) => did.push(`exit ${c}`) }
    refuseWithoutLogin('/run/x', 5, deps); refuseWebUser('', 5, deps)
    expect(did).toEqual([])
    refuseWithoutLogin(undefined, 5, deps)
    expect(did).toEqual([`FATAL: ${NO_LOGIN}`, 5, 'exit 1'])
  })
})

describe('TOKEN: the gate of its own the web service had', () => {
  const { required, setting, hold } = PARTS.web
  it('set: the web does not start without the gate it was meant to have; the log says what to do, never the token', async () => {
    const r = await load(required, { [setting]: 'x', TOKEN: 'a-secret' })
    expect([r.code, r.held]).toEqual([1, [hold]])
    expect(r.said).toMatch(/^FATAL: TOKEN .*Remove TOKEN from the p9m service.*docker compose up -d/)
    expect(r.said).not.toMatch(/a-secret|\n/)
  })
  it.each([undefined, ''])('%s: it starts', async v => {
    expect(await load(required, { [setting]: 'x', TOKEN: v })).toEqual({ said: '', held: [], code: null })
  })
  it('only the web is asked', async () => {
    for (const part of (Object.keys(PARTS) as Part[]).filter(p => p !== 'web')) expect((await load(PARTS[part].required, { [PARTS[part].setting]: 'x', TOKEN: 'a-secret' })).said, part).not.toContain('TOKEN')
  })
})

describe('the one-shots, refused', () => {
  let top: string
  beforeEach(() => { top = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-refused-')) })
  afterEach(() => { fs.rmSync(top, { recursive: true, force: true }) })
  const state = () => (fs.readdirSync(top, { recursive: true }) as string[]).concat('.').sort().map(f => {
    const p = path.join(top, f), s = fs.lstatSync(p)
    return `${f} ${s.uid}:${s.gid} ${s.mode.toString(8)} ${s.ino} ${s.mtimeMs} ${s.ctimeMs} ${s.isFile() ? fs.readFileSync(p, 'utf8') : ''}`
  })

  const NOW = { P9M_COMPOSE: '0.27', WEB_USER: '' }
  /** Data of the version itself: nothing is wrong with it */
  const OWN = (JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { version: string }).version
  const CASES: [Part, string, Record<string, string>, string | null, number?][] = [
    ...ONE_SHOTS.flatMap((p): typeof CASES => [[p, 'an old compose file', {}, null], [p, "0.26's compose file", { ...NOW, P9M_COMPOSE: '0.26' }, null], [p, 'WEB_USER=0:0', { ...NOW, WEB_USER: '0:0' }, null], [p, 'its user line missing', NOW, null, 10001]]),
    ['p9m-executor-data', 'data from before 0.25', NOW, null], ['p9m-executor-data', 'data of a version too old', NOW, '0.1.0'],
    ['p9m-executor-data', 'sandboxes of another SANDBOX_PREFIX', { ...NOW, SANDBOX_PREFIX: 'box' }, OWN],
    ['p9m-executor-data', 'a SANDBOX_PREFIX no name can begin with', { ...NOW, SANDBOX_PREFIX: 'P9M' }, OWN],
    // What it says first: which version to go through, not the prefix
    ['p9m-executor-data', 'both', { ...NOW, SANDBOX_PREFIX: 'box' }, '0.1.0'],
  ]
  it.each(CASES)(
    '%s, %s: names, contents, modes and owners in data/ are as before', async (part, _, env, recorded, uid) => {
      const data = path.join(top, 'data')
      fs.mkdirSync(path.join(data, 'executor'), { recursive: true }); fs.mkdirSync(path.join(data, 'egress'))
      for (const f of ['access-tokens.json', 'ssh-keys.json', 'backup-repositories.json', 'disk-usage.json']) fs.writeFileSync(path.join(data, f), '[]', { mode: 0o600 })
      fs.writeFileSync(path.join(data, 'registry-auth.crt'), 'x')
      if (recorded) fs.writeFileSync(path.join(data, 'executor', 'version.json'), JSON.stringify({ version: recorded }))
      const sandbox = path.join(top, 'sandboxes', 'admin', 'p9m-a')
      fs.mkdirSync(sandbox, { recursive: true }); fs.writeFileSync(path.join(sandbox, 'docker-compose.yml'), 'services: {}\n')
      vi.stubEnv('SANDBOXES_DIR', path.join(top, 'sandboxes'))
      vi.stubEnv('P9M_PACKAGE_JSON', path.join(ROOT, 'package.json'))
      vi.stubEnv('LOGIN_DATA_DIR', path.join(data, 'login')); vi.stubEnv('EXECUTOR_DATA_DIR', path.join(data, 'executor')); vi.stubEnv('LEGACY_DATA_DIR', data)
      // Its folders are fixed paths: whether it would do anything at all
      const give = vi.fn(), copy = vi.fn()
      vi.doMock('../../../services/webData', () => ({ giveWebItsFiles: give, copyCerts: copy }))
      const before = state()
      const r = await load(PARTS[part].entry, env, uid)
      expect([r.code, r.held]).toEqual([1, []])
      expect(r.said).toMatch(/^FATAL: [^\n]+$/)
      if (uid) expect(r.said).toBe(`FATAL: ${notRoot(uid)}`)
      if (env.SANDBOX_PREFIX) expect(r.said).toMatch(recorded === '0.1.0' ? /^FATAL: data\/ is from / : /^FATAL: SANDBOX_PREFIX/)
      expect(state()).toEqual(before)
      expect([give.mock.calls, copy.mock.calls]).toEqual([[], []])
    })
})

describe('the web waits for the login service, then goes on without it', () => {
  const real = login()
  afterEach(() => { vi.useRealTimers(); setLoginForTests(real) })
  const deps = (o: Partial<SelectDeps> = {}) => {
    const sleeps: number[] = [], logs: string[] = []
    return { sleeps, logs, exists: () => true, connect: async () => {}, sleep: async (ms: number) => { sleeps.push(ms) }, log: (l: string) => logs.push(l), ...o }
  }

  it('calls made before it answers wait for it, then go over the socket', async () => {
    const at = testSocket()
    vi.stubEnv('P9M_LOGIN_SOCKET', at)
    let open!: () => void
    const gate = new Promise<void>(r => { open = r })
    setLoginForTests(null)
    const init = initLogin(deps({ connect: () => gate }))
    const early = login().call('info', {})
    const server = await startLoginServer({ path: at, core: createLoginCore({ env: {} as NodeJS.ProcessEnv }) })
    try {
      open(); await init
      expect(await early).toMatchObject({ oidc: false })
    } finally { await server.close() }
  })

  it('a call waits five seconds at most: then sign-in, the API and the terminal answer 503', async () => {
    vi.stubEnv('P9M_LOGIN_SOCKET', testSocket())
    vi.useFakeTimers()
    setLoginForTests(null)
    let open!: () => void
    const init = initLogin(deps({ connect: () => new Promise<void>(r => { open = r }) }))
    const early = expect(login().call('info', {})).rejects.toMatchObject({ name: 'LoginDownError', status: 503 })
    await vi.advanceTimersByTimeAsync(5_000)
    vi.useRealTimers()
    await early
    open(); await init
  })

  it(`never answers: ${RETRIES} tries a second apart, said every 10th and at the end, no throw and no exit; a later one works once it is back`, async () => {
    const at = testSocket()
    vi.stubEnv('P9M_LOGIN_SOCKET', at)
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => {}) as never)
    setLoginForTests(null)
    const d = deps({ connect: async () => { throw new Error('ECONNREFUSED') } })
    await initLogin(d)
    expect(exit).not.toHaveBeenCalled()
    expect(d.sleeps).toEqual(Array(RETRIES - 1).fill(1000))
    expect(d.logs).toHaveLength(12)
    expect(d.logs[0]).toMatch(/\[login\] waiting for .*ECONNREFUSED.*docker compose logs p9m-login/)
    expect(d.logs.at(-1)).toMatch(/WARNING.*sign-in.*503.*docker compose logs p9m-login/)
    await expect(login().call('info', {})).rejects.toMatchObject({ status: 503 })
    const server = await startLoginServer({ path: at, core: createLoginCore({ env: {} as NodeJS.ProcessEnv }) })
    try { expect(await login().call('info', {})).toMatchObject({ oidc: false }) } finally { await server.close() }
  })

  it("server.ts does not hold its start for it", () => {
    const text = fs.readFileSync(path.join(ROOT, 'server.ts'), 'utf8')
    expect(text).toMatch(/^void initLogin\(\)/m)
    expect(text).not.toMatch(/await initLogin/)
  })
})
