import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import yaml from 'js-yaml'
import { loadTemplate, listTemplates, loadTemplateText, offeredTemplates } from '../../services/templateLoader'

const TEMPLATES_DIR = path.join(process.cwd(), 'templates')
type Service = { ports?: string[]; environment?: Record<string, string>; command?: string[]; labels?: Record<string, string> }
const servicesOf = (name: string) => (loadTemplate(name, TEMPLATES_DIR).compose as { services: Record<string, Service> }).services

describe('loadTemplate', () => {
  it('loads starter: compose.yaml as the stack, template.yaml for the rest', () => {
    const t = loadTemplate('starter', TEMPLATES_DIR)
    expect(t.name).toBe('starter')
    expect(t.description).toMatch(/hello app/)
    expect(Object.keys(servicesOf('starter'))).toEqual(['http-echo'])
    expect(t.before_script).toBeUndefined()
  })

  it('refuses unknown names, the old single-file names, and anything that is not a plain name', () => {
    for (const n of ['nope', 'dind-standard', 'sysbox-sandbox', '../runtimes', 'starter/../starter', '..\\starter', '']) {
      expect(() => loadTemplate(n, TEMPLATES_DIR), n).toThrow(`Template not found: ${n}`)
    }
  })
})

describe('a template directory without or with an empty template.yaml', () => {
  let dir: string
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-templates-'))
    fs.mkdirSync(path.join(dir, 'plain'))
    fs.writeFileSync(path.join(dir, 'plain', 'compose.yaml'), 'services:\n  web:\n    image: nginx\n')
    fs.mkdirSync(path.join(dir, 'empty-meta'))
    fs.writeFileSync(path.join(dir, 'empty-meta', 'compose.yaml'), 'services: {}\n')
    fs.writeFileSync(path.join(dir, 'empty-meta', 'template.yaml'), '')
    fs.mkdirSync(path.join(dir, 'notes'))
    fs.writeFileSync(path.join(dir, 'notes', 'README.md'), 'not a template')
    fs.writeFileSync(path.join(dir, 'stray.yaml'), 'services: {}\n')
  })
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))

  it('uses the directory name as description and has no before_script', () => {
    for (const name of ['plain', 'empty-meta']) {
      const t = loadTemplate(name, dir)
      expect(t.description).toBe(name)
      expect(t.before_script).toBeUndefined()
      expect(t.idle_timeout).toBeUndefined()
      expect(t.needs_mount).toBeUndefined()
    }
    expect(loadTemplate('plain', dir).compose).toEqual({ services: { web: { image: 'nginx' } } })
  })

  it('lists only directories with a compose.yaml', () => {
    expect(listTemplates(dir).map(t => t.name)).toEqual(['empty-meta', 'plain'])
    expect(() => loadTemplate('notes', dir)).toThrow('Template not found: notes')
  })

  it('returns [] for a missing directory', () => {
    expect(listTemplates(path.join(dir, 'missing'))).toEqual([])
  })

  it('skips a template whose YAML does not parse, so one broken template does not hide the others', () => {
    fs.mkdirSync(path.join(dir, 'broken'))
    fs.writeFileSync(path.join(dir, 'broken', 'compose.yaml'), 'services: {}\n')
    fs.writeFileSync(path.join(dir, 'broken', 'template.yaml'), 'description: [\n')
    try {
      expect(listTemplates(dir).map(t => t.name)).toEqual(['empty-meta', 'plain'])
    } finally { fs.rmSync(path.join(dir, 'broken'), { recursive: true }) }
  })
})

describe('listTemplates', () => {
  it('returns the built-in templates', () => {
    expect(listTemplates(TEMPLATES_DIR).map(t => t.name)).toEqual(['claude-code', 'empty', 'starter', 'workspace'])
  })
  it('offers the empty one and Claude Code; starter only on a server that has it as its default, workspace never', () => {
    expect(offeredTemplates('empty', TEMPLATES_DIR).map(t => t.name)).toEqual(['claude-code', 'empty'])
    expect(offeredTemplates('starter', TEMPLATES_DIR).map(t => t.name)).toEqual(['claude-code', 'empty', 'starter'])
    expect(offeredTemplates('workspace', TEMPLATES_DIR).map(t => t.name)).toEqual(['claude-code', 'empty'])
  })
})

describe('empty', () => {
  it('has nothing to start from: an empty compose.yaml, no before_script', () => {
    const t = loadTemplate('empty', TEMPLATES_DIR)
    expect(t.before_script).toBeUndefined()
    expect(t.compose).toEqual({})
    expect(loadTemplateText('empty', TEMPLATES_DIR).trim()).toBe('')
  })
})

describe('loadTemplateText', () => {
  it('gives compose.yaml as written, comments and ${…} included', () => {
    const text = loadTemplateText('claude-code', TEMPLATES_DIR)
    expect(text).toMatch(/^# Claude Code in the sandbox/)
    expect(text).toContain('${name}')
  })
  it('refuses unknown names like loadTemplate', () => {
    expect(() => loadTemplateText('../runtimes', TEMPLATES_DIR)).toThrow('Template not found: ../runtimes')
  })
})

describe('the stack of claude-code', () => {
  it('has a terminal that takes accented letters', () => {
    expect(servicesOf('claude-code').claude.environment).toEqual({ LANG: 'C.UTF-8' })
  })
})

describe('the stack of starter', () => {
  // 127.0.0.1 would make it private (no link): spec 2026-10-02-private-ports
  it('publishes its port on all interfaces, so it gets a link', () => {
    expect(Object.values(servicesOf('starter')).flatMap(s => s.ports ?? [])).toEqual(['5678:5678'])
  })
})

// What a user starts in an empty sandbox with docker compose
describe('the examples in docs/examples', () => {
  const example = (name: string) => yaml.load(fs.readFileSync(`docs/examples/${name}/compose.yaml`, 'utf8')) as { services: Record<string, Service>; secrets?: unknown }

  // Without -H the "local" environment only appears after "Get started" in the UI,
  // so an agent using the Portainer API would find no endpoint.
  it("Portainer: on the sandbox's Docker socket from the start, its password the user's, a link of its own", () => {
    const { services: { portainer }, secrets } = example('portainer')
    expect(portainer.command).toEqual(['--admin-password-file', '/run/secrets/admin_password', '-H', 'unix:///var/run/docker.sock'])
    expect(secrets).toEqual({ admin_password: { environment: 'PORTAINER_PASSWORD' } })
    expect([portainer.ports, portainer.labels?.['p9m.subdomain']]).toEqual([['9000:9000'], 'portainer'])
  })

  describe('tcp-demo', () => {
    const { services } = example('tcp-demo')
    it('publishes everything on all interfaces (links and TCP addresses), pgweb too', () => {
      expect(Object.fromEntries(Object.entries(services).map(([k, s]) => [k, [s.ports, s.labels?.['p9m.subdomain'], s.labels?.['p9m.tcp']]]))).toEqual({
        db: [['5432:5432'], 'db', 'true'], redis: [['6379:6379'], 'redis', 'true'], ssh: [['2222:2222'], 'ssh', 'true'], pgweb: [['8081:8081'], 'pgweb', undefined],
      })
    })
    it('has no password of its own: nothing starts without the user\'s', () => {
      const passwords = Object.values(services).flatMap(s => Object.entries(s.environment ?? {})).filter(([k]) => /password/i.test(k) && k !== 'PASSWORD_ACCESS')
      expect(passwords).toHaveLength(5)
      for (const [k, v] of passwords) expect(v, k).toMatch(/^\$\{DEMO_PASSWORD:\?/)
    })
    it('names the login of Postgres and SSH for the Connect… recipes', () => {
      expect(services.db.labels?.['p9m.connect.user']).toBe('postgres')
      expect(services.ssh.labels?.['p9m.connect.user']).toBe('demo')
    })
  })
})
