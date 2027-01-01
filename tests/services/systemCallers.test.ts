import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import os from 'node:os'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { parseAst } from 'vitest/node'
import { checked, SYSTEM_OPS } from '../../services/executor/checks'
import { setExecutorForTests } from '../../services/executor/index'
import type { Executor, OpName } from '../../services/executor/ops'
import type { SystemTask } from '../../services/executor/types'
import { appFiles, ROOT } from '../helpers/importGraph'

/** A server with one sandbox of Ann's, made with SSH */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-system-callers-'))
const SHOP = path.join(root, 'sandboxes', 'ann@x.test', 'p9m-shop')
fs.mkdirSync(SHOP, { recursive: true })
fs.writeFileSync(path.join(SHOP, 'docker-compose.yml'), 'services:\n  sandbox:\n    labels:\n      p9m.owner: "ann@x.test"\n      p9m.ssh: "true"\n')
vi.stubEnv('SANDBOXES_DIR', path.join(root, 'sandboxes'))
vi.stubEnv('EGRESS_SETTINGS_FILE', path.join(root, 'egress.json'))
vi.stubEnv('EGRESS_SEEN_DIR', path.join(root, 'seen'))
vi.stubEnv('HOST_DOMAIN', 'lvh.me')
afterAll(() => { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }) })

/**
 * What the web asks of the executor without a user. Whoever holds the web may do all of it for no one's sake, so each
 * use is named here: a new one is a decision, not a convenience (services/executor/checks.ts, SYSTEM_OPS).
 */
const USES: Record<string, SystemTask[]> = {
  'routes/backups/GET.ts': ['backup'],
  'routes/backups/POST.ts': ['backup'],
  'routes/v2/auth/GET.ts': ['registry'],
  'services/appAccess/hosts.ts': ['access'],
  'services/appAccess/traefik.ts': ['access'],
  'services/appLinks.ts': ['access'],
  'services/appReady.ts': ['access'],
  'services/claudeCodeUp.ts': ['wake'],
  'services/deepSleep.ts': ['deep-sleep'],
  'services/egress/actions.ts': ['egress'],
  'services/egress/ping.ts': ['egress'],
  'services/egress/server.ts': ['egress'],
  'services/executorEvents.ts': ['events'],
  // A sandbox's Docker keys, only with p9m-login's word on a certificate, and sealed to p9m-gateway: the web cannot read them
  'services/gateway/web.ts': ['tcp'],
  'services/hostInfo.ts': ['web-start'],
  'services/hub/list.ts': ['hub'],
  'services/lastRunning.ts': ['summary'],
  'services/lastSeen.ts': ['last-seen'],
  'services/lockWatch.ts': ['lock-watch'],
  // What GET /metrics says of the sandboxes: what the admin's Overview reads
  'services/metrics/collect.ts': ['summary'],
  'services/portainerToken.ts': ['wake'],
  'services/quotaLists.ts': ['quota'],
  'services/registryScans.ts': ['registry'],
  'services/restoreAsNew.ts': ['follow-up'],
  'services/sandbox.ts': ['follow-up'],
  'services/sandboxCreate.ts': ['summary'],
  'services/sandboxKeys.ts': ['ssh-keys'],
  'services/sessionWatch.ts': ['session-watch'],
  'services/workWatch.ts': ['session-watch'],
  'services/sleepTimes.ts': ['access'],
  'services/summary.ts': ['summary'],
  'services/tcpNames.ts': ['tcp'],
  'services/tcpRoutes.ts': ['tcp'],
  'services/terminalSession.ts': ['tcp'],
  'services/ui/copyConsentPage.ts': ['access'],
  'services/ui/headlessPage.ts': ['backup'],
  'services/wake.ts': ['wake'],
}

/**
 * The same through a function of the web that is given the caller: "file: task function" and what it asks for. The
 * function may be anyone's too (stopSandbox): which task calls which is the decision
 */
const LISTS: OpName[] = ['sandboxes.list']
const START: OpName[] = ['sandbox.start']
const HELPERS: Record<string, OpName[]> = {
  'services/claudeCodeUp.ts: wake getSandbox': LISTS,
  'services/claudeCodeUp.ts: wake refreshClaudeCodeKeys': ['claudeCode.keys'],
  'services/claudeCodeUp.ts: wake startSandbox': START,
  'services/egress/actions.ts: egress change': ['egress.change'],
  'services/hub/list.ts: hub listSandboxStates': LISTS,
  'services/metrics/collect.ts: summary hostInfo': ['host.info'],
  'services/metrics/collect.ts: summary listSandboxStates': LISTS,
  'services/portainerToken.ts: wake startSandbox': START,
  'services/sandboxCreate.ts: summary hostInfo': ['host.info'],
  'services/sandboxCreate.ts: summary templateMissing': ['host.info'],
  'services/sandboxKeys.ts: ssh-keys claudeCodeKeys': ['claudeCode.keys'],
  'services/sessionWatch.ts: session-watch startSandbox': START,
  'services/summary.ts: summary hostInfo': ['host.info'],
  'services/summary.ts: summary listSandboxStates': LISTS,
  'services/tcpRoutes.ts: tcp startSandbox': START,
  'services/terminalSession.ts: tcp startSandbox': START,
  'services/ui/copyConsentPage.ts: access getSandbox': LISTS,
}

const web = appFiles().filter(f => !f.startsWith('services/executor/'))
const source = (f: string) => fs.readFileSync(path.join(ROOT, f), 'utf8')

type Node = { type: string; start: number; end: number; [k: string]: any }
interface Found { tasks: string[]; direct: Array<{ task: string; op: string }>; helpers: Array<{ task: string; fn: string }>; odd: string[] }
const FUNCTIONS = ['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']

/** Every system caller of a file, and where each goes. odd: what cannot be followed, which is not allowed */
function systemCallersIn(code: string): Found {
  const out: Found = { tasks: [], direct: [], helpers: [], odd: [] }
  const all: Array<{ n: Node; up: Node[] }> = []
  const walk = (n: any, up: Node[]): void => {
    if (Array.isArray(n)) { for (const c of n) walk(c, up); return }
    if (!n || typeof n !== 'object') return
    const node = typeof n.type === 'string'
    if (node) all.push({ n, up })
    for (const k of Object.keys(n)) if (n[k] && typeof n[k] === 'object') walk(n[k], node ? [...up, n] : up)
  }
  walk(parseAst(code, { lang: 'ts' }, 'x.ts'), [])
  const odd = (n: Node, why: string) => { out.odd.push(`${why}: ${code.slice(n.start, n.end).slice(0, 80)}`) }
  const names = (n: Node | undefined): string => n?.type === 'Identifier' ? n.name : n?.type === 'MemberExpression' && !n.computed ? n.property.name : ''

  /** Where a system caller goes from here: into a call, by way of a const or a choice (a ? b : c) */
  function follow(n: Node, up: Node[], task: string): void {
    const p = up.at(-1)!
    if (p.type === 'ConditionalExpression' && p.test !== n) return follow(p, up.slice(0, -1), task)
    if (p.type === 'CallExpression' && p.arguments.includes(n)) {
      if (names(p.callee) !== 'call') { out.helpers.push({ task, fn: names(p.callee) || '?' }); return }
      const op = p.arguments[1]
      if (p.arguments[0] !== n || typeof op?.value !== 'string') return odd(p, 'an operation that is not named')
      out.direct.push({ task, op: op.value })
      return
    }
    if (p.type === 'VariableDeclarator' && p.init === n && p.id.type === 'Identifier' && up.at(-2)?.kind === 'const') {
      const scope = [...up].reverse().find(u => ['BlockStatement', 'Program'].includes(u.type))!
      for (const u of all) {
        if (u.n.type !== 'Identifier' || u.n.name !== p.id.name || u.n === p.id || u.n.start < scope.start || u.n.end > scope.end) continue
        const at = u.up.at(-1)!
        // Another thing of the name: a property's, or a parameter's own
        if ((at.type === 'MemberExpression' && at.property === u.n && !at.computed) || (at.type === 'Property' && at.key === u.n && at.value !== u.n)) continue
        if (u.up.some(f => FUNCTIONS.includes(f.type) && f.start > p.start && f.params.some((x: Node) => names(x) === p.id.name))) continue
        follow(u.n, u.up, task)
      }
      return
    }
    odd(p, 'a system caller that goes elsewhere')
  }

  for (const { n, up } of all) {
    const p = up.at(-1)
    // By hand, also over a copy ({ ...CALLER, task: 'wake' })
    if (n.type === 'Property') {
      const key = n.key.name ?? n.key.value
      if (key === 'task' || (['role', 'via'].includes(key) && n.value?.value === 'system')) odd(n, 'a system caller by hand')
    }
    if (n.type === 'AssignmentExpression' && names(n.left) === 'task') odd(n, 'a system caller by hand')
    if (n.type !== 'Identifier' || n.name !== 'systemCaller') {
      if (n.type === 'Literal' && n.value === 'systemCaller') odd(n, 'by a computed name')
      continue
    }
    if (p!.type === 'ImportSpecifier' && p!.local.name === 'systemCaller') continue
    if (p!.type === 'Property' && up.at(-2)?.type === 'ObjectPattern' && p!.value === n) continue
    if (p!.type === 'Property' && up.at(-2)?.type === 'ObjectPattern' && p!.value?.name === 'systemCaller') continue
    const callee = p!.type === 'MemberExpression' && p!.property === n ? p! : n
    const callUp = callee === n ? up : up.slice(0, -1)
    const call = callUp.at(-1)!
    if (call.type !== 'CallExpression' || call.callee !== callee) { odd(p!, 'under another name'); continue }
    const task = call.arguments[0]?.value
    if (typeof task !== 'string' || call.arguments.length !== 1) { odd(call, 'a task that is not named'); continue }
    out.tasks.push(task)
    follow(call, callUp.slice(0, -1), task)
  }
  return out
}
const found = new Map(web.map(f => [f, systemCallersIn(source(f))]))

describe("the web's system tasks", () => {
  it("the web's systemCaller uses are these", () => {
    expect(Object.fromEntries([...found].filter(([, f]) => f.tasks.length).map(([file, f]) => [file, [...new Set(f.tasks)].sort()]))).toEqual(USES)
  })

  it('no other way: each names its task, goes straight into a call, and none is made by hand', () => {
    expect([...found].flatMap(([file, f]) => f.odd.map(o => `${file}: ${o}`))).toEqual([])
  })

  it('each operation the web asks for as one of them is on its list', () => {
    const direct = [...found].flatMap(([file, f]) => f.direct.map(d => ({ file, ...d })))
    expect(direct.filter(d => !SYSTEM_OPS[d.task as SystemTask]?.includes(d.op as OpName))).toEqual([])
    expect(direct.length).toBeGreaterThan(30)
  })

  it('through a function that is given the caller: these, and what they ask for is on its list', () => {
    expect([...new Set([...found].flatMap(([file, f]) => f.helpers.map(h => `${file}: ${h.task} ${h.fn}`)))].sort()).toEqual(Object.keys(HELPERS).sort())
    for (const [use, ops] of Object.entries(HELPERS)) expect(SYSTEM_OPS[use.split(' ')[1] as SystemTask], use).toEqual(expect.arrayContaining(ops))
  })

  it.each<[string, string, Partial<Found>]>([
    ['by hand', `const c = { sub: 'system', role: 'system', task: 'wake' }`, { odd: [expect.any(String), expect.any(String)] as never }],
    ['over a copy', `const C = systemCaller('tcp'); exec.call({ ...C, task: 'wake' }, 'sandbox.wake', {})`, { odd: [expect.any(String), expect.any(String)] as never }],
    ['another name', `const s = systemCaller; s('wake')`, { odd: [expect.any(String)] as never }],
    ['renamed as it is imported', `import { systemCaller as s } from './executor'; s('wake')`, { odd: [expect.any(String)] as never }],
    ['a task from elsewhere', `exec.call(systemCaller(t), 'sandbox.wake', {})`, { odd: [expect.any(String)] as never }],
    ['an operation from elsewhere', `exec.call(systemCaller('wake'), op, {})`, { odd: [expect.any(String)] as never }],
    ['handed back', `const f = () => systemCaller('wake')`, { odd: [expect.any(String)] as never }],
    ['through a function', `sandboxService.stopSandbox(systemCaller('tcp'), n)`, { helpers: [{ task: 'tcp', fn: 'stopSandbox' }], odd: [] }],
    ['a const and a choice', `const C = x ? p : systemCaller('hub'); const g = (C: X) => exec.call(C, 'files.list', {}); exec.call(C, 'sandboxes.list', {})`, { direct: [{ task: 'hub', op: 'sandboxes.list' }], odd: [] }],
  ])('the scan itself: %s', (_, code, want) => {
    expect(systemCallersIn(code)).toMatchObject(want)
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

  it('waking by a request: a visit to an app of a sleeping one', async () => {
    const { wakeByHost } = await import('../../services/wake')
    const ran = behind({ 'sandbox.wake': { result: 'started', from: 'asleep', wokenAt: Date.now() }, 'sandbox.wakeEnded': { ok: true } })
    const onStart = vi.fn()
    expect(await wakeByHost('shop-web.lvh.me', { onStart })).toMatchObject({ result: 'started', name: 'p9m-shop' })
    await vi.waitFor(() => expect(onStart).toHaveBeenCalledWith(true, 'p9m-shop', 'asleep'))
    expect(ran).toEqual(['wake sandbox.busy', 'wake sandbox.wake', 'wake sandbox.wakeEnded'])
  })

  it('an SSH connection to a sleeping one', async () => {
    const { resolveTcpHost } = await import('../../services/tcpRoutes')
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const l = net.createServer(s => s.end())
    await new Promise<void>(r => l.listen(0, '127.0.0.1', r))
    try {
      const at = { host: '127.0.0.1', port: (l.address() as net.AddressInfo).port }
      const ran = behind({ 'sandbox.state': { name: 'p9m-shop', status: 'exited' }, 'sandbox.start': { result: 'running' } })
      expect(await resolveTcpHost('shop-shell-tcp.lvh.me', { host: at.host, sshPort: at.port, deadlineMs: 3000, retryMs: 20 })).toEqual(at)
      expect(ran).toEqual(['tcp sandbox.state', 'wake sandbox.busy', 'tcp sandbox.start'])
    } finally { l.close() }
  })

  it("claude-code: woken, the keys of ended tokens taken out, its container brought up", async () => {
    const { claudeCodeUp } = await import('../../services/claudeCodeUp')
    const ran = behind({ 'sandboxes.list': [{ name: 'p9m-a', status: 'exited' }], 'sandbox.start': { result: 'running' }, 'claudeCode.keys': { count: 0 } })
    await claudeCodeUp('p9m-a')
    expect(ran).toEqual(['wake sandboxes.list', 'wake sandbox.start', 'wake claudeCode.keys', 'wake claudeCode.up'])
  })

  it('egress: an entry whose time is over goes', async () => {
    const { expireEntries } = await import('../../services/egress/actions')
    const errors = vi.spyOn(console, 'error')
    fs.writeFileSync(path.join(SHOP, 'egress.json'), JSON.stringify({ mode: 'block', baseList: true, gateway: true, entries: [{ host: 'a.example', port: 443, by: 'ann@x.test', role: 'user', at: '2026-01-01T00:00:00.000Z', until: '2026-01-02T00:00:00.000Z' }] }))
    const ran = behind({ 'egress.change': { expired: [] } })
    await expireEntries()
    expect(ran).toEqual(['egress egress.change'])
    expect(errors).not.toHaveBeenCalled()
  })
})
