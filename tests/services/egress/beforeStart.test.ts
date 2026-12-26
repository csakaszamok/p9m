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
const made: string[] = []
let imageThere = true, failAt = '', asked = 0, composing = false
/** The sandbox is put to sleep right after this one was made */
let sleepAfter = ''
const stops: string[] = []
vi.mock('../../../services/compose', () => ({ startUnderWay: () => composing, composeStop: async (p: string) => { stops.push(p) }, composeUpService: async (_: string, service: string, start: boolean) => { made.push(`${service}:${start}`); containers = containers.filter(c => c.service !== service); if (service === failAt) throw new Error('no space left'); containers.push({ service, state: start ? 'running' : 'created', error: '' }); if (service === sleepAfter) { sleepAfter = ''; containers = containers.map(c => c.service === 'sandbox' ? { ...c, state: 'exited' } : c) } } }))
vi.mock('../../../services/egress/gatewayImage', () => ({ PULL_FOR_START_MS: 1, gatewayImageHere: async () => imageThere, ensureGatewayImage: async () => { asked++; if (!imageThere) throw new Error('ghcr.io: 503') } }))
const said = { announced: 0 }
vi.mock('../../../services/executor/events', () => ({ announceStarted: () => { said.announced++ } }))
vi.mock('../../../services/docker', () => ({ restartIfRunning: async (n: string) => { restarted.push(n) }, projectContainers: async () => containers }))

const { envoyBeforeStart, imageBeforeStop } = await import('../../../services/egress/beforeStart')
const { NoGatewayImage } = await import('../../../services/egress/noImage')
const g = await import('../../../services/egress/gateways')
const { applyMode, writeState } = await import('../../../services/executor/egressFiles')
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
  made.length = 0; imageThere = true; failAt = ''; asked = 0; said.announced = 0; composing = false; stops.length = 0; sleepAfter = ''
  g.setEgressAddress('10.214.0.2')
  vi.stubEnv('EGRESS_FIREWALL', '')
})

describe('envoyBeforeStart', () => {
  it("egress.json changed behind Purgatorium's back: the next start writes Envoy's file from it", async () => {
    put(GATED)
    writeState('p9m-a', { mode: 'monitor', baseList: true, gateway: true, entries: [] })
    await applyMode('p9m-a')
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
  it('no gateway, frps and socat of an earlier release: made anew as the sandbox is, no gateway image asked for; one that cannot be made ends the start, the next one makes it', async () => {
    const text = 'services:\n  sandbox: { image: x }\n  frps: { image: f }\n  socat: { image: s }\n'
    const users = () => { const { services } = yaml.load(fs.readFileSync(path.join(dir, 'docker-compose.yml'), 'utf8')) as { services: Record<string, { user?: string }> }; return [services.sandbox.user, services.frps.user, services.socat.user] }
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    for (const off of ['', 'off']) {
      vi.stubEnv('EGRESS_FIREWALL', off)
      put(text); made.length = 0; imageThere = false
      containers = ['sandbox', 'frps', 'socat'].map(service => ({ service, state: 'exited', error: '' }))
      failAt = 'socat'
      await expect(envoyBeforeStart('p9m-a')).rejects.toThrow(/its socat could not be made anew/)
      failAt = ''
      await envoyBeforeStart('p9m-a')
      expect([made, users(), asked]).toEqual([['frps:false', 'socat:false', 'socat:false'], [undefined, '10004:10001', '10005:10005'], 0])
      await envoyBeforeStart('p9m-a')
      expect(made).toHaveLength(3)
    }
    expect(fs.existsSync(path.join(dir, 'envoy.yaml'))).toBe(false)
    log.mockRestore()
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
    it('no gateway container (deep sleep): the file names EGRESS_IMAGE before compose makes it, nothing else changed', async () => {
      put(ON_PREVIOUS)
      await envoyBeforeStart('p9m-a')
      expect(yaml.load(compose())).toEqual(yaml.load(ON_PREVIOUS.replace(PREVIOUS, EGRESS_IMAGE)))
      expect(fs.existsSync(path.join(dir, 'envoy.yaml'))).toBe(true)
    })
    it("one of 0.26.0: also what is beside it, frps's address and both taking their networks' sources only", async () => {
      const guard = { 'net.ipv4.ip_forward': '0', 'net.ipv4.conf.all.rp_filter': '1', 'net.ipv4.conf.default.rp_filter': '1' }
      const both = { default: null, 'traefik-net': null }
      put(yaml.dump({
        services: { sandbox: { image: 'x' }, frps: { networks: both, sysctls: { 'net.ipv4.ip_forward': '0' } }, socat: { networks: { ...both, default: { ipv4_address: '10.213.0.4' } }, sysctls: { 'net.ipv4.ip_forward': '0' } },
          egress: { image: 'ghcr.io/csakaszamok/p9m-egress:0.3.0', networks: { default: { ipv4_address: '10.213.0.3' }, 'egress-net': { ipv4_address: '10.214.1.0' } } } },
        networks: { default: { ipam: { config: [{ subnet: '10.213.0.0/28' }] } } },
      }))
      await envoyBeforeStart('p9m-a')
      const { services } = yaml.load(compose()) as { services: Record<string, Record<string, unknown>> }
      expect(services.egress.image).toBe(EGRESS_IMAGE)
      expect([services.frps.sysctls, services.socat.sysctls]).toEqual([guard, guard])
      expect(services.frps.networks).toEqual({ default: { driver_opts: { 'com.docker.network.endpoint.sysctls': 'net.ipv4.conf.IFNAME.rp_filter=1' }, ipv4_address: '10.213.0.5' }, 'traefik-net': null })
      expect(services.sandbox).toEqual({ image: 'x' })
    })
    it('also while the firewall is pending (the Docker filter refuses the old image all the same)', async () => {
      put(ON_PREVIOUS)
      g.setEgressAddress(null)
      await envoyBeforeStart('p9m-a')
      expect(yaml.load(compose())).toEqual(yaml.load(ON_PREVIOUS.replace(PREVIOUS, EGRESS_IMAGE)))
    })
    it.each([['an older one in its file', ON_PREVIOUS], ["this release's in its file already", ON_PREVIOUS.replace(PREVIOUS, EGRESS_IMAGE)]])('no containers (deep sleep), %s, and the image is not to be had: not started, nothing changed, and nothing said to be done', async (_, text) => {
      put(text); imageThere = false
      const log = vi.spyOn(console, 'log').mockImplementation(() => {})
      const err = await envoyBeforeStart('p9m-a').catch(e => e)
      expect(err).toBeInstanceOf(NoGatewayImage)
      // Which image, why, and what to do
      for (const part of ['p9m-a', EGRESS_IMAGE, 'ghcr.io: 503', 'docker pull', 'starts at its next visit or Start']) expect(err.message).toContain(part)
      expect([compose(), made, log.mock.calls]).toEqual([text, [], []])
      imageThere = true
      await envoyBeforeStart('p9m-a')
      expect(compose()).toContain(EGRESS_IMAGE)
      log.mockRestore()
    })
    describe('its containers are there', () => {
      const there = (state: string) => { put(ON_PREVIOUS); containers = [{ service: 'sandbox', state, error: '' }, { service: 'egress', state, error: '' }] }
      const noted = () => fs.existsSync(path.join(dir, 'egress-move.json'))
      it('asleep: the gateway is made anew, stopped, before the start', async () => {
        there('exited')
        await envoyBeforeStart('p9m-a')
        expect(made).toEqual(['egress:false'])
        expect(yaml.load(compose())).toEqual(yaml.load(ON_PREVIOUS.replace(PREVIOUS, EGRESS_IMAGE)))
        expect([noted(), said.announced]).toEqual([false, 0])
        await envoyBeforeStart('p9m-a')
        expect(made).toHaveLength(1)
      })
      it('running (Start on one that runs): the new one runs too', async () => {
        there('running')
        await envoyBeforeStart('p9m-a')
        expect(made).toEqual(['egress:true'])
      })
      it('the image is not to be had: started as it is, nothing changed, said', async () => {
        there('exited'); imageThere = false
        const err = vi.spyOn(console, 'error').mockImplementation(() => {})
        await envoyBeforeStart('p9m-a')
        expect([made, compose(), noted()]).toEqual([[], ON_PREVIOUS, false])
        expect(err).toHaveBeenCalledWith(expect.stringMatching(/p9m-a: starts with the gateway, frps and socat of an earlier release .*503/))
        err.mockRestore()
      })
      it('a restart asks for the image while the sandbox still runs, and not again once it is stopped', async () => {
        there('running'); imageThere = false
        const err = vi.spyOn(console, 'error').mockImplementation(() => {})
        const image = await imageBeforeStop('p9m-a')
        expect([image?.message, asked, made]).toEqual(['ghcr.io: 503', 1, []])
        there('exited')
        await envoyBeforeStart('p9m-a', image)
        expect([asked, made, compose()]).toEqual([1, [], ON_PREVIOUS])
        expect(err).toHaveBeenCalledWith(expect.stringMatching(/starts with the gateway.*503/))
        err.mockRestore()
        imageThere = true
        expect(await imageBeforeStop('p9m-a')).toBeNull()
      })
      it('made anew only in part, and the image is not to be had: its start and a restart are refused, the restart before it is stopped', async () => {
        there('running'); failAt = 'egress'
        await expect(envoyBeforeStart('p9m-a')).rejects.toThrow()
        failAt = ''; imageThere = false
        await expect(imageBeforeStop('p9m-a')).rejects.toBeInstanceOf(NoGatewayImage)
        await expect(envoyBeforeStart('p9m-a')).rejects.toBeInstanceOf(NoGatewayImage)
        expect(made).toEqual(['egress:true'])
      })
      it('a restart with nothing to make anew: the image is not asked for', async () => {
        put(ON_PREVIOUS.replace(PREVIOUS, EGRESS_IMAGE))
        expect([await imageBeforeStop('p9m-a'), asked]).toEqual([null, 0])
        put('services:\n  sandbox: {}\n')
        expect([await imageBeforeStop('p9m-a'), asked]).toEqual([null, 0])
      })
      it('the old one is gone and the new one cannot be made: the start fails; the next one makes it', async () => {
        there('exited'); failAt = 'egress'
        await expect(envoyBeforeStart('p9m-a')).rejects.toThrow(/its egress could not be made anew: no space left/)
        expect(noted()).toBe(true)
        failAt = ''
        await envoyBeforeStart('p9m-a')
        expect([made, noted()]).toEqual([['egress:false', 'egress:false'], false])
      })
      describe('one of 0.26.0 that runs: frps, socat and the gateway', () => {
        const OF_0260 = yaml.dump({
          services: { sandbox: { image: 'x' }, frps: { networks: { default: null, 'traefik-net': null }, sysctls: { 'net.ipv4.ip_forward': '0' } }, socat: { networks: { default: { ipv4_address: '10.213.0.4' }, 'traefik-net': null }, sysctls: { 'net.ipv4.ip_forward': '0' } },
            egress: { image: 'ghcr.io/csakaszamok/p9m-egress:0.3.0', networks: { default: { ipv4_address: '10.213.0.3' }, 'egress-net': { ipv4_address: '10.214.1.0' } } } },
          networks: { default: { ipam: { config: [{ subnet: '10.213.0.0/28' }] } } },
        })
        const runs = () => { put(OF_0260); containers = ['sandbox', 'frps', 'socat', 'egress'].map(service => ({ service, state: 'running', error: '' })) }
        const tries = async (n: number) => { for (let i = 0; i < n; i++) await expect(envoyBeforeStart('p9m-a')).rejects.toThrow(/could not be made anew/) }
        it('one that goes on failing is announced as started only for what was made, so it can fall asleep', async () => {
          runs(); failAt = 'frps'
          await tries(3)
          expect(said.announced).toBe(0)
          failAt = 'socat'
          await tries(3)
          expect(made.filter(m => m.startsWith('frps'))).toHaveLength(4)
          expect(said.announced).toBe(1)
          failAt = ''
          await envoyBeforeStart('p9m-a')
          expect(said.announced).toBe(2)
          expect(noted()).toBe(false)
        })
        it('asleep by its end: what came up beside it is stopped; not while its own container is only being made anew', async () => {
          for (const under of [false, true]) {
            runs(); composing = under; stops.length = 0
            sleepAfter = 'socat'
            await envoyBeforeStart('p9m-a')
            expect(stops).toHaveLength(under ? 0 : 1)
          }
          expect(said.announced).toBe(0)
        })
      })
      it('the firewall is not ready: left as it is, as a new gateway could not work yet', async () => {
        there('exited')
        g.setEgressAddress(null)
        await envoyBeforeStart('p9m-a')
        expect([made, compose()]).toEqual([[], ON_PREVIOUS])
      })
      it('put into deep sleep after a step had failed: the note goes with its next start', async () => {
        there('exited'); failAt = 'egress'
        await expect(envoyBeforeStart('p9m-a')).rejects.toThrow()
        containers = []; failAt = ''; made.length = 0
        await envoyBeforeStart('p9m-a')
        expect([made, noted()]).toEqual([[], false])
      })
    })
  })
})
