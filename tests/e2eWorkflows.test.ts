import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import yaml from 'js-yaml'

// The e2e workflows' shape: four shards, older pull request runs cancelled, one script by hand (inputs.only)
const root = path.join(__dirname, '..')
const SHARDS = "${{ inputs.only && fromJSON('[1]') || fromJSON('[1, 2, 3, 4]') }}"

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
    expect(wf.jobs.e2e.strategy.matrix.shard).toBe(SHARDS)
    expect(wf.on.workflow_dispatch?.inputs?.only).toMatchObject({ type: 'string', default: '' })
  })

  it('cancels an older pull request run, but not for a run another label started', () => {
    expect(wf.concurrency['cancel-in-progress']).toBe("${{ github.event_name == 'pull_request' }}")
    expect(wf.concurrency.group).toContain("(github.event.action == 'labeled' && github.event.label.name != 'e2e') && github.run_id || 'e2e'")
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
