import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import yaml from 'js-yaml'
import { pick, scriptsIn } from './e2e-pick.mjs'

// The e2e workflows' shape: four shards, older pull request runs cancelled, one script by hand (inputs.only)
const root = path.join(__dirname, '..')
const SHARDS = "inputs.only && fromJSON('[1]') || fromJSON('[1, 2, 3, 4]') }}"

type Step = { name?: string; if?: string; run?: string; uses?: string }
type Workflow = {
  on: { workflow_dispatch?: { inputs?: Record<string, { type?: string; default?: string }> } }
  concurrency: { group: string; 'cancel-in-progress': string | boolean }
  jobs: { e2e: { strategy: { matrix: { shard: unknown } }; steps: Step[] } }
}

const load = (file: string) => yaml.load(fs.readFileSync(path.join(root, '.github', 'workflows', file), 'utf8')) as Workflow
const scriptOf = (step: Step) => step.run?.match(/\bbash tests\/([a-z0-9-]+\.sh)\s*$/m)?.[1]

describe.each(['sysbox.yml', 'kata.yml', 'qemu.yml'])('%s', file => {
  const wf = load(file)
  const steps = wf.jobs.e2e.steps

  it('runs four shards, or one for a single script', () => {
    // sysbox.yml: egress.sh alone in two, a runtime each
    expect(wf.jobs.e2e.strategy.matrix.shard).toBe((file === 'sysbox.yml' ? "${{ inputs.only == 'egress.sh' && fromJSON('[1, 2]') || " : '${{ ') + SHARDS)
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

  it('runs each script in one shard, or alone by name', () => {
    const seen = new Map<string, number>()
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
      const m = step.if?.match(/^\(inputs\.only == '' && matrix\.shard == ([1-4])\) \|\| inputs\.only == '([a-z0-9-]+\.sh)'$/)
      expect(m, `${script}: ${step.if}`).not.toBeNull()
      expect(m![2]).toBe(script)
      seen.set(script, Number(m![1]))
    }
    expect(new Set([...seen.values()].filter(n => n > 0))).toEqual(new Set([1, 2, 3, 4]))
    expect(seen.get('claude-code-container.sh')).not.toBe(seen.get('backup.sh'))
    // The scripts that change .env for the stack (and put it back) run last in their shard
    for (const last of ['backup.sh', 'claude-code-container.sh']) {
      const shard = seen.get(last)!
      const inShard = [...seen].filter(([, n]) => n === shard).map(([s]) => s)
      expect(inShard.at(-1), `${last} in shard ${shard}: ${inShard.join(', ')}`).toBe(last)
    }
  })

  it('runs its other shard steps only in a full run', () => {
    for (const step of steps) {
      if (scriptOf(step) || !step.if?.includes('matrix.shard')) continue
      expect(step.if, step.name).toMatch(/^inputs\.only == '' && matrix\.shard == [1-4]$/)
    }
  })
})

describe('what a pull request runs (e2e-pick.mjs)', () => {
  const text = (w: string) => fs.readFileSync(path.join(root, '.github', 'workflows', w), 'utf8')
  const on = scriptsIn(text('sysbox.yml'))
  const runs = (...files: string[]) => pick(files, on).map(r => r.join(' '))

  it('nothing for documentation, the web UI and unit tests', () => {
    expect(runs('docs/egress.md', 'README.md', 'CHANGELOG.md', 'ui/egress.js', 'services/ui/egressPage.ts', 'tests/ui/egress.test.ts', '.github/workflows/ci.yml', '')).toEqual([])
  })
  it('egress.sh on sysbox for the rest, one it does not know included', () => {
    for (const f of ['services/quota.ts', 'routes/logout/POST.ts', 'server.ts', 'package-lock.json', 'something-new.ts']) expect(runs(f, 'ui/app.js'), f).toEqual(['sysbox.yml egress.sh'])
  })
  it('sysbox only, also for the gateway, the runtimes, the Docker filter and the other workflows', () => {
    for (const f of ['images/egress/entry.sh', 'services/egress/ping.ts', 'runtimes/kata.yaml', 'services/qemuHost.ts', 'scripts/install-kata.sh', 'tests/egress.sh', '.github/workflows/kata.yml', '.github/workflows/qemu.yml']) expect(runs(f), f).toEqual(['sysbox.yml egress.sh'])
    expect(runs('services/dockerFilter/p9mRules.ts')).toEqual(['sysbox.yml docker-filter.sh', 'sysbox.yml egress.sh'])
  })
  it('the full round starts only by hand', () => {
    expect(Object.keys((yaml.load(text('full-e2e.yml')) as { on: object }).on)).toEqual(['workflow_dispatch'])
  })
  it('the script of the part that changed, and a changed script itself', () => {
    expect(runs('services/backup/scheduler.ts')).toEqual(['sysbox.yml backup.sh', 'sysbox.yml egress.sh'])
    expect(runs('seccomp/sys-admin-helpers.json')).toEqual(['sysbox.yml egress.sh', 'sysbox.yml seccomp.sh'])
    for (const f of ['services/executor/select.ts', 'services/executor/required.ts', 'services/dockerFilter/check.cjs']) expect(runs(f), f).toContain('sysbox.yml old-compose.sh')
    expect(runs('tests/archive.sh')).toEqual(['sysbox.yml archive.sh', 'sysbox.yml egress.sh'])
    expect(runs('tests/egress-load.sh')).toEqual(['sysbox.yml egress.sh'])
  })
  it("the admin scripts' way to the web, and the copy itself: a copy is made", () => {
    for (const f of ['services/scriptSocket.ts', 'services/login/context.ts', 'services/login/server.ts', 'scripts/web-call.mjs', 'scripts/clone-sandbox.mjs']) expect(runs(f), f).toContain('sysbox.yml clone-sandbox.sh')
  })
  it('who may go on with a restore: a break-in, and a restore', () => {
    expect(runs('services/executor/followUp.ts')).toEqual(expect.arrayContaining(['sysbox.yml break-in.sh', 'sysbox.yml backup.sh']))
    expect(runs('services/restoreAsNew.ts')).toContain('sysbox.yml backup.sh')
  })
  it('names only scripts the workflow can run alone', () => {
    const files = fs.readdirSync(path.join(root, 'tests')).map(f => `tests/${f}`)
    const own = ['services/backup/x.ts', 'services/audit/x.ts', 'seccomp/x.json', 'services/dockerFilter/x.ts', 'services/lock.ts', 'services/imageMigration.ts', 'templates/claude-code/x', 'services/qemuHost.ts', 'services/kataVersion.ts', 'scripts/clone-sandbox.mjs']
    for (const [w, s] of pick([...files, ...own], on)) expect(scriptsIn(text(w)).has(s), `${w} ${s}`).toBe(true)
  })
  it('the web runs without root only: no workflow sets who it runs as; its own checks run when that changes', () => {
    for (const f of ['sysbox.yml', 'kata.yml', 'qemu.yml', 'full-e2e.yml']) expect(text(f), f).not.toMatch(/WEB_USER|web_user/)
    for (const f of ['services/webUser.ts', 'services/webData.ts', 'docker-compose.yml']) expect(runs(f), f).toEqual(['sysbox.yml break-in.sh', 'sysbox.yml egress.sh', 'sysbox.yml rollback.sh', 'sysbox.yml web-user.sh'])
    for (const f of ['services/tlsConfig.ts', 'services/tcpCert.ts']) expect(runs(f), f).toEqual(['sysbox.yml egress.sh', 'sysbox.yml web-user.sh'])
  })
  it('starts nothing for a fork, and puts no value of the pull request into the shell text', () => {
    const wf = yaml.load(text('pr-e2e.yml')) as { jobs: { pick: { if: string; steps: Step[] } } }
    expect(wf.jobs.pick.if).toContain('github.event.pull_request.head.repo.full_name == github.repository')
    for (const s of wf.jobs.pick.steps) expect(s.run ?? '').not.toContain('${{')
  })
})
