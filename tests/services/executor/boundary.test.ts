import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { DOORS, EXECUTOR_ONLY, EXECUTOR_PACKAGES, INNER_ONLY, INNER_SHARED, LOGIN_ONLY, MIXED_READS, WEB_ONLY, WEB_PACKAGES } from '../../../services/executor/boundary'
import { appFiles, importGraph, isNodeBuiltin, matches, parseImports, ROOT, type Edge } from '../../helpers/importGraph'
import { EXECUTOR_BASELINE, LOGIN_BASELINE, WEB_BASELINE } from './boundaryBaseline'

/**
 * The web reaches Docker and writes the sandboxes' folders only through services/executor. What still goes past it is
 * listed in boundaryBaseline.ts, which may only get shorter: a new crossing fails, and so does one that is gone but
 * still listed. BOUNDARY_PRINT=1 prints today's.
 */
const sorted = (list: string[]) => [...new Set(list)].sort()
const line = (e: Edge, what = e.to ?? '(computed import)') => `${e.from} -> ${what}`

function webCrossings(edges: Edge[]): string[] {
  return sorted(edges.filter(e => !matches(e.from, EXECUTOR_ONLY)).flatMap(e => {
    // server.ts loads the routes by their path: each is an entry of the graph already
    if (e.to === null) return e.from === 'server.ts' ? [] : [line(e)]
    if (e.to.startsWith('pkg:')) {
      const pkg = e.to.slice(4)
      return pkg in WEB_PACKAGES && !WEB_PACKAGES[pkg].includes(e.from) ? [line(e)] : []
    }
    if (matches(e.to, EXECUTOR_ONLY)) return [line(e)]
    if (matches(e.to, INNER_ONLY) && !matches(e.from, INNER_ONLY)) return INNER_SHARED.web.includes(e.to) ? [] : [line(e)]
    if (e.to.startsWith('services/executor/')) return DOORS.includes(e.to) ? [] : [line(e)]
    const reads = MIXED_READS[e.to]
    return reads ? e.names.filter(n => !reads.includes(n)).map(n => line(e, `${e.to}#${n}`)) : []
  }))
}

function executorCrossings(edges: Edge[]): string[] {
  return sorted(edges.flatMap(e => {
    if (e.to === null) return [line(e)]
    if (e.to.startsWith('pkg:')) {
      const pkg = e.to.slice(4)
      return isNodeBuiltin(pkg) || EXECUTOR_PACKAGES.includes(pkg) ? [] : [line(e)]
    }
    if (matches(e.to, INNER_ONLY) && !matches(e.from, INNER_ONLY)) return INNER_SHARED.executor.includes(e.to) ? [] : [line(e)]
    return matches(e.to, WEB_ONLY) ? [line(e)] : []
  }))
}

/** What makes a proof or a signed statement, in services/login/seal.ts: the rest of it only reads them */
const SIGNS = ['signProof', 'signKeys', 'newKeyPair', '*']

/** From anywhere, the executor too: only the login service's own modules may. The web's way is services/login/index.ts, over the socket */
function loginCrossings(edges: Edge[]): string[] {
  return sorted(edges.filter(e => !matches(e.from, LOGIN_ONLY)).flatMap(e => {
    if (e.to === 'services/login/seal.ts') return e.names.filter(n => SIGNS.includes(n)).map(n => line(e, `${e.to}#${n}`))
    return e.to !== null && matches(e.to, LOGIN_ONLY) ? [line(e)] : []
  }))
}

function ratchet(found: string[], baseline: string[]) {
  if (process.env.BOUNDARY_PRINT) console.log(found.map(c => `  ${JSON.stringify(c).replace(/^"|"$/g, "'")},`).join('\n'))
  expect(found.filter(c => !baseline.includes(c)), 'a new crossing: go through services/executor, or services/login for who is asking').toEqual([])
  expect(baseline.filter(c => !found.includes(c)), 'gone: delete it from boundaryBaseline.ts').toEqual([])
}

// Executor-only modules are not looked into from the web: how they reach Docker is their own affair
const WEB = () => importGraph(['server.ts', 'routes/**'], { cut: ['services/executor/**', ...EXECUTOR_ONLY] })
// From the executor's own entry point (main.ts imports the handlers, its background work and its server)
const EXECUTOR = () => importGraph(['services/executor/main.ts', 'services/executor/run.ts', 'services/executor/inProcess/**'], { cut: WEB_ONLY })

// Some 350 files parsed: half a second, but many times that on a busy machine
describe('the executor boundary', { timeout: 60_000 }, () => {
  it('the web reaches Docker and the sandbox folders only through services/executor', () => {
    ratchet(webCrossings(WEB()), WEB_BASELINE)
  })
  it('the executor side reaches no web-only module and only allowed packages', () => {
    ratchet(executorCrossings(EXECUTOR()), EXECUTOR_BASELINE)
  })
  it('who a credential is, and what makes one, is reached by the login service alone', () => {
    ratchet(loginCrossings(importGraph(['server.ts', 'routes/**', 'services/**'])), LOGIN_BASELINE)
    const from = (f: string, to = 'services/tokens.ts') => loginCrossings([{ from: f, to, names: ['x'] }])
    expect(from('routes/a/GET.ts')).toEqual(['routes/a/GET.ts -> services/tokens.ts'])
    expect(from('services/login/client.ts', 'services/login/core.ts')).toEqual(['services/login/client.ts -> services/login/core.ts'])
    expect(from('services/principal.ts', 'services/login/adminSecret.ts')).toEqual(['services/principal.ts -> services/login/adminSecret.ts'])
    const seal = (f: string, names: string[]) => loginCrossings([{ from: f, to: 'services/login/seal.ts', names }])
    expect(seal('services/login/index.ts', ['peek', 'signProof', 'signKeys', 'newKeyPair', '*'])).toHaveLength(4)
    expect([seal('services/executor/wire.ts', ['CREATOR_MAX', 'verifyProof']), seal('services/login/core.ts', ['signProof'])]).toEqual([[], []])
    expect(from('services/login/index.ts', 'services/login/core.ts')).toEqual(['services/login/index.ts -> services/login/core.ts'])
    expect([from('services/login/core.ts'), from('routes/a/GET.ts', 'services/login/index.ts')]).toEqual([[], []])
  })
  it('finds each kind of crossing', () => {
    const web = (to: string | null, names = ['x'], from = 'routes/a/GET.ts') => webCrossings([{ from, to, names }])
    expect(web('services/docker.ts')).toEqual(['routes/a/GET.ts -> services/docker.ts'])
    expect(web('services/imageMigration.ts')).toEqual(['routes/a/GET.ts -> services/imageMigration.ts'])
    expect(web('services/gvisorVersion.ts')).toEqual(['routes/a/GET.ts -> services/gvisorVersion.ts'])
    expect(web('services/lock.ts', ['lockOf', 'setLock', '*'])).toEqual(['routes/a/GET.ts -> services/lock.ts#*', 'routes/a/GET.ts -> services/lock.ts#setLock'])
    expect(web('services/executor/inProcess.ts')).toEqual(['routes/a/GET.ts -> services/executor/inProcess.ts'])
    expect(web('services/executor/background.ts')).toEqual(['routes/a/GET.ts -> services/executor/background.ts'])
    expect(web('services/executor/index.ts')).toEqual([])
    expect(web('pkg:dockerode')).toEqual(['routes/a/GET.ts -> pkg:dockerode'])
    expect(web(null)).toEqual(['routes/a/GET.ts -> (computed import)'])
    expect(web('services/compose.ts', ['x'], 'services/docker.ts')).toEqual([])
    expect(web('services/inner/docker.ts')).toEqual(['routes/a/GET.ts -> services/inner/docker.ts'])
    expect(web('services/inner/open.ts')).toEqual([])
    expect(executorCrossings(['docker', 'wire'].map(f => ({ from: 'services/executor/x.ts', to: `services/inner/${f}.ts`, names: ['x'] })))).toEqual(['services/executor/x.ts -> services/inner/docker.ts'])
    const exec = (to: string) => executorCrossings([{ from: 'services/x.ts', to, names: ['x'] }])
    expect(exec('services/tokens.ts')).toEqual(['services/x.ts -> services/tokens.ts'])
    expect(exec('services/hub/apps.ts')).toEqual(['services/x.ts -> services/hub/apps.ts'])
    expect(exec('pkg:ws')).toEqual(['services/x.ts -> pkg:ws'])
    expect([exec('pkg:fs'), exec('pkg:js-yaml'), exec('services/docker.ts')]).toEqual([[], [], []])
  })
  it('nothing under services/inner imports dockerClient, sandboxPaths or a file that writes', () => {
    const edges = importGraph(['services/inner/**']), own = (to: string) => matches(to, INNER_ONLY)
    // Words, types and pure functions; what is added here must read and write nothing
    expect(sorted(edges.map(e => e.to ?? '(computed import)').filter(to => !own(to) && !to.startsWith('pkg:')))).toEqual(['services/flat.ts', 'services/logLines.ts', 'services/pidFile.ts', 'services/volumePath.ts'])
    expect(sorted(edges.filter(e => e.to?.startsWith('pkg:') && !isNodeBuiltin(e.to.slice(4))).map(e => line(e)))).toEqual(['services/inner/docker.ts -> pkg:dockerode'])
    // Its sockets, and in the watchdog the file that says who is not asked
    expect(sorted(edges.filter(e => ['pkg:fs', 'pkg:node:fs'].includes(e.to ?? '')).map(e => e.from)).filter(f => f.endsWith('.ts'))).toEqual(['services/inner/server.ts'])
    expect(edges.filter(e => /child_process/.test(e.to ?? ''))).toEqual([])
  })
  it('names only modules and exports that are there', () => {
    for (const p of [...EXECUTOR_ONLY, ...WEB_ONLY, ...LOGIN_ONLY, ...DOORS, ...INNER_ONLY, ...INNER_SHARED.web, ...INNER_SHARED.executor]) expect(appFiles().some(f => matches(f, [p])), p).toBe(true)
    for (const [file, names] of Object.entries(MIXED_READS)) {
      const text = fs.readFileSync(path.join(ROOT, file), 'utf8')
      for (const n of names) expect(text, `${file}: ${n}`).toMatch(new RegExp(`^export (async )?(function|const|class) ${n}\\b`, 'm'))
      expect(matches(file, [...EXECUTOR_ONLY, ...WEB_ONLY]), `${file} on one side only`).toBe(false)
    }
    expect(appFiles().filter(f => matches(f, EXECUTOR_ONLY) && matches(f, WEB_ONLY))).toEqual([])
  })
  it("the host's Docker has one client: dockerClient.ts (a sandbox's own: inner/docker.ts)", () => {
    expect(appFiles().filter(f => /new Dockerode\(/.test(fs.readFileSync(path.join(ROOT, f), 'utf8')))).toEqual(['services/dockerClient.ts', 'services/inner/docker.ts'])
  })
  it("the web has no way to a sandbox's Docker: nothing it loads imports dockerode, or names where the client keys are", () => {
    const edges = WEB(), side = [...new Set(edges.map(e => e.from))].filter(f => !matches(f, ['services/executor/**', ...EXECUTOR_ONLY]))
    expect(side).toContain('services/dockerAccess.ts')
    expect(sorted(edges.filter(e => e.to === 'pkg:dockerode' && side.includes(e.from)).map(e => line(e)))).toEqual([])
    // webUser.ts names them to close them
    expect(side.filter(f => /certs\/client|'client'/.test(fs.readFileSync(path.join(ROOT, f), 'utf8')))).toEqual(['services/webUser.ts'])
  })
  it('nothing crosses any more: the executor can run apart (its audit events reach the web by the drain)', () => {
    expect(WEB_BASELINE).toEqual([])
    expect(EXECUTOR_BASELINE).toEqual([])
  })
  it('every module of the Hub is web-only, but its settings (they read only the environment)', () => {
    const hub = appFiles().filter(f => f.startsWith('services/hub/') && f.endsWith('.ts'))
    expect(hub).toContain('services/hub/config.ts')
    expect(hub.filter(f => matches(f, WEB_ONLY) === (f === 'services/hub/config.ts'))).toEqual([])
  })
  it('the lists hold no line twice, in order', () => {
    for (const list of [WEB_BASELINE, EXECUTOR_BASELINE, LOGIN_BASELINE]) expect(list).toEqual(sorted(list))
  })
})

describe('the import graph', () => {
  it('sees static, dynamic and destructured imports, and skips import type', () => {
    expect(parseImports(`import type { A } from './a'; import { b } from './b'; const { c } = await import('./c'); (await import('./d')).e`))
      .toEqual([{ spec: './b', names: ['b'] }, { spec: './c', names: ['c'] }, { spec: './d', names: ['e'] }])
  })
  it('takes the exported name, not the local one; a whole module is *', () => {
    expect(parseImports(`import d, { a as b, type T } from './a'; import * as n from './b'; import './c'; import { type U } from './u'; const { x: y, ...r } = await import('./d'); const m = await import('./e')`))
      .toEqual([{ spec: './a', names: ['default', 'a'] }, { spec: './b', names: ['*'] }, { spec: './c', names: [] }, { spec: './d', names: ['x', '*'] }, { spec: './e', names: ['*'] }])
  })
  it('sees re-exports, then(), require and a computed import; not typeof import in a type', () => {
    expect(parseImports(`export { a as b } from './a'; export * from './b'; export type { T } from './t'; import('./c').then(m => m.go()); import('./d').then(({ e }) => e()); void import('./f').then(m => use(m)); type X = typeof import('./g'); const q = require('./h').i; await import(p)`))
      .toEqual([{ spec: './a', names: ['a'] }, { spec: './b', names: ['*'] }, { spec: './c', names: ['go'] }, { spec: './d', names: ['e'] }, { spec: './f', names: ['*'] }, { spec: './h', names: ['i'] }, { spec: null, names: [] }])
  })
})
