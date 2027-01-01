import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

vi.stubEnv('ADMIN_TOKEN', 'admin-secret')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-template-arch-'))
vi.stubEnv('TEMPLATES_DIR', dir)
const put = (name: string, meta: string) => {
  fs.mkdirSync(path.join(dir, name))
  fs.writeFileSync(path.join(dir, name, 'compose.yaml'), 'services:\n  web:\n    image: web:1\n')
  fs.writeFileSync(path.join(dir, name, 'template.yaml'), meta)
}
put('one', 'description: One\narch: [amd64]\n')
put('both', 'description: Both\n')
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))

/** As `docker info` names the host's processor; an Error: Docker cannot be asked */
let processor: string | undefined | Error
vi.mock('../../services/docker', () => ({
  hostResources: vi.fn(async () => ({ cpus: 8, memory: 32 * 1024 ** 3 })), dockerRuntimes: vi.fn(async () => ['runc', 'sysbox-runc']),
  dockerHostInfo: vi.fn(async () => { if (processor instanceof Error) throw processor; return { OperatingSystem: 'Ubuntu 24.04', Architecture: processor } }),
}))
vi.mock('../../services/sysboxVersion', async original => ({ ...await original<object>(), sysboxVersion: vi.fn(async () => [0, 7, 2]) }))
vi.mock('../../services/runtimeLoader', async original => ({
  ...await original<object>(), listRuntimes: () => [{ name: 'sysbox' }], readRuntime: () => ({ docker_compose: { services: { sandbox: { runtime: 'sysbox-runc' } } } }),
}))
vi.mock('../../services/quota', () => ({ reserveSandboxSlot: vi.fn(async () => ({ ok: true, release() {} })) }))
const made = vi.fn(async (_p: unknown, args: { template: string }) => ({ name: 'k3x9q2', of: args.template }))
vi.mock('../../services/sandbox', () => ({ sandboxService: { createSandbox: made } }))

const { default: create } = await import('../../routes/sandboxes/POST')
const { default: list } = await import('../../routes/templates/GET')
const { listTemplates, loadTemplate } = await import('../../services/templateLoader')
const headers = { Authorization: 'Bearer admin-secret', 'Content-Type': 'application/json' }
const post = async (body: object) => {
  const res = await create(new Request('http://localhost/sandboxes', { method: 'POST', headers, body: JSON.stringify({ runtime: 'sysbox', ...body }) }))
  return [res.status, (await res.json() as { error?: string }).error]
}
const templates = async () => await (await list(new Request('http://localhost/templates', { headers }))).json() as { name: string; missing: string | null }[]
const REFUSED = 'the template one has no image for this computer (arm64)'
beforeEach(() => { processor = 'x86_64'; made.mockClear() })

describe("a template's arch: the processors its images are made for", () => {
  it('arm64: one for amd64 only is refused, also without its starter stack, and nothing is made', async () => {
    processor = 'aarch64'
    expect(await post({ template: 'one' })).toEqual([400, REFUSED])
    expect(await post({ template: 'one', create_inner_stack: false })).toEqual([400, REFUSED])
    expect(made).not.toHaveBeenCalled()
  })

  it('a removed one: its data has the same images, so a copy or a restore of it is refused there too', async () => {
    const { RETIRED_TEMPLATES } = await import('../../services/retiredTemplates')
    RETIRED_TEMPLATES.gone = { instead: 'both', arch: ['amd64'] }
    fs.mkdirSync(path.join(dir, 'empty'))
    fs.writeFileSync(path.join(dir, 'empty', 'compose.yaml'), '')
    try {
      processor = 'aarch64'
      expect(await post({ template: 'gone', create_inner_stack: false })).toEqual([400, 'the template gone has no image for this computer (arm64)'])
      processor = 'x86_64'
      expect((await post({ template: 'gone', create_inner_stack: false }))[0]).toBe(201)
    } finally {
      delete RETIRED_TEMPLATES.gone
      fs.rmSync(path.join(dir, 'empty'), { recursive: true })
    }
  })

  it('amd64: the same one is made; one that names none is made on both', async () => {
    expect((await post({ template: 'one' }))[0]).toBe(201)
    expect((await post({ template: 'both' }))[0]).toBe(201)
    processor = 'aarch64'
    expect((await post({ template: 'both' }))[0]).toBe(201)
    expect(made).toHaveBeenCalledTimes(3)
  })

  it('a host whose processor is not told gets none that names some', async () => {
    processor = undefined
    expect(await post({ template: 'one' })).toEqual([400, 'the template one has no image for this computer (unknown)'])
    expect((await post({ template: 'both' }))[0]).toBe(201)
  })

  it('the list says it, and the picker of the New dialog with it', async () => {
    expect((await templates()).map(t => [t.name, t.missing])).toEqual([['both', null], ['one', null]])
    processor = 'aarch64'
    const [both, one] = await templates()
    expect([both.missing, one.missing]).toEqual([null, REFUSED])
    const { runtimeOption } = createRequire(import.meta.url)('../../ui/panel.js')
    expect(runtimeOption(both)).toBe('both — Both')
    expect(runtimeOption(one)).toBe(`one — One (cannot run here: ${REFUSED})`)
  })

  it('the list still comes when Docker cannot be asked', async () => {
    processor = new Error('no Docker')
    expect((await templates()).map(t => [t.name, t.missing])).toEqual([['both', null], ['one', null]])
  })

  // Else a slip of the pen would take the protection off without a word
  it.each(['amd64', '[x86_64]', '[]', '{}'])('arch: %s is no list of amd64 and arm64: the template is not there', arch => {
    put('slip', `arch: ${arch}\n`)
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(() => loadTemplate('slip', dir)).toThrow('templates/slip/template.yaml: arch must be a list of amd64 and arm64')
      expect(listTemplates(dir).map(t => t.name)).toEqual(['both', 'one'])
    } finally { log.mockRestore(); fs.rmSync(path.join(dir, 'slip'), { recursive: true }) }
  })
})
