import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { ACTIONS } from '../../../services/audit/actions'

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const ROUTES = path.join(ROOT, 'routes')
const METHOD_FILE = /^(GET|POST|PUT|PATCH|DELETE)\.ts$/

// The state-changing routes that are not audited; adding one here is a decision someone has to make
const NOT_AUDITED_CHANGES = [
  'PUT me/theme',
  'PUT me/view',
  'POST me/active',
  'POST sandboxes/[name]/keep-awake',
  'POST login',
  // Its handler records its own events (registry.push)
  'POST registry/notify',
  // Writes the event a script gives it (server.restore.*, backup.restore, sandbox.copy.*)
  'POST audit/events',
  // Reads only: a POST so that the link's code is in no address
  'POST invite/look',
]

// The GETs that give out a sandbox's data or a secret: they must stay audited (a later off() would hide them)
const SECRET_GETS = [
  'GET sandboxes/[name]/files',
  'GET sandboxes/[name]/files/content',
  'GET sandboxes/[name]/files/text',
  'GET sandboxes/[name]/ssh-key',
  'GET sandboxes/[name]/compose',
  'GET sandboxes/[name]/logs',
  'GET sandboxes/[name]/logs/stream',
  'GET project-dir/[token]',
  'GET tokens',
  'GET users',
  'GET audit',
  'GET audit/export',
  'GET sandboxes/[name]/audit',
]

/** Whether a route module's source exports its handler through the wrapper under this key, at the start of a line. */
const wrapsExport = (src: string, key: string): boolean =>
  new RegExp(`^export default audited\\('${escape(key)}',`, 'm').test(src)

// Action names two routes share on purpose (the same act through two doors)
const SHARED_ACTIONS: Record<string, string[]> = {
  'token.revoke': ['DELETE tokens/[id]', 'DELETE tokens/self'],
  // In the console, and by whoever opens an invitation link
  'certificate.create': ['POST certificates', 'POST invite'],
  // In the panel (the admin) and on the owner's page
  'sandbox.lock': ['POST sandboxes/[name]/lock', 'POST sandboxes/[name]/lock-page'],
  'sandbox.unlock': ['DELETE sandboxes/[name]/lock', 'POST sandboxes/[name]/unlock-page'],
  // In the panel (the API) and on the owner's page
  'egress.allow': ['POST sandboxes/[name]/egress/entries', 'POST sandboxes/[name]/egress-page/allow'],
  'egress.remove': ['DELETE sandboxes/[name]/egress/entries', 'POST sandboxes/[name]/egress-page/remove'],
  'egress.refuse': ['POST sandboxes/[name]/egress/refuse', 'POST sandboxes/[name]/egress-page/refuse'],
  'egress.unrefuse': ['DELETE sandboxes/[name]/egress/refuse', 'POST sandboxes/[name]/egress-page/unrefuse'],
  'egress.mode': ['PATCH sandboxes/[name]/egress', 'POST sandboxes/[name]/egress-page/mode'],
}

interface RouteFile { key: string; file: string; method: string; dir: string }

function routeFiles(): RouteFile[] {
  const out: RouteFile[] = []
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name)
      if (e.isDirectory()) walk(full)
      else if (METHOD_FILE.test(e.name)) {
        const method = e.name.slice(0, -3)
        const rel = path.relative(ROUTES, dir).split(path.sep).join('/')
        out.push({ key: `${method} ${rel}`, file: full, method, dir: rel })
      }
    }
  }
  walk(ROUTES)
  return out.sort((a, b) => a.key.localeCompare(b.key))
}


describe('the audit table covers every route', () => {
  const files = routeFiles()

  it('finds the route files', () => {
    expect(files.length).toBeGreaterThan(50)
  })

  it('names every METHOD route', () => {
    const missing = files.filter(f => !Object.hasOwn(ACTIONS, f.key)).map(f => f.key)
    expect(missing, `routes missing from ACTIONS:\n${missing.join('\n')}`).toEqual([])
  })

  it('has no entry for a route that does not exist', () => {
    const known = new Set(files.map(f => f.key))
    const stale = Object.keys(ACTIONS).filter(k => !known.has(k))
    expect(stale, `ACTIONS entries without a route file:\n${stale.join('\n')}`).toEqual([])
  })

  it('gives a reason for every route not audited', () => {
    const short = Object.entries(ACTIONS).filter(([, e]) => 'audit' in e && e.why.trim().length < 10).map(([k]) => k)
    expect(short, `audit: false without a reason:\n${short.join('\n')}`).toEqual([])
  })

  it('switches off only the listed state-changing routes', () => {
    const off = Object.entries(ACTIONS)
      .filter(([k, e]) => 'audit' in e && !k.startsWith('GET '))
      .map(([k]) => k)
      .sort()
    expect(off).toEqual([...NOT_AUDITED_CHANGES].sort())
  })

  it('exports every route module through the wrapper, under its own name', () => {
    const wrong = files.filter(f => {
      const src = fs.readFileSync(f.file, 'utf8')
      return !wrapsExport(src, f.key)
    }).map(f => f.key)
    expect(wrong, `route modules not exported through audited('<METHOD> <dir>', …):\n${wrong.join('\n')}`).toEqual([])
  })

  it('only an export at the start of a line counts, not one in a comment', () => {
    expect(wrapsExport("export default audited('GET x', h)", 'GET x')).toBe(true)
    expect(wrapsExport("// export default audited('GET x', h)\nexport default h", 'GET x')).toBe(false)
    expect(wrapsExport("const a = 1 /* export default audited('GET x', */", 'GET x')).toBe(false)
  })

  it('keeps the GETs that give out data or a secret audited', () => {
    const off = SECRET_GETS.filter(k => !Object.hasOwn(ACTIONS, k) || 'audit' in ACTIONS[k])
    expect(off).toEqual([])
    // A sandbox's state: audited exactly when it gives out the Docker keys
    const state = ACTIONS['GET sandboxes/[name]']
    expect('audit' in state).toBe(false)
    if ('audit' in state) return
    expect(state.only!(200, new URL('http://p9m.test/sandboxes/x?include_keys=true'))).toBe(true)
    expect(state.only!(200, new URL('http://p9m.test/sandboxes/x'))).toBe(false)
  })

  it('uses well-formed action names, each for one route unless listed as shared', () => {
    const byAction = new Map<string, string[]>()
    for (const [k, e] of Object.entries(ACTIONS)) {
      if ('audit' in e) continue
      expect(e.action, k).toMatch(/^[a-z_]+(\.[a-z_]+)+$|^logout$/)
      byAction.set(e.action, [...(byAction.get(e.action) ?? []), k])
    }
    const shared = [...byAction].filter(([, ks]) => ks.length > 1).map(([a, ks]) => [a, ks.sort()] as const)
    const listed = Object.entries(SHARED_ACTIONS).map(([a, ks]) => [a, [...ks].sort()] as const)
    expect(Object.fromEntries(shared)).toEqual(Object.fromEntries(listed))
  })
})
