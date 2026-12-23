import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import type { Duplex } from 'node:stream'
import { checked } from '../../../services/executor/checks'
import { createSocketExecutor } from '../../../services/executor/client'
import { dropInner } from '../../../services/executor/innerLink'
import { createInProcessExecutor } from '../../../services/executor/inProcess'
import { startExecutorServer, type CallRecord } from '../../../services/executor/server'
import type { Executor } from '../../../services/executor/ops'
import type { Caller, ShellHandle } from '../../../services/executor/types'
import { encodeCaller } from '../../../services/executor/wire'
import { dropPool } from '../../../services/inner/docker'
import { forgetSandboxDir } from '../../../services/sandboxPaths'
import { generateCertBundle, type CertBundle } from '../../../services/tls'
import { fakeCarrier } from '../../helpers/fakeInnerDocker'
import { fakeShells } from '../../helpers/fakeShells'
import { testProofs } from '../../helpers/proofs'
import { askedOf, startTestReader } from '../../helpers/reader'
import { testSocket } from '../../helpers/testSocket'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'inner-shell-'))
const ANN: Caller = { sub: 'ann@x.test', role: 'user', via: 'session' }, BOB: Caller = { sub: 'bob@x.test', role: 'user', via: 'session' }
const RESUME = { resume: '0f8e2a4c-1b3d-4e5f-8a9b-0c1d2e3f4a5b', dir: '/home/agent/workspace/shop' }
const WEB = { container: 'web', cols: 80, rows: 24 }
const { proofs, prove, proofFor } = testProofs()
const closers: Array<() => unknown> = []
let keys: CertBundle

beforeAll(() => { keys = generateCertBundle('127.0.0.1', 'p9m-shop') }, 60_000)
beforeEach(() => {
  vi.stubEnv('SANDBOXES_DIR', root)
  const dir = path.join(root, 'ann@x.test', 'p9m-shop')
  fs.mkdirSync(path.join(dir, 'certs/client'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'docker-compose.yml'), 'services:\n  sandbox:\n    labels:\n      p9m.owner: "ann@x.test"\n      p9m.docker: "true"\n      p9m.apps: "labels"\n')
  for (const [f, v] of [['ca', keys.caCert], ['cert', keys.clientCert], ['key', keys.clientKey]]) fs.writeFileSync(path.join(dir, `certs/client/${f}.pem`), v)
})
afterEach(async () => {
  while (closers.length) await closers.pop()!()
  dropPool('p9m-shop')
  forgetSandboxDir('p9m-shop')
  vi.unstubAllEnvs(); vi.restoreAllMocks()
})
afterAll(() => { fs.rmSync(root, { recursive: true, force: true }) })

/** A web, an executor, the reader and a sandbox's Docker */
async function setup(talk?: Parameters<typeof fakeShells>[1], maxShells?: number, exec: Executor = createInProcessExecutor()) {
  const d = await fakeShells(keys, talk)
  const reader = await startTestReader()
  const { asked } = fakeCarrier(reader.carry, new Map([['p9m-shop', d.docker.port]]))
  const socket = testSocket(), calls: CallRecord[] = []
  const server = await startExecutorServer({ path: socket, exec: checked(exec), proofs, maxUpload: 1000, maxShells, onCall: c => calls.push(c) })
  closers.push(() => d.docker.close(), () => reader.close(), () => server.close())
  /** An upgrade as bytes: the answer's status, and its text */
  const raw = (who: Record<string, string>, args: unknown) => new Promise<{ status: number; text: string; socket: net.Socket }>(resolve => {
    const s = net.connect(socket)
    let text = ''
    s.on('error', () => {})
    closers.push(() => s.destroy())
    s.on('data', c => { text += c; if (text.includes('\r\n\r\n')) resolve({ status: Number(text.slice(9, 12)), text, socket: s }) })
    s.write(`POST /v1/inner.shell HTTP/1.1\r\nhost: x\r\nconnection: Upgrade\r\nupgrade: p9m-shell\r\n${Object.entries(who).map(([k, v]) => `${k}: ${v}\r\n`).join('')}x-p9m-args: ${JSON.stringify(args)}\r\n\r\n`)
  })
  return { ...d, asked, calls, raw, server, reader, socket, exec: createSocketExecutor({ path: socket, proofFor }) }
}
/** Those for this shell: one of the test before may still be on its way */
const hupsOf = (d: Pick<Awaited<ReturnType<typeof fakeShells>>, 'shells' | 'hups'>) => { const pid = /\/tmp\/\.p9m-term-r[\w-]+/.exec(d.shells()[0].script)![0]; return d.hups().filter(e => e.script.includes(pid) && e.script.includes('kill')) }
const listen = (s: Duplex) => { let got = '', ended = false; s.on('data', c => { got += c }); s.on('end', () => { ended = true }); s.on('error', () => {}); return { got: () => got, ended: () => ended } }

describe('a shell in a container', { timeout: 20_000 }, () => {
  it('what is typed and shown, its size, and its exit code after its end', async () => {
    const d = await setup(), { exec, shells, calls } = d
    const sh = await exec.innerShell(ANN, 'p9m-shop', { ...WEB, resume: RESUME })
    const out = listen(sh.stream)
    sh.stream.write('echo é\r')
    await vi.waitFor(() => expect(out.got()).toBe('echo é\r'), 5000)
    const [e] = shells()
    expect([e.container, e.sizes]).toEqual(['web', ['?w=80&h=24']])
    expect(e.script).toContain(`cd ${RESUME.dir}`)
    expect(e.script).toContain(`claude --resume ${RESUME.resume}`)
    await sh.resize(120, 40)
    await vi.waitFor(() => expect(e.sizes.at(-1)).toBe('?w=120&h=40'), 5000)
    e.code = 7
    e.socket!.end('bye')
    await vi.waitFor(() => expect(out.ended()).toBe(true), 5000)
    expect(out.got()).toBe('echo é\rbye')
    expect(await sh.exitCode()).toBe(7)
    // It ended by itself: nobody is sent a HUP
    await new Promise(r => setTimeout(r, 100))
    expect(hupsOf(d)).toEqual([])
    expect(calls[0]).toMatchObject({ op: 'inner.shell', status: 101, target: 'p9m-shop', container: 'web', caller: ANN })
    expect(JSON.stringify(calls)).not.toContain('echo')
  })

  it('many sizes at once: the last one is what stays', async () => {
    const { exec, shells } = await setup()
    const sh = await exec.innerShell(ANN, 'p9m-shop', WEB)
    sh.stream.on('error', () => {})
    for (let i = 1; i <= 30; i++) await sh.resize(100 + i, 40)
    await vi.waitFor(() => expect(shells()[0].sizes.at(-1)).toBe('?w=130&h=40'), 5000)
  })

  it("the web's connection cut: the shell is sent a HUP, once, by the reader", async () => {
    const d = await setup()
    const a = await d.raw({ 'x-p9m-proof': prove(ANN) }, { name: 'p9m-shop', ...WEB })
    expect(a.status).toBe(101)
    a.socket.destroy()
    await vi.waitFor(() => expect(hupsOf(d)).toHaveLength(1), 5000)
    expect(hupsOf(d)[0]).toMatchObject({ container: 'web', script: expect.stringContaining('kill -s HUP') })
    await vi.waitFor(() => expect(d.shells()[0].socket!.destroyed).toBe(true), 5000)
    await new Promise(r => setTimeout(r, 100))
    expect(hupsOf(d)).toHaveLength(1)
  })

  it('the executor gone: the same', async () => {
    const d = await setup()
    listen((await d.exec.innerShell(ANN, 'p9m-shop', WEB)).stream)
    await d.server.close()
    await vi.waitFor(() => expect(hupsOf(d)).toHaveLength(1), 5000)
  })

  it('the reader gone: the terminal ends without an exit code', async () => {
    const { exec, reader } = await setup()
    const sh = await exec.innerShell(ANN, 'p9m-shop', WEB), out = listen(sh.stream)
    await reader.close()
    await vi.waitFor(() => expect(out.ended()).toBe(true), 5000)
    expect(await sh.exitCode()).toBeNull()
  })

  it('a removed sandbox: its shells end; a stopped one ends them itself', async () => {
    const { exec } = await setup()
    const out = listen((await exec.innerShell(ANN, 'p9m-shop', WEB)).stream)
    await dropInner('p9m-shop')
    await new Promise(r => setTimeout(r, 200))
    expect(out.ended()).toBe(false)
    await dropInner('p9m-shop', { streams: true })
    await vi.waitFor(() => expect(out.ended()).toBe(true), 5000)
  })

  it('a container that does not run: Docker\'s own words', async () => {
    const { exec } = await setup()
    await expect(exec.innerShell(ANN, 'p9m-shop', { ...WEB, container: 'stopped' })).rejects.toThrow('is not running')
  })

  it("a token's proof, an old one, another user's, none, and every system task: refused, and no connection is made", async () => {
    const { raw, asked, calls } = await setup()
    const args = { name: 'p9m-shop', ...WEB }
    const as = async (who: Record<string, string>) => (await raw(who, args)).status
    expect(await as({ 'x-p9m-proof': prove({ ...ANN, via: 'token', tokenId: 't1' } as Caller) })).toBe(403)
    expect(await as({ 'x-p9m-proof': prove(ANN, Date.now() - 61_000) })).toBe(401)
    expect(await as({ 'x-p9m-proof': prove(BOB) })).toBe(404)
    expect(await as({})).toBe(401)
    for (const task of ['wake', 'tcp', 'access', 'hub', 'backup', 'follow-up'] as const) expect(await as({ 'x-p9m-principal': encodeCaller({ sub: 'system', role: 'system', via: 'system', task }) }), task).toBeGreaterThanOrEqual(400)
    expect(asked).toEqual([])
    expect(calls.every(c => c.op === 'inner.shell' && c.status >= 400)).toBe(true)
  })

  it('what is not of its form is refused before a connection is made', async () => {
    const { raw, asked } = await setup()
    const more: object[] = [
      { container: 'x;id' }, { container: '' }, { container: undefined }, { cols: 0 }, { rows: 1001 }, { cols: '80' }, { cmd: ['id'] }, { resume: 'x' }, { resume: { resume: RESUME.resume } },
      { resume: { ...RESUME, resume: `${RESUME.resume};id` } }, { resume: { ...RESUME, dir: '/home/agent/workspace/a b' } }, { resume: { ...RESUME, dir: '/home/agent/workspace/../..' } }, { resume: { ...RESUME, more: 1 } }, { name: '../x' },
    ]
    for (const m of more) expect([m, (await raw({ 'x-p9m-proof': prove(ANN) }, { name: 'p9m-shop', ...WEB, ...m })).status]).toEqual([m, 400])
    expect(asked).toEqual([])
  })

  it('1 MiB pasted into a shell that is slow to read arrives whole, and does not wait in anybody\'s memory', async () => {
    const { exec, shells } = await setup(s => { s.pause() })
    const sh = await exec.innerShell(ANN, 'p9m-shop', WEB)
    listen(sh.stream)
    const text = Buffer.alloc(1024 * 1024)
    for (let i = 0; i < text.length; i++) text[i] = 32 + (i * 7 + (i >> 8)) % 90
    let all = false
    sh.stream.write(text, () => { all = true })
    await new Promise(r => setTimeout(r, 500))
    const s = shells()[0]
    expect(s.bytes).toBe(0)
    s.socket!.resume()
    await vi.waitFor(() => expect(s.bytes).toBe(text.length), 10_000)
    expect(all).toBe(true)
    expect(s.typed()).toBe(text.toString())
  })
})

/** Unix sockets open in this process: the web's, the executor's and the reader's ends */
const pipes = () => process.getActiveResourcesInfo().filter(x => x === 'PipeWrap').length

describe('typed input that its shell does not read', { timeout: 60_000 }, () => {
  /** The sandbox's own shell, as the executor has it: its bytes over a socket, and nothing that obeys a HUP */
  async function ownShell(): Promise<{ exec: Executor; kills: () => number; ends: net.Socket[] }> {
    const at = testSocket(), ends: net.Socket[] = []
    let kills = 0
    const docker = net.createServer({ allowHalfOpen: true }, s => { s.pause(); s.on('error', () => {}); ends.push(s) })
    await new Promise<void>(r => docker.listen(at, r))
    closers.push(() => { for (const s of ends) s.destroy(); docker.close() })
    const shell = async (): Promise<ShellHandle> => {
      const stream = net.connect(at)
      await new Promise(r => stream.once('connect', r))
      return { stream, resize: async () => {}, exitCode: async () => 5, kill: async () => { kills++ } }
    }
    return { exec: { ...createInProcessExecutor(), shell } as Executor, kills: () => kills, ends }
  }
  /** What was written goes on no more: every hop waits by now, however busy this machine is */
  const stuck = async (s: { writableLength: number }) => {
    for (let last = -1; s.writableLength !== last;) { last = s.writableLength; await new Promise(r => setTimeout(r, 300)) }
    expect(s.writableLength).toBeGreaterThan(0)
  }
  const paste = async (sh: ShellHandle) => {
    sh.stream.write(Buffer.alloc(16 * 1024 * 1024, 'x'))
    await new Promise(r => setTimeout(r, 200))
    expect(sh.stream.writableLength).toBeGreaterThan(0)
  }

  it.each(['inner', 'own'])('the tab closed (%s): no socket stays and its place is free, whether the shell obeys or not', async kind => {
    const own = await ownShell(), d = await setup(s => { s.pause() }, 2, own.exec)
    const open = () => kind === 'own' ? d.exec.shell(ANN, 'p9m-shop', { cols: 80, rows: 24 }) : d.exec.innerShell(ANN, 'p9m-shop', WEB)
    const before = pipes()
    for (let i = 0; i < 5; i++) {
      const sh = await open()
      listen(sh.stream)
      await paste(sh)
      void sh.kill()
      sh.stream.destroy()
      if (kind === 'own') await vi.waitFor(() => expect(own.kills()).toBe(i + 1), 5000)
      else await vi.waitFor(() => expect(d.hups().length).toBeGreaterThanOrEqual(i + 1), 5000)
      for (const s of own.ends.splice(0)) s.destroy()
    }
    // The last kept connection for calls goes after 5 s
    await vi.waitFor(() => expect(pipes()).toBeLessThanOrEqual(before), { timeout: 15_000, interval: 200 })
  })

  // Docker closes a connection whose input nobody read: at the other end that is one that broke, sometimes before the last words
  it.each([['inner', 'ended'], ['own', 'ended'], ['inner', 'cut'], ['own', 'cut']])('the shell ends by itself (%s, %s): that and its exit code come, and no socket stays', async (kind, how) => {
    const own = await ownShell(), d = await setup(s => { s.pause() }, 2, own.exec)
    const before = pipes()
    for (let i = 0; i < 4; i++) {
      const sh = kind === 'own' ? await d.exec.shell(ANN, 'p9m-shop', { cols: 80, rows: 24 }) : await d.exec.innerShell(ANN, 'p9m-shop', WEB)
      const out = listen(sh.stream)
      await paste(sh)
      if (kind === 'inner') d.shells()[i].code = 5
      const far = kind === 'own' ? own.ends[i] : d.shells()[i].socket!
      if (how === 'cut') far.write('bye', () => far.destroy()); else far.end('bye')
      await vi.waitFor(() => expect(out.ended()).toBe(true), 5000)
      expect(await sh.exitCode()).toBe(5)
      sh.stream.destroy()
    }
    expect(own.kills()).toBe(0)
    for (const s of own.ends) s.destroy()
    await vi.waitFor(() => expect(pipes()).toBeLessThanOrEqual(before), { timeout: 15_000, interval: 200 })
  })

  it('the web killed: the next one that asks ends what was stuck, and nothing of its own', async () => {
    const d = await setup(s => { s.pause() }, 1)
    const a = await d.raw({ 'x-p9m-proof': prove(ANN), 'x-p9m-web': 'one' }, { name: 'p9m-shop', ...WEB })
    a.socket.write(Buffer.alloc(16 * 1024 * 1024, 'x'))
    await stuck(a.socket)
    a.socket.destroy()
    await new Promise(r => setTimeout(r, 200))
    expect(hupsOf(d)).toHaveLength(0) // nothing tells it
    // Whatever it asks for; and the place is free for its first terminal
    await d.exec.call(ANN, 'inner.containers', { name: 'p9m-shop' })
    await vi.waitFor(() => expect(hupsOf(d)).toHaveLength(1), 5000)
    const mine = await d.exec.innerShell(ANN, 'p9m-shop', WEB)
    listen(mine.stream)
    await paste(mine)
    await mine.resize(100, 40)
    await new Promise(r => setTimeout(r, 200))
    expect(d.hups()).toHaveLength(1)
    expect(mine.stream.destroyed).toBe(false)
  })

  it('the web killed while its shell still read: it ends as soon as that waits', async () => {
    const d = await setup()
    const a = await d.raw({ 'x-p9m-proof': prove(ANN), 'x-p9m-web': 'one' }, { name: 'p9m-shop', ...WEB })
    a.socket.write('ls')
    await vi.waitFor(() => expect(d.shells()[0].typed()).toBe('ls'), 5000)
    await d.exec.call(ANN, 'inner.containers', { name: 'p9m-shop' })
    await new Promise(r => setTimeout(r, 200))
    expect(hupsOf(d)).toHaveLength(0)
    d.shells()[0].socket!.pause()
    a.socket.write(Buffer.alloc(16 * 1024 * 1024, 'x'))
    await vi.waitFor(() => expect(hupsOf(d)).toHaveLength(1), 5000)
  })

  /** A question to the reader, as the start `by` of the executor asks it */
  const asking = (d: Awaited<ReturnType<typeof setup>>) => (by: string, op: string, args: object) => {
    const s = net.connect(d.reader.ops)
    s.on('error', () => {})
    closers.push(() => s.destroy())
    s.write(`${JSON.stringify({ op, args, by, ...askedOf('p9m-shop', keys) })}\n`)
    return s
  }
  const answered = (s: net.Socket) => new Promise(r => s.once('data', r))

  it('the executor killed while a shell still read: the reader ends it as soon as that waits', async () => {
    const d = await setup(), ask = asking(d)
    const s = ask('one', 'shell', { id: 'x', ...WEB })
    await answered(s)
    await answered(ask('two', 'shell', { id: 'y', ...WEB }))
    await new Promise(r => setTimeout(r, 200))
    expect(hupsOf(d)).toHaveLength(0)
    d.shells()[0].socket!.pause()
    s.write(Buffer.alloc(16 * 1024 * 1024, 'x'))
    await vi.waitFor(() => expect(hupsOf(d)).toHaveLength(1), 5000)
  })

  it("restore-backups.mjs beside the executor, with a start of its own: no terminal ends", async () => {
    const d = await setup(s => { s.pause() }), ask = asking(d)
    const s = ask('one', 'shell', { id: 'x', ...WEB })
    await answered(s)
    s.write(Buffer.alloc(16 * 1024 * 1024, 'x'))
    await stuck(s)
    await answered(ask('script', 'drop', {}))
    await answered(ask('one', 'containers', {}))
    await new Promise(r => setTimeout(r, 200))
    expect(hupsOf(d)).toHaveLength(0)
    expect(s.destroyed).toBe(false)
    await answered(ask('one', 'shellKill', { id: 'x' })) // not left to the next test
  })

  it('the executor killed: the same in the reader', async () => {
    const d = await setup(s => { s.pause() }), ask = asking(d)
    const s = ask('one', 'shell', { id: 'x', ...WEB })
    await new Promise(r => s.once('data', r))
    s.write(Buffer.alloc(16 * 1024 * 1024, 'x'))
    await stuck(s)
    s.destroy()
    await new Promise(r => setTimeout(r, 200))
    expect(hupsOf(d)).toHaveLength(0) // nothing tells it
    ask('two', 'shell', { id: 'y', ...WEB })
    await vi.waitFor(() => expect(hupsOf(d)).toHaveLength(1), 5000)
    d.shells()[0].socket!.resume() // this end too sees it only once it has read
    await vi.waitFor(() => expect(d.shells()[0].socket!.destroyed).toBe(true), 5000)
  })

  it('a shell that ended by itself leaves no file with its number', async () => {
    const d = await setup()
    const out = listen((await d.exec.innerShell(ANN, 'p9m-shop', WEB)).stream)
    d.shells()[0].socket!.end()
    await vi.waitFor(() => expect(out.ended()).toBe(true), 5000)
    // Its own file: the HUP of the test before may still be on its way
    const file = /\/tmp\/\.p9m-term-r[\w-]+/.exec(d.shells()[0].script)![0]
    await vi.waitFor(() => expect(d.hups().map(e => e.script).filter(s => s.includes(file))).toEqual([`rm -f ${file}`]), 5000)
  })
})
