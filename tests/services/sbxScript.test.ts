import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { inGuest } from '../../services/guestExec'
import { loadTemplate } from '../../services/templateLoader'
import { fakeWeb, scriptLogin } from '../helpers/fakeWeb'
import { ROOT } from '../helpers/importGraph'
// @ts-expect-error a plain script, without types
import { create, execWords, parse, settled, shell, wake } from '../../scripts/sbx.mjs'

// The launchers' `p9m sbx .` reads what this prints

let asked: string[]
let bodies: unknown[]
let answers: Record<string, [number, unknown]>
/** For an answer that changes; null: the one in answers */
let answered: (method?: string, url?: string) => [number, unknown] | null | Promise<[number, unknown]>
let env: NodeJS.ProcessEnv
const closers: Array<() => Promise<void>> = []
beforeEach(async () => {
  asked = []; bodies = []; answers = {}; answered = () => null
  const web = await fakeWeb(async (req, body) => {
    asked.push(`${req.method} ${req.url}`)
    if (body) bodies.push(JSON.parse(body))
    return await answered(req.method, req.url) ?? answers[`${req.method} ${req.url}`] ?? [404, { error: 'not here' }]
  })
  const login = await scriptLogin()
  closers.push(web.close, login.close)
  env = { ...process.env, P9M_WEB_SOCKET: web.socket, P9M_LOGIN_SCRIPTS_SOCKET: login.socket, PUBLIC_URL: 'http://p9m.localhost:8080/' }
})
afterEach(async () => { while (closers.length) await closers.pop()!() })
const sbx = (...args: string[]) => new Promise<{ code: number | null; out: string; err: string }>(resolve => {
  const p = spawn(process.execPath, [path.join(ROOT, 'scripts/sbx.mjs'), ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = '', err = ''
  p.stdout.on('data', d => { out += d }); p.stderr.on('data', d => { err += d })
  p.on('close', code => resolve({ code, out, err }))
})
const box = (name: string, more: object = {}) => ({ name, owner: 'admin', template: 'workspace', status: 'exited', ...more })
const mounted = (name: string, host: string, target = '/mnt/workspace', readonly = false) => { answers[`GET /sandboxes/${name}/mounts`] = [200, { name, mounts: [{ host: '/srv/x', target: '/mnt/x', readonly: true }, { host, target, readonly }] }] }
/** What this says on stderr, called here and not as a command */
const saidOf = () => {
  const said = vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.stubEnv('P9M_WEB_SOCKET', env.P9M_WEB_SOCKET); vi.stubEnv('P9M_LOGIN_SCRIPTS_SOCKET', env.P9M_LOGIN_SCRIPTS_SOCKET)
  closers.push(async () => { vi.unstubAllEnvs(); vi.restoreAllMocks() })
  return () => said.mock.calls.map(c => c.join(' '))
}

describe('sbx.mjs find', () => {
  it("the admin's own with exactly this folder at its place, asleep ones too", async () => {
    answers['GET /sandboxes'] = [200, [box('p9m-a'), box('p9m-b', { status: 'running' }), box('p9m-c'), box('p9m-d'), box('p9m-gone'), box('p9m-ann', { owner: 'ann@x.test' }), box('p9m-other', { template: 'starter' })]]
    mounted('p9m-a', '/home/anna/shop'); mounted('p9m-b', '/home/anna/shop'); mounted('p9m-c', '/home/anna/Shop'); mounted('p9m-d', '/home/anna/shop', '/mnt/other')
    mounted('p9m-ann', '/home/anna/shop'); mounted('p9m-other', '/home/anna/shop')
    expect(await sbx('find', '--source', '/home/anna/shop')).toEqual({ code: 0, out: 'NAME=p9m-a\nWRITES=p9m-a\nNAME=p9m-b\nWRITES=p9m-b\n', err: '' })
    expect(asked).not.toContain('GET /sandboxes/p9m-ann/mounts')
  })
  it('which of them may change the files: by the folder itself, not by another one it has', async () => {
    answers['GET /sandboxes'] = [200, [box('p9m-a'), box('p9m-b')]]
    mounted('p9m-a', '/srv/a', undefined, true); mounted('p9m-b', '/srv/a')
    answers['GET /sandboxes/p9m-a/mounts'] = [200, { mounts: [{ host: '/srv/x', target: '/mnt/x', readonly: false }, { host: '/srv/a', target: '/mnt/workspace', readonly: true }] }]
    expect((await sbx('find', '--source', '/srv/a')).out).toBe('NAME=p9m-a\nNAME=p9m-b\nWRITES=p9m-b\n')
  })
  it('one that does not say how it has the folder may change it, as far as anybody knows', async () => {
    answers['GET /sandboxes'] = [200, [box('p9m-a')]]
    answers['GET /sandboxes/p9m-a/mounts'] = [200, { mounts: [{ host: '/srv/a', target: '/mnt/workspace' }] }]
    expect((await sbx('find', '--source', '/srv/a')).out).toBe('NAME=p9m-a\nWRITES=p9m-a\n')
  })
  it("Windows' folders in any case", async () => {
    answers['GET /sandboxes'] = [200, [box('p9m-a')]]
    mounted('p9m-a', "/run/desktop/mnt/host/c/Users/Éva/it's")
    expect((await sbx('find', '--source', "/run/desktop/mnt/host/c/users/éva/IT'S")).out).toBe('NAME=p9m-a\nWRITES=p9m-a\n')
  })
  it('none: nothing, and that is no error', async () => {
    answers['GET /sandboxes'] = [200, []]
    expect(await sbx('find', '--source', '/home/anna/shop')).toEqual({ code: 0, out: '', err: '' })
  })
  it('a sandbox whose mounts it cannot read: an error, so that no second one is made', async () => {
    answers['GET /sandboxes'] = [200, [box('p9m-a')]]
    answers['GET /sandboxes/p9m-a/mounts'] = [500, { error: 'Docker does not answer' }]
    expect(await sbx('find', '--source', '/home/anna/shop')).toEqual({ code: 1, out: '', err: 'sbx: Docker does not answer\n' })
  })
})

describe('sbx.mjs create', () => {
  it('the workspace template with the folder where it needs one, on the default runtime and idle time', async () => {
    answers['POST /sandboxes'] = [201, { name: 'p9m-k3x9q2' }]
    expect(await sbx('create', '--source', "/home/anna/it's é")).toEqual({ code: 0, out: 'NAME=p9m-k3x9q2\nURL=http://p9m.localhost:8080/?open=p9m-k3x9q2\n', err: '' })
    expect((await sbx('create', '--source', '/srv/a', '--readonly')).code).toBe(0)
    expect(bodies).toEqual([
      { template: 'workspace', mounts: [{ host: "/home/anna/it's é", target: '/mnt/workspace', readonly: false }] },
      { template: 'workspace', mounts: [{ host: '/srv/a', target: '/mnt/workspace', readonly: true }] },
    ])
    expect(loadTemplate('workspace', path.join(ROOT, 'templates')).needs_mount).toBe('/mnt/workspace')
  })
  it('one that fails late leaves its sandbox: says so, and that the same command goes on with it', async () => {
    let made = false
    answered = (method, url) => {
      if (`${method} ${url}` === 'POST /sandboxes') { made = true; return [500, { error: 'failed to resolve reference "ghcr.io/x:1":\nno such host.' }] }
      return url === '/sandboxes' ? [200, made ? [box('p9m-old'), box('p9m-new')] : [box('p9m-old')]] : null
    }
    mounted('p9m-old', '/srv/a'); mounted('p9m-new', '/srv/a')
    expect(await sbx('create', '--source', '/srv/a')).toEqual({ code: 1, out: '', err: 'sbx: failed to resolve reference "ghcr.io/x:1":; no such host. The sandbox p9m-new is there all the same: put that right, then run the same command again, which goes on with it\n' })
  })
  it('one that is refused beside an older one of the folder: only why', async () => {
    answers['GET /sandboxes'] = [200, [box('p9m-old')]]; mounted('p9m-old', '/srv/a')
    answers['POST /sandboxes'] = [409, { error: '3 running sandboxes allowed' }]
    expect(await sbx('create', '--source', '/srv/a')).toEqual({ code: 1, out: '', err: 'sbx: 3 running sandboxes allowed\n' })
  })
  it("refused: the server's words, on one line", async () => {
    answers['POST /sandboxes'] = [400, { error: 'mounts[0]: /srv/a is not under HOST_MOUNT_ROOTS\n\x1b[31m' }]
    expect(await sbx('create', '--source', '/srv/a')).toEqual({ code: 1, out: '', err: 'sbx: mounts[0]: /srv/a is not under HOST_MOUNT_ROOTS??[31m\n' })
  })
})

describe('sbx.mjs create that takes long', () => {
  it('says so every while, and nothing more once it is made', async () => {
    const said = saidOf()
    answered = (method, url) => (`${method} ${url}` === 'POST /sandboxes' ? new Promise(r => setTimeout(() => r([201, { name: 'p9m-a' }]), 450)) : null)
    expect((await create('/srv/a', false, 200))[0]).toBe('NAME=p9m-a')
    const lines = said()
    expect(lines.length).toBeGreaterThan(1)
    for (const line of lines) expect(line).toMatch(/^sbx: still making the sandbox, \d+ s so far: its image is being put into it, or it starts$/)
    await new Promise(r => setTimeout(r, 300))
    expect(said()).toEqual(lines)
  })
})

describe('sbx.mjs settled', () => {
  it("waits until no sandbox is being made, whoever's, says which, and says it again", async () => {
    let lists = 0
    answered = () => [200, [box('p9m-a', { status: 'running' }), box('p9m-ann', { owner: 'ann@x.test', template: 'starter', status: ++lists < 6 ? 'creating' : 'running' })]]
    const said = saidOf()
    expect(await settled({ askMs: 30, sayMs: 50 })).toEqual([])
    expect(lists).toBe(6)
    expect(said()[0]).toMatch(/^sbx: p9m-ann is still being made: waiting for it/)
    expect(said().slice(1).length).toBeGreaterThan(0)
    expect(said()[1]).toMatch(/^sbx: still waiting for p9m-ann /)
  })
  it('for longer than a create can take: an error that names it', async () => {
    answered = () => [200, [box('p9m-b', { status: 'creating' }), box('p9m-c', { status: 'creating' })]]
    saidOf()
    await expect(settled({ askMs: 10, limitMs: 60 })).rejects.toThrow(/^p9m-b p9m-c are still being made.* delete .* in the console, or .*p9m stop.*p9m start/)
  })
  it('each has that long for itself: one that began later is waited for, one that hangs beside others is not', async () => {
    const min = 60_000, start = Date.now()
    let clock = 0, lists: string[][] = []
    // Each list takes 40 minutes
    answered = () => { clock += 40 * min; return [200, (lists.shift() ?? []).map(name => box(name, { status: 'creating' }))] }
    saidOf()
    vi.spyOn(Date, 'now').mockImplementation(() => start + clock)
    lists = [['p9m-a'], ['p9m-a'], ['p9m-b'], ['p9m-b'], ['p9m-b']]
    expect(await settled({ askMs: 1 })).toEqual([])
    lists = [['p9m-a'], ['p9m-a', 'p9m-b'], ['p9m-c', 'p9m-a'], ['p9m-a', 'p9m-d']]
    await expect(settled({ askMs: 1 })).rejects.toThrow(/^p9m-a is still being made/)
  })
  it('none: at once and without a word; no list: an error, not none', async () => {
    answers['GET /sandboxes'] = [200, [box('p9m-a')]]
    expect(await sbx('settled')).toEqual({ code: 0, out: '', err: '' })
    answers['GET /sandboxes'] = [503, { error: 'not now' }]
    expect(await sbx('settled')).toEqual({ code: 1, out: '', err: 'sbx: not now\n' })
    expect(parse(['settled', 'p9m-a'])).toBeNull()
  })
})

describe('sbx.mjs sleep, wake and awake', () => {
  it('sleep: put to sleep, or why not', async () => {
    answers['POST /sandboxes/p9m-a/stop'] = [200, { status: 'stopped' }]
    expect(await sbx('sleep', 'p9m-a')).toEqual({ code: 0, out: '', err: '' })
    expect(await sbx('sleep', 'p9m-b')).toEqual({ code: 1, out: '', err: 'sbx: not here\n' })
  })
  it('wake of one that is being made, by another window or program: once that is done, and not in the middle of it', async () => {
    const said = saidOf()
    let lists = 0
    answered = (method, url) => (url === '/sandboxes' ? [200, [box('p9m-b', { status: 'creating' }), box('p9m-a', { status: ++lists < 4 ? 'creating' : 'running' })]] : null)
    answers['POST /sandboxes/p9m-a/start'] = [200, { status: 'started' }]
    await wake('p9m-a', { askMs: 20 })
    expect(asked).toEqual([...Array(4).fill('GET /sandboxes'), 'POST /sandboxes/p9m-a/start'])
    expect(said()).toEqual(['sbx: p9m-a is still being made: waiting for it'])
  })
  it('wake: started, or why not', async () => {
    answers['GET /sandboxes'] = [200, [box('p9m-a'), box('p9m-b')]]
    answers['POST /sandboxes/p9m-a/start'] = [200, { status: 'started' }]
    answers['POST /sandboxes/p9m-b/start'] = [423, { error: 'the sandbox is locked', reason: 'locked' }]
    expect(await sbx('wake', 'p9m-a')).toEqual({ code: 0, out: '', err: '' })
    expect(await sbx('wake', 'p9m-b')).toEqual({ code: 1, out: '', err: 'sbx: the sandbox is locked\n' })
  })
  it.each([[1800, 900], [61, 30], [30, 20], [0, 20], [null, 20]])('awake: %s s left, ask again in %s', async (stops_in, next) => {
    answers['POST /sandboxes/p9m-a/keep-awake'] = [200, { name: 'p9m-a', stops_in }]
    expect(await sbx('awake', 'p9m-a')).toEqual({ code: 0, out: `NEXT=${next}\n`, err: '' })
  })
  it('awake for one that sleeps: an error, and it is not woken', async () => {
    answers['POST /sandboxes/p9m-a/keep-awake'] = [409, { error: 'not running: start it first' }]
    expect(await sbx('awake', 'p9m-a')).toEqual({ code: 1, out: '', err: 'sbx: not running: start it first\n' })
    expect(asked).toEqual(['POST /sandboxes/p9m-a/keep-awake'])
  })
})

describe('sbx.mjs shell', () => {
  const terminal = { Cmd: ['docker', 'exec', '-it', 'workspace', 'bash'], Tty: true, AttachStdin: true }
  it('the words after docker; into a VM through the command its label names', () => {
    expect(execWords(inGuest, '', 'p9m-a', terminal)).toEqual(['exec', '-i', '-t', 'p9m-a', 'docker', 'exec', '-it', 'workspace', 'bash'])
    expect(execWords(inGuest, 'p9m-vm-exec', 'p9m-a', terminal)).toEqual(['exec', '-i', '-t', 'p9m-a', 'p9m-vm-exec', '-t', '-i', '--', 'docker', 'exec', '-it', 'workspace', 'bash'])
  })

  // Called here, not as a command: that needs tsx, which only the image has. A docker of its own: what it is asked is in calls, what it answers in the files beside it
  describe.skipIf(process.platform === 'win32')('waits until its terminal is there', () => {
    let bin: string
    const file = (name: string) => path.join(bin, name)
    const calls = () => fs.existsSync(file('calls')) ? fs.readFileSync(file('calls'), 'utf8').trim().split('\n') : []
    const ups = () => calls().filter(c => c.includes(' up -d'))
    beforeEach(() => {
      bin = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-sbx-'))
      closers.push(async () => fs.rmSync(bin, { recursive: true, force: true }))
      vi.stubEnv('PATH', `${bin}${path.delimiter}${process.env.PATH}`)
      vi.stubEnv('TEMPLATES_DIR', path.join(ROOT, 'templates'))
      closers.push(async () => { vi.unstubAllEnvs(); vi.restoreAllMocks() })
      // state: that of the container workspace, none without the file; busy: how often its Docker does not answer yet;
      // up: what compose up says when it fails. later: how often ps still says so until the container runs, which another one makes
      fs.writeFileSync(file('docker'), `#!/bin/sh
cd "$(dirname "$0")"
echo "$*" >> calls
case "$*" in
  inspect*) cat label 2>/dev/null; exit 0;;
  exec*) n=$(cat busy 2>/dev/null || echo 0)
    if [ "$n" -gt 0 ]; then echo $((n - 1)) > busy; echo 'Cannot connect to the Docker daemon' >&2; exit 1; fi;;
esac
case "$*" in
  *' ps -a '*) echo 'other running'
    if [ -f later ]; then n=$(cat later); if [ "$n" -gt 0 ]; then echo $((n - 1)) > later; else echo running > state; fi; fi
    [ ! -f state ] || echo "workspace $(cat state)";;
  *' up -d'*) [ ! -f up ] || { [ ! -f later ] || echo created > state; cat up >&2; exit 1; }; echo running > state;;
  *workspace-ready) [ "$(cat state 2>/dev/null)" = running ] || { echo 'No such container: workspace' >&2; exit 1; };;
esac
`, { mode: 0o755 })
    })
    const TERMINAL = ['docker', 'exec', '-it', '-u', 'dev', '-w', '/mnt/workspace', 'workspace', 'bash', '-l']
    const words = (...w: string[]) => w.map(x => `ARG=${x}\n`).join('')

    const opened = async (waitMs = 4000) => {
      const said = vi.spyOn(console, 'error').mockImplementation(() => {})
      const out: string | null = await shell('p9m-a', waitMs).then((lines: string[]) => lines.map(l => `${l}\n`).join(''), (err: Error) => { said(err.message); return null })
      return { out, err: said.mock.calls.map(c => c.join(' ')) }
    }

    it("the terminal's own words, once its Docker answers", async () => {
      fs.writeFileSync(file('state'), 'running'); fs.writeFileSync(file('busy'), '4')
      expect(await opened()).toEqual({ out: words('exec', '-i', '-t', 'p9m-a', ...TERMINAL), err: [] })
      expect(fs.readFileSync(file('busy'), 'utf8').trim()).toBe('0')
      expect(ups()).toEqual([])
    }, 30_000)
    it('into a VM, by the command its label names', async () => {
      fs.writeFileSync(file('state'), 'running'); fs.writeFileSync(file('label'), 'p9m-vm-exec\n')
      expect((await opened()).out).toBe(words('exec', '-i', '-t', 'p9m-a', 'p9m-vm-exec', '-t', '-i', '--', ...TERMINAL))
      expect(calls()).toContain('exec p9m-a p9m-vm-exec -- docker exec workspace test -e /run/workspace-ready')
    }, 30_000)
    it('it is there and does not come up: why, after the wait, and it is not made again', async () => {
      fs.writeFileSync(file('state'), 'exited')
      expect(await opened()).toEqual({ out: null, err: ['the terminal of p9m-a did not come up in 4 s: No such container: workspace'] })
      expect(ups()).toEqual([])
    }, 30_000)
    it.each([['never made', null], ['made and never started', 'created']])('a create that failed late, its container %s: the stack is brought up again, then as any other', async (_what, state) => {
      if (state) fs.writeFileSync(file('state'), state)
      fs.writeFileSync(file('busy'), '2')
      expect(await opened()).toEqual({ out: words('exec', '-i', '-t', 'p9m-a', ...TERMINAL), err: [expect.stringContaining('the terminal of p9m-a was not made yet')] })
      expect(ups()).toEqual([expect.stringMatching(/^exec p9m-a env -i .* docker compose -f \/inner\/docker-compose\.yml --project-name inner up -d --pull missing$/)])
    }, 30_000)
    it('another window makes the same one, and its container is not started yet: waited for, and no error', async () => {
      fs.writeFileSync(file('up'), 'Conflict. The container name "/workspace" is already in use\n'); fs.writeFileSync(file('later'), '3')
      expect(await opened()).toEqual({ out: words('exec', '-i', '-t', 'p9m-a', ...TERMINAL), err: [expect.stringContaining('was not made yet')] })
      expect(ups()).toHaveLength(1)
    }, 30_000)
    it('that fails again: why, at once and not after the wait', async () => {
      fs.writeFileSync(file('up'), 'workspace Pulling\nfailed to resolve reference "ghcr.io/x:1":\nno such host\n')
      expect(await opened(60_000)).toEqual({ out: null, err: [expect.stringContaining('was not made yet'), expect.stringMatching(/^the terminal of p9m-a could not be made: .*no such host\. Put that right, then run the same command again$/)] })
      expect(ups()).toHaveLength(1)
    }, 30_000)
  })
})

describe('sbx.mjs, anything else asked of it', () => {
  it('how it is used, exit code 2, and nothing is done', async () => {
    const r = await sbx('open', '.')
    expect([r.code, r.out]).toEqual([2, ''])
    expect(r.err).toMatch(/^Usage: .*sbx\.mjs COMMAND\n/)
    expect(asked).toEqual([])
  })
  it.each([
    [], ['find'], ['find', '--source'], ['find', '--source', 'shop'], ['find', '--source', '/a', '--readonly'], ['find', '--source', '/a', '/b'], ['create', '/a'], ['create', '--readonly'],
    ['wake'], ['wake', '--all'], ['sleep'], ['sleep', 'p9m-a', 'p9m-b'], ['shell', '-v'], ['shell', 'p9m-a', 'x'], ['awake', 'p9m-a/../x'], ['awake', 'P9M'], ['wake', '_a'],
  ])('%j is refused', (...args: string[]) => { expect(parse(args)).toBeNull() })
  it('takes the ways it says', () => {
    expect(parse(['create', '--source', '/a b', '--readonly'])).toEqual({ command: 'create', source: '/a b', readonly: true })
    expect(parse(['shell', 'p9m-a'])).toEqual({ command: 'shell', name: 'p9m-a' })
    // Each name that find can print (services/scriptSocket.ts)
    expect(parse(['wake', 'p9m_eu-a'])).toEqual({ command: 'wake', name: 'p9m_eu-a' })
  })
})
