import { describe, it, expect, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import yaml from 'js-yaml'

vi.stubEnv('RUNTIMES_DIR', './runtimes')
const { leftoverDindSandboxes, isDindSandbox } = await import('../../services/leftoverDind')
const { runtimeImages, withIsolatedNetwork } = await import('../../services/networkMigration')
const { withCurrentImage } = await import('../../services/imageMigration')

const compose = (image: string, labels: Record<string, string> | string[] = {}, extra: Record<string, unknown> = {}) => yaml.dump({
  services: {
    sandbox: { image, privileged: true, labels, networks: ['default', 'traefik-net'], environment: { FRP_SERVER_PORT: '7000' } },
    frps: { image: 'fatedier/frps:v0.62.1', networks: ['default'] },
    socat: { command: 'x', networks: ['default', 'traefik-net'] },
    ...extra,
  },
}, { lineWidth: -1 })
const DIND = 'ghcr.io/csakaszamok/foxglove:0.13.3-dind'

describe('a sandbox made with the removed dind runtime', () => {
  it('is known by its p9m.runtime label or by its image tag', () => {
    expect(isDindSandbox({ image: 'ghcr.io/csakaszamok/foxglove:0.13.3-sysbox', labels: { 'p9m.runtime': 'dind' } })).toBe(true)
    expect(isDindSandbox({ image: DIND, labels: ['p9m.managed=true'] })).toBe(true)
    expect(isDindSandbox({ image: 'ghcr.io/csakaszamok/foxglove:0.9.0-dind' })).toBe(true)
    expect(isDindSandbox({ image: 'ghcr.io/csakaszamok/foxglove:0.13.3-sysbox', labels: { 'p9m.runtime': 'sysbox' } })).toBe(false)
    expect(isDindSandbox({ image: 'ghcr.io/csakaszamok/foxglove:0.13.3-kata' })).toBe(false)
    expect(isDindSandbox(undefined)).toBe(false)
  })

  it('is found from its compose file, with no container (deep sleep) and without the label (an old one)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-dind-'))
    const put = (name: string, text: string) => { fs.mkdirSync(path.join(dir, name)); fs.writeFileSync(path.join(dir, name, 'docker-compose.yml'), text) }
    put('p9m-labelled', compose(DIND, { 'p9m.runtime': 'dind' }))
    put('p9m-old', compose('ghcr.io/csakaszamok/foxglove:0.9.0-dind'))
    put('p9m-sysbox', compose('ghcr.io/csakaszamok/foxglove:0.13.3-sysbox', { 'p9m.runtime': 'sysbox' }))
    put('p9m-broken', ': not yaml: [')
    fs.mkdirSync(path.join(dir, 'p9m-empty'))
    expect(leftoverDindSandboxes(dir)).toEqual(['p9m-labelled', 'p9m-old'])
  })

  it('no runtime in the catalog is dind', () => {
    expect(Object.keys(runtimeImages()).sort()).toEqual(['gvisor', 'kata', 'qemu', 'sysbox', 'sysbox-vm'])
  })

  // The owner's rule: an upgrade never recreates or rewrites it
  it.each([DIND, 'ghcr.io/csakaszamok/foxglove:0.12.0-dind', 'ghcr.io/csakaszamok/foxglove:0.9.0-dind'])('the image migration leaves it alone (%s)', image => {
    expect(withCurrentImage(compose(image, { 'p9m.runtime': 'dind' }), runtimeImages())).toBeNull()
    expect(withCurrentImage(compose(image), runtimeImages())).toBeNull()
  })

  it('the network migration leaves it alone, also with a dind image on offer', () => {
    const env = { registryHost: 'registry.example.com', uiHost: 'p9m.example.com', images: { ...runtimeImages(), dind: DIND } }
    expect(withIsolatedNetwork(compose('ghcr.io/csakaszamok/foxglove:0.9.0-dind'), 'p9m-old', env)).toBeNull()
    expect(withIsolatedNetwork(compose('ghcr.io/csakaszamok/foxglove:0.9.0-sysbox', { 'p9m.runtime': 'dind' }), 'p9m-old', env)).toBeNull()
    // Any other sandbox from before 0.12.23 still moves
    expect(withIsolatedNetwork(compose('ghcr.io/csakaszamok/foxglove:0.9.0-sysbox'), 'p9m-s', env)).toContain('-sysbox')
  })
})
