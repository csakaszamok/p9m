import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import yaml from 'js-yaml'
import { importGraph, ROOT } from './helpers/importGraph'
import { testSocket } from './helpers/testSocket'
import { runAsProcess } from '../services/login/main'

/**
 * The p9m-login service lists its environment explicitly, as p9m-executor does (executorEnv.test.ts): a variable its code
 * reads that is not listed never reaches it, and it would go by the default without anyone noticing.
 */
const compose = yaml.load(fs.readFileSync(path.join(ROOT, 'docker-compose.yml'), 'utf8')) as { services: Record<string, { environment?: Record<string, string> }> }
const loginEnv = compose.services['p9m-login'].environment ?? {}
const webEnv = compose.services.p9m.environment ?? {}

/** Read, never set in the compose file: their default is right in the container (each with it) */
const INTERNAL_ENV: Record<string, string> = {
  LOGIN_DATA_DIR: '/app/data/login',
  P9M_LOGIN_SOCKET: '/run/p9m-login/login.sock; set in the web, which refuses to start without it',
  P9M_LOGIN_SCRIPTS_SOCKET: '/run/p9m-login-scripts/scripts.sock',
  P9M_LOGIN_KEY_OUT: '/run/p9m-login-key/public.pem',
  ACCESS_TOKENS_FILE: 'data/login/access-tokens.json (tests put it elsewhere)',
  SSH_KEYS_FILE: 'data/login/ssh-keys.json (tests put it elsewhere)',
}

/** In a file it imports, but in a function it never calls (the module is shared with the web) */
const NOT_ITS_READS: Record<string, string> = {
  HUB_TITLE: "hub/config.ts: the Hub's pages; the login service takes only its address",
  USER_CONSOLE: 'userHost.ts: which pages a user sees; the login service takes only the address',
  APPS_DOMAIN: "uiHost.ts: a new sandbox's name against Purgatorium's own hosts",
  SANDBOXES_DIR: 'sandboxPaths.ts: core.ts takes only the pattern of a name',
  ARCHIVE_DIR: 'sandboxPaths.ts: core.ts takes only the pattern of a name',
  EXECUTOR_DATA_DIR: "dataPaths.ts: the executor's own folder, which the login service does not mount",
}

function readsOf(entries: string[], cut: string[] = []): Map<string, string[]> {
  const files = new Set<string>()
  for (const e of importGraph(entries, { cut })) { files.add(e.from); if (e.to && !e.to.startsWith('pkg:')) files.add(e.to) }
  const reads = new Map<string, string[]>()
  for (const f of files) {
    if (!f.endsWith('.ts')) continue
    for (const m of fs.readFileSync(path.join(ROOT, f), 'utf8').matchAll(/\b(?:process\.env|env)\.([A-Z][A-Z0-9_]+)/g)) reads.set(m[1], [...new Set([...(reads.get(m[1]) ?? []), f])])
  }
  return reads
}

describe("the login service's environment", { timeout: 60_000 }, () => {
  const reads = readsOf(['services/login/run.ts'])

  it("every variable the login service's code reads is given to it, or is on the list with a reason", () => {
    const missing = [...reads].filter(([k]) => !(k in loginEnv) && !(k in INTERNAL_ENV) && !(k in NOT_ITS_READS)).map(([k, f]) => `${k} (${f.join(', ')})`)
    expect(missing).toEqual([])
    expect([...Object.keys(INTERNAL_ENV), ...Object.keys(NOT_ITS_READS)].filter(k => !reads.has(k) || k in loginEnv)).toEqual([])
  })
  it('it is given nothing it does not read (HOME is for tsx)', () => {
    expect(Object.keys(loginEnv).filter(k => k !== 'HOME' && !reads.has(k))).toEqual([])
  })
  it('what the web has too, it has alike: the same addresses, the same lists', () => {
    for (const k of Object.keys(loginEnv).filter(k => k in webEnv)) expect(loginEnv[k], k).toBe(webEnv[k])
  })
  it('what left the web is read by nothing in it', () => {
    const web = readsOf(['server.ts', 'routes/**'], ['services/executor/**'])
    const left = Object.keys(loginEnv).filter(k => !(k in webEnv))
    expect(left).toEqual(expect.arrayContaining(['ADMIN_TOKEN', 'ADMIN_PASSWORD', 'ADMIN_LOGIN', 'SESSION_SECRET', 'SESSION_IDLE_TIMEOUT', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET']))
    expect(left.filter(k => web.has(k)).map(k => `${k} (${web.get(k)!.join(', ')})`)).toEqual([])
  })
})

describe("p9m-login's start", () => {
  let top: string
  let exit: ReturnType<typeof vi.spyOn>, error: ReturnType<typeof vi.spyOn>, warn: ReturnType<typeof vi.spyOn>, log: ReturnType<typeof vi.spyOn>
  const lines = (s: ReturnType<typeof vi.spyOn>) => s.mock.calls.flat() as string[]
  const signals = ['SIGTERM', 'SIGINT'] as const
  let before: Record<string, unknown[]>
  beforeEach(() => {
    top = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-login-start-'))
    before = Object.fromEntries(signals.map(s => [s, process.listeners(s)]))
    for (const k of Object.keys(loginEnv)) vi.stubEnv(k, undefined)
    vi.stubEnv('LOGIN_DATA_DIR', path.join(top, 'login')); vi.stubEnv('P9M_LOGIN_KEY_OUT', path.join(top, 'public.pem'))
    vi.stubEnv('P9M_LOGIN_SOCKET', testSocket()); vi.stubEnv('P9M_LOGIN_SCRIPTS_SOCKET', testSocket())
    vi.stubEnv('ADMIN_TOKEN', 'x'.repeat(32))
    exit = vi.spyOn(process, 'exit').mockImplementation((() => {}) as never)
    error = vi.spyOn(console, 'error').mockImplementation(() => {})
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    log = vi.spyOn(console, 'log').mockImplementation(() => {})
  })
  afterEach(async () => {
    // The one that started is stopped as docker stops it
    const added = process.listeners('SIGTERM').filter(l => !before.SIGTERM.includes(l))
    if (added.length) {
      exit.mockClear()
      for (const l of added) (l as () => void)()
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0))
    }
    for (const s of signals) for (const l of process.listeners(s)) if (!before[s].includes(l)) process.removeListener(s, l as () => void)
    vi.restoreAllMocks(); vi.unstubAllEnvs(); fs.rmSync(top, { recursive: true, force: true })
  })
  const started = () => vi.waitFor(() => expect(lines(log).join('\n')).toContain('[login] listening'))

  it('a default SESSION_SECRET with an https PUBLIC_URL stops p9m-login, and only warns with http', async () => {
    vi.stubEnv('SESSION_SECRET', 'change-me-to-a-long-random-string')
    vi.stubEnv('PUBLIC_URL', 'https://p9m.example.com')
    runAsProcess()
    expect(exit).toHaveBeenCalledWith(1)
    expect(lines(error)).toEqual([
      'FATAL: SESSION_SECRET is missing or the example value; set a long random SESSION_SECRET (a generated one would sign everyone out on every restart).',
      'FATAL: refusing to start — fix the settings above in .env, then docker compose up -d.',
    ])
    await new Promise(r => setTimeout(r, 50))
    // Before its key and its sockets
    expect([fs.existsSync(path.join(top, 'public.pem')), lines(log)]).toEqual([false, []])

    exit.mockClear()
    vi.stubEnv('PUBLIC_URL', 'http://p9m.lvh.me')
    runAsProcess()
    await started()
    expect(exit).not.toHaveBeenCalled()
    expect(lines(warn).filter(w => w.includes('SESSION_SECRET'))).toEqual(['WARNING: SESSION_SECRET is set to the default placeholder. Set a long random SESSION_SECRET before exposing Purgatorium publicly.'])
  })
  it('OIDC open to anyone stops it too, on http as well; with OIDC_ALLOW_ANYONE=true it says so and starts', async () => {
    // Nothing listens there
    for (const [k, v] of Object.entries({ OIDC_ISSUER: 'http://127.0.0.1:9', OIDC_CLIENT_ID: 'c', OIDC_CLIENT_SECRET: 'a-secret' })) vi.stubEnv(k, v)
    runAsProcess()
    expect(exit).toHaveBeenCalledWith(1)
    expect(lines(error)[0]).toMatch(/^FATAL: OIDC sign-in is open to anyone/)
    exit.mockClear()
    vi.stubEnv('OIDC_ALLOW_ANYONE', 'true')
    runAsProcess()
    await started()
    expect(lines(warn).filter(w => w.startsWith('[auth] anyone with an account at'))).toHaveLength(1)
    expect([...lines(warn), ...lines(error)].join('\n')).not.toContain('a-secret')
  })
})
