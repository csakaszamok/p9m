import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import os from 'node:os'
import yaml from 'js-yaml'

// What signs the releases (docs/verify.md tells users which workflow to expect as the signer)
const root = path.join(__dirname, '..')
type Step = { name?: string; id?: string; if?: string; run?: string; uses?: string; with?: Record<string, string | number> }
type Job = { if?: string; needs?: string | string[]; outputs?: Record<string, string>; permissions?: Record<string, string>; env?: Record<string, string>; steps: Step[] }
type Workflow = { permissions: Record<string, string>; env?: Record<string, string>; jobs: Record<string, Job> }
const load = <T>(f: string) => yaml.load(fs.readFileSync(path.join(root, '.github', f), 'utf8')) as T
const release = load<Workflow>('workflows/release.yml'), weekly = load<Workflow>('workflows/claude-code-images.yml')
const codex = load<Workflow>('workflows/codex-image.yml')
type Action = { inputs: Record<string, { required?: boolean }>; outputs?: Record<string, { value: string }>; runs: { steps: Step[] } }
const imagesAction = load<Action>('actions/release-images/action.yml'), filesAction = load<Action>('actions/release-files/action.yml')
const images = imagesAction.runs.steps, files = filesAction.runs.steps
const runs = (steps: Step[]) => steps.map(s => s.run ?? '').join('\n')
const BOTH = 'linux/amd64,linux/arm64'
const hasJq = (() => { try { execFileSync('bash', ['-c', 'command -v jq']); return true } catch { return false } })()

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
    expect(builds).toHaveLength(8)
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
    expect(attached).toEqual(expect.arrayContaining(['docker-compose.yml', 'docker-compose.desktop.yml', 'docker-compose.local.yml', 'check-host.sh', 'scripts/install-kata.sh', 'scripts/install-gvisor.sh', 'scripts/enable-disk-quota.sh']))
  })

  // The launcher takes the image by this digest: it decides what runs on a person's computer
  it('hand the digest of the p9m image from where it is built to where the files are made', () => {
    expect(imagesAction.outputs?.['p9m-digest'].value).toBe('${{ steps.p9m.outputs.digest }}')
    expect(filesAction.inputs['p9m-digest']?.required).toBe(true)
    const built = '${{ steps.images.outputs.p9m-digest }}'
    const step = (job: string, action: string) => release.jobs[job].steps.find(s => s.uses === `./.github/actions/${action}`)!
    for (const j of ['images', 'dry-run']) expect(step(j, 'release-images').id, j).toBe('images')
    expect(release.jobs.images.outputs).toEqual({ 'p9m-digest': built })
    expect(step('release', 'release-files').with!['p9m-digest']).toBe('${{ needs.images.outputs.p9m-digest }}')
    expect(step('dry-run', 'release-files').with!['p9m-digest']).toBe(built)
  })

  const digest = `sha256:${'ab'.repeat(32)}`
  const read = (f: string) => fs.readFileSync(path.join(root, f), 'utf8').replace(/\r\n/g, '\n')
  const lines = (text: string | null) => (text ?? '').split('\n')
  const changed = (now: string | null, was: string) => lines(now).filter((l, i) => l !== lines(was)[i])

  describe.skipIf(!hasJq)('the launcher of a release', () => {
    const ps1 = read('install.ps1')
    const used = ['docker-compose.yml', 'docker-compose.desktop.yml', 'docker-compose.local.yml', 'check-host.sh', '.env.example', 'setup.sh',
      'scripts/install-kata.sh', 'scripts/install-gvisor.sh', 'scripts/enable-disk-quota.sh', 'scripts/sign-release.sh', 'scripts/release-kind.sh', 'scripts/windows-vm/cloud-init.yaml']
    /** The step as GitHub runs it, but for Cosign and the download of the SBOMs. change: files other than the repository's; null: missing */
    const made = (change: Record<string, string | null> = {}, p9mDigest = digest, tag = 'v1.2.3') => {
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-files-'))
      const put = (f: string, text: string) => {
        fs.mkdirSync(path.dirname(path.join(cwd, f)), { recursive: true })
        fs.writeFileSync(path.join(cwd, f), text, { mode: 0o755 })
      }
      const dist = (f: string) => { const at = path.join(cwd, 'dist', f); return fs.existsSync(at) ? fs.readFileSync(at, 'utf8') : null }
      try {
        for (const [f, text] of Object.entries({ ...Object.fromEntries(used.map(f => [f, read(f)])), 'install.ps1': ps1, ...change })) if (text !== null) put(f, text)
        put('tmp/p9m-sign/cosign', '#!/bin/sh\n')
        const env = { ...process.env, TAG: tag, P9M_DIGEST: p9mDigest, DRY_RUN: 'false', RUNNER_TEMP: path.join(cwd, 'tmp'), ACTIONS_ID_TOKEN_REQUEST_URL: 'x',
          GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'o/r', GITHUB_REF: 'refs/tags/v1.2.3', GITHUB_SHA: 's', GITHUB_WORKFLOW_REF: 'o/r/w@r', GITHUB_EVENT_NAME: 'push', GITHUB_RUN_ID: '1', GITHUB_RUN_ATTEMPT: '1' }
        let ok = true, said = ''
        try { execFileSync('bash', ['-eo', 'pipefail', '-c', `gh() { echo '{}' > dist/p9m.spdx.json; }\n${files.at(-1)!.run}`], { cwd, env, encoding: 'utf8', stdio: 'pipe' }) }
        catch (err) { ok = false; said = String((err as { stdout: string }).stdout) + String((err as { stderr: string }).stderr) }
        return { ok, said, ps1: dist('install.ps1'), setup: dist('setup.sh'), sums: dist('SHA256SUMS') }
      } finally { fs.rmSync(cwd, { recursive: true, force: true }) }
    }

    it('has the tag and the image\'s digest in it, and is otherwise as it is here', () => {
      const r = made()
      expect(r.said).toBe('')
      expect(lines(r.ps1)).toEqual(expect.arrayContaining(["$P9M_RELEASE = 'v1.2.3'", `$P9M_DIGEST = '${digest}'`]))
      expect(changed(r.ps1, ps1)).toHaveLength(2)
      expect(lines(r.setup)).toContain('P9M_RELEASE=v1.2.3')
    })

    it('is not there for a preview, which is for servers only; the other files are', () => {
      const r = made({}, digest, 'v1.3.0-preview')
      expect([r.said, r.ps1]).toEqual(['', null])
      expect(lines(r.setup)).toContain('P9M_RELEASE=v1.3.0-preview')
      expect(r.sums).toContain('docker-compose.yml')
      expect(r.sums).not.toContain('install.ps1')
    })

    it("is in the signed list of sums, and so is the compose file of a computer of one's own; Linux' launcher is not", () => {
      const named = lines(made({ 'install.sh': read('install.sh') }).sums).filter(Boolean).map(l => /^[0-9a-f]{64} [ *](.+)$/.exec(l)![1])
      expect(named).toEqual(expect.arrayContaining(['install.ps1', 'docker-compose.local.yml', 'p9m.spdx.json']))
      expect(named).not.toContain('install.sh')
    })

    it.each<[string, Record<string, string | null>, string, RegExp]>([
      ['no digest came from the images', {}, '', /no digest/],
      ['what came is no digest', {}, 'sha256:12', /no digest/],
      ['install.ps1 is missing', { 'install.ps1': null }, digest, /install\.ps1 is missing/],
      ['install.ps1 has no empty line for the digest', { 'install.ps1': "$P9M_RELEASE = ''\n$P9M_DIGEST = $null\n" }, digest, /install\.ps1.*P9M_DIGEST/],
      ['install.ps1 has no empty line for the tag', { 'install.ps1': "$P9M_DIGEST = ''\n" }, digest, /install\.ps1.*P9M_RELEASE/],
    ])('is not signed when %s', (_what, change, p9mDigest, words) => {
      const r = made(change, p9mDigest)
      expect(r.ok).toBe(false)
      expect(r.said).toMatch(words)
      expect(r.sums).toBeNull()
    })
  })

  it('install from their own files in the dry run, by the digest in the launcher', () => {
    const { steps } = release.jobs['dry-run']
    const at = (what: string) => steps.findIndex(s => s.uses === what || s.run?.includes(what))
    // Only this store finds an image by its digest under another name than the one it was pulled by
    expect(at('containerd-snapshotter')).toBeGreaterThan(-1)
    expect(at('containerd-snapshotter')).toBeLessThan(at('./.github/actions/release-images'))
    expect(at('bash tests/release-install.sh dist-linux localhost:5000')).toBeGreaterThan(at('mkdir dist-linux'))
    expect(at('mkdir dist-linux')).toBeGreaterThan(at('./.github/actions/release-images'))
    // Not where images are pushed and files are signed
    for (const j of ['images', 'release']) expect(runs(release.jobs[j].steps), j).not.toMatch(/release-install\.sh|dist-linux|install\.sh/)
  })

  // Linux' launcher is not released: a runner has no Docker Desktop, so the dry run installs with it instead
  it("fill in Linux' launcher for that alone, beside the release's files", () => {
    const step = release.jobs['dry-run'].steps.find(s => s.run?.includes('mkdir dist-linux'))! as Step & { env: Record<string, string> }
    expect(step.env).toEqual({ TAG: '${{ needs.check.outputs.tag }}', P9M_DIGEST: '${{ steps.images.outputs.p9m-digest }}' })
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-linux-'))
    try {
      fs.writeFileSync(path.join(cwd, 'install.sh'), read('install.sh'))
      execFileSync('bash', ['-eo', 'pipefail', '-c', `${step.run}\ncd dist-linux && sha256sum --check --strict SHA256SUMS`], { cwd, env: { ...process.env, TAG: 'v1.2.3', P9M_DIGEST: digest }, stdio: 'pipe' })
      expect(fs.readdirSync(cwd).sort()).toEqual(['dist-linux', 'install.sh'])
      expect(fs.readdirSync(path.join(cwd, 'dist-linux')).sort()).toEqual(['SHA256SUMS', 'install.sh'])
      expect(changed(fs.readFileSync(path.join(cwd, 'dist-linux/install.sh'), 'utf8'), read('install.sh'))).toEqual(['P9M_RELEASE=v1.2.3', `P9M_DIGEST=${digest}`])
    } finally { fs.rmSync(cwd, { recursive: true, force: true }) }
  })

  // The images with a version of their own: a sandbox's gateway, what runs as root in Docker Desktop's VM, and the
  // terminal that has a person's folder, never change under anyone
  it.each(['egress', 'gvisor', 'workspace'])('push p9m-%s once, under the tag of its VERSION file', image => {
    const version = fs.readFileSync(path.join(root, `images/${image}/VERSION`), 'utf8').trim()
    const step = images.find(s => s.id === image)!.run!
    const answer = (docker: string) => execFileSync('bash', ['-c', `set -e; docker() { ${docker}; }; IMAGE=r/p9m-${image}; GITHUB_OUTPUT=$(mktemp); trap 'cat "$GITHUB_OUTPUT"; rm "$GITHUB_OUTPUT"' EXIT\n${step}`], { cwd: root, encoding: 'utf8', stdio: 'pipe' })
    expect(answer('return 0')).toBe(`tag=r/p9m-${image}:${version}\npush=false\n`)
    expect(answer('echo not found; return 1')).toBe(`tag=r/p9m-${image}:${version}\npush=true\n`)
    expect(() => answer('echo i/o timeout; return 1')).toThrow()
    expect(images.find(s => s.id === `${image}-build`)).toMatchObject({ if: `steps.${image}.outputs.push == 'true'`, with: { context: `images/${image}` } })
  })

  it.each([
    ['release', images, { p9m: BOTH, 'claude-ssh': BOTH, 'egress-build': BOTH, 'gvisor-build': BOTH, 'workspace-build': BOTH }],
    // The claude-code-ecc template says that its image is for amd64 only
    ['weekly', weekly.jobs.images.steps, { minimal: BOTH, ecc: undefined }],
  ])('build for amd64 and arm64 (the %s ones), with emulation set up before the first', (_name, steps, platforms) => {
    const isBuild = (s: Step) => !!s.uses?.startsWith('docker/build-push-action@')
    expect(Object.fromEntries(steps.filter(isBuild).map(s => [s.id, s.with!.platforms]))).toEqual(platforms)
    // An arm64 half runs its commands while it is built: emulated, by an image pinned like all that runs where images are pushed and signed
    const qemu = steps.findIndex(s => s.uses?.startsWith('docker/setup-qemu-action@'))
    expect(qemu).toBeGreaterThan(-1)
    expect(qemu).toBeLessThan(steps.findIndex(isBuild))
    expect(steps[qemu].uses).toMatch(/@[0-9a-f]{40}$/)
    expect(steps[qemu].with).toEqual({ image: expect.stringMatching(/@sha256:[0-9a-f]{64}$/), platforms: 'arm64' })
  })

  it.skipIf(!hasJq)('build the weekly image for a new Claude Code, and when latest lacks one of the platforms', () => {
    const image = (v: string) => ({ config: { Labels: { 'dev.p9m.claude-code.version': v } } })
    const answer = (latest: object | null, force = false) => {
      const script = `set -e; GITHUB_OUTPUT=$(mktemp) GITHUB_STEP_SUMMARY=/dev/null; cd "$(mktemp -d)"; curl() { echo 2.0.1; }
        docker() { [ -n "$LATEST" ] && echo "$LATEST" || { echo not found >&2; return 1; }; }
        ${weekly.jobs.images.steps.find(s => s.id === 'version')!.run}\ncat "$GITHUB_OUTPUT"`
      const out = execFileSync('bash', ['-c', script], { env: { ...process.env, LATEST: latest ? JSON.stringify(latest) : '', FORCE: String(force), MINIMAL: 'r/minimal' }, encoding: 'utf8', stdio: 'pipe' })
      return /^build=(.*)$/m.exec(out)![1]
    }
    const both = (v: string) => ({ 'linux/amd64': image(v), 'linux/arm64': image(v) })
    expect(answer(both('2.0.1'))).toBe('false')
    expect(answer(both('2.0.1'), true)).toBe('true')
    expect(answer(both('2.0.0'))).toBe('true')
    // From before there was an arm64 half: one image, with an index around it or not
    expect(answer(image('2.0.1'))).toBe('true')
    expect(answer({ 'linux/amd64': image('2.0.1') })).toBe('true')
    expect(answer(null)).toBe('true')
  }, 30_000)

  it.each(['gvisor', 'workspace'])('sign p9m-%s before it gets its tag', image => {
    const sign = images.find(s => s.run?.includes('sign tag'))!
    const run = sign.run!, name = image.toUpperCase()
    expect(run).toContain(`sign image "$${name}" "$${name}_DIGEST" sboms/p9m-${image}.spdx.json`)
    expect(run).toContain(`sign sbom "$${name}_TAG" sboms/p9m-${image}.spdx.json`)
    expect(run).toContain(`sign tag "$${name}" "$${name}_DIGEST" "$${name}_TAG"`)
    expect(run.indexOf(`sign image "$${name}"`)).toBeLessThan(run.indexOf('sign tag'))
    expect((sign as Step & { env: Record<string, string> }).env).toMatchObject({
      [name]: '${{ inputs.registry }}/${{ github.repository_owner }}/p9m-' + image,
      [`${name}_DIGEST`]: `\${{ steps.${image}-build.outputs.digest }}`, [`${name}_TAG`]: `\${{ steps.${image}.outputs.tag }}`,
    })
  })

  // Looked again just before the tag: the first look may have been refused ("denied") with the version out already
  it.each(['egress', 'gvisor', 'workspace'])('never move the tag of a p9m-%s version that is out', image => {
    const run = images.find(s => s.run?.includes('sign tag'))!.run!
    const vars = ['P9M', 'P9M_DIGEST', 'CLAUDE_SSH', 'CLAUDE_SSH_DIGEST', 'EGRESS', 'EGRESS_DIGEST', 'EGRESS_TAG', 'GVISOR', 'GVISOR_DIGEST', 'GVISOR_TAG', 'WORKSPACE', 'WORKSPACE_DIGEST', 'WORKSPACE_TAG']
    const set = vars.map(v => `${v}=${!/^(EGRESS|GVISOR|WORKSPACE)/.test(v) || v.startsWith(image.toUpperCase()) ? v.toLowerCase() : ''}`).join('; ')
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

  it('publish the release only once p9m-gvisor and p9m-workspace can be pulled without signing in', () => {
    const steps = release.jobs.release.steps
    const at = steps.findIndex(s => s.run?.includes('docker logout ghcr.io'))
    expect(at).toBeGreaterThan(-1)
    expect(at).toBeLessThan(steps.findIndex(s => s.run?.includes('--draft=false')))
    // Nothing is signed for a release that cannot come out yet
    expect(at).toBeLessThan(steps.findIndex(s => s.uses === './.github/actions/release-files'))
    const [gvisor, workspace] = ['gvisor', 'workspace'].map(i => `ghcr.io/o/p9m-${i}:${fs.readFileSync(path.join(root, `images/${i}/VERSION`), 'utf8').trim()}`)
    const ask = (inspect: string) => {
      const script = `exec 2>&1; OWNER=o; docker() { [ "$1" = logout ] && return; echo "$*" >&2; ${inspect}; }\n${steps[at].run}`
      try { return { ok: true, said: execFileSync('bash', ['-eo', 'pipefail', '-c', script], { cwd: root, encoding: 'utf8', stdio: 'pipe' }) } }
      catch (err) { return { ok: false, said: String((err as { stdout: string }).stdout) } }
    }
    const open = ask('return 0')
    expect(open.ok).toBe(true)
    for (const image of [gvisor, workspace]) expect(open.said).toContain(`imagetools inspect ${image}`)
    // Every private one is named, so that the job has to be run again only once
    const named = (said: string) => [...said.matchAll(/^::error::(\S+) is not public.*Change visibility.*run the job again/gm)].map(m => m[1])
    for (const image of [gvisor, workspace]) expect(ask(`[ "$4" != ${image} ]`)).toMatchObject({ ok: false })
    expect(named(ask(`[ "$4" != ${gvisor} ]`).said)).toEqual([gvisor])
    expect(named(ask(`[ "$4" != ${workspace} ]`).said)).toEqual([workspace])
    expect(named(ask('return 1').said)).toEqual([gvisor, workspace])
  })

  it('try the release on a pull request that changes what only its two-platform build would show', () => {
    const on = (release as unknown as { on: { pull_request: { paths: string[] } } }).on
    expect(on.pull_request.paths).toEqual(expect.arrayContaining(['Dockerfile', 'images/claude-code-ssh/**', 'images/egress/**', 'images/gvisor/**', 'images/workspace/**', 'tests/release-install.sh']))
  })

  it('build p9m-workspace on every pull request, and look for its vulnerabilities on both architectures', () => {
    const ci = load<Workflow>('workflows/ci.yml'), trivy = load<{ jobs: Record<string, Job & { strategy?: { matrix: object } }> }>('workflows/trivy.yml')
    expect(ci.jobs.image.steps.map(s => s.with?.context)).toContain('images/workspace')
    const { strategy, steps } = trivy.jobs['workspace-image']
    expect(strategy!.matrix).toEqual({ arch: ['amd64', 'arm64'] })
    expect(runs(steps)).toContain('cat images/workspace/VERSION')
    expect(steps.find(s => s.uses?.startsWith('aquasecurity/trivy-action@'))).toMatchObject({
      env: { TRIVY_PLATFORM: 'linux/${{ matrix.arch }}' }, with: { 'image-ref': 'ghcr.io/${{ github.repository_owner }}/p9m-workspace:${{ steps.version.outputs.version }}' },
    })
    expect(steps.at(-1)!.with!.category).toBe('trivy-workspace-${{ matrix.arch }}')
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

  it('say of a preview what it is, and how a server gets it', () => {
    const notes = (tag: string) => execFileSync('bash', ['scripts/release-notes.sh', tag], { cwd: root, encoding: 'utf8' })
    const text = notes('v0.29.0-preview')
    expect(text).toMatch(/^\*\*A preview/)
    expect(text).toMatch(/gVisor only[\s\S]*no way back[\s\S]*backup/)
    expect(text).toContain('releases/download/v0.29.0-preview/docker-compose.yml')
    expect(text).toContain('change it to `0.29.0-preview`')
    expect(notes('v0.28.0')).not.toMatch(/preview,/)
    expect(runs(release.jobs.release.steps)).toMatch(/kind=\$\(bash scripts\/release-kind\.sh "\$TAG"\)\n.*--prerelease="\$\(\[ "\$kind" = preview \]/)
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
