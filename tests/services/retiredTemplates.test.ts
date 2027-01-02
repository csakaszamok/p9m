import { describe, it, expect, vi, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { RETIRED_TEMPLATES, archOfData, retiredDefault, retiredNote, retiredRefusal, retiredTemplate, templateForData } from '../../services/retiredTemplates'
import { insecureConfigWarnings } from '../../services/configWarnings'
import { listTemplates } from '../../services/templateLoader'

const TEMPLATES_DIR = path.resolve('templates')
vi.stubEnv('TEMPLATES_DIR', TEMPLATES_DIR)
afterEach(() => { vi.stubEnv('TEMPLATES_DIR', TEMPLATES_DIR) })

describe('the retired templates', () => {
  it('none of them is shipped, and what takes its place is, for anyone to take', () => {
    const shipped = listTemplates(TEMPLATES_DIR)
    for (const [name, { instead }] of Object.entries(RETIRED_TEMPLATES)) {
      expect(shipped.map(t => t.name), name).not.toContain(name)
      expect(shipped.find(t => t.name === instead && !t.needs_mount), `${name}: ${instead}`).toBeDefined()
    }
  })

  it('the data of one goes into an empty sandbox, of any other into its own template', () => {
    expect(templateForData('dind-standard')).toBe('empty')
    expect(templateForData('starter')).toBe('starter')
    expect(retiredNote('dind-standard')).toMatch(/dind-standard.*removed.*empty/)
    expect(retiredNote('starter')).toBeNull()
  })

  it('whoever asks for one is told what gives the same', () => {
    expect(retiredRefusal('claude-code-minimal')).toMatch(/was removed: take claude-code instead \(/)
    for (const name of ['portainer', 'tcp-demo']) {
      expect(retiredRefusal(name)).toContain(`take empty instead, then start docs/examples/${name} in it (`)
      expect(fs.existsSync(`docs/examples/${name}/compose.yaml`), name).toBe(true)
    }
  })

  it.each(['never-was', '../runtimes', 'constructor', '__proto__', ''])('a name that was never one (%j) is none', name => {
    expect(retiredTemplate(name)).toBeUndefined()
    expect(templateForData(name)).toBeUndefined()
    expect(retiredRefusal(name)).toBeUndefined()
    expect(retiredDefault({ DEFAULT_TEMPLATE: name })).toBeUndefined()
  })

  it('one the administrator put back is a template like any other', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-retired-'))
    fs.mkdirSync(path.join(dir, 'dind-standard'))
    fs.writeFileSync(path.join(dir, 'dind-standard', 'compose.yaml'), 'services: {}\n')
    vi.stubEnv('TEMPLATES_DIR', dir)
    expect(templateForData('dind-standard')).toBe('dind-standard')
    expect(retiredRefusal('dind-standard')).toBeUndefined()
    expect(retiredDefault({ DEFAULT_TEMPLATE: 'dind-standard' })).toBeUndefined()
    // No empty template among the administrator's own: nothing to load its data into
    expect(templateForData('sysbox-sandbox')).toBeUndefined()
    fs.rmSync(dir, { recursive: true })
  })

  it('the processors of its images still count', () => {
    RETIRED_TEMPLATES['only-amd64'] = { instead: 'empty', arch: ['amd64'] }
    try {
      expect(archOfData('only-amd64', { name: 'empty' })).toEqual({ name: 'only-amd64', arch: ['amd64'] })
      expect(archOfData('starter', { name: 'starter', arch: ['arm64'] })).toEqual({ name: 'starter', arch: ['arm64'] })
    } finally { delete RETIRED_TEMPLATES['only-amd64'] }
  })

  it('DEFAULT_TEMPLATE with one is said at start, with what to take instead', () => {
    const text = insecureConfigWarnings({ DEFAULT_TEMPLATE: 'dind-standard' }).join()
    expect(text).toMatch(/WARNING: DEFAULT_TEMPLATE.*dind-standard.*removed.*set it to empty, then/)
    expect(insecureConfigWarnings({ DEFAULT_TEMPLATE: 'claude-code-ecc' }).join()).toContain('set it to claude-code (or to empty, for no starter stack), then')
    for (const v of [undefined, '', 'empty', 'starter']) expect(insecureConfigWarnings({ DEFAULT_TEMPLATE: v }).join(), v).not.toContain('DEFAULT_TEMPLATE')
  })
})
