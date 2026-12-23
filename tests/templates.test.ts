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
const ROLLING = ['ghcr.io/csakaszamok/p9m-claude-code-minimal:latest', 'ghcr.io/csakaszamok/p9m-claude-code-ecc:latest']

describe('shipped templates', () => {
  // A tag moved upstream would run in every new sandbox
  it('name each image by a version and its digest, but for our own weekly ones', () => {
    expect(images.length).toBeGreaterThan(10)
    const loose = images.filter(i => !ROLLING.includes(i.image) && !/^[\w./-]+:(?!latest@)[\w.-]*\d[\w.-]*@sha256:[0-9a-f]{64}$/.test(i.image))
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
