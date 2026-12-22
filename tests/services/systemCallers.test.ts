import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { checked, SYSTEM_OPS } from '../../services/executor/checks'
import { setExecutorForTests, systemCaller } from '../../services/executor/index'
import type { Executor, OpName } from '../../services/executor/ops'
import type { SystemTask } from '../../services/executor/types'
import { appFiles, ROOT } from '../helpers/importGraph'

/**
 * What the web asks of the executor without a user. Whoever holds the web may do all of it for no one's sake, so each
 * use is named here: a new one is a decision, not a convenience (services/executor/checks.ts, SYSTEM_OPS).
 */
const USES: Record<string, SystemTask[]> = {
  'routes/backups/GET.ts': ['backup'],
  'routes/backups/POST.ts': ['backup'],
  'routes/v2/auth/GET.ts': ['access'],
  'services/appAccess/hosts.ts': ['access'],
  'services/appAccess/traefik.ts': ['access'],
  'services/appReady.ts': ['access'],
  'services/claudeCodeUp.ts': ['wake'],
  'services/deepSleep.ts': ['deep-sleep'],
  'services/egress/actions.ts': ['egress'],
  'services/egress/ping.ts': ['egress'],
  'services/egress/server.ts': ['egress'],
  'services/executorEvents.ts': ['events'],
  'services/hostInfo.ts': ['web-start'],
  'services/hub/list.ts': ['hub'],
  'services/lastRunning.ts': ['summary'],
  'services/lastSeen.ts': ['last-seen'],
  'services/lockWatch.ts': ['lock-watch'],
  'services/portainerToken.ts': ['wake'],
  'services/quotaLists.ts': ['quota'],
  'services/restoreAsNew.ts': ['follow-up'],
  'services/sandbox.ts': ['follow-up'],
  'services/sandboxCreate.ts': ['summary'],
  'services/sessionWatch.ts': ['session-watch'],
  'services/sleepTimes.ts': ['access'],
  'services/summary.ts': ['summary'],
  'services/tcpRoutes.ts': ['tcp'],
  'services/terminalSession.ts': ['tcp'],
  'services/ui/copyConsentPage.ts': ['access'],
  'services/ui/headlessPage.ts': ['backup'],
  'services/wake.ts': ['wake'],
}

const web = appFiles().filter(f => !f.startsWith('services/executor/'))
const source = (f: string) => fs.readFileSync(path.join(ROOT, f), 'utf8')
const CALL = /\bsystemCaller\('([a-z-]+)'\)/g

describe("the web's system tasks", () => {
  it("the web's systemCaller uses are these", () => {
    const found: Record<string, string[]> = {}
    for (const f of web) {
      const tasks = [...new Set([...source(f).matchAll(CALL)].map(m => m[1]))].sort()
      if (tasks.length) found[f] = tasks
    }
    expect(found).toEqual(USES)
  })

  it('no other way: each names its task as text, and none is made by hand', () => {
    const odd: string[] = []
    for (const f of web) {
      const text = source(f)
      // Imported, taken out of an import, or called with a task's name; never handed on or given another name
      for (const m of text.matchAll(/\bsystemCaller\b(?=(\s*\S)([^\n]*))/g)) {
        const next = m[1].trim()
        if (next === '(' ? !/^'[a-z-]+'\)/.test(m[2]) : next !== ',' && next !== '}') odd.push(`${f}: systemCaller${m[1]}${m[2].slice(0, 40)}`)
      }
      if (/\b(role|via)['"]?\s*:\s*['"]system['"]/.test(text)) odd.push(`${f}: a system caller by hand`)
    }
    expect(odd).toEqual([])
  })

  it('each operation the web asks for as one of them is on its list', () => {
    const wrong: string[] = []
    let seen = 0
    for (const f of web) {
      const text = source(f)
      const named = new Map([...text.matchAll(/const (\w+) = systemCaller\('([a-z-]+)'\)/g)].map(m => [m[1], m[2]]))
      for (const m of text.matchAll(/\.call\((?:systemCaller\('([a-z-]+)'\)|\(await import\('\.\/executor'\)\)\.systemCaller\('([a-z-]+)'\)|(\w+)), '([\w.]+)'/g)) {
        const task = (m[1] ?? m[2] ?? named.get(m[3])) as SystemTask | undefined
        if (!task) continue
        seen++
        if (!SYSTEM_OPS[task].includes(m[4] as OpName)) wrong.push(`${f}: ${task} ${m[4]}`)
      }
    }
    expect(wrong).toEqual([])
    expect(seen).toBeGreaterThan(30)
  })
})

describe('what works without any user, through the checks', () => {
  afterEach(() => { setExecutorForTests(null); vi.restoreAllMocks() })
  /** The executor's checks before answers of the test's own; what got through */
  function behind(answers: Partial<Record<OpName, unknown>>) {
    const ran: string[] = []
    const inner = { call: async (c: { task?: string }, op: OpName) => { ran.push(`${c.task} ${op}`); return answers[op] ?? null }, shell: vi.fn(), download: vi.fn(), upload: vi.fn() } as unknown as Executor
    setExecutorForTests(checked(inner, { ownerOf: () => 'ann@x.test' }))
    return ran
  }

  it('deep sleep: what is due', async () => {
    const { runDeepSleepOnce } = await import('../../services/deepSleep')
    const errors = vi.spyOn(console, 'error')
    const ran = behind({ 'sandboxes.list': [{ name: 'p9m-a', status: 'exited' }], 'sandbox.state': { name: 'p9m-a', status: 'exited', finishedAt: '2026-01-01T00:00:00Z', deepSleepAfter: '1d', staleNetwork: false, error: '' } })
    await runDeepSleepOnce(new Date('2026-02-01T00:00:00Z'))
    expect(ran).toEqual(['deep-sleep sandboxes.list', 'deep-sleep sandbox.state', 'deep-sleep sandbox.deepSleep'])
    expect(errors).not.toHaveBeenCalled()
  })

  it('a TCP or SSH connection, and a terminal: the start of a sleeping one', async () => {
    const { sandboxService } = await import('../../services/sandbox')
    const ran = behind({ 'sandbox.start': { result: 'running' } })
    expect(await sandboxService.startSandbox(systemCaller('tcp'), 'p9m-a', { unlessUnderWay: true })).toBe('running')
    expect(ran).toEqual(['tcp sandbox.start'])
  })

  it("claude-code: woken, the keys of ended tokens taken out, its container brought up", async () => {
    const { claudeCodeUp } = await import('../../services/claudeCodeUp')
    const ran = behind({ 'sandboxes.list': [{ name: 'p9m-a', status: 'exited' }], 'sandbox.start': { result: 'running' }, 'claudeCode.keys': { count: 0 } })
    await claudeCodeUp('p9m-a')
    expect(ran).toEqual(['wake sandboxes.list', 'wake sandbox.start', 'wake claudeCode.keys', 'wake claudeCode.up'])
  })

  it('egress: an entry whose time is over goes, and the server\'s own rules are sent', async () => {
    const { executor } = await import('../../services/executor/index')
    const ran = behind({})
    await executor().call(systemCaller('egress'), 'egress.change', { name: 'p9m-a', change: { expire: true } })
    await executor().call(systemCaller('egress'), 'egress.applyAll', {})
    expect(ran).toEqual(['egress egress.change', 'egress egress.applyAll'])
  })
})
