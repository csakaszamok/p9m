import { afterEach, describe, expect, it } from 'vitest'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fakeWeb, scriptLogin } from '../helpers/fakeWeb'

const run = (...args: string[]) => spawnSync(process.execPath, [path.join(process.cwd(), 'scripts/clone-sandbox.mjs'), ...args], { encoding: 'utf8' })

describe('clone-sandbox unpack', () => {
  it('takes no name for the new sandbox: the server gives it', () => {
    const r = run('unpack', 'some-copy', 'shop')
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('unpack <copy> [--owner <e-mail>]')
    expect(r.stderr).not.toContain('<new name>')
  })
  it('the copy alone is enough', () => {
    const r = run('unpack', 'no-such-copy')
    expect(r.stderr).toContain('no copy at')
  })
})

// With a docker of its own that has one volume and runs nothing, and a web that answers for one sandbox
describe.skipIf(process.platform === 'win32')('clone-sandbox and host folders', () => {
  const closers: Array<() => unknown> = []
  afterEach(async () => { while (closers.length) await closers.pop()!() })
  it('pack notes which it had, and unpack says that they did not come along', async () => {
    const top = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-clone-')), file = (...p: string[]) => path.join(top, ...p)
    closers.push(() => fs.rmSync(top, { recursive: true, force: true }))
    fs.mkdirSync(file('sandboxes', 'admin', 'p9m-a'), { recursive: true }); fs.mkdirSync(file('bin'))
    fs.writeFileSync(file('sandboxes', 'admin', 'p9m-a', 'docker-compose.yml'), 'services:\n  sandbox:\n    command: x\n')
    fs.writeFileSync(file('bin', 'docker'), `#!/bin/sh
case "$*" in
  info*) echo '["name=seccomp,profile=builtin"]';;
  'volume ls'*) echo 'p9m-a_docker_data ';;
  *State.Running*) echo false;;
  *State.StartedAt*) echo then;;
  run*) case "$*" in *' -czf '*) echo packed;; *) cat >/dev/null;; esac;;
esac
`, { mode: 0o755 })
    const made: unknown[] = []
    const web = await fakeWeb((req, body) => {
      const at = `${req.method} ${req.url}`
      if (at === 'POST /sandboxes') { made.push(JSON.parse(body)); return [201, { name: 'p9m-b' }] }
      return [200, at === 'GET /sandboxes/p9m-a' ? { name: 'p9m-a', owner: 'admin', status: 'exited', runtime: 'sysbox', template: 'workspace' }
        : at === 'GET /sandboxes/p9m-a/mounts' ? { mounts: [{ host: '/srv/shop', target: '/mnt/workspace', readonly: false }] } : { via: 'admin' }]
    })
    const login = await scriptLogin()
    closers.push(web.close, login.close)
    const env = { ...process.env, PATH: `${file('bin')}${path.delimiter}${process.env.PATH}`, P9M_COPIES_DIR: file('copies'), SANDBOXES_DIR: file('sandboxes'), P9M_RUNTIMES_DIR: path.join(process.cwd(), 'runtimes'), P9M_WEB_SOCKET: web.socket, P9M_LOGIN_SCRIPTS_SOCKET: login.socket }
    const clone = (...args: string[]) => new Promise<{ code: number | null; out: string; err: string }>(resolve => {
      const p = spawn(process.execPath, [path.join(process.cwd(), 'scripts/clone-sandbox.mjs'), ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] })
      let out = '', err = ''
      p.stdout.on('data', d => { out += d }); p.stderr.on('data', d => { err += d })
      p.on('close', code => resolve({ code, out, err }))
    })
    expect(await clone('pack', 'p9m-a')).toMatchObject({ code: 0, err: '' })
    const [copy] = fs.readdirSync(file('copies'))
    const manifest = JSON.parse(fs.readFileSync(file('copies', copy, 'manifest.json'), 'utf8'))
    expect(manifest.mounts).toEqual([{ host: '/srv/shop', target: '/mnt/workspace', readonly: false }])
    const r = await clone('unpack', copy)
    expect([r.code, r.err]).toEqual([0, ''])
    expect(r.out).toContain("Its host mounts were not made, since this server's folders may differ (Mounts in its panel): /srv/shop at /mnt/workspace\n")
    expect(made).toEqual([expect.not.objectContaining({ mounts: expect.anything() })])
  }, 30_000)
})
