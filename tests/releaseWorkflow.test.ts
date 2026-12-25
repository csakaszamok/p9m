import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import os from 'node:os'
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
    expect(builds).toHaveLength(7)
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

  it('attach every file an install takes, Docker Desktop\'s and the gVisor installer among them', () => {
    const attached = runs(files).split('\n').filter(l => l.startsWith('cp ') && l.endsWith(' dist/')).flatMap(l => l.split(' ').slice(1, -1))
    expect(attached).toEqual(expect.arrayContaining(['docker-compose.yml', 'docker-compose.desktop.yml', 'check-host.sh', 'scripts/install-kata.sh', 'scripts/install-gvisor.sh']))
  })

  // The images with a version of their own: a sandbox's gateway, and what runs as root in Docker Desktop's VM, never
  // change under anyone
  it.each(['egress', 'gvisor'])('push p9m-%s once, under the tag of its VERSION file', image => {
    const version = fs.readFileSync(path.join(root, `images/${image}/VERSION`), 'utf8').trim()
    const step = images.find(s => s.id === image)!.run!
    const answer = (docker: string) => execFileSync('bash', ['-c', `set -e; docker() { ${docker}; }; IMAGE=r/p9m-${image}; GITHUB_OUTPUT=$(mktemp); trap 'cat "$GITHUB_OUTPUT"; rm "$GITHUB_OUTPUT"' EXIT\n${step}`], { cwd: root, encoding: 'utf8', stdio: 'pipe' })
    expect(answer('return 0')).toBe(`tag=r/p9m-${image}:${version}\npush=false\n`)
    expect(answer('echo not found; return 1')).toBe(`tag=r/p9m-${image}:${version}\npush=true\n`)
    expect(() => answer('echo i/o timeout; return 1')).toThrow()
    expect(images.find(s => s.id === `${image}-build`)).toMatchObject({ if: `steps.${image}.outputs.push == 'true'`, with: { context: `images/${image}` } })
  })

  it('build p9m-gvisor for both architectures, and sign it before it gets its tag', () => {
    const build = images.findIndex(s => s.id === 'gvisor-build')
    expect(images[build].with!.platforms).toBe('linux/amd64,linux/arm64')
    // Its arm64 half runs its commands: emulation first, pinned like all that runs where the release can push and sign
    const qemu = images.findIndex(s => s.uses?.startsWith('docker/setup-qemu-action@'))
    expect(qemu).toBeGreaterThan(-1)
    expect(qemu).toBeLessThan(build)
    expect(images[qemu].uses).toMatch(/@[0-9a-f]{40}$/)
    expect(images[qemu].with!.image).toMatch(/@sha256:[0-9a-f]{64}$/)
    const sign = images.find(s => s.run?.includes('sign tag'))!
    const run = sign.run!
    expect(run).toContain('sign image "$GVISOR" "$GVISOR_DIGEST" sboms/p9m-gvisor.spdx.json')
    expect(run).toContain('sign tag "$GVISOR" "$GVISOR_DIGEST" "$GVISOR_TAG"')
    expect(run.indexOf('sign image "$GVISOR"')).toBeLessThan(run.indexOf('sign tag'))
    expect((sign as Step & { env: Record<string, string> }).env).toMatchObject({
      GVISOR: '${{ inputs.registry }}/${{ github.repository_owner }}/p9m-gvisor',
      GVISOR_DIGEST: '${{ steps.gvisor-build.outputs.digest }}', GVISOR_TAG: '${{ steps.gvisor.outputs.tag }}',
    })
  })

  // Looked again just before the tag: the first look may have been refused ("denied") with the version out already
  it.each(['egress', 'gvisor'])('never move the tag of a p9m-%s version that is out', image => {
    const run = images.find(s => s.run?.includes('sign tag'))!.run!
    const vars = ['P9M', 'P9M_DIGEST', 'CLAUDE_SSH', 'CLAUDE_SSH_DIGEST', 'EGRESS', 'EGRESS_DIGEST', 'EGRESS_TAG', 'GVISOR', 'GVISOR_DIGEST', 'GVISOR_TAG']
    const set = vars.map(v => `${v}=${!/^(EGRESS|GVISOR)/.test(v) || v.startsWith(image.toUpperCase()) ? v.toLowerCase() : ''}`).join('; ')
    const name = image.toUpperCase(), tag = `sign-release.sh tag ${image} ${image}_digest ${image}_tag`
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-release-'))
    const tagged = (inspect: string) => {
      fs.rmSync(path.join(cwd, 'sboms'), { recursive: true, force: true })
      // What is signed and tagged, by the order the script is asked
      const script = `set -e; bash() { echo "\${1#scripts/} \${*:2}" >&3; }; docker() { ${inspect}; }; ${set}; exec 3>&1\n${run}`
      try { return { ok: true, out: execFileSync('bash', ['-c', script], { cwd, encoding: 'utf8', stdio: 'pipe' }) } }
      catch (err) { return { ok: false, out: String((err as { stdout: string }).stdout) } }
    }
    try {
      expect(tagged('echo "r/x: not found" >&2; return 1')).toMatchObject({ ok: true, out: expect.stringContaining(tag) })
      expect(tagged(`echo '"${name.toLowerCase()}_digest"'`)).toMatchObject({ ok: true, out: expect.stringContaining(tag) })
      for (const look of [`echo '"sha256:other"'`, 'echo denied >&2; return 1']) {
        const r = tagged(look)
        expect(r.ok, look).toBe(false)
        expect(r.out, look).toContain('sign-release.sh image')
        expect(r.out, look).not.toContain('sign-release.sh tag')
      }
    } finally { fs.rmSync(cwd, { recursive: true, force: true }) }
  })

  it('publish the release only once p9m-gvisor can be pulled without signing in', () => {
    const steps = release.jobs.release.steps
    const at = steps.findIndex(s => s.run?.includes('p9m-gvisor'))
    expect(at).toBeGreaterThan(-1)
    expect(at).toBeLessThan(steps.findIndex(s => s.run?.includes('--draft=false')))
    // Nothing is signed for a release that cannot come out yet
    expect(at).toBeLessThan(steps.findIndex(s => s.uses === './.github/actions/release-files'))
    const version = fs.readFileSync(path.join(root, 'images/gvisor/VERSION'), 'utf8').trim()
    const ask = (inspect: string) => execFileSync('bash', ['-c', `set -e; OWNER=o; docker() { [ "$1" = logout ] && return; echo "$*" >&2; ${inspect}; }\n${steps[at].run}`], { cwd: root, encoding: 'utf8', stdio: 'pipe' })
    expect(() => ask('return 0')).not.toThrow()
    let said = ''
    try { ask('return 1') } catch (err) { said = String((err as { stdout: string }).stdout) + String((err as { stderr: string }).stderr) }
    expect(said).toContain(`imagetools inspect ghcr.io/o/p9m-gvisor:${version}`)
    expect(said).toMatch(/::error::.*not public.*Change visibility.*run the job again/)
  })

  it('try the release on a pull request that changes what only its two-platform build would show', () => {
    const on = (release as unknown as { on: { pull_request: { paths: string[] } } }).on
    expect(on.pull_request.paths).toContain('images/gvisor/**')
  })

  // docker in a loop that reads the platforms could take the rest of the list for its own input
  it('ask for the SBOM and provenance of every platform, whatever docker reads', () => {
    const script = `set -e; export RUNNER_TEMP=$(mktemp -d) ACTIONS_ID_TOKEN_REQUEST_URL=x GITHUB_WORKFLOW_REF=w GITHUB_SHA=s
      trap 'rm -rf "$RUNNER_TEMP"' EXIT
      mkdir "$RUNNER_TEMP/p9m-sign"; printf '#!/bin/sh\n' > "$RUNNER_TEMP/p9m-sign/cosign"; chmod +x "$RUNNER_TEMP/p9m-sign/cosign"
      docker() { case "$*" in *.Manifest}}*) echo index ;; *) cat >/dev/null; echo "$6" >> "$RUNNER_TEMP/asked" ;; esac; }
      jq() { case $1 in -r) cat >/dev/null; printf 'linux/amd64\\nlinux/arm64\\n' ;; *) [ $# -gt 2 ] || cat >/dev/null ;; esac; }
      export -f docker jq
      bash scripts/sign-release.sh image n sha256:d "$RUNNER_TEMP/n.spdx.json" </dev/null >/dev/null
      cat "$RUNNER_TEMP/asked"`
    const asked = execFileSync('bash', ['-c', script], { cwd: root, encoding: 'utf8', stdio: 'pipe' })
    for (const part of ['SBOM', 'Provenance']) for (const p of ['linux/amd64', 'linux/arm64']) expect(asked).toContain(`(index .${part} "${p}")`)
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
