import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import yaml from 'js-yaml'
import { execFileSync } from 'node:child_process'
import os from 'node:os'
import { MOST_ALONE, OWN, pick, scriptsIn, starts } from './e2e-pick.mjs'
import { newerThan, stepOver } from '../services/versionStep'

// The e2e workflows' shape: their shards, older pull request runs cancelled, one script by hand (inputs.only)
const root = path.join(__dirname, '..')
const COUNT: Record<string, number> = { 'sysbox.yml': 4, 'kata.yml': 4, 'qemu.yml': 6, 'gvisor.yml': 11 }
const numbers = (n: number) => Array.from({ length: n }, (_, i) => i + 1)
const egress = fs.readFileSync(path.join(root, 'tests', 'egress.sh'), 'utf8')
const PARTS = /^PARTS='([a-z -]+)'$/m.exec(egress)![1].split(' ')

type Step = { name?: string; if?: string; run?: string; uses?: string; env?: Record<string, string> }
type Workflow = {
  on: { workflow_dispatch?: { inputs?: Record<string, { type?: string; default?: string }> } }
  concurrency: { group: string; 'cancel-in-progress': string | boolean }
  jobs: { e2e: { strategy: { matrix: { shard: unknown; hypervisor?: string[] } }; steps: Step[] } }
}

const load = (file: string) => yaml.load(fs.readFileSync(path.join(root, '.github', 'workflows', file), 'utf8')) as Workflow
const scriptOf = (step: Step) => step.run?.match(/\bbash tests\/([a-z0-9-]+\.sh)\s*$/m)?.[1]

describe.each(Object.keys(COUNT))('%s', file => {
  const wf = load(file)
  const steps = wf.jobs.e2e.steps

  it('runs its shards, or one for a single script', () => {
    // sysbox.yml: egress.sh and pool.sh alone in two, a runtime each. gvisor.yml: pool.sh alone in two, a part each
    const two: Record<string, string> = { 'sysbox.yml': "(inputs.only == 'egress.sh' || inputs.only == 'pool.sh') && fromJSON('[1, 2]') || ", 'gvisor.yml': "inputs.only == 'pool.sh' && fromJSON('[4, 11]') || " }
    expect(wf.jobs.e2e.strategy.matrix.shard).toBe(`\${{ ${two[file] ?? ''}` +
      `inputs.only && fromJSON('[1]') || fromJSON('[${numbers(COUNT[file]).join(', ')}]') }}`)
    expect(wf.on.workflow_dispatch?.inputs?.only).toMatchObject({ type: 'string', default: '' })
  })

  it('cancels an older run of a pull request or of the same script, but not for a run another label started', () => {
    // A workflow's expression, with the values of a run
    const cancels = (event: string, ref: string, only = '') => (new Function('github', 'inputs', 'startsWith', `return ${/^\$\{\{ (.*) \}\}$/.exec(String(wf.concurrency['cancel-in-progress']))![1]}`) as
      (github: object, inputs: object, startsWith: (s: string, p: string) => boolean) => boolean)({ event_name: event, ref }, { only }, (s, p) => s.startsWith(p))
    expect(cancels('pull_request', 'refs/pull/1/merge')).toBe(true)
    // A whole round: the one before a release goes on to its end
    for (const ref of ['refs/heads/main', 'refs/heads/release/0.28']) {
      expect(cancels('workflow_dispatch', ref), ref).toBe(false)
      expect(cancels('workflow_dispatch', ref, 'lock.sh'), ref).toBe(true)
    }
    // On a pull request's branch a whole round too
    if (['sysbox.yml', 'gvisor.yml'].includes(file)) for (const ref of ['refs/heads/feat/release', 'refs/heads/main-2']) expect(cancels('workflow_dispatch', ref), ref).toBe(true)
    expect(wf.concurrency.group).toContain("(github.event.action == 'labeled' && github.event.label.name != 'e2e') && github.run_id || inputs.only || 'e2e'")
  })

  it('names a script run alone in its title, which the full round goes by', () => {
    expect((wf as unknown as { 'run-name': string })['run-name']).toMatch(/^\$\{\{ inputs\.only && format\('\w+: \{0\}', inputs\.only\) \|\| '' \}\}$/)
    expect(fs.readFileSync(path.join(root, '.github/workflows/full-e2e.yml'), 'utf8')).toContain(`select(.display_title | test("\\\\.sh$") | not)`)
  })

  it('checks the only input first', () => {
    const i = steps.findIndex(s => s.name === 'Check the only input')
    expect(i).toBeGreaterThan(-1)
    expect(steps.slice(0, i).every(s => s.uses?.startsWith('actions/checkout@'))).toBe(true)
    expect(steps[i].if).toBe("inputs.only != ''")
    // Through env, never ${{ }} inside the script
    expect(steps[i].run).not.toContain('${{')
  })

  it('runs each script in one shard (egress.sh in one for each of its parts), or alone by name', () => {
    const seen = new Map<string, number>()
    const shards = new Set<number>()
    for (const step of steps) {
      const script = scriptOf(step)
      if (!script) continue
      expect(seen.has(script), `${script} twice`).toBe(false)
      // Only by name, never in a shard (a measurement, as egress-load.sh)
      const alone = step.if?.match(/^inputs\.only == '([a-z0-9-]+\.sh)'$/)
      if (alone) {
        expect(alone[1]).toBe(script)
        seen.set(script, 0)
        continue
      }
      if (script === 'egress.sh') {
        const two = step.if?.match(/^\(inputs\.only == '' && \(matrix\.shard == (\d+) \|\| matrix\.shard == (\d+)\)\) \|\| inputs\.only == 'egress\.sh'$/)
        expect(two, `${script}: ${step.if}`).not.toBeNull()
        const [a, b] = [Number(two![1]), Number(two![2])]
        expect(a).not.toBe(b)
        // The first shard one part, the second the other, every part of the script in one of them; alone: the whole script
        const part = step.env?.EGRESS_PART?.match(/^\$\{\{ inputs\.only == '' && \(matrix\.shard == (\d+) && '([a-z-]+)' \|\| '([a-z-]+)'\) \|\| '' \}\}$/)
        expect(part, step.env?.EGRESS_PART).toBeTruthy()
        expect(Number(part![1])).toBe(a)
        expect([part![2], part![3]].sort()).toEqual([...PARTS].sort())
        seen.set(script, a)
        shards.add(a).add(b)
        continue
      }
      if (script === 'pool.sh' && file === 'sysbox.yml') {
        // A runtime in each of its two shards
        expect(step.if).toBe("(inputs.only == '' && (matrix.shard == 1 || matrix.shard == 2)) || inputs.only == 'pool.sh'")
        expect(step.env?.RUNTIME).toBe("${{ matrix.shard == 1 && 'sysbox' || 'sysbox-vm' }}")
        seen.set(script, 1)
        shards.add(1).add(2)
        continue
      }
      if (script === 'pool.sh' && file === 'gvisor.yml') {
        // A part of it in each of its two shards, alone too
        expect(step.if).toBe("(inputs.only == '' && (matrix.shard == 4 || matrix.shard == 11)) || inputs.only == 'pool.sh'")
        expect(step.env?.POOL_PART).toBe("${{ matrix.shard == 4 && 'life' || 'restarts' }}")
        seen.set(script, 4)
        shards.add(4).add(11)
        continue
      }
      const m = step.if?.match(/^\(inputs\.only == '' && matrix\.shard == (\d+)\) \|\| inputs\.only == '([a-z0-9-]+\.sh)'$/)
      expect(m, `${script}: ${step.if}`).not.toBeNull()
      expect(m![2]).toBe(script)
      seen.set(script, Number(m![1]))
      shards.add(Number(m![1]))
    }
    expect([...shards].sort((a, b) => a - b)).toEqual(numbers(COUNT[file]))
    // A pull request that needs many scripts gets gVisor's whole round for them (e2e-pick.mjs): it has them all, but for
    // the measurement, which no pull request needs
    if (file === 'gvisor.yml') expect([...seen].filter(([, n]) => !n).map(([s]) => s)).toEqual(['sandbox-bench.sh'])
    // The scripts that change .env for the stack (and put it back) run last in their shard
    const lasts = ['backup.sh', 'claude-code-container.sh']
    expect(new Set(lasts.map(s => seen.get(s))).size).toBe(lasts.length)
    for (const last of lasts) {
      const shard = seen.get(last)!
      const inShard = [...seen].filter(([, n]) => n === shard).map(([s]) => s)
      expect(inShard.at(-1), `${last} in shard ${shard}: ${inShard.join(', ')}`).toBe(last)
    }
  })

  it('runs its other shard steps only in a full run', () => {
    for (const step of steps) {
      if (scriptOf(step) || !step.if?.includes('matrix.shard')) continue
      const m = step.if.match(/^inputs\.only == '' && matrix\.shard == (\d+)$/)
      expect(m, `${step.name}: ${step.if}`).not.toBeNull()
      expect(numbers(COUNT[file])).toContain(Number(m![1]))
    }
  })
})

it('the full round is at most 29 jobs', () => {
  // GitHub runs 20 at once here: nine wait for a free runner, which the short jobs of gvisor.yml soon leave
  // kata.yml: each shard on both hypervisors
  const jobs = Object.entries(COUNT).map(([file, n]) => n * (load(file).jobs.e2e.strategy.matrix.hypervisor?.length ?? 1))
  expect(jobs.reduce((a, b) => a + b)).toBeLessThanOrEqual(29)
})

it('the full round starts every one of them', () => {
  const started = /^ *for wf in ([a-z. ]+); do$/m.exec(fs.readFileSync(path.join(root, '.github/workflows/full-e2e.yml'), 'utf8'))?.[1].split(' ')
  expect(started?.sort()).toEqual(Object.keys(COUNT).sort())
})

it('gvisor.yml runs all that a pull request may need, on a host gVisor is installed on as on a server', () => {
  const steps = load('gvisor.yml').jobs.e2e.steps
  const there = new Set(steps.map(scriptOf)), sysbox = load('sysbox.yml').jobs.e2e.steps.map(scriptOf).filter(s => s !== undefined)
  // Sysbox's own, and measurements by hand. On gVisor disk-quota.sh is in disk-quota-service.yml
  expect(sysbox.filter(s => !there.has(s)).sort()).toEqual(['disk-quota', 'egress-load', 'sysbox-bench', 'sysbox-upgrade', 'vm-runtime'].map(s => `${s}.sh`))
  expect(steps.some(s => s.uses === './.github/actions/gvisor-stack')).toBe(true)
  const stack = yaml.load(fs.readFileSync(path.join(root, '.github/actions/gvisor-stack/action.yml'), 'utf8')) as { runs: { steps: Step[] } }
  const runs = stack.runs.steps.map(s => s.run ?? '').join('\n')
  expect(runs).toContain('scripts/install-gvisor.sh --yes')
  expect(runs).toMatch(/^DEFAULT_RUNTIME=gvisor$/m)
  expect(runs).toMatch(/^ALLOWED_RUNTIMES=gvisor$/m)
})

it.each(['sysbox.yml', 'gvisor.yml'])('%s runs docker-filter.sh after its shard\'s other scripts, whose calls it looks at', file => {
  const steps = load(file).jobs.e2e.steps
  const at = steps.findIndex(s => scriptOf(s) === 'docker-filter.sh')
  const shard = /matrix\.shard == \d+/.exec(steps[at]?.if ?? '')?.[0]
  expect(shard).toBeDefined()
  const before = steps.slice(0, at).filter(s => scriptOf(s) && new RegExp(`${shard}\\b`).test(s.if ?? '')).map(scriptOf)
  expect(before).toEqual(expect.arrayContaining(['sablier-wake.sh', 'lock.sh']))
})

it('qemu.yml moves a sandbox from the image of the release before, made as that one made it', () => {
  // The -qemu image is the one that this release changes. With the next change of it, OLD_TAG goes along
  const step = load('qemu.yml').jobs.e2e.steps.find(s => scriptOf(s) === 'image-migration.sh')
  expect(step?.env).toEqual({ OLD_TAG: '0.16.0', KEEP_FORM: 1, DEADLINE: 300 })
  const image = /foxglove:([\d.]+)-qemu$/m.exec(fs.readFileSync(path.join(root, 'runtimes/qemu.yaml'), 'utf8').replace(/\r\n/g, '\n'))?.[1]
  expect(image).toBe('0.17.0')
  // Every variable the script documents is one it reads
  const script = fs.readFileSync(path.join(root, 'tests/image-migration.sh'), 'utf8')
  for (const name of Object.keys(step!.env!)) expect(script, name).toMatch(new RegExp(`^${name}="\\$\\{${name}:-`, 'm'))
})

describe('the parts of tests/egress.sh', () => {
  // Its functions, and what is outside them
  const bodies = new Map([...egress.matchAll(/^(\w+)\(\) \{(?:(.*)\}|[^\n]*\n([\s\S]*?)\n\})(?: *#.*)?$/gm)].map(m => [m[1], m[2] ?? m[3]]))
  const outside = egress.replace(/^\w+\(\) \{(?:.*\}|[^\n]*\n[\s\S]*?\n\})(?: *#.*)?$/gm, '').split('\n').filter(l => !/^\s*#/.test(l))
  // Where a command stands, not the word anywhere
  const calls = (text: string, name: string) => new RegExp(`(^|[;&|({!]|\\b(?:then|do|else|if|while|until))[ \\t]*${name}(?![\\w=./-])`, 'm').test(text.replace(/^\s*#.*$/gm, ''))
  const steps = outside.map(l => /^\s*step (\S+) (\w+)/.exec(l)).filter(m => m !== null).map(m => ({ part: m[1], run: m[2] }))
  // The functions that check something, but for the ones a check is made of
  const checking = [...bodies.keys()].filter(f => !['pass', 'bad', 'expect', 'ran', 'known_or_bad', 'step'].includes(f) &&
    ['pass', 'bad', 'expect', 'ran', 'known_or_bad'].some(c => calls(bodies.get(f)!, c)))

  it('each step names a part there is, each part has a step, no step is in two', () => {
    expect(bodies.size).toBeGreaterThan(30)
    expect(checking).toEqual(expect.arrayContaining(['run_runtime', 'control_forwarding', 'templates', 'run_way_back']))
    expect(new Set(steps.map(s => s.part))).toEqual(new Set(PARTS))
    expect(new Set(steps.map(s => s.run)).size).toBe(steps.length)
    for (const s of steps) expect([...bodies.keys()]).toContain(s.run)
  })
  it('a function with checks is run by a step, never beside them', () => {
    const reached = new Set(steps.map(s => s.run))
    for (const f of reached) for (const g of bodies.keys()) if (calls(bodies.get(f)!, g)) reached.add(g)
    for (const f of checking) expect(reached.has(f), `${f} belongs to no part`).toBe(true)
    for (const l of outside.filter(l => !/^\s*(step|trap) /.test(l))) for (const f of checking) expect(calls(l, f), `${f} outside a step: ${l}`).toBe(false)
  })
})

describe('a script in parts, a job each', () => {
  const script = (s: string) => fs.readFileSync(path.join(root, 'tests', s), 'utf8').replace(/\r\n/g, '\n')
  it.each([['pool.sh', 'POOL_PART', ['life', 'restarts']], ['sbx.sh', 'SBX_PART', ['sandbox', 'command']]])('%s: a part it does not know is refused, and it asks for no other', (file, name, parts) => {
    const text = script(file)
    expect(text).toContain(`case "$${name}" in '' | ${parts.join(' | ')}) ;; *) `)
    const asked = [...text.matchAll(new RegExp(`"\\$${name}" (!?=) (\\w+)`, 'g'))]
    expect(asked.length).toBeGreaterThan(1)
    for (const [, , part] of asked) expect(parts).toContain(part)
  })
  it('sbx.sh: each part has a job', () => {
    const { jobs } = yaml.load(fs.readFileSync(path.join(root, '.github/workflows/local-install.yml'), 'utf8')) as { jobs: { sbx: { strategy: { matrix: object }; steps: Step[] } } }
    expect(jobs.sbx.strategy.matrix).toEqual({ part: ['sandbox', 'command'] })
    expect(jobs.sbx.steps.at(-1)!.env).toEqual({ SBX_PART: '${{ matrix.part }}' })
  })
})

describe('what CI leaves out on a pull request', () => {
  type Job = { steps: (Step & { id?: string; with?: Record<string, unknown> })[] }
  const { jobs } = yaml.load(fs.readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8')) as { jobs: Record<string, Job> }
  const cases: [string, string, RegExp, string[]][] = [
    ['scripts', 'launcher', /tests\/launcher\.(sh|ps1)$|^docker run /m, ['install.sh', 'install.ps1', 'tests/launcher.sh', 'tests/launcher.ps1', 'tests/fake-docker', '.github/workflows/ci.yml']],
    ['image', 'egress', /tests\/egress-image\.sh$|^npm ci$/m, ['images/egress', 'services/egress', 'tests/egress-image.sh', 'package-lock.json', '.github/workflows/ci.yml']],
  ]
  it.each(cases)('%s: the tests of the %s, unless what they try changed; elsewhere they always run', (job, id, tests, files) => {
    const { steps } = jobs[job]
    expect(steps[0].with?.['fetch-depth']).toBe(2)
    const asks = steps.find(s => s.id === id)!
    for (const s of steps.filter(s => tests.test(s.run ?? '') && !s.run!.includes('shellcheck'))) expect(s.if, s.run).toBe(`steps.${id}.outputs.run`)
    expect(steps.filter(s => s.if === `steps.${id}.outputs.run`)).toHaveLength(4)
    for (const f of files) expect(fs.existsSync(path.join(root, f)), f).toBe(true)
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-pick-'))
    try {
      // git as a function: it notes what it is asked for, and ends as told (0: no difference, 1: one, 128: it failed)
      const runs = (event: string, code: number) => {
        const out = path.join(dir, 'out').replaceAll('\\', '/')
        fs.writeFileSync(out, '')
        const asked = execFileSync('bash', ['-ec', `git() { echo "$@"; return $CODE; }\n${asks.run}`], { encoding: 'utf8', env: { ...process.env, GITHUB_EVENT_NAME: event, GITHUB_OUTPUT: out, CODE: String(code) } })
        if (event === 'pull_request') expect(asked.trim()).toBe(`diff --quiet HEAD^1 HEAD -- ${files.join(' ')}`)
        return fs.readFileSync(out, 'utf8')
      }
      expect(runs('pull_request', 0)).toBe('')
      for (const code of [1, 128]) expect(runs('pull_request', code), String(code)).toBe('run=yes\n')
      expect(runs('push', 0)).toBe('run=yes\n')
    } finally { fs.rmSync(dir, { recursive: true, force: true }) }
  })
})

describe('what a pull request runs (e2e-pick.mjs)', () => {
  const text = (w: string) => fs.readFileSync(path.join(root, '.github', 'workflows', w), 'utf8')
  const there = scriptsIn(text('gvisor.yml'))
  const runs = (...files: string[]) => pick(files, there).map(s => `gvisor.yml ${s}`)

  it('egress.sh, and the script of the part that changed', () => {
    expect(runs('services/lock.ts')).toEqual(['gvisor.yml egress.sh', 'gvisor.yml lock.sh'])
  })
  it('nothing for the own files of a runtime that is not gVisor: those are tried by hand', () => {
    const own = ['runtimes/sysbox.yaml', 'runtimes/sysbox-vm.yaml', 'runtimes/kata.yaml', 'runtimes/qemu.yaml', 'scripts/install-kata.sh', 'tests/kata-known-issues.txt',
      '.github/workflows/sysbox.yml', '.github/workflows/kata.yml', '.github/workflows/qemu.yml', '.github/workflows/full-e2e.yml', '.github/actions/kata-stack/action.yml']
    for (const f of own) {
      expect(fs.existsSync(path.join(root, f)), f).toBe(true)
      expect(runs(f), f).toEqual([])
    }
    expect(runs('services/lock.ts', ...own)).toEqual(['gvisor.yml egress.sh', 'gvisor.yml lock.sh'])
  })
  it('nothing for a script that only the other workflows have', () => {
    const others = Object.keys(COUNT).filter(f => f !== 'gvisor.yml').flatMap(f => [...scriptsIn(text(f))]).filter(s => !there.has(s))
    expect(others).toEqual(expect.arrayContaining(['sysbox-upgrade.sh', 'vm-runtime.sh']))
    for (const s of others) expect(runs(`tests/${s}`), s).toEqual([])
  })
  it('the upgrade from the release before, for what makes the containers beside a sandbox anew', () => {
    for (const f of ['services/egress/renew.ts', 'services/egress/image.ts', 'services/besideUsers.ts', 'images/egress/VERSION', 'tests/beside-upgrade.sh']) {
      expect(fs.existsSync(path.join(root, f)), f).toBe(true)
      expect(runs(f), f).toEqual(['gvisor.yml beside-upgrade.sh', 'gvisor.yml egress.sh'])
    }
    // From an older minor version that this one can follow (docs/upgrading.md)
    const from = /^OLD_TAG="\$\{OLD_TAG:-v([\d.]+)\}"$/m.exec(fs.readFileSync(path.join(root, 'tests/beside-upgrade.sh'), 'utf8').replace(/\r\n/g, '\n'))
    const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { version: string }
    expect([stepOver(from![1], version), newerThan(version, from![1])], `from ${from![1]} to ${version}`).toEqual([null, true])
  })
  it('a runtime that is new here is no such file: egress.sh', () => {
    expect(runs('runtimes/new-one.yaml')).toEqual(['gvisor.yml egress.sh'])
  })
  it('every script a file has of its own is in gvisor.yml', () => {
    expect(OWN.length).toBeGreaterThan(15)
    for (const [, script] of OWN) expect(there.has(script), script).toBe(true)
  })
  it("gVisor's own runtime file: a new sandbox, what docker-filter lets it have, a broken executor", () => {
    expect(fs.existsSync(path.join(root, 'runtimes/gvisor.yaml'))).toBe(true)
    expect(runs('runtimes/gvisor.yaml')).toEqual(['docker-filter.sh', 'egress.sh', 'executor-host.sh', 'new-sandbox.sh'].map(s => `gvisor.yml ${s}`))
  })
  it("the other runtimes' code under services/ is loaded on a server with gVisor too: egress.sh, or its part's script", () => {
    for (const f of ['services/qemuHost.ts', 'services/sysboxVersion.ts', 'services/kataVersion.ts', 'services/declaredPorts.ts', 'services/executor/systemBase.ts']) {
      expect(fs.existsSync(path.join(root, f)), f).toBe(true)
      expect(runs(f), f).toEqual(['gvisor.yml egress.sh'])
    }
    expect(runs('services/dockerFilter/systemVolumes.ts')).toEqual(['docker-filter.sh', 'egress.sh', 'executor-host.sh'].map(s => `gvisor.yml ${s}`))
    expect(runs('services/executor/holders.ts')).toContain('gvisor.yml executor-host.sh')
  })
  it('a script with a part that only sysbox runs says on gVisor what it left out', () => {
    const script = (s: string) => fs.readFileSync(path.join(root, 'tests', s), 'utf8').replace(/\r\n/g, '\n')
    expect([...there].filter(s => /^ *(echo|info) "NOT CHECKED here: .*sysbox/m.test(script(s))).sort()).toEqual(['archive.sh', 'backup.sh', 'clone-sandbox.sh', 'executor-host.sh', 'new-sandbox.sh'])
    // No part behind sysbox's name without such a line
    let parts = 0
    for (const s of there) for (const [, indent, body] of script(s).matchAll(/^( *)if [^\n]*sysbox[^\n]*; then\n([\s\S]*?)\n\1fi\b/gm)) {
      parts++
      expect(body, s).toMatch(new RegExp(`^${indent}else\\n(?: *#.*\\n)*${indent}  info "NOT CHECKED here: `, 'm'))
    }
    expect(parts).toBeGreaterThan(3)
  })
  it('nothing for documentation, the web UI and unit tests', () => {
    expect(runs('docs/egress.md', 'README.md', 'CHANGELOG.md', 'ui/egress.js', 'services/ui/egressPage.ts', 'tests/ui/egress.test.ts', 'tests/e2e-pick.mjs', 'tests/e2e-pick.d.mts', '.github/workflows/ci.yml', '')).toEqual([])
  })
  it("nothing for the releases' signing, which has its dry run; another action of ours does", () => {
    expect(runs('.github/actions/release-images/action.yml', 'scripts/sign-release.sh', 'scripts/release-state.sh', 'tests/sign-release.sh', 'tests/release-install.sh')).toEqual([])
    expect(runs('.github/actions/gvisor-stack/action.yml')).toEqual(['gvisor.yml egress.sh'])
  })
  it("nothing for the server's preparation for disk quotas, which disk-quota.yml tries in a VM", () => {
    expect(runs('scripts/enable-disk-quota.sh', 'tests/enable-disk-quota.sh', 'tests/enable-disk-quota-vm.sh', '.github/workflows/disk-quota.yml')).toEqual([])
    expect(runs('tests/disk-quota-service.sh', 'tests/disk-quota.sh', 'tests/disk-quota.c', '.github/workflows/disk-quota-service.yml')).toEqual([])
  })
  it('nothing for the link between two servers, which link.yml tries; its routes do start a run', () => {
    expect(runs('link/frps.toml', 'link/start.sh', 'tests/link.sh', '.github/workflows/link.yml')).toEqual([])
    expect(runs('services/link.ts')).toEqual(['gvisor.yml egress.sh'])
    const { on, jobs } = yaml.load(text('link.yml')) as { on: { pull_request: { paths: string[] } }; jobs: { link: { steps: { run?: string }[] } } }
    expect(on.pull_request.paths).toEqual(expect.arrayContaining(['link/**', 'services/link.ts', 'services/consoleTls.ts', 'tests/link.sh']))
    expect(jobs.link.steps.at(-1)!.run).toBe('P9M_IMAGE=p9m-link-test bash tests/link.sh')
  })
  it('nothing for the install line of a computer of one\'s own, which local-install.yml and CI try', () => {
    expect(runs('install.sh', 'tests/launcher.sh', 'tests/fake-docker/docker', 'tests/local-install.sh', '.github/workflows/local-install.yml')).toEqual([])
    for (const f of ['install.ps1', 'tests/launcher.ps1', 'tests/fake-docker/docker.cmd']) expect(runs(f), f).toEqual([])
  })
  it("Windows' launcher is tried on Windows, in the PowerShell it comes with and in 7, and on every pull request on Linux", () => {
    const flow = yaml.load(text('local-install.yml')) as { on: { pull_request: { paths: string[] } }; jobs: Record<string, { 'runs-on': string; strategy?: { matrix: { shell: string[] } }; steps: { run?: string }[] }> }
    // Linux: the same server on a real Docker, which Windows' runners do not have. macOS: not supported
    expect(Object.keys(flow.jobs).sort()).toEqual(['linux', 'sbx', 'windows'])
    expect(flow.on.pull_request.paths).toEqual(expect.arrayContaining(['install.ps1', 'tests/launcher.ps1', 'tests/fake-docker/**']))
    expect(flow.jobs.windows['runs-on']).toBe('windows-latest')
    expect(flow.jobs.windows.strategy!.matrix.shell).toEqual(['powershell', 'pwsh'])
    expect(flow.jobs.windows.steps.at(-1)!.run).toBe('${{ matrix.shell }} -NoProfile -ExecutionPolicy Bypass -File tests/launcher.ps1')
    expect(text('ci.yml')).toContain('- run: pwsh -NoProfile -File tests/launcher.ps1')
  })

  it('nothing for the measurement of sysbox alone, which runs by hand and without the stack', () => {
    expect(runs('scripts/sysbox-bench.sh', 'tests/sysbox-bench.sh')).toEqual([])
    const steps = load('sysbox.yml').jobs.e2e.steps
    expect(steps.find(s => scriptOf(s) === 'sysbox-bench.sh')?.if).toBe("inputs.only == 'sysbox-bench.sh'")
    expect(steps.find(s => s.name?.startsWith('Start the stack'))?.if).toBe("inputs.only != 'sysbox-bench.sh'")
  })
  it('nothing for the measurement inside a sandbox, which runs by hand, on each runtime with its own stack', () => {
    expect(runs('scripts/sandbox-bench.sh', 'tests/sandbox-bench.sh')).toEqual([])
    for (const file of Object.keys(COUNT)) {
      const step = load(file).jobs.e2e.steps.find(s => scriptOf(s) === 'sandbox-bench.sh')
      expect(step?.if, file).toBe("inputs.only == 'sandbox-bench.sh'")
      // As root, for the limits it sets with systemd; the password, as an admin lets the sandbox reach the server beside it
      expect(step!.run, file).toMatch(/^P9M_PASSWORD=.* sudo -E bash tests\/sandbox-bench\.sh$/)
    }
  })
  it('egress.sh for the rest, one it does not know included', () => {
    for (const f of ['services/quota.ts', 'routes/logout/POST.ts', 'server.ts', 'package-lock.json', 'something-new.ts']) expect(runs(f, 'ui/app.js'), f).toEqual(['gvisor.yml egress.sh'])
  })
  it("the gateway, gVisor's installer and workflow, and the Docker filter", () => {
    for (const f of ['images/egress/entry.sh', 'services/egress/ping.ts', 'scripts/install-gvisor.sh', 'tests/egress.sh', '.github/workflows/gvisor.yml']) expect(runs(f), f).toEqual(['gvisor.yml egress.sh'])
    expect(runs('services/dockerFilter/p9mRules.ts')).toEqual(['gvisor.yml docker-filter.sh', 'gvisor.yml egress.sh', 'gvisor.yml executor-host.sh'])
  })
  it('the full round starts only by hand', () => {
    expect(Object.keys((yaml.load(text('full-e2e.yml')) as { on: object }).on)).toEqual(['workflow_dispatch'])
  })
  it('the script of the part that changed, and a changed script itself', () => {
    expect(runs('services/backup/scheduler.ts')).toEqual(['gvisor.yml backup.sh', 'gvisor.yml egress.sh'])
    // A backup's container runs with this profile, which seccomp.sh tries on the kernel with the pinned images
    for (const f of ['seccomp/sys-admin-helpers.json', 'services/backup/restic.ts', 'services/dockerFilter/images.ts', 'tests/seccomp.sh']) {
      expect(fs.existsSync(path.join(root, f)), f).toBe(true)
      expect(runs(f), f).toContain('gvisor.yml seccomp.sh')
    }
    expect(runs('seccomp/sys-admin-helpers.json')).toEqual(['gvisor.yml backup.sh', 'gvisor.yml egress.sh', 'gvisor.yml seccomp.sh'])
    for (const f of ['services/executor/select.ts', 'services/executor/required.ts', 'services/dockerFilter/check.cjs']) expect(runs(f), f).toContain('gvisor.yml old-compose.sh')
    expect(runs('tests/deep-sleep.sh')).toEqual(['gvisor.yml deep-sleep.sh', 'gvisor.yml egress.sh'])
  })
  it('the demo templates with images of other projects: a sandbox made from each', () => {
    for (const f of ['templates/portainer/compose.yaml', 'templates/tcp-demo/compose.yaml', 'tests/templates.sh']) {
      expect(fs.existsSync(path.join(root, f)), f).toBe(true)
      expect(runs(f), f).toEqual(['gvisor.yml egress.sh', 'gvisor.yml templates.sh'])
    }
  })
  it('the ready sandboxes: made, given, and taken away', () => {
    for (const f of ['services/executor/pool/keep.ts', 'services/executor/pool/runtimes.ts', 'services/poolSetting.ts', 'tests/pool.sh']) {
      expect(fs.existsSync(path.join(root, f)), f).toBe(true)
      expect(runs(f), f).toEqual(['gvisor.yml egress.sh', 'gvisor.yml pool.sh'])
    }
  })
  it('a stop of the whole server that wakes the same sandboxes: it stops and starts the stack, so last in its shard', () => {
    for (const f of ['services/executor/pause.ts', 'services/executor/pausedList.ts', 'services/startClaim.ts', 'scripts/pause.mjs', 'routes/pause/POST.ts', 'routes/resume/POST.ts', 'tests/pause.sh']) {
      expect(fs.existsSync(path.join(root, f)), f).toBe(true)
      expect(runs(f), f).toEqual(['gvisor.yml egress.sh', 'gvisor.yml pause.sh'])
    }
    const steps = load('gvisor.yml').jobs.e2e.steps.filter(s => scriptOf(s))
    const shard = /matrix\.shard == \d+\)/.exec(steps.find(s => scriptOf(s) === 'pause.sh')!.if!)![0]
    expect(scriptOf(steps.filter(s => s.if?.includes(shard)).at(-1)!)).toBe('pause.sh')
  })
  it("the local install's workflow runs for the desktop's own files, not for what a server has too", () => {
    const paths = (yaml.load(text('local-install.yml')) as { on: { pull_request: { paths: string[] } } }).on.pull_request.paths
    const calls = (file: string, by: RegExp) => [...new Set([...fs.readFileSync(path.join(root, file), 'utf8').matchAll(by)].map(m => m[1]))].sort()
    const called = calls('install.sh', /\bscript ([a-z-]+\.mjs)/g)
    expect(called).toEqual(['pause.mjs', 'sbx.mjs', 'sign-out-all.mjs'])
    expect(calls('install.ps1', /\bInvoke-Script '([a-z-]+\.mjs)'/g)).toEqual(called)
    expect(paths).toEqual(expect.arrayContaining(['install.sh', 'install.ps1', 'docker-compose.local.yml', 'docker-compose.desktop.yml', 'scripts/sbx.mjs', 'services/local/**']))
    for (const f of ['Dockerfile', 'docker-compose.yml', 'services/compose.ts', 'services/templateLoader.ts']) expect(paths).not.toContain(f)
    for (const f of paths) expect(fs.existsSync(path.join(root, f.replace(/\/\*\*$/, ''))), f).toBe(true)
  })
  it("the local install's workflow tries p9m sbx . in a job of its own, with the workspace image of the same checkout", () => {
    const { on, jobs } = yaml.load(text('local-install.yml')) as { on: { pull_request: { paths: string[] } }; jobs: Record<string, { 'runs-on': string; steps: { run?: string }[] }> }
    expect(on.pull_request.paths).toEqual(expect.arrayContaining(['images/workspace/**', 'templates/workspace/**', 'tests/local-sbx.sh', 'tests/sbx.sh']))
    expect(runs('tests/local-sbx.sh', 'tests/sbx.sh')).toEqual([])
    // It changes /etc/fstab: only where the computer is thrown away afterwards
    expect(jobs.sbx['runs-on']).toBe('ubuntu-latest')
    expect(jobs.sbx.steps.at(-1)!.run).toBe('bash tests/local-sbx.sh')
    // Elsewhere it is only read (bash -n), never run
    const others = fs.readdirSync(path.join(root, '.github/workflows')).filter(f => f !== 'local-install.yml')
    const named = others.flatMap(f => text(f).split('\n').filter(l => /tests\/(local-)?sbx\.sh/.test(l)))
    expect(named).toEqual([expect.stringMatching(/^ *- run: for f in [^;]*; do bash -n "\$f"; done$/)])
  })
  it("the admin scripts' way to the web, and the copy itself: a copy is made", () => {
    for (const f of ['services/scriptSocket.ts', 'services/login/context.ts', 'services/login/server.ts', 'scripts/web-call.mjs', 'scripts/clone-sandbox.mjs']) expect(runs(f), f).toContain('gvisor.yml clone-sandbox.sh')
  })
  it('who may go on with a restore: a break-in, and a restore', () => {
    expect(runs('services/executor/followUp.ts')).toEqual(expect.arrayContaining(['gvisor.yml break-in.sh', 'gvisor.yml backup.sh']))
    expect(runs('services/restoreAsNew.ts')).toContain('gvisor.yml backup.sh')
  })
  it('who is asking: every way in, and a break-in without a proof', () => {
    const files = ['services/login/core.ts', 'services/login/seal.ts', 'services/login/a/new-one.ts', 'services/principal.ts', 'services/cookies.ts',
      'services/tokens.ts', 'services/sshKeys.ts', 'services/session.ts', 'services/oidc.ts', 'services/loginGuard.ts', 'services/executor/proof.ts']
    for (const f of files) expect(runs(f), f).toEqual(expect.arrayContaining(['gvisor.yml login.sh', 'gvisor.yml break-in.sh']))
    for (const f of ['tests/compose/oidc-provider.yml', 'tests/compose/oidc-provider.mjs']) expect(runs(f), f).toEqual(['gvisor.yml egress.sh', 'gvisor.yml login.sh'])
  })
  it("what refuses an old compose file, or another version's data: an old compose file", () => {
    for (const f of ['services/versionStep.ts', 'services/executor/requiredVersion.ts']) expect(runs(f), f).toContain('gvisor.yml old-compose.sh')
    for (const f of ['select', 'required', 'requiredExecutor', 'requiredOnce']) expect(runs(`services/login/${f}.ts`), f).toContain('gvisor.yml old-compose.sh')
    expect(runs('services/login/core.ts')).not.toContain('gvisor.yml old-compose.sh')
  })
  it("what keeps a broken executor from the host: tried as one, on every runtime", () => {
    for (const f of ['services/mountRefusal.ts', 'services/dockerFilter/subpaths.ts', 'services/dockerFilter/ownVolumes.ts', 'services/executor/refusedStarts.ts', 'tests/executor-host.sh']) {
      expect(fs.existsSync(path.join(root, f)), f).toBe(true)
      expect(runs(f), f).toContain('gvisor.yml executor-host.sh')
    }
    for (const w of Object.keys(COUNT)) expect(scriptsIn(text(w)).has('executor-host.sh'), w).toBe(true)
  })
  it("the console's client certificates: the script that asks for them", () => {
    for (const f of ['services/login/certificates.ts', 'services/clientAddress.ts', 'services/consoleTls.ts', 'services/terminalServer.ts', 'services/signIn.ts',
      'routes/certificates/required/PUT.ts', 'routes/invite/POST.ts', 'services/certificateRequest.ts', 'routes/login/GET.ts', 'scripts/certificates.mjs']) {
      expect(fs.existsSync(path.join(root, f)), f).toBe(true)
      expect(runs(f), f).toContain('gvisor.yml certificates.sh')
    }
    // The strict mode has a script of its own
    for (const f of ['services/login/certificates.ts', 'services/consoleTls.ts', 'services/insideDoor.ts', 'services/ownCertificate.ts', 'services/tcpGateway.ts', 'services/wake.ts', 'services/terminalServer.ts', 'services/sandboxLogs.ts', 'services/login/context.ts', 'services/executor/inProcess/host.ts', 'routes/certificates/required/PUT.ts', 'traefik/inside.yml', 'tests/certificate-calls.sh']) {
      expect(fs.existsSync(path.join(root, f)), f).toBe(true)
      expect(runs(f), f).toContain('gvisor.yml certificates-strict.sh')
    }
  })
  it("the sandboxes' TCP and SSH addresses: a sandbox with a database and an SSH server", () => {
    for (const f of ['services/gateway/main.ts', 'services/gateway/web.ts', 'services/tcpGateway.ts', 'services/tcpRoutes.ts']) {
      expect(fs.existsSync(path.join(root, f)), f).toBe(true)
      expect(runs(f), f).toContain('gvisor.yml templates.sh')
    }
    expect(runs('services/gateway/main.ts')).toContain('gvisor.yml certificates-strict.sh')
  })
  it('login.sh runs with the admin password', () => {
    for (const f of ['sysbox.yml', 'gvisor.yml']) expect(load(f).jobs.e2e.steps.find(s => scriptOf(s) === 'login.sh')?.run, f).toContain('P9M_PASSWORD=')
  })
  it("the reader of the sandboxes' own Docker: what its trouble does to the rest, and a break-in", () => {
    for (const f of ['services/inner/docker.ts', 'services/inner/logs.ts', 'services/innerCarrier.ts', 'services/executor/innerLink.ts', 'services/executor/inProcess/inner.ts']) {
      expect(fs.existsSync(path.join(root, f)), f).toBe(true)
      expect(runs(f), f).toEqual(['gvisor.yml break-in.sh', 'gvisor.yml egress.sh', 'gvisor.yml inner-reader.sh'])
    }
    expect(runs('tests/terminal-client.cjs')).toEqual(['gvisor.yml egress.sh', 'gvisor.yml inner-reader.sh'])
  })
  it('a terminal needs a browser session: its scripts have the admin password, on every runtime', () => {
    const steps = Object.keys(COUNT).flatMap(f => load(f).jobs.e2e.steps).filter(s => ['new-sandbox.sh', 'inner-reader.sh'].includes(scriptOf(s) ?? ''))
    expect(steps).toHaveLength(6)
    for (const s of steps) expect(s.run).toContain('P9M_PASSWORD=')
  })
  it('the registry: who may push and pull, the scan, the deletes', () => {
    const files = ['services/registryScans.ts', 'services/registryGc.ts', 'services/registryPasswords.ts', 'services/passwordHash.ts', 'services/secretRules.ts', 'services/tarReader.ts', 'services/executor/registryKey.ts',
      'services/executor/registryToken.ts', 'services/executor/inProcess/registry.ts', 'routes/v2/auth/GET.ts', 'routes/registry/notify/POST.ts', 'routes/sandboxes/[name]/registry/[app]/[digest]/DELETE.ts', 'registry/config.yml']
    for (const f of files) {
      expect(fs.existsSync(path.join(root, f)), f).toBe(true)
      // Docker's sign-in there also with the switch for client certificates on
      expect(runs(f), f).toEqual([...(f === 'routes/v2/auth/GET.ts' ? ['gvisor.yml certificates.sh'] : []), 'gvisor.yml egress.sh', 'gvisor.yml registry.sh'])
    }
  })
  it('every script it names is there', () => {
    for (const w of Object.keys(COUNT)) for (const s of scriptsIn(text(w))) expect(fs.existsSync(path.join(root, 'tests', s)), `${w} ${s}`).toBe(true)
  })
  it('names only scripts the workflow can run alone', () => {
    const files = fs.readdirSync(path.join(root, 'tests')).map(f => `tests/${f}`)
    const own = ['services/backup/x.ts', 'services/audit/x.ts', 'seccomp/x.json', 'services/dockerFilter/x.ts', 'services/lock.ts', 'services/imageMigration.ts', 'templates/claude-code/x', 'services/qemuHost.ts', 'services/kataVersion.ts', 'scripts/clone-sandbox.mjs', 'services/login/data.ts', 'services/login/select.ts']
    const picked = pick([...files, ...own], there)
    expect(picked.length).toBeGreaterThan(20)
    for (const s of picked) expect(there.has(s), s).toBe(true)
  })
  it('the web runs without root only: no workflow sets who it runs as; its own checks run when that changes', () => {
    for (const f of [...Object.keys(COUNT), 'full-e2e.yml']) expect(text(f), f).not.toMatch(/WEB_USER|web_user/)
    for (const f of ['services/webUser.ts', 'services/webData.ts']) expect(runs(f), f).toEqual(['gvisor.yml break-in.sh', 'gvisor.yml egress.sh', 'gvisor.yml web-user.sh'])
    // The login service's secrets, folder and sockets are the compose file's too
    expect(runs('docker-compose.yml')).toEqual(['break-in.sh', 'certificates-strict.sh', 'certificates.sh', 'egress.sh', 'login.sh', 'ports.sh', 'registry.sh', 'web-user.sh'].map(s => `gvisor.yml ${s}`))
    for (const f of ['services/tlsConfig.ts', 'services/tcpCert.ts']) expect(runs(f), f).toEqual(['gvisor.yml egress.sh', 'gvisor.yml web-user.sh'])
  })
  it("the metrics' own files: a real sandbox under a scrape every 2 seconds", () => {
    for (const f of ['services/metrics/collect.ts', 'services/metrics/door.ts']) expect(runs(f), f).toEqual(['gvisor.yml egress.sh', 'gvisor.yml metrics.sh'])
    expect(runs('tests/metrics.sh')).toEqual(['gvisor.yml egress.sh', 'gvisor.yml metrics.sh'])
  })
  it('many scripts: the whole round once, and none alone', () => {
    const many = Array.from({ length: MOST_ALONE }, (_, i) => `s${i}.sh`)
    expect(starts([])).toEqual([])
    expect(starts(many)).toEqual(many.map(s => `gvisor.yml ${s}`))
    expect(starts([...many, 'one-more.sh'])).toEqual(['gvisor.yml'])
  })
  it('starts each script by its name, and no workflow of another runtime; what an older push started ends', () => {
    const wf = yaml.load(text('pr-e2e.yml')) as { jobs: { pick: { steps: Step[] } } }
    const run = wf.jobs.pick.steps.find(s => s.run?.includes('e2e-pick.mjs'))!.run!
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-e2e-'))
    try {
      // gh as a function: the changed files, and each start as one line with its arguments apart
      const gh = `gh() { if [ "$1" = api ]; then printf '%s\\n' services/lock.ts seccomp/x.json "$EXTRA"; elif [ "$1 $2" = 'run list' ]; then printf '%s\\n' 11 12; else printf '<%s>' "$@"; echo; [ "$1 $3" != 'run 11' ]; fi; }`
      const all = (extra: string, branch = 'b') => execFileSync('bash', ['-c', `${gh}\n${run}`], {
        cwd: root, encoding: 'utf8', env: { ...process.env, RUNNER_TEMP: dir.replaceAll('\\', '/'), GITHUB_STEP_SUMMARY: '/dev/null', REPO: 'o/r', PR: '1', BRANCH: branch, EXTRA: extra },
      }).split(/\r?\n/)
      const started = (extra: string) => all(extra).filter(l => l.startsWith('<workflow>'))
      const start = (w: string, only: string) => `<workflow><run><${w}><--repo><o/r><--ref><b><-f><only=${only}>`
      for (const extra of ['', 'runtimes/sysbox.yaml']) expect(started(extra)).toEqual(['backup.sh', 'egress.sh', 'lock.sh', 'seccomp.sh'].map(s => start('gvisor.yml', s)))
      expect(started('docker-compose.yml')).toEqual([start('gvisor.yml', '')])
      // Also when one has ended meanwhile (11), and before the new ones start. Never on a release's branch
      expect(all('').filter(l => l.startsWith('<'))[0]).toBe('<run><cancel><11><--repo><o/r>')
      const ended = (branch: string) => all('', branch).filter(l => l.startsWith('<run>')).map(l => /<cancel><(\d+)>/.exec(l)?.[1])
      expect(ended('b')).toEqual(['11', '12'])
      for (const branch of ['main', 'release/0.28']) expect(ended(branch), branch).toEqual([])
    } finally { fs.rmSync(dir, { recursive: true, force: true }) }
  })
  it('starts nothing for a fork, and puts no value of the pull request into the shell text', () => {
    const wf = yaml.load(text('pr-e2e.yml')) as { jobs: { pick: { if: string; steps: Step[] } } }
    expect(wf.jobs.pick.if).toContain('github.event.pull_request.head.repo.full_name == github.repository')
    for (const s of wf.jobs.pick.steps) expect(s.run ?? '').not.toContain('${{')
  })
})
