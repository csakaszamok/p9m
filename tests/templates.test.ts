import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'
import yaml from 'js-yaml'

const templates = path.join(process.cwd(), 'templates')
const images = fs.readdirSync(templates).flatMap(dir => {
  const compose = yaml.load(fs.readFileSync(path.join(templates, dir, 'compose.yaml'), 'utf8')) as { services?: Record<string, { image?: string }> } | undefined
  return Object.entries(compose?.services ?? {}).map(([service, s]) => ({ dir, service, image: s.image ?? '' }))
})
// Our own, built weekly and signed: a new sandbox is to have a fresh Claude Code (docs/verify.md)
// Our own with a version: its digest is there only once a release has published it
const WORKSPACE = `ghcr.io/csakaszamok/p9m-workspace:${fs.readFileSync('images/workspace/VERSION', 'utf8').trim()}`
const ROLLING = ['ghcr.io/csakaszamok/p9m-claude-code-minimal:latest', 'ghcr.io/csakaszamok/p9m-claude-code-ecc:latest', 'ghcr.io/csakaszamok/p9m-vscode:latest']

describe('shipped templates', () => {
  // A change of the image without a new version would reach nobody: a published version is never pushed again
  it('the workspace template takes the version images/workspace is at', () => {
    expect(images.filter(i => i.dir === 'workspace').map(i => i.image.split('@')[0])).toEqual([WORKSPACE])
  })
  // `./src:/app` in a compose file, and `docker run -v "$PWD":/app`: the terminal's docker sends the path as it has it
  it('the workspace template has the folder at one path, for the sandbox\'s Docker and in the terminal', () => {
    const read = (file: string) => fs.readFileSync(file, 'utf8')
    const { needs_mount } = yaml.load(read('templates/workspace/template.yaml')) as { needs_mount: string }
    const { services } = yaml.load(read('templates/workspace/compose.yaml')) as { services: { workspace: { volumes: Array<string | { type: string; source: string; target: string }> } } }
    expect(services.workspace.volumes.filter(v => typeof v !== 'string').map(v => [v.source, v.target])).toEqual([[needs_mount, needs_mount]])
    const dockerfile = read('images/workspace/Dockerfile')
    expect(dockerfile).toMatch(new RegExp(`^WORKDIR ${needs_mount}$`, 'm'))
    expect(dockerfile).toMatch(new RegExp(`--add safe\\.directory ${needs_mount}$`, 'm'))
    // No second path beside it, a link neither: compose would take that one from $PWD
    for (const f of ['images/workspace/Dockerfile', 'images/workspace/entry.sh', 'templates/workspace/compose.yaml', 'templates/workspace/template.yaml', 'scripts/sbx.mjs']) {
      expect(read(f).match(/(?<![\w/])\/workspace\b/g), f).toBeNull()
    }
  })
  // A tag moved upstream would run in every new sandbox
  it('name each image by a version and its digest, but for our own weekly ones', () => {
    expect(images.length).toBeGreaterThan(10)
    const loose = images.filter(i => !ROLLING.includes(i.image) && i.image !== WORKSPACE && !/^[\w./-]+:(?!latest@)[\w.-]*\d[\w.-]*@sha256:[0-9a-f]{64}$/.test(i.image))
    expect(loose).toEqual([])
  })
  it('have one version of an image in all of them', () => {
    const of = new Map<string, Set<string>>()
    for (const { image } of images) { const repo = image.split(/[:@]/)[0]; of.set(repo, (of.get(repo) ?? new Set()).add(image)) }
    expect([...of.values()].filter(v => v.size > 1)).toEqual([])
  })
  it('are kept fresh by Dependabot, each folder with an image', () => {
    const { updates } = yaml.load(fs.readFileSync('.github/dependabot.yml', 'utf8')) as { updates: Array<Record<string, unknown>> }
    const compose = updates.filter(u => u['package-ecosystem'] === 'docker-compose')
    expect(compose).toHaveLength(1)
    expect(compose[0].directories).toEqual([...new Set(images.map(i => `/templates/${i.dir}`))].sort())
    expect(new Set(updates.map(u => u['target-branch'])).size).toBe(1)
  })
  // Who opens it has a shell: never without its owner's sign-in and a password of its own
  it('the vscode template is for its owner, with a password made for it', () => {
    const { services: { vscode } } = yaml.load(fs.readFileSync('templates/vscode/compose.yaml', 'utf8')) as { services: Record<string, { labels: Record<string, string>; environment: Record<string, string> }> }
    expect(vscode.labels['p9m.access']).toBe('owner')
    expect(vscode.environment.PASSWORD).toBe('${vscode_password}')
    const start = fs.readFileSync('images/vscode/start', 'utf8')
    expect(start).toContain('--auth password')
    expect(start).toContain(`touch ${vscode.labels['p9m.heartbeat']}\n`)
    expect(start).toContain('[ -n "${PASSWORD:-}" ] || {')
  })
  // 127.0.0.1:port:port is private to the sandbox (no link): the demo stacks publish on all interfaces
  it('publish no port on 127.0.0.1', () => {
    for (const dir of fs.readdirSync(path.join(process.cwd(), 'templates'))) {
      const file = path.join(process.cwd(), 'templates', dir, 'compose.yaml')
      if (!fs.existsSync(file)) continue
      const ports = fs.readFileSync(file, 'utf8').split('\n').filter(l => /^\s*-\s*"?127\.0\.0\.1:/.test(l))
      expect(ports, dir).toEqual([])
    }
  })
})
