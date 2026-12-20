import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-claude-login-'))
vi.mock('../../services/sandboxPaths', () => ({ sandboxParent: () => root }))
vi.mock('../../services/docker', () => ({ execRun: vi.fn() }))

import { claudeLoginOf } from '../../services/claudeLogin'
import { refreshClaudeLogin, removeClaudeLogin, CHECK_SCRIPT, REMOVE_SCRIPT } from '../../services/executor/claudeLogin'

type Result = { code: number; stdout: string; stderr: string }
const said = (stdout: string, code = 0, stderr = ''): Result => ({ code, stdout, stderr })
const answer = (a: string, b: string) => said(`p9m-claude-code ${a}\nclaude ${b}\n`)
const isRemove = (cmd: string[]) => cmd.includes(REMOVE_SCRIPT)

// A name of its own per test: checks are counted per sandbox
let n = 0, name = '', dir = '', file = ''
beforeEach(() => {
  name = `p9m-t${++n}`
  dir = path.join(root, name)
  file = path.join(dir, 'claude-login.json')
  fs.mkdirSync(dir, { recursive: true })
})
afterEach(() => { vi.restoreAllMocks() })
// Kept: the claude container's state; p9m-claude-code has none
const keep = (claude: boolean, checked_at = '2026-12-01T00:00:00.000Z') => fs.writeFileSync(file, JSON.stringify({ containers: { 'p9m-claude-code': false, claude }, checked_at }))
const gone = (...c: string[]) => said(c.map(x => `${x} removed\n`).join(''))

describe('refreshClaudeLogin', () => {
  it('stored when one container says yes', async () => {
    await refreshClaudeLogin(name, { exec: async () => answer('no', 'yes'), now: () => Date.parse('2026-12-17T10:00:00.000Z') })
    expect(claudeLoginOf(name)).toEqual({ stored: true, checked_at: '2026-12-17T10:00:00.000Z' })
  })

  it('checked_at is when the check began: a file written while it ran may not be in it', async () => {
    let t = Date.parse('2026-12-17T10:00:00.000Z')
    await refreshClaudeLogin(name, { exec: async () => { t += 5000; return answer('no', 'no') }, now: () => t })
    expect(claudeLoginOf(name)?.checked_at).toBe('2026-12-17T10:00:00.000Z')
  })

  it('stored when one says yes and the other is unknown', async () => {
    await refreshClaudeLogin(name, { exec: async () => answer('yes', 'unknown') })
    expect(claudeLoginOf(name)?.stored).toBe(true)
  })

  it('not stored when both say no', async () => {
    keep(true)
    await refreshClaudeLogin(name, { exec: async () => answer('no', 'no') })
    expect(claudeLoginOf(name)?.stored).toBe(false)
  })

  it.each<[string, () => Promise<Result>]>([
    ['both are unknown', async () => answer('unknown', 'unknown')],
    ['the command fails', async () => said('p9m-claude-code no\nclaude no\n', 124)],
    ['the exec throws', async () => { throw new Error('container is not running') }],
    ['the output is something else', async () => said('p9m-claude-code perhaps\nclaude maybe\n')],
    ['there is no output', async () => said('')],
  ])('unknown leaves the kept state, and its checked_at, as they were: %s', async (_what, exec) => {
    keep(true)
    await refreshClaudeLogin(name, { exec })
    expect(claudeLoginOf(name)).toEqual({ stored: true, checked_at: '2026-12-01T00:00:00.000Z' })
  })

  it('unknown for one container leaves only that one as it was', async () => {
    keep(true)
    await refreshClaudeLogin(name, { exec: async () => answer('no', 'unknown') })
    expect(claudeLoginOf(name)?.stored).toBe(true)
    keep(false)
    await refreshClaudeLogin(name, { exec: async () => answer('no', 'unknown') })
    expect(claudeLoginOf(name)?.stored).toBe(false)
  })

  it('no login in one container and the other never seen: not said to be without one', async () => {
    await refreshClaudeLogin(name, { exec: async () => answer('no', 'unknown') })
    expect(claudeLoginOf(name)).toBeNull()
  })

  it('two calls within 60 s run one check; after 60 s another runs', async () => {
    const exec = vi.fn(async () => answer('no', 'no'))
    let t = 1_000_000
    const now = () => t
    await Promise.all([refreshClaudeLogin(name, { exec, now }), refreshClaudeLogin(name, { exec, now })])
    t += 59_000
    await refreshClaudeLogin(name, { exec, now })
    expect(exec).toHaveBeenCalledTimes(1)
    t += 1_000
    await refreshClaudeLogin(name, { exec, now })
    expect(exec).toHaveBeenCalledTimes(2)
  })

  it('a sandbox gets to send little, and not for long', async () => {
    const exec = vi.fn(async (_n: string, _cmd: string[], _limits?: object) => answer('no', 'no'))
    await refreshClaudeLogin(name, { exec })
    expect(exec.mock.calls[0][2]).toEqual({ maxBytes: 4096, timeoutMs: 30_000 })
  })

  it('makes no folder for a sandbox that was archived meanwhile', async () => {
    await refreshClaudeLogin(name, { exec: async () => { fs.rmSync(dir, { recursive: true }); return answer('yes', 'no') } })
    expect(fs.existsSync(dir)).toBe(false)
  })

  it('nothing the sandbox prints is logged or stored', async () => {
    const logs = (['log', 'warn', 'error', 'info'] as const).map(m => vi.spyOn(console, m).mockImplementation(() => {}))
    const FAKE = 'sk-ant-ort01-FAKE'
    await refreshClaudeLogin(name, { exec: async () => said(`p9m-claude-code yes\n${FAKE}\nclaude no\n`, 0, FAKE) })
    const err = await removeClaudeLogin(name, { exec: async () => said(FAKE, 1, FAKE) }).catch(e => e as Error)
    expect((err as Error).message).toBe('the login could not be removed: try again')
    expect(fs.readdirSync(dir).map(f => fs.readFileSync(path.join(dir, f), 'utf8')).join()).not.toContain(FAKE)
    expect(JSON.stringify(logs.flatMap(l => l.mock.calls))).not.toContain(FAKE)
  })
})

describe('claudeLoginOf', () => {
  it('is null without a file, or with one that is not valid', () => {
    expect(claudeLoginOf(name)).toBeNull()
    for (const t of ['{', '{"containers":{"claude":"yes"},"checked_at":"x"}', '{"containers":{"claude":true}}', '{"containers":null,"checked_at":"x"}', 'null']) {
      fs.writeFileSync(file, t)
      expect(claudeLoginOf(name), t).toBeNull()
    }
  })
})

describe('removeClaudeLogin', () => {
  it('removes, then says what a new check finds', async () => {
    keep(true)
    const cmds: string[][] = []
    const got = await removeClaudeLogin(name, { exec: async (_n, cmd) => { cmds.push(cmd); return isRemove(cmd) ? gone('claude') : answer('no', 'no') } })
    expect(cmds.map(c => c.at(-1))).toEqual([REMOVE_SCRIPT, CHECK_SCRIPT])
    expect(got?.stored).toBe(false)
    expect(claudeLoginOf(name)).toEqual(got)
  })

  it('a stopped container that has none does not keep the notice up', async () => {
    fs.writeFileSync(file, JSON.stringify({ containers: { 'p9m-claude-code': true }, checked_at: '2026-12-01T00:00:00.000Z' }))
    await removeClaudeLogin(name, { exec: async (_n, cmd) => isRemove(cmd) ? gone('p9m-claude-code') : answer('no', 'unknown') })
    expect(claudeLoginOf(name)?.stored).not.toBe(true)
  })

  it('removed, then the sandbox falls asleep before the check: the notice goes', async () => {
    keep(true)
    const got = await removeClaudeLogin(name, { exec: async (_n, cmd) => { if (isRemove(cmd)) return gone('p9m-claude-code', 'claude'); throw new Error('not running') } })
    expect(got?.stored).toBe(false)
  })

  it('a stopped container with a login: still stored', async () => {
    keep(true)
    const got = await removeClaudeLogin(name, { exec: async (_n, cmd) => isRemove(cmd) ? gone('p9m-claude-code') : answer('no', 'unknown') })
    expect(got?.stored).toBe(true)
  })

  it('claims nothing when nothing is known: no kept state, and the check cannot tell', async () => {
    expect(await removeClaudeLogin(name, { exec: async (_n, cmd) => isRemove(cmd) ? said('') : answer('no', 'unknown') })).toBeNull()
  })

  it('throws when the removal fails, and keeps the state', async () => {
    keep(true)
    await expect(removeClaudeLogin(name, { exec: async () => said('', 1) })).rejects.toThrow('the login could not be removed: try again')
    await expect(removeClaudeLogin(name, { exec: async () => { throw new Error('boom') } })).rejects.toThrow('the login could not be removed: try again')
    expect(claudeLoginOf(name)?.stored).toBe(true)
  })

  it('a check that began before a removal does not bring the notice back', async () => {
    let finish = (_: Result) => {}
    const old = refreshClaudeLogin(name, { exec: () => new Promise<Result>(r => { finish = r }) })
    await removeClaudeLogin(name, { exec: async (_n, cmd) => isRemove(cmd) ? said('') : answer('no', 'no') })
    finish(answer('yes', 'no'))
    await old
    expect(claudeLoginOf(name)?.stored).toBe(false)
  })

  it('a login written again after the removal is seen by the next check', async () => {
    let t = 1_000_000
    await removeClaudeLogin(name, { exec: async (_n, cmd) => isRemove(cmd) ? said('') : answer('no', 'no'), now: () => t })
    t += 60_000
    await refreshClaudeLogin(name, { exec: async () => answer('yes', 'no'), now: () => t })
    expect(claudeLoginOf(name)?.stored).toBe(true)
  })
})

// The scripts themselves, with a docker that runs the inner command on a folder here
const hasSh = spawnSync('sh', ['-c', 'exit 0']).status === 0
// Starting processes is slow on Windows
describe.skipIf(!hasSh)('the scripts', { timeout: 60_000 }, () => {
  const posix = (p: string) => p.replace(/\\/g, '/')
  const state = (c: string, v: string) => fs.writeFileSync(path.join(dir, `${c}.state`), v)
  const cred = (c: string) => path.join(dir, c, '.claude', '.credentials.json')
  const put = (c: string, text: string) => { fs.mkdirSync(path.dirname(cred(c)), { recursive: true }); fs.writeFileSync(cred(c), text) }
  const run = (script: string, env: Record<string, string> = {}) => {
    const bin = path.join(dir, 'bin')
    fs.mkdirSync(bin, { recursive: true })
    fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh
case "$1" in
  info) [ -z "$DOWN" ];;
  inspect) [ -z "$DOWN" ] && cat "$FIX/$4.state" 2>/dev/null;;
  exec) sh -c "$(printf '%s' "$7" | sed "s#/home/agent#$FIX/$4#g")";;
esac
`, { mode: 0o755 })
    const r = spawnSync('sh', ['-c', script], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, FIX: posix(dir), ...env } })
    return { code: r.status, out: r.stdout }
  }
  const oauth = (refreshToken?: string) => ({ claudeAiOauth: { accessToken: 'sk-ant-oat01-FAKE', ...(refreshToken === undefined ? {} : { refreshToken }), expiresAt: 1, scopes: ['user:inference'] } })
  const mcp = { mcpOAuth: { 'x|1': { serverName: 'x', accessToken: 'FAKE', refreshToken: 'FAKE' } } }

  it.each<[string, string | null, string]>([
    ['a refresh token', JSON.stringify(oauth('FAKE')), 'yes'],
    ['pretty-printed', JSON.stringify(oauth('FAKE'), null, 2), 'yes'],
    ['beside an MCP server', JSON.stringify({ ...mcp, ...oauth('FAKE') }), 'yes'],
    ['no refresh token (the desktop app)', JSON.stringify(oauth()), 'no'],
    ['an empty refresh token', JSON.stringify(oauth('')), 'no'],
    ['only an MCP server\'s login', JSON.stringify(mcp), 'no'],
    ['an MCP server\'s refresh token after a login without one', JSON.stringify({ ...oauth(), ...mcp }), 'no'],
    ['no file', null, 'no'],
  ])('check: %s', (_what, text, want) => {
    state('claude', 'true')
    if (text !== null) put('claude', text)
    expect(run(CHECK_SCRIPT)).toEqual({ code: 0, out: `p9m-claude-code no\nclaude ${want}\n` })
  })

  it('check: a stopped container and a Docker that does not answer are unknown', () => {
    state('claude', 'false')
    expect(run(CHECK_SCRIPT).out).toBe('p9m-claude-code no\nclaude unknown\n')
    expect(run(CHECK_SCRIPT, { DOWN: '1' }).out).toBe('p9m-claude-code unknown\nclaude unknown\n')
  })

  it('remove: says which, and takes the file a link leads to', () => {
    state('claude', 'true'); state('p9m-claude-code', 'false')
    put('claude', JSON.stringify(oauth('FAKE')))
    const real = path.join(dir, 'claude', 'real.json')
    fs.renameSync(cred('claude'), real)
    let linked = true
    try { fs.symlinkSync(real, cred('claude')) } catch { linked = false; fs.renameSync(real, cred('claude')) } // Windows without the right to
    expect(run(REMOVE_SCRIPT)).toEqual({ code: 0, out: 'claude removed\n' })
    expect(fs.existsSync(cred('claude'))).toBe(false)
    if (linked) expect(fs.existsSync(real)).toBe(false)
  })

  it('remove: the file goes from both, the settings stay; it fails when Docker does not answer', () => {
    for (const c of ['p9m-claude-code', 'claude']) { state(c, 'true'); put(c, JSON.stringify(oauth('FAKE'))) }
    const settings = path.join(dir, 'claude', '.claude', 'settings.json')
    fs.writeFileSync(settings, '{}')
    expect(run(REMOVE_SCRIPT, { DOWN: '1' }).code).not.toBe(0)
    expect(run(REMOVE_SCRIPT).code).toBe(0)
    expect([cred('p9m-claude-code'), cred('claude'), settings].map(f => fs.existsSync(f))).toEqual([false, false, true])
    expect(run(REMOVE_SCRIPT).code).toBe(0)
  })
})
