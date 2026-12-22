import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { describe, expect, it } from 'vitest'
import { scriptAllowed, startScriptSocket } from '../../services/scriptSocket'
// @ts-expect-error a plain .mjs script
import { web } from '../../scripts/web-call.mjs'

describe("the admin scripts' socket", () => {
  it('takes only the routes the scripts use', () => {
    for (const [m, u] of [['POST', '/sandboxes'], ['GET', '/sandboxes/p9m-a'], ['GET', '/sandboxes/p9m-a/ports'], ['PUT', '/sandboxes/p9m-a/ports'],
      ['POST', '/sandboxes/p9m-a/copy-claim'], ['POST', '/sandboxes/p9m-a/start'], ['POST', '/sandboxes/p9m-a/stop'], ['POST', '/sandboxes/p9m-a/keep-awake'],
      ['POST', '/audit/events'], ['GET', '/egress/settings'], ['GET', '/sandboxes/p9m-team_app'], ['GET', `/sandboxes/p9m-${'x'.repeat(63)}`],
      ['GET', `/sandboxes/myprefix-${'x'.repeat(63)}/ports`]]) expect(scriptAllowed(m, u), `${m} ${u}`).toBe(true)
    for (const [m, u] of [['DELETE', '/sandboxes/p9m-a'], ['PUT', '/egress/settings'], ['GET', '/admin'], ['POST', '/sandboxes/p9m-a/docker-keys'],
      ['GET', '/sandboxes/p9m-a/../admin'], ['GET', '/sandboxes/P9M-A'], ['GET', '/sandboxes/p9m.a'], ['GET', `/sandboxes/${'x'.repeat(129)}`], ['POST', '/tokens'], ['GET', '/me'], [undefined, '/sandboxes']]) expect(scriptAllowed(m, u), `${m} ${u}`).toBe(false)
  })

  it.skipIf(process.platform === 'win32')("makes each request the admin's, refuses the rest, and is reached by web-call.mjs", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-web-'))
    const at = path.join(dir, 'web.sock')
    const seen: Array<{ url?: string; auth?: string; cookie?: string; fwd?: string }> = []
    const handle = async (req: IncomingMessage, res: ServerResponse) => {
      seen.push({ url: req.url, auth: req.headers.authorization, cookie: req.headers.cookie, fwd: req.headers['x-forwarded-for'] as string | undefined })
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }))
    }
    const server = await startScriptSocket(handle, { path: at, token: 'the-admin-token', log: () => {} })
    try {
      expect(fs.statSync(at).mode & 0o777).toBe(0o600)
      expect(await web('GET', '/sandboxes/p9m-a', undefined, { socket: at })).toEqual({ status: 200, json: { ok: true } })
      expect((await web('DELETE', '/sandboxes/p9m-a', undefined, { socket: at })).status).toBe(403)
      expect(seen).toEqual([{ url: '/sandboxes/p9m-a', auth: 'Bearer the-admin-token', cookie: undefined, fwd: undefined }])
      await expect(web('GET', '/sandboxes/p9m-a', undefined, { socket: path.join(dir, 'none.sock') })).rejects.toThrow(/not listening .*p9m-executor/)
    } finally { server?.close(); fs.rmSync(dir, { recursive: true, force: true }) }
  })

  it('without its folder (an old docker-compose.yml) it says so and does not listen', async () => {
    const said: string[] = []
    expect(await startScriptSocket(async () => {}, { path: '/no/such/dir/web.sock', token: 'x', log: s => said.push(s) })).toBeNull()
    expect(said[0]).toMatch(/no socket for the admin scripts/)
  })
})
