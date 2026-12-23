import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { prefixProblem, refuseOtherPrefix } from '../../../services/executor/prefix'
import { filterPrefixWarning } from '../../../services/otherPrefix'
import { ROOT } from '../../helpers/importGraph'

describe('SANDBOX_PREFIX and the sandboxes that are there', () => {
  let top: string
  const make = (rel: string, file = 'docker-compose.yml') => { fs.mkdirSync(path.join(top, rel), { recursive: true }); fs.writeFileSync(path.join(top, rel, file), 'services: {}\n') }
  beforeEach(() => { top = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-prefix-')); vi.stubEnv('SANDBOXES_DIR', top) })
  afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(top, { recursive: true, force: true }) })

  it('all with it, or none there: starts', () => {
    expect(prefixProblem()).toBeNull()
    make('admin/p9m-a'); make('ann@x.io/p9m-b')
    expect(prefixProblem()).toBeNull()
    vi.stubEnv('SANDBOX_PREFIX', '')
    expect(prefixProblem()).toBeNull()
  })
  it('changed since they were made: refused, with their names and what to do', () => {
    make('admin/p9m-a'); make('ann@x.io/p9m-b'); make('admin/box-c')
    vi.stubEnv('SANDBOX_PREFIX', 'box')
    expect(prefixProblem()).toMatch(/^SANDBOX_PREFIX is box, but these sandboxes were made with another one: p9m-a, p9m-b\. .*Set SANDBOX_PREFIX in \.env/)
    // A name that only starts alike
    vi.stubEnv('SANDBOX_PREFIX', 'p9')
    expect(prefixProblem()).toContain('box-c, p9m-a, p9m-b')
  })
  it('a prefix that only extends the old one, or the other way round: told by the name the sandbox was given', () => {
    make('admin/p9m-team-x'); make('admin/p9m-team-x', 'instance-name')
    fs.writeFileSync(path.join(top, 'admin/p9m-team-x/instance-name'), 'team-x\n')
    expect(prefixProblem()).toBeNull()
    vi.stubEnv('SANDBOX_PREFIX', 'p9m-team')
    expect(prefixProblem()).toContain('made with another one: p9m-team-x.')
    fs.writeFileSync(path.join(top, 'admin/p9m-team-x/instance-name'), 'x')
    expect(prefixProblem()).toBeNull()
    vi.stubEnv('SANDBOX_PREFIX', 'p9m')
    expect(prefixProblem()).toContain('p9m-team-x')
  })
  it("a folder copied by hand, with the name it was copied from still in it: no prefix's, so it stops nothing", () => {
    for (const f of ['p9m-shop', 'p9m-shop-old']) { make(`admin/${f}`); fs.writeFileSync(path.join(top, 'admin', f, 'instance-name'), 'shop\n') }
    expect(prefixProblem()).toBeNull()
    // One that looks like another prefix's all the same: the message has the way out
    make('admin/old-p9m-shop'); fs.writeFileSync(path.join(top, 'admin/old-p9m-shop/instance-name'), 'shop\n')
    expect(prefixProblem()).toMatch(/another one: old-p9m-shop\. .*copied by hand is no sandbox: move it out of opt\/sandboxes/)
    vi.stubEnv('SANDBOX_PREFIX', 'box')
    expect(prefixProblem()).toContain('another one: old-p9m-shop, p9m-shop. ')
  })
  it('docker-filter with another prefix than the services: its log names the sandboxes and says where the setting goes', () => {
    make('admin/box-a'); make('admin/box-b')
    expect(filterPrefixWarning({})).toMatch(/^WARNING: docker-filter has SANDBOX_PREFIX=p9m, .*box-a, box-b.*Set SANDBOX_PREFIX in \.env, which docker-compose\.yml passes to p9m, p9m-executor and docker-filter/)
    expect(filterPrefixWarning({ SANDBOX_PREFIX: 'box' })).toBeNull()
  })
  it('what is no sandbox does not count: a folder without a compose file, the shared bases', () => {
    make('admin/notes', 'x.txt'); make('.Bases/sha256.aa.1.1')
    expect(prefixProblem()).toBeNull()
  })
  it('many: the first twenty by name', () => {
    expect(prefixProblem('box', Array.from({ length: 23 }, (_, i) => { make(`admin/p9m-${i}`); return { name: `p9m-${i}`, dir: path.join(top, 'admin', `p9m-${i}`) } }))).toContain(' and 3 more.')
  })
  it('a prefix no name can begin with is refused', () => {
    for (const bad of ['P9M', 'a b', '-x', 'a/b']) expect(prefixProblem(bad), bad).toContain(`SANDBOX_PREFIX=${bad} cannot`)
  })
  it('the refusal is said, held and ends the process; nothing without a problem', () => {
    const did: unknown[] = []
    const deps = { log: (s: string) => did.push(s), hold: (ms: number) => did.push(ms), exit: (c: number) => did.push(`exit ${c}`) }
    refuseOtherPrefix(5, deps)
    expect(did).toEqual([])
    refuseOtherPrefix(5, deps, 'why')
    expect(did).toEqual(['FATAL: why', 5, 'exit 1'])
  })
  it('the executor asks before it loads anything else of its own', () => {
    const run = fs.readFileSync(path.join(ROOT, 'services/executor/run.ts'), 'utf8')
    expect([...run.matchAll(/^import .*'(.+)'$/gm)].map(m => m[1])).toEqual(['../login/requiredExecutor', './requiredPrefix', './requiredInner', './main'])
  })
})
