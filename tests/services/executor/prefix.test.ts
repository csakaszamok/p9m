import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { prefixProblem, refuseOtherPrefix } from '../../../services/executor/prefix'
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
    expect([...run.matchAll(/^import .*'(.+)'$/gm)].map(m => m[1])).toEqual(['../login/requiredExecutor', './requiredPrefix', './main'])
  })
})
