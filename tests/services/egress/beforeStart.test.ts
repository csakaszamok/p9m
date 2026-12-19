import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import yaml from 'js-yaml'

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
/** Its project's containers, as Docker would list them */
let containers: Array<{ service: string; state: string; error: string }> = []
vi.mock('../../../services/docker', () => ({ restartIfRunning: async (n: string) => { restarted.push(n) }, projectContainers: async () => containers }))

const { envoyBeforeStart } = await import('../../../services/egress/beforeStart')
const g = await import('../../../services/egress/gateways')
const { writeState } = await import('../../../services/egress/state')
const { forgetSandboxDir } = await import('../../../services/sandboxPaths')
const { EGRESS_IMAGE } = await import('../../../services/egress/image')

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
  containers = []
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

  describe("a gateway on an older image (the start's migration left it: held, locked, pending)", () => {
    const PREVIOUS = 'ghcr.io/csakaszamok/p9m-egress:1.0.0'
    const ON_PREVIOUS = `services:\n  sandbox:\n    image: ghcr.io/csakaszamok/foxglove:0.15.0-sysbox\n  egress:\n    image: ${PREVIOUS}\n    networks:\n      egress-net: { ipv4_address: 10.214.1.0 }\n`
    const compose = () => fs.readFileSync(path.join(dir, 'docker-compose.yml'), 'utf8')
    /** ON_PREVIOUS on EGRESS_IMAGE, the gateway's forwarding on (it passes ping) */
    const onCurrent = () => {
      const doc = yaml.load(ON_PREVIOUS.replace(PREVIOUS, EGRESS_IMAGE)) as { services: { egress: Record<string, unknown> } }
      doc.services.egress.sysctls = { 'net.ipv4.ip_forward': '1', 'net.ipv6.conf.all.disable_ipv6': '1' }
      return doc
    }
    it('no gateway container (deep sleep): the file names EGRESS_IMAGE before compose makes it, nothing else changed', async () => {
      put(ON_PREVIOUS)
      await envoyBeforeStart('p9m-a')
      expect(yaml.load(compose())).toEqual(onCurrent())
      expect(fs.existsSync(path.join(dir, 'envoy.yaml'))).toBe(true)
    })
    it('also while the firewall is pending (the Docker filter refuses the old image all the same)', async () => {
      put(ON_PREVIOUS)
      g.setEgressAddress(null)
      await envoyBeforeStart('p9m-a')
      expect(yaml.load(compose())).toEqual(onCurrent())
    })
    it('its gateway container is there: started as it is, the file left for the migration', async () => {
      put(ON_PREVIOUS)
      containers = [{ service: 'sandbox', state: 'exited', error: '' }, { service: 'egress', state: 'exited', error: '' }]
      await envoyBeforeStart('p9m-a')
      expect(compose()).toBe(ON_PREVIOUS)
    })
  })
})
