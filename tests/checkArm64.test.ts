import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import yaml from 'js-yaml'
import { check, imagesNamed, platformsOf } from '../scripts/check-arm64.mjs'
import { HELPER_IMAGE } from '../services/helperImage'
import { RESTIC_IMAGE } from '../services/backup/restic'
import { EGRESS_IMAGE } from '../services/egress/image'
import { CLONE_IMAGE } from '../services/dockerFilter/images'
import pkg from '../package.json'

const named = imagesNamed(process.cwd())

describe('the images an arm64 host may need (scripts/check-arm64.mjs)', () => {
  it('are found in the compose files, the templates, the gvisor runtime and the services', () => {
    const at = (where: string) => named.filter(n => n.where === where).map(n => n.image)
    expect(at('docker-compose.yml')).toEqual(expect.arrayContaining([`ghcr.io/csakaszamok/p9m:${pkg.version}`, 'ghcr.io/traefik/traefik:v3.7.23', 'ghcr.io/csakaszamok/registry:3.1.2']))
    expect(at('docker-compose.desktop.yml')).toEqual([expect.stringMatching(/^ghcr\.io\/csakaszamok\/p9m-gvisor:[\d.]+$/)])
    expect(at('runtimes/gvisor.yaml')).toEqual(expect.arrayContaining([expect.stringMatching(/foxglove:[\d.]+-gvisor$/), expect.stringMatching(/\/frps:/), expect.stringMatching(/\/socat:/)]))
    expect(at('docs/examples/tcp-demo/compose.yaml')).toHaveLength(4)
    const services = named.filter(n => n.where.startsWith('services/')).map(n => n.image)
    expect(services).toEqual(expect.arrayContaining([HELPER_IMAGE, RESTIC_IMAGE, EGRESS_IMAGE, CLONE_IMAGE, 'ghcr.io/csakaszamok/p9m-claude-code-ssh:latest']))
  })

  // Passed over without a word, it would be one that nobody looks at
  it.each([
    ["'debian:13-slim'", ['debian:13-slim']], ["\n  'debian'", ['debian']], ['`reg.test/a:${v}`', ['reg.test/a:latest']],
    // MIN_GATEWAY_IMAGE is a version of one
    ['[0, 15, 0]', []],
    ["process.env.X ?? 'debian:13'", null], ["'debian:' + tag", null], ["'Debian 13'", null], ['`${reg}/a:1`', null],
  ])('a constant of services/ named *_IMAGE is read or refused: %s', (value, want) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-arm64-'))
    try {
      for (const d of ['runtimes', 'templates', 'docs/examples', 'services/deep']) fs.mkdirSync(path.join(root, d), { recursive: true })
      fs.writeFileSync(path.join(root, 'runtimes/gvisor.yaml'), '{}')
      fs.writeFileSync(path.join(root, 'services/deep/x.ts'), `export const SOME_IMAGE = ${value}\n`)
      if (want) expect(imagesNamed(root).map(n => n.image)).toEqual(want)
      else expect(() => imagesNamed(root)).toThrow('services/deep/x.ts: SOME_IMAGE')
    } finally { fs.rmSync(root, { recursive: true, force: true }) }
  })

  it('know the templates that say they are for amd64 only', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-arm64-'))
    try {
      for (const d of ['runtimes', 'templates/one', 'templates/both', 'docs/examples', 'services']) fs.mkdirSync(path.join(root, d), { recursive: true })
      fs.writeFileSync(path.join(root, 'runtimes/gvisor.yaml'), '{}')
      for (const t of ['one', 'both']) fs.writeFileSync(path.join(root, `templates/${t}/compose.yaml`), `services: { a: { image: "${t}:1" } }`)
      fs.writeFileSync(path.join(root, 'templates/one/template.yaml'), 'arch: [amd64]')
      expect(imagesNamed(root).filter(n => n.amd64Only).map(n => n.image)).toEqual(['one:1'])
    } finally { fs.rmSync(root, { recursive: true, force: true }) }
    expect(named.filter(n => n.amd64Only)).toEqual([])
  })

  it('without an arm64 half and unmarked: named, with every place; marked: not; one that cannot be read is no pass', async () => {
    const list = [
      { image: 'both:1', where: 'a', amd64Only: false }, { image: 'old:1', where: 'a', amd64Only: false },
      { image: 'old:1', where: 'b', amd64Only: false }, { image: 'gone:1', where: 'c', amd64Only: false },
      { image: 'marked:1', where: 'd', amd64Only: true }, { image: 'shared:1', where: 'd', amd64Only: true }, { image: 'shared:1', where: 'e', amd64Only: false },
    ]
    const asked: string[] = []
    const read = async (image: string) => {
      asked.push(image)
      if (image === 'gone:1') throw new Error('manifest: 404')
      return image === 'both:1' ? ['linux/amd64', 'linux/arm64'] : ['linux/amd64']
    }
    expect(await check(list, read)).toEqual([
      'old:1 (a, b): no arm64, only linux/amd64', 'gone:1 (c): cannot be read: manifest: 404', 'shared:1 (e): no arm64, only linux/amd64',
    ])
    expect(asked.sort()).toEqual(['both:1', 'gone:1', 'old:1', 'shared:1'])
  })
})

describe("an image's platforms, as its registry has them", () => {
  const D = `sha256:${'a'.repeat(64)}`
  /** A registry that gives a token to whoever asks, and answers by the path */
  const registry = (answers: Record<string, unknown>) => {
    const asked: string[] = []
    const fetch = async (url: string | URL, init?: { headers?: Record<string, string> }) => {
      const u = String(url)
      asked.push(u)
      if (u.startsWith('https://auth.test/')) return Response.json({ token: 't' })
      if (init?.headers?.Authorization !== 'Bearer t') return new Response('', { status: 401, headers: { 'WWW-Authenticate': 'Bearer realm="https://auth.test/token",service="reg",scope="repository:x:pull"' } })
      const body = answers[new URL(u).pathname]
      return body ? Response.json(body) : new Response('', { status: 404 })
    }
    return { fetch, asked }
  }

  it('an index: each platform it lists, the attestations (unknown) left out', async () => {
    const r = registry({ '/v2/o/app/manifests/1.0': { manifests: [
      { platform: { os: 'linux', architecture: 'amd64' } }, { platform: { os: 'linux', architecture: 'arm64', variant: 'v8' } }, { platform: { os: 'unknown', architecture: 'unknown' } }] } })
    expect(await platformsOf('ghcr.io/o/app:1.0', r.fetch)).toEqual(['linux/amd64', 'linux/arm64'])
    expect(r.asked[1]).toBe('https://auth.test/token?service=reg&scope=repository%3Ax%3Apull')
  })
  it('a single image: what its configuration says', async () => {
    const r = registry({ '/v2/o/app/manifests/1.0': { config: { digest: D } }, [`/v2/o/app/blobs/${D}`]: { os: 'linux', architecture: 'amd64' } })
    expect(await platformsOf('ghcr.io/o/app:1.0', r.fetch)).toEqual(['linux/amd64'])
  })
  it("Docker Hub's names, and the digest before the tag", async () => {
    const index = { manifests: [{ platform: { os: 'linux', architecture: 'arm64' } }] }
    const r = registry({ [`/v2/library/redis/manifests/${D}`]: index, '/v2/coredns/coredns/manifests/1.11.3': index })
    expect(await platformsOf(`redis:8-alpine@${D}`, r.fetch)).toEqual(['linux/arm64'])
    expect(await platformsOf('coredns/coredns:1.11.3', r.fetch)).toEqual(['linux/arm64'])
    expect(new Set(r.asked.filter(u => u.includes('/v2/')).map(u => new URL(u).host))).toEqual(new Set(['registry-1.docker.io']))
  })
  it('a refusal is an error, not an image without platforms', async () => {
    await expect(platformsOf('ghcr.io/o/app:2.0', registry({}).fetch)).rejects.toThrow('404')
  })
})

describe('the workflows that look after the arm64 halves', () => {
  type Step = { id?: string; if?: string; run?: string; uses?: string; with?: Record<string, string | number> }
  const load = (f: string) => yaml.load(fs.readFileSync(`.github/workflows/${f}`, 'utf8')) as { on: Record<string, unknown>; jobs: Record<string, { if?: string; needs?: string; steps: Step[] }> }

  it('run the check weekly, in a job of its own that no other waits for; not on a pull request', () => {
    const { on, jobs } = load('trivy.yml')
    expect(on.schedule).toBeTruthy()
    const [name, job] = Object.entries(jobs).find(([, j]) => j.steps.some(s => s.run?.includes('scripts/check-arm64.mjs')))!
    expect(job.if).toBe("github.event_name == 'schedule' || github.event_name == 'workflow_dispatch'")
    expect(job.steps.filter(s => s.uses?.startsWith('aquasecurity/'))).toEqual([])
    expect(Object.values(jobs).flatMap(j => j.needs ?? [])).not.toContain(name)
  })

  it('build both halves of the minimal image for a pull request that changes it, and only then', () => {
    const { steps } = load('ci.yml').jobs.image
    const at = (f: (s: Step) => unknown) => steps.findIndex(f)
    const look = steps.find(s => s.id === 'minimal')!
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-ci-'))
    /** The step's output, in a checkout like GitHub's: the merge of the pull request, and its two parents */
    const answer = (changed: string) => {
      const repo = fs.mkdtempSync(path.join(cwd, 'r-'))
      const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.test', '-c', 'core.autocrlf=false', ...a], { cwd: repo, stdio: 'pipe' })
      const put = (f: string) => { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), changed) }
      git('init', '-q', '-b', 'main')
      git('commit', '-q', '--allow-empty', '-m', 'old')
      git('checkout', '-q', '-b', 'pr'); put(changed); git('add', '.'); git('commit', '-q', '-m', 'pr')
      // The base went on meanwhile, there too: not this pull request's change
      git('checkout', '-q', 'main'); put('images/claude-code-minimal/other'); git('add', '.'); git('commit', '-q', '-m', 'base')
      git('merge', '-q', '--no-ff', '-m', 'merge', 'pr')
      return execFileSync('bash', ['-c', `set -e; GITHUB_OUTPUT=out\n${look.run}\n[ ! -f out ] || cat out`], { cwd: repo, encoding: 'utf8', stdio: 'pipe' })
    }
    try {
      expect(answer('images/claude-code-minimal/Dockerfile')).toBe('platforms=linux/amd64,linux/arm64\n')
      expect(answer('images/claude-code-ssh/Dockerfile')).toBe('')
    } finally { fs.rmSync(cwd, { recursive: true, force: true }) }
    expect(look.if).toBe("github.event_name == 'pull_request'")
    // The merge's first parent has to be there
    expect(steps.find(s => s.uses?.startsWith('actions/checkout@'))!.with).toEqual({ 'fetch-depth': 2 })
    const qemu = at(s => s.uses?.startsWith('docker/setup-qemu-action@'))
    expect(steps[qemu].if).toBe('steps.minimal.outputs.platforms')
    expect(qemu).toBeGreaterThan(steps.indexOf(look))
    expect(qemu).toBeLessThan(at(s => s.uses?.startsWith('docker/setup-buildx-action@')))
    expect(steps.find(s => s.with?.context === 'images/claude-code-minimal')!.with!.platforms).toBe('${{ steps.minimal.outputs.platforms }}')
  })
})
