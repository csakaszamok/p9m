import { describe, it, expect, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import yaml from 'js-yaml'

// Two runtimes may share an image tag's suffix (-sysbox): what a sandbox moves to, its stop grace and the host checks
// follow its runtime (p9m.runtime), not the suffix
let installed = ['runc']
vi.mock('../../services/docker', () => ({ dockerRuntimes: vi.fn(async () => installed), getSandboxState: vi.fn() }))
vi.mock('../../services/sysboxVersion', async importActual => ({ ...await importActual<typeof import('../../services/sysboxVersion')>(), sysboxVersion: vi.fn(async () => [0, 7, 1]) }))

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-rk-'))
const runtime = (image: string) => yaml.dump({ description: 'x', docker_compose: { services: { sandbox: { image, runtime: 'sysbox-runc' } } } })
fs.writeFileSync(path.join(dir, 'sysbox.yaml'), runtime('ghcr.io/csakaszamok/foxglove:0.13.3-sysbox'))
fs.writeFileSync(path.join(dir, 'sysbox-x.yaml'), runtime('ghcr.io/csakaszamok/foxglove:0.14.0-sysbox'))
vi.stubEnv('RUNTIMES_DIR', dir)

const { runtimeImages } = await import('../../services/networkMigration')
const { withCurrentImage, withSleepPrune } = await import('../../services/imageMigration')
const { runtimeMissing, _resetDefaultRuntime } = await import('../../services/defaultRuntime')

const compose = (image: string, labels: Record<string, string>) => yaml.dump({ services: { sandbox: { image, labels } } }, { lineWidth: -1 })
const sandboxOf = (text: string) => (yaml.load(text) as { services: { sandbox: { image: string; stop_grace_period?: string } } }).services.sandbox

describe('runtime-name keys', () => {
  it('runtimeImages is keyed by runtime name', () => {
    expect(runtimeImages()).toEqual({ sysbox: 'ghcr.io/csakaszamok/foxglove:0.13.3-sysbox', 'sysbox-x': 'ghcr.io/csakaszamok/foxglove:0.14.0-sysbox' })
  })
  it('two runtimes with the same tag suffix do not collide', () => {
    const images = runtimeImages()
    const old = 'ghcr.io/csakaszamok/foxglove:0.11.0-sysbox'
    expect(sandboxOf(withCurrentImage(compose(old, { 'p9m.runtime': 'sysbox-x' }), images)!).image).toBe(images['sysbox-x'])
    expect(sandboxOf(withCurrentImage(compose(old, { 'p9m.runtime': 'sysbox' }), images)!).image).toBe(images.sysbox)
  })
  it('a sandbox without p9m.runtime still migrates by its tag suffix', () => {
    const images = runtimeImages()
    expect(sandboxOf(withCurrentImage(compose('ghcr.io/csakaszamok/foxglove:0.11.0-sysbox', { 'p9m.managed': 'true' }), images)!).image).toBe(images.sysbox)
  })
  it('the stop grace follows p9m.runtime; a runtime it does not know gets 2m', () => {
    expect(sandboxOf(withSleepPrune(compose('example.com/vm:1.0.0-vm', { 'p9m.runtime': 'qemu' }), 'on')).stop_grace_period).toBe('3m')
    expect(sandboxOf(withSleepPrune(compose('example.com/vm:1.0.0-vm', { 'p9m.runtime': 'sysbox-x' }), 'on')).stop_grace_period).toBe('2m')
    expect(sandboxOf(withSleepPrune(compose('example.com/x:1.0.0-qemu', {}), 'on')).stop_grace_period).toBe('3m')
  })
  it('runtimeMissing for any sysbox-runc runtime gives the sysbox install text and version check', async () => {
    _resetDefaultRuntime(); installed = ['runc']
    expect(await runtimeMissing('sysbox-x')).toBe(await runtimeMissing('sysbox'))
    expect(await runtimeMissing('sysbox-x')).toMatch(/sysbox is not installed on this host/)
  })
})
