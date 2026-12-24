import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { generateCertBundle } from '../../services/tls'
import { createdCompose } from '../helpers/createdCompose'
import { sandboxMeta } from '../helpers/sandboxMeta'
import type { SandboxMeta } from '../../services/docker'

// Whose sandbox it is, from Docker's label (awake) or its compose file (deep sleep), where the create writes a $ as $$:
// the real listing and access check, only Docker itself is not there
const keys = generateCertBundle('127.0.0.1', 'p9m-shop', 1024, ['shop-docker.lvh.me'])
const top = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-link-owner-'))
const BOXES = path.join(top, 'boxes')
vi.stubEnv('SANDBOXES_DIR', BOXES)
vi.stubEnv('ACCESS_TOKENS_FILE', path.join(top, 'access-tokens.json'))
vi.stubEnv('PUBLIC_URL', 'https://p9m.example.com')
let live: SandboxMeta[] = []
vi.mock('../../services/docker', async orig => ({ ...(await orig<object>()), listManagedContainers: vi.fn(async () => live), getSandboxState: vi.fn(async () => null) }))
vi.mock('../../services/dockerAccess', () => ({ dockerAccessState: () => 'ready', dockerHostName: () => 'shop-docker.lvh.me' }))
const { deepSleepMeta } = await import('../../services/deepSleeping')
const { forgetSandboxDir } = await import('../../services/sandboxPaths')
const { createToken } = await import('../../services/tokens')
const { default: post } = await import('../../routes/sandboxes/[name]/project-link/POST')
const { default: download } = await import('../../routes/project-dir/[token]/GET')

/** p9m-shop is this user's; awake: with its container, whose label has the owner as it is */
function shopOf(owner: string, awake: boolean) {
  fs.rmSync(BOXES, { recursive: true, force: true })
  const dir = path.join(BOXES, 'someone', 'p9m-shop')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'docker-compose.yml'), createdCompose('p9m-shop', owner, '2026-12-22T10:00:00.000Z'))
  fs.mkdirSync(path.join(dir, 'certs/client'), { recursive: true })
  for (const [f, v] of [['ca.pem', keys.caCert], ['cert.pem', keys.clientCert], ['key.pem', keys.clientKey]]) fs.writeFileSync(path.join(dir, 'certs/client', f), v)
  forgetSandboxDir()
  live = awake ? [sandboxMeta({ name: 'p9m-shop', owner })] : []
}
const ask = (user: string) => post(new Request('http://localhost/sandboxes/p9m-shop/project-link', { method: 'POST', headers: { Authorization: `Bearer ${createToken(user, 't', '30d').token}` } }))
const OWNERS = ['ann@x.test', 'an$n@x.test', 'an$$n@x.test', 'an$$$n@x.test', 'an$$$$n@x.test']

beforeEach(() => { fs.rmSync(process.env.ACCESS_TOKENS_FILE!, { force: true }) })
afterEach(() => { live = [] })

describe('an owner with a $ in the address', () => {
  it('is in deep sleep who they are awake', () => {
    for (const owner of OWNERS) { shopOf(owner, false); expect(deepSleepMeta('p9m-shop')!.owner).toBe(owner) }
  })

  it('one written bare that YAML reads as a number: no error, which would take the whole list with it', () => {
    shopOf('ann@x.test', false)
    const file = path.join(BOXES, 'someone', 'p9m-shop', 'docker-compose.yml')
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/^(\s*p9m\.owner:).*$/m, '$1 1234'))
    expect(deepSleepMeta('p9m-shop')!.owner).toBe('1234')
  })

  it.each([['awake', true], ['in deep sleep', false]])('%s: the link and its keys for the owner, 404 for who differs only in how many $ there are', async (_how, awake) => {
    for (const owner of OWNERS) {
      shopOf(owner, awake)
      for (const user of OWNERS) {
        const res = await ask(user)
        expect(res.status, `${user} asks for ${owner}'s`).toBe(user === owner ? 200 : 404)
        if (user === owner) expect((await download(new Request((await res.json()).url))).status).toBe(200)
      }
    }
  })
})
