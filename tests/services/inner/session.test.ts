import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createCarry } from '../../../services/inner/carry'
import { dropPool, setDial } from '../../../services/inner/docker'
import { inUse, keepsSession, keptScript, lookScript } from '../../../services/inner/session'
import { CONTAINER_SHELL } from '../../../services/inner/shell'
import { generateCertBundle, type CertBundle } from '../../../services/tls'
import { fakeCarrier, fakeDocker } from '../../helpers/fakeInnerDocker'
import { askedOf } from '../../helpers/reader'

const wait = (ms: number) => new Promise(r => setTimeout(r, ms))
const hasTmux = (() => { try { execFileSync('tmux', ['-V']); return true } catch { return false } })()

it('only the label with this value asks for it', () => {
  expect([{ 'p9m.terminal': 'tmux' }, { 'p9m.terminal': 'no' }, {}, null, undefined, 'tmux'].map(keepsSession)).toEqual([true, false, false, false, false, false])
})

it('an image without tmux: the shell as without the label', () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'no-tmux-'))
  try {
    for (const t of ['awk', 'id']) fs.symlinkSync(execFileSync('sh', ['-c', `command -v ${t}`]).toString().trim(), path.join(bin, t))
    expect(execFileSync('/bin/sh', ['-c', CONTAINER_SHELL('/dev/null', `${keptScript()}\necho own`)], { env: { PATH: bin } }).toString().trim()).toBe('own')
  } finally { fs.rmSync(bin, { recursive: true }) }
})

describe.skipIf(!hasTmux)('with a real tmux', { timeout: 30_000 }, () => {
  // Short: a socket's path may have some 100 characters
  const dir = fs.mkdtempSync('/tmp/p9mt-')
  const env = { ...process.env, TMUX: '', TMUX_TMPDIR: dir, TERM: 'xterm-256color', LC_ALL: 'C.UTF-8' }
  const inner = (...a: string[]) => execFileSync('tmux', ['-L', 'p9m', ...a], { env, stdio: ['ignore', 'pipe', 'ignore'] }).toString()
  /** The browser is a tmux of its own here: a terminal whose screen and scrolled lines can be read */
  const browser = (...a: string[]) => execFileSync('tmux', ['-u', '-L', 'browser', '-f', '/dev/null', ...a], { env, stdio: ['ignore', 'pipe', 'ignore'] }).toString()
  const script = path.join(dir, 'shell.sh')
  const open = (name: string) => browser('new-session', '-d', '-s', name, '-x', '80', '-y', '20', `TERM=xterm-256color exec sh ${script}`)
  const all = (name: string) => browser('capture-pane', '-p', '-S', '-', '-t', `${name}:`)
  const look = (script: string) => { try { execFileSync('sh', ['-c', script], { env }); return 0 } catch (err) { return (err as { status: number }).status } }
  beforeAll(() => { fs.writeFileSync(script, CONTAINER_SHELL('/dev/null', `${keptScript()}\necho not kept; sleep 9`)) })
  afterEach(() => { for (const f of [inner, browser]) try { f('kill-server') } catch { /* none */ } })
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))

  it('goes on after its tab is closed, and the next one comes back to it, with the lines from before', async () => {
    open('one')
    await vi.waitFor(() => expect(inner('list-clients')).toMatch(/p9m/), 8000)
    browser('send-keys', '-t', 'one:', 'for i in $(seq 60); do echo line-$i; done; sleep 2; echo went-$((40+2))', 'Enter')
    await vi.waitFor(() => expect(all('one')).toMatch(/line-60\n/), 8000)
    // The browser's own scrolling has what went off the screen
    expect(all('one')).toMatch(/line-5\n/)
    browser('kill-session', '-t', 'one')
    await vi.waitFor(() => expect(inner('list-clients').trim()).toBe(''), 8000)
    await wait(2500)
    open('two')
    await vi.waitFor(() => expect(all('two')).toMatch(/went-42/), 8000)
    await vi.waitFor(() => expect(all('two')).toMatch(/line-5\n/), 8000)
    expect(all('two')).not.toMatch(/not kept/)
  })

  it('two at once show the same', async () => {
    open('one')
    open('two')
    await vi.waitFor(() => expect(inner('list-clients').trim().split('\n')).toHaveLength(2), 8000)
    browser('send-keys', '-t', 'one:', 'echo both-$((1+1))', 'Enter')
    await vi.waitFor(() => { for (const n of ['one', 'two']) expect(all(n)).toMatch(/both-2/) }, 8000)
  })

  it('at work: only while something is written; open: while its heartbeat is', () => {
    expect(look(lookScript(null))).toBe(1)
    inner('-f', '/dev/null', 'new-session', '-d', '-s', 'p9m', 'sleep 60')
    expect(look(lookScript(null))).toBe(0)
    const beat = path.join(dir, 'heartbeat'), later = (s: number) => lookScript(beat).replace('$(date +%s)', `$(($(date +%s)+${s}))`)
    expect(look(lookScript(beat))).toBe(0)
    fs.writeFileSync(beat, '')
    expect([0, 100, 200].map(s => look(later(s)))).toEqual([2, 2, 1])
  })

  it("the VS Code image's terminal: the same session and options; a second one of the window is another, a new window comes back", async () => {
    const text = fs.readFileSync('images/vscode/p9m-terminal', 'utf8').replace(/\\\n\s*/g, '')
    const options = (s: string) => s.match(/set -\w+ \S+ ('[^']*'|[^\s;\\]+)/g)
    expect(options(text)).toEqual(options(keptScript()))
    /** VS Code's extension host, one for each window, as its process is called */
    const windowOpens = () => { const c = spawn('bash', ['-c', 'exec -a "node --type=extensionHost" sleep 60'], { stdio: 'ignore' }); hosts.push(c); return wait(300) }
    const hosts: ReturnType<typeof spawn>[] = []
    // Its margin is for a terminal that is there before the window's host: here the waiting would be long
    const script = path.join(dir, 'terminal')
    fs.writeFileSync(script, text.replace('+%s) - 10))', '+%s) - 1))'))
    expect(fs.readFileSync(script, 'utf8')).not.toBe(text)
    const vs = (name: string) => browser('new-session', '-d', '-s', name, '-x', '80', '-y', '20', `exec bash ${script}`)
    const shows = () => inner('list-clients', '-F', '#{client_session}').trim().split('\n').sort()
    try {
      await windowOpens()
      vs('a1')
      await vi.waitFor(() => expect(shows()).toEqual(['p9m']), 8000)
      vs('a2')
      await vi.waitFor(() => expect(shows()).toEqual(['p9m', 'p9m-2']), 8000)
      await wait(3000)
      await windowOpens()
      vs('b1')
      await vi.waitFor(() => expect(shows()).toEqual(['p9m', 'p9m', 'p9m-2']), 8000)
      vs('b2')
      await vi.waitFor(() => expect(shows()).toEqual(['p9m', 'p9m', 'p9m-2', 'p9m-2']), 8000)
    } finally { for (const h of hosts) h.kill('SIGKILL') }
  })
})

describe('whether something works in a sandbox', () => {
  let keys: CertBundle
  beforeAll(async () => { keys = await generateCertBundle('p9m-shop') })
  const closers: Array<() => unknown> = []
  afterEach(async () => { while (closers.length) await closers.pop()!() })

  async function asks(list: unknown, code: (container: string) => number): Promise<{ working: boolean; open: boolean; ran: string[]; urls: string[] }> {
    const ran: string[] = [], urls: string[] = []
    const docker = await fakeDocker(keys, (req, res) => {
      urls.push(decodeURIComponent(req.url!))
      const [, kind, id, what] = req.url!.split(/[/?]/)
      req.resume()
      req.on('end', () => {
        const json = (v: unknown, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(v)) }
        if (kind === 'containers' && id === 'json') return json(list)
        if (kind === 'containers') { ran.push(id); return json({ Id: `e-${id}` }, 201) }
        if (what === 'json') return json({ Running: false, ExitCode: code(id.slice(2)) })
        res.end()
      })
    })
    closers.push(() => docker.close())
    dropPool('p9m-shop') // its connections are to the Docker before this one
    const carry = createCarry()
    fakeCarrier(carry, new Map([['p9m-shop', docker.port]]))
    closers.push(() => dropPool('p9m-shop'))
    setDial(carry.dial)
    return { ...await inUse(askedOf('p9m-shop', keys)), ran, urls }
  }
  const box = (c: string, label = 'tmux') => ({ Id: c.repeat(64), Labels: { 'p9m.terminal': label } })

  it('asks the labelled containers, all of them: one may be open', async () => {
    const r = await asks([box('a'), box('b'), box('c'), box('d', 'x')], c => c.startsWith('b') ? 0 : 1)
    expect(r).toMatchObject({ working: true, ran: ['a', 'b', 'c'].map(c => c.repeat(64)) })
    expect(r.open).toBe(false)
  })
  it('a heartbeat is looked at in its container, and ends the asking; a path that is none is not', async () => {
    const beat = (c: string, file: string) => ({ Id: c.repeat(64), Labels: { 'p9m.heartbeat': file } })
    expect(await asks([box('a'), beat('b', '/home/a/.x/heart-beat'), box('c')], c => c.startsWith('b') ? 2 : 1)).toMatchObject({ open: true, ran: ['a'.repeat(64), 'b'.repeat(64)] })
    for (const odd of ['x', '/a b', '/$(id)', "/a';id", '/a\nid', `/${'a'.repeat(300)}`]) expect(await asks([beat('a', odd)], () => 2)).toMatchObject({ open: false, ran: [] })
  })
  it('nothing works; and what is no list of containers is none', async () => {
    expect(await asks([box('a')], () => 1)).toMatchObject({ working: false, ran: ['a'.repeat(64)] })
    expect(await asks([null, 3, { Id: '../x', Labels: { 'p9m.terminal': 'tmux' } }], () => 0)).toMatchObject({ working: false, ran: [] })
    expect(await asks({ a: 1 }, () => 0)).toMatchObject({ working: false })
  })
})
