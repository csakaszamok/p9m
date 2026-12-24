import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import yaml from 'js-yaml'

// What signs the releases (docs/verify.md tells users which workflow to expect as the signer)
const root = path.join(__dirname, '..')
type Step = { name?: string; id?: string; if?: string; run?: string; uses?: string; with?: Record<string, string | number> }
type Job = { if?: string; needs?: string | string[]; permissions?: Record<string, string>; env?: Record<string, string>; steps: Step[] }
type Workflow = { permissions: Record<string, string>; env?: Record<string, string>; jobs: Record<string, Job> }
const load = <T>(f: string) => yaml.load(fs.readFileSync(path.join(root, '.github', f), 'utf8')) as T
const release = load<Workflow>('workflows/release.yml'), weekly = load<Workflow>('workflows/claude-code-images.yml')
const codex = load<Workflow>('workflows/codex-image.yml')
const images = load<{ runs: { steps: Step[] } }>('actions/release-images/action.yml').runs.steps
const files = load<{ runs: { steps: Step[] } }>('actions/release-files/action.yml').runs.steps
const runs = (steps: Step[]) => steps.map(s => s.run ?? '').join('\n')

describe('the release workflows', () => {
  it('give each job exactly these rights', () => {
    expect(release.permissions).toEqual({})
    expect(Object.fromEntries(Object.entries(release.jobs).map(([n, j]) => [n, j.permissions]))).toEqual({
      check: { contents: 'read' },
      images: { contents: 'read', packages: 'write', 'id-token': 'write' },
      release: { contents: 'write', 'id-token': 'write', actions: 'read' },
      'dry-run': { contents: 'read', actions: 'read' },
      'mcp-registry': { contents: 'read' },
    })
    expect(weekly.permissions).toEqual({ contents: 'read', packages: 'write', 'id-token': 'write' })
    expect(weekly.jobs.images.permissions).toBeUndefined()
    expect(codex.permissions).toEqual({ contents: 'read' })
    expect(codex.jobs.build.permissions).toBeUndefined()
    expect(codex.jobs.push.permissions).toEqual({ contents: 'read', packages: 'write', 'id-token': 'write' })
  })

  it('run a pull request only where nothing can be written, and the weekly one only on main', () => {
    for (const n of ['images', 'release', 'mcp-registry']) expect(release.jobs[n].if, n).toContain("github.event_name == 'push'")
    expect(release.jobs['dry-run'].if).toBe("github.event_name != 'push'")
    expect(weekly.jobs.images.if).toBe("github.ref == 'refs/heads/main'")
    for (const n of ['build', 'push']) expect(codex.jobs[n].if, n).toContain("github.ref == 'refs/heads/main'")
  })

  // First of all: what a failed job has put out already counts for the jobs after it (mcp-registry: released)
  it('look where the tagged commit stands before anything else, with the whole history; a dry run does not', () => {
    const [checkout, branch, ...rest] = release.jobs.check.steps
    expect(checkout.with).toEqual({ 'fetch-depth': 0 })
    expect(branch).toMatchObject({ if: "env.DRY_RUN == 'false'", run: 'bash scripts/check-release-branch.sh "$GITHUB_REF_NAME"' })
    expect(rest.map(s => s.id)).toContain('release')
    for (const n of ['images', 'release', 'mcp-registry']) expect([release.jobs[n].needs].flat(), n).toContain('check')
  })

  it('run nothing of npm where they can push or sign', () => {
    for (const steps of [images, files, release.jobs.images.steps, release.jobs.release.steps, weekly.jobs.images.steps, codex.jobs.push.steps]) expect(runs(steps)).not.toMatch(/\bnp[mx] /)
  })

  it('try in the dry run what the release does', () => {
    const own = (j: Job) => j.steps.map(s => s.uses ?? '').filter(u => u.startsWith('./'))
    expect(own(release.jobs['dry-run'])).toEqual([...own(release.jobs.images), ...own(release.jobs.release)])
    expect(runs(release.jobs['dry-run'].steps)).toContain('tests/sign-release.sh')
  })

  it('push each image by its digest only, with its SBOM and provenance; the tags come with the signature', () => {
    const builds = [...images, ...weekly.jobs.images.steps, ...codex.jobs.push.steps].filter(s => s.uses?.startsWith('docker/build-push-action@'))
    expect(builds).toHaveLength(6)
    for (const { with: w } of builds) {
      expect(w!.outputs).toContain('push-by-digest=true')
      expect(w!.sbom).toBe('${{ env.SBOM }}')
      expect(w!.provenance).toBe('${{ env.PROVENANCE }}')
      expect(w).not.toHaveProperty('tags')
      expect(w).not.toHaveProperty('push')
    }
    for (const steps of [images, weekly.jobs.images.steps, codex.jobs.push.steps]) {
      const run = runs(steps)
      expect(run.lastIndexOf('sign image')).toBeGreaterThan(-1)
      expect(run.lastIndexOf('sign image')).toBeLessThan(run.indexOf('sign tag'))
    }
    for (const j of [weekly.jobs.images, codex.jobs.push]) for (const k of ['SBOM', 'PROVENANCE']) expect(j.env![k]).toBe(release.env![k])
  })

  it('never run the codex image, or the installer in it, in the job that can push and sign', () => {
    expect(runs(codex.jobs.push.steps)).not.toMatch(/docker (load|run|exec|start)|codex-image\.sh/)
    expect(runs(codex.jobs.push.steps)).toContain("echo 'FROM tested' >")
    expect(codex.jobs.push.steps.find(s => s.id === 'push')!.with!['build-contexts']).toContain('@${{ steps.tested.outputs.digest }}')
    expect(runs(codex.jobs.build.steps)).toContain('tests/codex-image.sh')
  })

  it("end each release's text with how to check it, for that version", () => {
    const text = execFileSync('bash', ['scripts/release-notes.sh', 'v0.26.0'], { cwd: root, encoding: 'utf8' })
    const [changes, check] = text.split('### Check what you install')
    expect(changes).toContain('Signed releases.')
    expect(changes).not.toMatch(/^## /m) // neither its own heading nor the version before
    expect(check).toContain('https://github.com/csakaszamok/p9m/blob/v0.26.0/docs/verify.md')
    expect(check).toContain('cosign verify ghcr.io/csakaszamok/p9m:0.26.0 ')
    expect(check).toContain(`release.yml@refs/tags/v0.26.0 `)
    expect(check).toContain('.spdx.json')
    for (const j of ['release', 'dry-run']) expect(runs(release.jobs[j].steps), j).toContain('scripts/release-notes.sh "$TAG"')
  })

  // "Re-run failed jobs" keeps what the check job found out the first time
  it('ask whether the release is out, and what is newest, in the job that acts on it', () => {
    const asks = 'release-state.sh "$TAG" --unreleased'
    expect(images[0].run).toContain(asks)
    expect(files[0].run).toContain(asks)
    const sign = images.find(s => s.run?.includes('sign tag'))!.run!
    expect(sign.lastIndexOf('sign image')).toBeLessThan(sign.indexOf(asks))
    expect(sign.indexOf(asks)).toBeLessThan(sign.indexOf('sign tag'))
    expect(runs(release.jobs.release.steps)).toMatch(/gh release create "\$TAG" --draft [\s\S]*missing release asset[\s\S]*release-state\.sh "\$TAG" --unreleased\)\n.*gh release edit "\$TAG" --draft=false/)
  })
})
