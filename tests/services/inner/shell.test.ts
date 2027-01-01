import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import type { Duplex } from 'node:stream'
import { startInnerCarrier } from '../../../services/innerCarrier'
import { CONTAINER_SHELL, hupScript, resumeScript } from '../../../services/inner/shell'
import { hupOf } from '../../../services/ttyShell'
import { generateCertBundle, type CertBundle } from '../../../services/tls'
import { fakeShells } from '../../helpers/fakeShells'
import { askedOf } from '../../helpers/reader'
import { readerProcess } from '../../helpers/readerProcess'

const closers: Array<() => unknown> = []
afterEach(async () => { while (closers.length) await closers.pop()!() })
const wait = (ms: number) => new Promise(r => setTimeout(r, ms))
const linux = process.platform === 'linux'
const run = (script: string) => execFileSync('sh', ['-c', script]).toString().trim()

describe("the script of a container's shell", () => {
  it.skipIf(!linux)("picks a shell to run (the user's login shell, else bash, else sh), never nologin", () => {
    const out = run(CONTAINER_SHELL('/dev/null', 'echo "$s"'))
    expect(out).toMatch(/\w$/)
    expect(out).not.toMatch(/nologin|false/)
  })
  it('runs claude --resume in the folder, then leaves the login shell', () => {
    expect(CONTAINER_SHELL('/dev/null', resumeScript({ resume: '0f8e2a4c-1b3d-4e5f-8a9b-0c1d2e3f4a5b', dir: '/home/agent/workspace/shop' })))
      .toMatch(/cd \/home\/agent\/workspace\/shop 2>\/dev\/null \|\| cd; "\$s" -l -c 'claude --resume 0f8e2a4c-1b3d-4e5f-8a9b-0c1d2e3f4a5b'; exec "\$s" -l$/)
    expect(CONTAINER_SHELL('/dev/null')).toMatch(/\nexec "\$s" -l$/)
  })

  describe.skipIf(!linux)('and the ones left behind', () => {
    // A folder of its own in place of /tmp: these scripts end every other terminal whose file they find, and in /tmp are
    // those of whoever runs the tests in a browser terminal of p9m
    const own = fs.mkdtempSync(path.join(os.tmpdir(), 'left-shells-'))
    afterAll(() => fs.rmSync(own, { recursive: true, force: true }))
    const at = (n: string) => `${own}/.p9m-term-r${n}-${process.pid}`
    function shellAt(file: string, then: string): string {
      const script = CONTAINER_SHELL(file.replace(`${own}/`, '/tmp/'), then).replaceAll('/tmp/.p9m-term-r', `${own}/.p9m-term-r`)
      if (script.includes('/tmp/.p9m-term-r')) throw new Error('it would end the terminals of this computer')
      return script
    }
    /** A shell as it was opened by a reader: its pid file is this one */
    async function open(file: string): Promise<ChildProcess> {
      const c = spawn('sh', ['-c', shellAt(file, 'exec sleep 60')], { detached: true, stdio: 'ignore' })
      closers.push(() => { c.kill('SIGKILL'); fs.rmSync(file, { force: true }) })
      await vi.waitFor(() => expect(fs.readFileSync(file, 'utf8')).toMatch(/^\d+ \d+\n$/), 5000)
      return c
    }

    it('are ended by the next shell of a later start; those of its own start, and another program that has the number now, are not', async () => {
      const left = await open(at('old1')), same = await open(at('new1')), other = spawn('sleep', ['60'], { detached: true, stdio: 'ignore' })
      closers.push(() => { other.kill('SIGKILL') })
      fs.writeFileSync(at('old2'), `${other.pid} 1\n`)
      for (const [i, odd] of ['', '1 1\n', '-1 1\n', '0 0\n', 'x y\n', '$(id) 1\n'].entries()) fs.writeFileSync(at(`odd${i}`), odd)
      expect(run(shellAt(`${at('new1')}b`, 'echo there'))).toBe('there')
      await vi.waitFor(() => expect(left.signalCode).toBe('SIGHUP'), 5000)
      await wait(100)
      expect([same.exitCode, same.signalCode, other.exitCode, other.signalCode]).toEqual([null, null, null, null])
      expect(fs.readdirSync(own).filter(f => f.startsWith('.p9m-term-r') && f.endsWith(String(process.pid)))).toEqual([path.basename(at('new1'))])
      fs.rmSync(`${at('new1')}b`, { force: true })
    })
    const SHELLS = ['dash', 'bash', 'busybox'].filter(s => { try { execFileSync('sh', ['-c', `command -v ${s}`]); return true } catch { return false } })
    const by = (shell: string, script: string) => execFileSync(shell, path.basename(shell) === 'busybox' ? ['sh', '-c', script] : ['-c', script], { env: { PATH: '/nowhere' } }).toString().trim()
    it.each(SHELLS)('%s: when a shell began is found without sed or cut, whatever the program is called', async shell => {
      const c = spawn('bash', ['-c', 'exec -a "a) 1 2 (b" sleep 60'], { stdio: 'ignore' })
      closers.push(() => { c.kill('SIGKILL') })
      await wait(100)
      const began = /^began\(\).*$/m.exec(CONTAINER_SHELL('/dev/null'))![0]
      const stat = fs.readFileSync(`/proc/${c.pid}/stat`, 'utf8')
      expect(by(fs.existsSync(`/usr/bin/${shell}`) ? `/usr/bin/${shell}` : `/bin/${shell}`, `${began}\nbegan ${c.pid}; began 999999999`)).toBe(stat.slice(stat.lastIndexOf(') ') + 2).split(' ')[19])
    })
    it.each(SHELLS)('%s: a closed terminal ends its shell and what runs in it, of a container and the sandbox\'s own; also when its file is written a moment later', async shell => {
      for (const [i, script] of [hupScript, hupOf].entries()) {
        const file = at(`late${i}`), c = spawn('sh', ['-c', `sleep 0.4; ${shellAt(file, 'sleep 60 & wait')}`], { detached: true, stdio: 'ignore' })
        closers.push(() => { try { process.kill(-c.pid!, 'SIGKILL') } catch { /* gone */ } fs.rmSync(file, { force: true }) })
        execFileSync(shell, [...(shell === 'busybox' ? ['sh'] : []), '-c', script(file)])
        await vi.waitFor(() => expect(c.signalCode).toBe('SIGHUP'), 5000)
        await vi.waitFor(() => expect(() => process.kill(-c.pid!, 0)).toThrow(), 5000)
        expect(fs.existsSync(file)).toBe(false)
      }
    })
    it.each(SHELLS)('%s: what runs in the foreground of a closed terminal ends, in a group of its own and with a shell that passes nothing on', async shell => {
      for (const [i, script] of [hupScript, hupOf].entries()) {
        // The shell stays (it only notes the HUP), so the kernel sends none: as in gVisor, which never does
        const file = at(`front${i}`), front = at(`sleep${i}`)
        const inside = shellAt(file, `trap : HUP; set -m; sh -c 'echo $$ > ${front}; exec sleep 60'; sleep 60`)
        const c = spawn('script', ['-qec', 'exec sh -c "$INSIDE"', '/dev/null'], { env: { ...process.env, SHELL: '/bin/sh', INSIDE: inside }, stdio: ['pipe', 'ignore', 'ignore'] })
        closers.push(() => { c.kill('SIGKILL'); for (const f of [file, front]) fs.rmSync(f, { force: true }) })
        const pid = await vi.waitFor(() => { const n = Number(fs.readFileSync(front, 'utf8')); expect(n).toBeGreaterThan(1); return n }, 5000)
        closers.push(() => { try { process.kill(pid, 'SIGKILL') } catch { /* gone */ } })
        execFileSync(shell, [...(shell === 'busybox' ? ['sh'] : []), '-c', script(file)])
        await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), 5000)
      }
    })
    it('a closed terminal: its shell alone is ended', async () => {
      const mine = await open(at('new2')), other = await open(at('new3'))
      run(hupScript(at('new2')))
      await vi.waitFor(() => expect(mine.signalCode).toBe('SIGHUP'), 5000)
      expect([other.signalCode, fs.existsSync(at('new2'))]).toEqual([null, false])
      run(hupScript(at('none')))
    })
  })
})

describe.skipIf(!linux)('shells in a reader of its own process', { timeout: 120_000 }, () => {
  let dir: string, loudKeys: CertBundle, keys: CertBundle
  beforeAll(() => { keys = generateCertBundle('127.0.0.1', 'p9m-quiet'); loudKeys = generateCertBundle('127.0.0.1', 'p9m-loud') }, 60_000)
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inner-shell-')) })
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }) })

  async function start(ports: Record<string, number>) {
    const r = await readerProcess(dir)
    closers.push(() => { r.child.kill('SIGKILL'); return r.end })
    const web = startInnerCarrier({ socketPath: r.web, known: () => true, connect: name => net.connect({ host: '127.0.0.1', port: ports[name], allowHalfOpen: true }) })
    closers.push(() => web.stop())
    const open = async (name: string, k: CertBundle, container: string) => {
      const s = net.connect(r.ops)
      s.on('error', () => {})
      closers.push(() => s.destroy())
      s.write(`${JSON.stringify({ op: 'shell', args: { id: crypto.randomUUID(), container, cols: 80, rows: 24 }, ...askedOf(name, k) })}\n`)
      expect(String(await new Promise(done => s.once('data', done)))).toMatch(/^\{"ok":true\}\n/)
      return s
    }
    return { r, open, web }
  }
  /** Writes without end, as fast as it is read */
  const flood = (s: Duplex) => { const line = Buffer.from('y\r\n'.repeat(20_000)); const more = () => { while (!s.destroyed && s.write(line)); }; s.on('drain', more); more() }
  /** From a key to its echo, in ms, the middle and the longest one */
  async function echo(s: net.Socket): Promise<{ middle: number; longest: number }> {
    const took: number[] = []
    let got = ''
    const on = (c: Buffer) => { got = (got + c.toString()).slice(-200_000) }
    s.on('data', on)
    for (let i = 0; i < 25; i++) {
      const key = `<${i}>`, from = performance.now()
      s.write(key)
      while (!got.includes(key)) { if (performance.now() - from > 10_000) break; await wait(1) }
      took.push(performance.now() - from)
      await wait(20)
    }
    s.off('data', on)
    took.sort((a, b) => a - b)
    return { middle: took[12], longest: took[24] }
  }

  it("a key's echo beside a terminal that floods: under 100 ms in the middle, whoever's it is", async () => {
    const loud = await fakeShells(loudKeys, flood)
    const quiet = await fakeShells(keys, (s, e) => { if (e.container === 'loud') flood(s); else s.on('data', c => { if (!String(c).startsWith('{')) s.write(c) }) })
    closers.push(() => loud.docker.close(), () => quiet.docker.close())
    const { open } = await start({ 'p9m-loud': loud.docker.port, 'p9m-quiet': quiet.docker.port })
    const mine = await open('p9m-quiet', keys, 'web')
    const alone = await echo(mine)
    let heard = 0
    const other = await open('p9m-loud', loudKeys, 'web')
    other.on('data', c => { heard += c.length })
    await vi.waitFor(() => expect(heard).toBeGreaterThan(1_000_000), 60_000)
    const at = heard, since = performance.now(), besideAnother = await echo(mine), floodMiBs = Math.round((heard - at) / 1048.576 / (performance.now() - since) * 10) / 10
    other.destroy()
    let own = 0
    const second = await open('p9m-quiet', keys, 'loud')
    second.on('data', c => { own += c.length })
    await vi.waitFor(() => expect(own).toBeGreaterThan(1_000_000), 60_000)
    const besideOwn = await echo(mine)
    console.log('ECHO', JSON.stringify({ alone, besideAnother, besideOwn, floodMiBs }))
    expect(besideAnother.middle).toBeLessThan(100)
    expect(besideOwn.middle).toBeLessThan(500)
  })

  it('1 MiB typed into a shell that does not read yet: whole, with no more than a few MiB of memory', async () => {
    const d = await fakeShells(keys, s => { s.pause() })
    closers.push(() => d.docker.close())
    const { open, r } = await start({ 'p9m-quiet': d.docker.port })
    const s = await open('p9m-quiet', keys, 'web')
    s.resume()
    const before = r.memory()
    for (let i = 0; i < 16; i++) s.write(Buffer.alloc(1024 * 1024, 97 + i))
    await wait(1500)
    const most = r.memory()
    console.log(`PASTE memory before ${Math.round(before)}, held ${Math.round(most)}`)
    expect(most - before).toBeLessThan(16)
    const [e] = d.shells()
    e.socket!.resume()
    await vi.waitFor(() => expect(e.bytes).toBe(16 * 1024 * 1024), 60_000)
    expect(e.typed()).toBe(Array.from({ length: 16 }, (_, i) => String.fromCharCode(97 + i).repeat(1024 * 1024)).join(''))
  })

  it('the reader killed: the terminal ends, and the next one ends what it left', async () => {
    const d = await fakeShells(keys)
    closers.push(() => d.docker.close())
    const first = await start({ 'p9m-quiet': d.docker.port })
    const s = await first.open('p9m-quiet', keys, 'web')
    s.resume()
    const ended = new Promise(done => s.once('close', done))
    first.r.child.kill('SIGKILL')
    await ended
    first.web.stop()
    expect(d.hups()).toEqual([])
    const again = await start({ 'p9m-quiet': d.docker.port })
    await again.open('p9m-quiet', keys, 'web')
    const [a, b] = d.shells().map(e => /echo "\$\$ .*> (\/tmp\/\.p9m-term-r(\w+)-[\w-]+)/.exec(e.script)!)
    expect(a[2]).not.toBe(b[2])
    // What it leaves alone is its own start's, not the first one's
    expect(d.shells()[1].script).toContain(`/tmp/.p9m-term-r${b[2]}-*`)
    expect(d.shells()[1].script).not.toContain(a[2])
  })
})
