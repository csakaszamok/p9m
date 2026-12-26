import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import yaml from 'js-yaml'
import { pick, scriptsIn } from './e2e-pick.mjs'

// The e2e workflows' shape: their shards, older pull request runs cancelled, one script by hand (inputs.only)
const root = path.join(__dirname, '..')
const COUNT: Record<string, number> = { 'sysbox.yml': 4, 'kata.yml': 4, 'qemu.yml': 6, 'gvisor.yml': 4 }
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
    // sysbox.yml: egress.sh and pool.sh alone in two, a runtime each
    expect(wf.jobs.e2e.strategy.matrix.shard).toBe((file === 'sysbox.yml' ? "${{ (inputs.only == 'egress.sh' || inputs.only == 'pool.sh') && fromJSON('[1, 2]') || " : '${{ ') +
      `inputs.only && fromJSON('[1]') || fromJSON('[${numbers(COUNT[file]).join(', ')}]') }}`)
    expect(wf.on.workflow_dispatch?.inputs?.only).toMatchObject({ type: 'string', default: '' })
  })

  it('cancels an older run of a pull request or of the same script, but not for a run another label started', () => {
    expect(wf.concurrency['cancel-in-progress']).toBe("${{ github.event_name == 'pull_request' || inputs.only != '' }}")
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
        const two = step.if?.match(/^\(inputs\.only == '' && \(matrix\.shard == (\d) \|\| matrix\.shard == (\d)\)\) \|\| inputs\.only == 'egress\.sh'$/)
        expect(two, `${script}: ${step.if}`).not.toBeNull()
        const [a, b] = [Number(two![1]), Number(two![2])]
        expect(a).not.toBe(b)
        // The first shard one part, the second the other, every part of the script in one of them; alone: the whole script
        const part = step.env?.EGRESS_PART?.match(/^\$\{\{ inputs\.only == '' && \(matrix\.shard == (\d) && '([a-z-]+)' \|\| '([a-z-]+)'\) \|\| '' \}\}$/)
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
      const m = step.if?.match(/^\(inputs\.only == '' && matrix\.shard == (\d)\) \|\| inputs\.only == '([a-z0-9-]+\.sh)'$/)
      expect(m, `${script}: ${step.if}`).not.toBeNull()
      expect(m![2]).toBe(script)
      seen.set(script, Number(m![1]))
      shards.add(Number(m![1]))
    }
    expect([...shards].sort()).toEqual(numbers(COUNT[file]))
    // The scripts that change .env for the stack (and put it back) run last in their shard
    // gvisor.yml: claude-code-container.sh was not tried there yet
    const lasts = file === 'gvisor.yml' ? ['backup.sh'] : ['backup.sh', 'claude-code-container.sh']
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
      const m = step.if.match(/^inputs\.only == '' && matrix\.shard == (\d)$/)
      expect(m, `${step.name}: ${step.if}`).not.toBeNull()
      expect(numbers(COUNT[file])).toContain(Number(m![1]))
    }
  })
})

it('the full round is at most 22 jobs', () => {
  // GitHub runs 20 at once here: two wait for a free runner
  // kata.yml: each shard on both hypervisors
  const jobs = Object.entries(COUNT).map(([file, n]) => n * (load(file).jobs.e2e.strategy.matrix.hypervisor?.length ?? 1))
  expect(jobs.reduce((a, b) => a + b)).toBeLessThanOrEqual(22)
})

it('the full round starts every one of them', () => {
  const started = /^ *for wf in ([a-z. ]+); do$/m.exec(fs.readFileSync(path.join(root, '.github/workflows/full-e2e.yml'), 'utf8'))?.[1].split(' ')
  expect(started?.sort()).toEqual(Object.keys(COUNT).sort())
})

it('gvisor.yml runs the scripts gVisor was tried with, on a host gVisor is installed on as on a server', () => {
  const steps = load('gvisor.yml').jobs.e2e.steps
  expect(steps.map(scriptOf).filter(s => s !== undefined).sort()).toEqual(['app-streaming', 'archive', 'backup', 'break-in', 'browser', 'clone-sandbox', 'deep-sleep',
    'egress', 'executor-host', 'export-app', 'image-migration', 'isolation', 'lock', 'new-sandbox', 'pool', 'sablier-wake', 'sleep-prune'].map(s => `${s}.sh`))
  expect(steps.some(s => s.uses === './.github/actions/gvisor-stack')).toBe(true)
  const stack = yaml.load(fs.readFileSync(path.join(root, '.github/actions/gvisor-stack/action.yml'), 'utf8')) as { runs: { steps: Step[] } }
  const runs = stack.runs.steps.map(s => s.run ?? '').join('\n')
  expect(runs).toContain('scripts/install-gvisor.sh --yes')
  expect(runs).toMatch(/^DEFAULT_RUNTIME=gvisor$/m)
  expect(runs).toMatch(/^ALLOWED_RUNTIMES=gvisor$/m)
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

describe('what a pull request runs (e2e-pick.mjs)', () => {
  const text = (w: string) => fs.readFileSync(path.join(root, '.github', 'workflows', w), 'utf8')
  const on = scriptsIn(text('sysbox.yml'))
  const runs = (...files: string[]) => pick(files, on).map(r => r.join(' '))

  it('nothing for documentation, the web UI and unit tests', () => {
    expect(runs('docs/egress.md', 'README.md', 'CHANGELOG.md', 'ui/egress.js', 'services/ui/egressPage.ts', 'tests/ui/egress.test.ts', '.github/workflows/ci.yml', '')).toEqual([])
  })
  it("nothing for the releases' signing, which has its dry run; another action of ours does", () => {
    expect(runs('.github/actions/release-images/action.yml', 'scripts/sign-release.sh', 'scripts/release-state.sh', 'tests/sign-release.sh')).toEqual([])
    for (const a of ['kata-stack', 'gvisor-stack']) expect(runs(`.github/actions/${a}/action.yml`), a).toEqual(['sysbox.yml egress.sh'])
  })
  it('nothing for the measurement of sysbox alone, which runs by hand and without the stack', () => {
    expect(runs('scripts/sysbox-bench.sh', 'tests/sysbox-bench.sh')).toEqual([])
    const steps = load('sysbox.yml').jobs.e2e.steps
    expect(steps.find(s => scriptOf(s) === 'sysbox-bench.sh')?.if).toBe("inputs.only == 'sysbox-bench.sh'")
    expect(steps.find(s => s.name?.startsWith('Start the stack'))?.if).toBe("inputs.only != 'sysbox-bench.sh'")
  })
  it('egress.sh on sysbox for the rest, one it does not know included', () => {
    for (const f of ['services/quota.ts', 'routes/logout/POST.ts', 'server.ts', 'package-lock.json', 'something-new.ts']) expect(runs(f, 'ui/app.js'), f).toEqual(['sysbox.yml egress.sh'])
  })
  it('sysbox only, also for the gateway, the runtimes, the Docker filter and the other workflows', () => {
    for (const f of ['images/egress/entry.sh', 'services/egress/ping.ts', 'runtimes/kata.yaml', 'runtimes/gvisor.yaml', 'services/qemuHost.ts', 'scripts/install-kata.sh', 'scripts/install-gvisor.sh', 'tests/egress.sh', '.github/workflows/kata.yml', '.github/workflows/qemu.yml', '.github/workflows/gvisor.yml']) expect(runs(f), f).toEqual(['sysbox.yml egress.sh'])
    expect(runs('services/dockerFilter/p9mRules.ts')).toEqual(['sysbox.yml docker-filter.sh', 'sysbox.yml egress.sh', 'sysbox.yml executor-host.sh'])
  })
  it('the full round starts only by hand', () => {
    expect(Object.keys((yaml.load(text('full-e2e.yml')) as { on: object }).on)).toEqual(['workflow_dispatch'])
  })
  it('the script of the part that changed, and a changed script itself', () => {
    expect(runs('services/backup/scheduler.ts')).toEqual(['sysbox.yml backup.sh', 'sysbox.yml egress.sh'])
    expect(runs('seccomp/sys-admin-helpers.json')).toEqual(['sysbox.yml egress.sh', 'sysbox.yml seccomp.sh'])
    for (const f of ['services/executor/select.ts', 'services/executor/required.ts', 'services/dockerFilter/check.cjs']) expect(runs(f), f).toContain('sysbox.yml old-compose.sh')
    expect(runs('tests/archive.sh')).toEqual(['sysbox.yml archive.sh', 'sysbox.yml egress.sh'])
    for (const f of ['tests/egress-load.sh', 'tests/sysbox-upgrade.sh']) expect(runs(f), f).toEqual(['sysbox.yml egress.sh'])
  })
  it('the demo templates with images of other projects: a sandbox made from each', () => {
    for (const f of ['templates/portainer/compose.yaml', 'templates/tcp-demo/compose.yaml', 'tests/templates.sh']) {
      expect(fs.existsSync(path.join(root, f)), f).toBe(true)
      expect(runs(f), f).toEqual(['sysbox.yml egress.sh', 'sysbox.yml templates.sh'])
    }
  })
  it('the ready sandboxes: made, given, and taken away', () => {
    for (const f of ['services/executor/pool/keep.ts', 'services/executor/pool/runtimes.ts', 'services/poolSetting.ts', 'tests/pool.sh']) {
      expect(fs.existsSync(path.join(root, f)), f).toBe(true)
      expect(runs(f), f).toEqual(['sysbox.yml egress.sh', 'sysbox.yml pool.sh'])
    }
  })
  it("the admin scripts' way to the web, and the copy itself: a copy is made", () => {
    for (const f of ['services/scriptSocket.ts', 'services/login/context.ts', 'services/login/server.ts', 'scripts/web-call.mjs', 'scripts/clone-sandbox.mjs']) expect(runs(f), f).toContain('sysbox.yml clone-sandbox.sh')
  })
  it('who may go on with a restore: a break-in, and a restore', () => {
    expect(runs('services/executor/followUp.ts')).toEqual(expect.arrayContaining(['sysbox.yml break-in.sh', 'sysbox.yml backup.sh']))
    expect(runs('services/restoreAsNew.ts')).toContain('sysbox.yml backup.sh')
  })
  it('who is asking: every way in, and a break-in without a proof', () => {
    const files = ['services/login/core.ts', 'services/login/seal.ts', 'services/login/a/new-one.ts', 'services/principal.ts', 'services/cookies.ts',
      'services/tokens.ts', 'services/sshKeys.ts', 'services/session.ts', 'services/oidc.ts', 'services/loginGuard.ts', 'services/executor/proof.ts']
    for (const f of files) expect(runs(f), f).toEqual(expect.arrayContaining(['sysbox.yml login.sh', 'sysbox.yml break-in.sh']))
    for (const f of ['tests/compose/oidc-provider.yml', 'tests/compose/oidc-provider.mjs']) expect(runs(f), f).toEqual(['sysbox.yml egress.sh', 'sysbox.yml login.sh'])
  })
  it("what refuses an old compose file, or another version's data: an old compose file", () => {
    for (const f of ['services/versionStep.ts', 'services/executor/requiredVersion.ts']) expect(runs(f), f).toContain('sysbox.yml old-compose.sh')
    for (const f of ['select', 'required', 'requiredExecutor', 'requiredOnce']) expect(runs(`services/login/${f}.ts`), f).toContain('sysbox.yml old-compose.sh')
    expect(runs('services/login/core.ts')).not.toContain('sysbox.yml old-compose.sh')
  })
  it('what makes every sandbox anew: the upgrade from the release before', () => {
    for (const f of ['services/subpathForm.ts', 'services/subpathMigration.ts', 'services/composeFiles.ts', 'services/hostMounts.ts', 'services/executor/moveState.ts', 'services/executor/hostFolders.ts', 'tests/subpath-upgrade.sh']) expect(runs(f), f).toEqual(expect.arrayContaining(['sysbox.yml egress.sh', 'sysbox.yml subpath-upgrade.sh']))
    expect(runs('services/executor/sandboxOps.ts')).not.toContain('sysbox.yml subpath-upgrade.sh')
  })
  it('what makes only frps, socat and the gateway anew: the upgrade from 0.26.1', () => {
    for (const f of ['services/besideUsers.ts', 'services/egress/renew.ts', 'services/egress/migration.ts', 'services/egress/moveNote.ts', 'services/egress/beforeStart.ts', 'tests/beside-upgrade.sh']) {
      expect(fs.existsSync(path.join(root, f)), f).toBe(true)
      expect(runs(f), f).toEqual(['sysbox.yml beside-upgrade.sh', 'sysbox.yml egress.sh'])
    }
  })
  it("what keeps a broken executor from the host: tried as one, on every runtime", () => {
    for (const f of ['services/mountRefusal.ts', 'services/dockerFilter/subpaths.ts', 'services/dockerFilter/ownVolumes.ts', 'services/executor/refusedStarts.ts', 'runtimes/sysbox-vm.yaml', 'tests/executor-host.sh']) {
      expect(fs.existsSync(path.join(root, f)), f).toBe(true)
      expect(runs(f), f).toContain('sysbox.yml executor-host.sh')
    }
    for (const w of Object.keys(COUNT)) expect(scriptsIn(text(w)).has('executor-host.sh'), w).toBe(true)
  })
  it('login.sh runs in the first shard, with the admin password', () => {
    const step = load('sysbox.yml').jobs.e2e.steps.find(s => scriptOf(s) === 'login.sh')
    expect(step?.if).toBe("(inputs.only == '' && matrix.shard == 1) || inputs.only == 'login.sh'")
    expect(step?.run).toContain('P9M_PASSWORD=')
  })
  it("the reader of the sandboxes' own Docker: what its trouble does to the rest, and a break-in", () => {
    for (const f of ['services/inner/docker.ts', 'services/inner/logs.ts', 'services/innerCarrier.ts', 'services/executor/innerLink.ts', 'services/executor/inProcess/inner.ts']) {
      expect(fs.existsSync(path.join(root, f)), f).toBe(true)
      expect(runs(f), f).toEqual(['sysbox.yml break-in.sh', 'sysbox.yml egress.sh', 'sysbox.yml inner-reader.sh'])
    }
    expect(runs('tests/terminal-client.cjs')).toEqual(['sysbox.yml egress.sh', 'sysbox.yml inner-reader.sh'])
  })
  it('a terminal needs a browser session: its scripts have the admin password, on every runtime', () => {
    const steps = Object.keys(COUNT).flatMap(f => load(f).jobs.e2e.steps).filter(s => ['new-sandbox.sh', 'inner-reader.sh'].includes(scriptOf(s) ?? ''))
    expect(steps).toHaveLength(5)
    for (const s of steps) expect(s.run).toContain('P9M_PASSWORD=')
  })
  it('the registry: who may push and pull, the scan, the deletes', () => {
    const files = ['services/registryScans.ts', 'services/registryGc.ts', 'services/registryPasswords.ts', 'services/passwordHash.ts', 'services/secretRules.ts', 'services/tarReader.ts', 'services/executor/registryKey.ts',
      'services/executor/registryToken.ts', 'services/executor/inProcess/registry.ts', 'routes/v2/auth/GET.ts', 'routes/registry/notify/POST.ts', 'routes/sandboxes/[name]/registry/[app]/[digest]/DELETE.ts', 'registry/config.yml']
    for (const f of files) {
      expect(fs.existsSync(path.join(root, f)), f).toBe(true)
      expect(runs(f), f).toEqual(['sysbox.yml egress.sh', 'sysbox.yml registry.sh'])
    }
  })
  it('names only scripts the workflow can run alone', () => {
    const files = fs.readdirSync(path.join(root, 'tests')).map(f => `tests/${f}`)
    const own = ['services/backup/x.ts', 'services/audit/x.ts', 'seccomp/x.json', 'services/dockerFilter/x.ts', 'services/lock.ts', 'services/imageMigration.ts', 'templates/claude-code/x', 'services/qemuHost.ts', 'services/kataVersion.ts', 'scripts/clone-sandbox.mjs', 'services/login/data.ts', 'services/login/select.ts']
    for (const [w, s] of pick([...files, ...own], on)) expect(scriptsIn(text(w)).has(s), `${w} ${s}`).toBe(true)
  })
  it('the web runs without root only: no workflow sets who it runs as; its own checks run when that changes', () => {
    for (const f of [...Object.keys(COUNT), 'full-e2e.yml']) expect(text(f), f).not.toMatch(/WEB_USER|web_user/)
    for (const f of ['services/webUser.ts', 'services/webData.ts']) expect(runs(f), f).toEqual(['sysbox.yml break-in.sh', 'sysbox.yml egress.sh', 'sysbox.yml web-user.sh'])
    // The login service's secrets, folder and sockets are the compose file's too
    expect(runs('docker-compose.yml')).toEqual(['break-in.sh', 'egress.sh', 'login.sh', 'registry.sh', 'web-user.sh'].map(s => `sysbox.yml ${s}`))
    for (const f of ['services/tlsConfig.ts', 'services/tcpCert.ts']) expect(runs(f), f).toEqual(['sysbox.yml egress.sh', 'sysbox.yml web-user.sh'])
  })
  it('starts nothing for a fork, and puts no value of the pull request into the shell text', () => {
    const wf = yaml.load(text('pr-e2e.yml')) as { jobs: { pick: { if: string; steps: Step[] } } }
    expect(wf.jobs.pick.if).toContain('github.event.pull_request.head.repo.full_name == github.repository')
    for (const s of wf.jobs.pick.steps) expect(s.run ?? '').not.toContain('${{')
  })
})
