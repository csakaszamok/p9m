import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { ACTIONS } from '../../../services/audit/actions'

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
]

// Action names two routes share on purpose (the same act through two doors)
const SHARED_ACTIONS: Record<string, string[]> = {
  'token.revoke': ['DELETE tokens/[id]', 'DELETE tokens/self'],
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

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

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
      return !new RegExp(`export default audited\\('${escape(f.key)}',`).test(src)
    }).map(f => f.key)
    expect(wrong, `route modules not exported through audited('<METHOD> <dir>', …):\n${wrong.join('\n')}`).toEqual([])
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
