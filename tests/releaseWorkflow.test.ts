import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import yaml from 'js-yaml'

// What signs the releases (docs/verify.md tells users which workflow to expect as the signer)
const root = path.join(__dirname, '..')
type Step = { name?: string; id?: string; if?: string; run?: string; uses?: string; with?: Record<string, string> }
type Job = { permissions?: Record<string, string>; env?: Record<string, string>; steps: Step[] }
type Workflow = { permissions: Record<string, string>; env?: Record<string, string>; jobs: Record<string, Job> }
const load = (f: string) => yaml.load(fs.readFileSync(path.join(root, '.github/workflows', f), 'utf8')) as Workflow
const release = load('release.yml'), weekly = load('claude-code-images.yml')
const jobs = [...Object.values(release.jobs).map(j => ({ job: j, permissions: j.permissions ?? release.permissions })), { job: weekly.jobs.images, permissions: weekly.permissions }]

describe('the release workflows', () => {
  it('run nothing of npm where they can push or sign', () => {
    const strong = jobs.filter(j => Object.values(j.permissions).includes('write'))
    expect(strong).toHaveLength(3)
    for (const { job } of strong) expect(job.steps.map(s => s.run ?? '').join('\n')).not.toMatch(/\bnp[mx] /)
  })

  it('push each image by its digest only, with its SBOM and provenance; the tags come with the signature', () => {
    const builds = jobs.flatMap(j => j.job.steps).filter(s => s.uses?.startsWith('docker/build-push-action@'))
    expect(builds).toHaveLength(5)
    for (const { with: w } of builds) {
      expect(w!.outputs).toContain('push-by-digest=true')
      expect(w!.sbom).toBe('${{ env.SBOM }}')
      expect(w!.provenance).toBe('${{ env.PROVENANCE }}')
      expect(w).not.toHaveProperty('tags')
      expect(w).not.toHaveProperty('push')
    }
    for (const job of [release.jobs.images, weekly.jobs.images]) {
      const run = job.steps.map(s => s.run ?? '').join('\n')
      expect(run.lastIndexOf('sign image')).toBeGreaterThan(-1)
      expect(run.lastIndexOf('sign image')).toBeLessThan(run.indexOf('sign tag'))
    }
    for (const k of ['SBOM', 'PROVENANCE']) expect(weekly.jobs.images.env![k]).toBe(release.env![k])
  })

  it('make no release in a dry run, and only a draft before the files are signed and there', () => {
    const steps = release.jobs.release.steps
    const signed = steps.findIndex(s => s.run?.includes('sign-release.sh files'))
    const made = steps.findIndex(s => s.run?.includes('gh release create'))
    expect(signed).toBeGreaterThan(-1)
    expect(made).toBeGreaterThan(signed)
    expect(steps[made].if).toBe("env.DRY_RUN == 'false'")
    expect(steps[made].run).toMatch(/gh release create "\$TAG" --draft [\s\S]*missing release asset[\s\S]*--draft=false/)
  })
})
