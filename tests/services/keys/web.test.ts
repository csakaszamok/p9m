import { beforeEach, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-keys-web-'))
vi.stubEnv('SANDBOXES_DIR', path.join(root, 'sandboxes'))
vi.stubEnv('EGRESS_SETTINGS_FILE', path.join(root, 'egress.json'))
vi.stubEnv('EGRESS_SEEN_DIR', path.join(root, 'seen'))
const { webAnswers } = await import('../../../services/keys/web')
const { writeState } = await import('../../../services/executor/egressFiles')
const { forgetGateways } = await import('../../../services/egress/gateways')
const { forgetSandboxDir } = await import('../../../services/sandboxPaths')

const S = 'p9m-a', IP = '10.214.1.1'
const GITHUB = { host: 'github.com', port: 443, address: '140.82.121.4' }
const dir = path.join(root, 'sandboxes', 'alice', S)
const compose = (created: string | null) => `services:\n  sandbox:\n    labels:\n      p9m.owner: alice\n${created ? `      p9m.created_at: "${created}"\n` : ''}  egress:\n    networks:\n      egress-net: { ipv4_address: ${IP} }\n`
const who = (ip = IP, reach: typeof GITHUB | null = GITHUB) => webAnswers.who({ ip, reach })
beforeEach(() => {
  fs.rmSync(path.join(root, 'sandboxes'), { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'docker-compose.yml'), compose('2027-01-01T00:00:00Z'))
  forgetSandboxDir()
  forgetGateways()
  writeState(S, { mode: 'block', baseList: false, gateway: true, entries: [{ host: 'github.com', port: 443, by: 'alice', role: 'user', at: '2027-01-01T00:00:00Z' }] })
})

it('the sandbox behind a gateway, its owner and when it was made', () => {
  expect(who()).toEqual({ name: S, owner: 'alice', created: '2027-01-01T00:00:00Z', allowed: true })
  expect(who('10.214.1.2')).toBe(null)
})
it('allowed is what its firewall says of that very connection', () => {
  expect(who(IP, null)?.allowed).toBe(false)
  expect(who(IP, { ...GITHUB, port: 22 })?.allowed).toBe(false)
  expect(who(IP, { ...GITHUB, host: 'gitlab.com' })?.allowed).toBe(false)
  // A name that leads into the server's own network
  for (const address of ['10.0.0.5', '169.254.169.254', '127.0.0.1']) expect(who(IP, { ...GITHUB, address })?.allowed, address).toBe(false)
  writeState(S, { mode: 'block', baseList: false, gateway: true, entries: [] })
  expect(who()?.allowed).toBe(false)
})
it('a sandbox that does not say when it was made has no tokens', () => {
  fs.writeFileSync(path.join(dir, 'docker-compose.yml'), compose(null))
  forgetSandboxDir()
  expect(who()).toBe(null)
})
