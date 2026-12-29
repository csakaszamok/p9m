import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-hard-'))
const id = `p9m-test-${crypto.randomBytes(6).toString('hex')}`, at = process.platform === 'win32' ? `\\\\.\\pipe\\${id}` : path.join(dir, 'd.sock')
vi.mock('../../services/dockerClient', () => ({ dockerSocketPath: () => at, dockerode: () => ({}) }))
const { hardDisks, sameLimits, setHardLimit, _resetHardDisks } = await import('../../services/hardDisk')
const { setDiskLimit } = await import('../../services/executor/settings')

const G = 1024 ** 3
let asked: string[], answer: { status: number; body: unknown }, meanwhile = () => {}
const server = http.createServer((req, res) => {
  let body = ''
  req.on('data', d => { body += d })
  req.on('end', () => { asked.push(`${req.method} ${req.url} ${body}`.trim()); meanwhile(); res.writeHead(answer.status); res.end(JSON.stringify(answer.body)) })
})
await new Promise<void>(resolve => server.listen(at, resolve))
afterAll(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }) })

const held = { bytes: 20 * G, files: 5 }, used = { bytes: G, files: 1 }
const uses = (sandboxes: object = { 'p9m-a': { used, limit: null, held } }) => ({ hard: true, why: null, sandboxes })
const compose = (limit?: string) => {
  const file = path.join(dir, `${crypto.randomUUID()}.yml`)
  fs.writeFileSync(file, `services:\n  sandbox:\n    image: x\n    labels:\n      p9m.name: p9m-a\n${limit ? `      p9m.disk_limit: ${limit}\n` : ''}`)
  return file
}
beforeEach(() => { asked = []; meanwhile = () => {}; answer = { status: 200, body: uses() }; _resetHardDisks(); vi.spyOn(console, 'warn').mockImplementation(() => {}); return () => { vi.mocked(console.warn).mockRestore() } })

describe('what the kernel counted', () => {
  it('is asked once for all who want it at the same time, and again after a change', async () => {
    const all = await Promise.all([hardDisks(), hardDisks()])
    expect(all[0]).toEqual({ ...uses(), at: expect.any(String) })
    await hardDisks()
    expect(asked).toEqual(['GET /p9m/disks'])
    await setHardLimit('p9m-a', 30 * G)
    await hardDisks()
    expect(asked).toEqual(['GET /p9m/disks', `POST /p9m/disks/p9m-a {"limit":${30 * G}}`, 'GET /p9m/disks'])
  })
  it('the last one stays while nobody answers; before the first it is not known', async () => {
    answer = { status: 500, body: { message: 'docker-filter: down' } }
    expect(await hardDisks()).toBeNull()
    expect(vi.mocked(console.warn).mock.calls).toEqual([['[disk] what the sandboxes use is not known now: docker-filter: down']])
    _resetHardDisks()
    answer = { status: 200, body: uses() }
    const first = await hardDisks()
    await setHardLimit('p9m-a', null)
    answer = { status: 500, body: { message: 'docker-filter: down' } }
    expect(await hardDisks()).toEqual(first)
  })
  it("Docker's own socket has none", async () => {
    answer = { status: 404, body: { message: 'page not found' } }
    expect(await hardDisks()).toMatchObject({ hard: false, sandboxes: {} })
  })
})

describe('a changed limit', () => {
  it('is in the compose file and holds at once', async () => {
    const file = compose()
    await setDiskLimit('p9m-a', 30 * G, file)
    expect([fs.readFileSync(file, 'utf8'), asked]).toEqual([expect.stringContaining('p9m.disk_limit: 30720m'), [`POST /p9m/disks/p9m-a {"limit":${30 * G}}`]])
  })
  it('refused, it is in neither', async () => {
    const file = compose('10g'), before = fs.readFileSync(file, 'utf8')
    answer = { status: 500, body: { message: 'docker-filter: not now' } }
    await expect(setDiskLimit('p9m-a', 30 * G, file)).rejects.toThrow('not now')
    expect(fs.readFileSync(file, 'utf8')).toBe(before)
  })
  it('what others write into the file meanwhile stays, refused or not', async () => {
    for (const status of [200, 500]) {
      const file = compose('10g')
      answer = { status, body: { message: 'docker-filter: not now' } }
      meanwhile = () => fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('image: x', 'image: other'))
      await setDiskLimit('p9m-a', 30 * G, file).catch(() => {})
      expect(fs.readFileSync(file, 'utf8')).toContain('image: other')
      expect(fs.readFileSync(file, 'utf8')).toContain(`p9m.disk_limit: ${status === 200 ? '30720m' : '10g'}`)
    }
  })
})

describe('the limits in the compose files', () => {
  it('count, where the kernel has another one', async () => {
    const files: Record<string, string> = { same: compose('10g'), other: compose('30g'), none: compose(), waits: compose('30g'), gone: path.join(dir, 'gone.yml') }
    const of = (limit: number | null, more: object = {}) => ({ used, limit, held, ...more })
    await sameLimits({ ...uses({ same: of(10 * G), other: of(10 * G), none: of(10 * G), waits: of(null, { held: null }), gone: of(G) }), at: '' } as never, name => files[name])
    expect(asked).toEqual([`POST /p9m/disks/other {"limit":${30 * G}}`, 'POST /p9m/disks/none {"limit":null}'])
    expect(vi.mocked(console.warn)).not.toHaveBeenCalled()
  })
})
