import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-egress-before-start-'))
vi.stubEnv('SANDBOXES_DIR', root)
vi.stubEnv('EGRESS_SETTINGS_FILE', path.join(root, 'egress.json'))
vi.stubEnv('EGRESS_FIREWALL', '')
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

const restarted: string[] = []
let failWrite = false
vi.mock('../../../services/sandboxFs', async orig => {
  const real = await orig<typeof import('../../../services/sandboxFs')>()
  return { ...real, writeSandboxFileAtomic: (...a: Parameters<typeof real.writeSandboxFileAtomic>) => { if (failWrite) throw new Error('EROFS'); return real.writeSandboxFileAtomic(...a) } }
})
vi.mock('../../../services/docker', () => ({ restartIfRunning: async (n: string) => { restarted.push(n) } }))

const { envoyBeforeStart } = await import('../../../services/egress/beforeStart')
const g = await import('../../../services/egress/gateways')
const { writeState } = await import('../../../services/egress/state')
const { forgetSandboxDir } = await import('../../../services/sandboxPaths')

const dir = path.join(root, 'admin', 'p9m-a')
const envoy = () => fs.readFileSync(path.join(dir, 'envoy.yaml'), 'utf8')
const put = (text: string) => {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'docker-compose.yml'), text)
  forgetSandboxDir()
  g.forgetGateways()
}
const GATED = 'services:\n  egress:\n    networks:\n      egress-net: { ipv4_address: 10.214.1.0 }\n'

beforeEach(() => {
  fs.rmSync(path.join(root, 'admin'), { recursive: true, force: true })
  restarted.length = 0
  g.setEgressAddress('10.214.0.2')
  vi.stubEnv('EGRESS_FIREWALL', '')
})

describe('envoyBeforeStart', () => {
  it("egress.json changed behind Purgatorium's back: the next start writes Envoy's file from it", async () => {
    put(GATED)
    writeState('p9m-a', { mode: 'monitor', baseList: true, gateway: true, entries: [] })
    await g.applyMode('p9m-a')
    const monitor = envoy()
    // As clone-sandbox.mjs's unpack writes it: the file only
    fs.writeFileSync(path.join(dir, 'egress.json'), JSON.stringify({ mode: 'block', baseList: true, gateway: true, entries: [] }))
    await envoyBeforeStart('p9m-a')
    expect(envoy()).not.toBe(monitor)
    expect(envoy()).not.toMatch(/upstream_connect_mode: IMMEDIATE/)
    // Nothing changed since: the file is left, the gateway not restarted again
    const n = restarted.length
    await envoyBeforeStart('p9m-a')
    expect(restarted.length).toBe(n)
  })
  it('no gateway, or the firewall off: nothing written', async () => {
    put('services:\n  sandbox: {}\n')
    await envoyBeforeStart('p9m-a')
    expect(fs.existsSync(path.join(dir, 'envoy.yaml'))).toBe(false)
    put(GATED)
    vi.stubEnv('EGRESS_FIREWALL', 'off')
    await envoyBeforeStart('p9m-a')
    expect(fs.existsSync(path.join(dir, 'envoy.yaml'))).toBe(false)
  })
  it('it cannot be written: the start is refused (it would run more open than its rules)', async () => {
    put(GATED)
    fs.writeFileSync(path.join(dir, 'egress.json'), JSON.stringify({ mode: 'block', baseList: true, gateway: true, entries: [] }))
    failWrite = true
    try { await expect(envoyBeforeStart('p9m-a')).rejects.toThrow('EROFS') } finally { failWrite = false }
  })
})
