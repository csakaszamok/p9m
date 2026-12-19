import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { assertEnvoyFile } from '../../../services/egress/envoyFile'
import { composeStart, composeUpService } from '../../../services/compose'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-envoy-file-'))
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))
const dir = path.join(root, 'p9m-a')
const composePath = path.join(dir, 'docker-compose.yml')
const envoy = path.join(dir, 'envoy.yaml')
const GATED = 'services:\n  sandbox: { image: x }\n  egress: { image: y }\n'
const PLAIN = 'services:\n  sandbox: { image: x }\n'

beforeEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
})

describe('assertEnvoyFile: nothing of a gated sandbox starts without its Envoy file', () => {
  it('with a gateway and no file: refused, and nothing is made at its place', () => {
    fs.writeFileSync(composePath, GATED)
    expect(() => assertEnvoyFile(composePath)).toThrow(/envoy\.yaml is not there/)
    expect(fs.existsSync(envoy)).toBe(false)
  })
  it('a directory at its place: refused with a gateway; no matter without one', () => {
    fs.writeFileSync(composePath, GATED)
    fs.mkdirSync(envoy)
    expect(() => assertEnvoyFile(composePath)).toThrow(/envoy\.yaml is not a regular file/)
    fs.writeFileSync(composePath, PLAIN)
    expect(() => assertEnvoyFile(composePath)).not.toThrow()
  })
  it('a regular file, or no gateway and no file: started', () => {
    fs.writeFileSync(composePath, PLAIN)
    expect(() => assertEnvoyFile(composePath)).not.toThrow()
    fs.writeFileSync(composePath, GATED)
    fs.writeFileSync(envoy, 'x')
    expect(() => assertEnvoyFile(composePath)).not.toThrow()
  })
  it('compose is not asked: a start, a service made started or not', async () => {
    fs.writeFileSync(composePath, GATED)
    const exec = vi.fn(async (_cmd: string) => {})
    await expect(composeStart(composePath, exec)).rejects.toThrow(/Not started/)
    await expect(composeUpService(composePath, 'egress', true, exec)).rejects.toThrow(/Not started/)
    await expect(composeUpService(composePath, 'egress', false, exec)).rejects.toThrow(/Not started/)
    expect(exec).not.toHaveBeenCalled()
    expect(fs.existsSync(envoy)).toBe(false)
  })
})
