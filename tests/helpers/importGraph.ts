import fs from 'node:fs'
import path from 'node:path'
import { isBuiltin } from 'node:module'
import { parseAst } from 'vitest/node'

/** The repository's modules and what each imports at run time (types left out), static and await import() alike. */
export const ROOT = path.join(__dirname, '..', '..')

/** names: the exports taken; ['*'] when it cannot be told which (or all); [] for a bare import. spec null: computed */
export interface Import { spec: string | null; names: string[] }

type Node = { type: string; start: number; [k: string]: any }
const strip = (n: Node | null | undefined): Node | null | undefined =>
  n && ['ParenthesizedExpression', 'TSAsExpression', 'TSNonNullExpression', 'TSSatisfiesExpression'].includes(n.type) ? strip(n.expression) : n
const nameOf = (n: Node): string => n.name ?? String(n.value)

/** The keys of { a, b: c }; '*' for a rest or a computed key */
const keysOf = (pattern: Node): string[] => pattern.properties.map((p: Node) => (p.type === 'RestElement' || p.computed ? '*' : nameOf(p.key)))

/** What is taken of the module an await import() (or require) at the end of parents gives. */
function taken(node: Node, parents: Node[]): string[] {
  let child = node
  for (let i = parents.length - 1; i >= 0; i--) {
    const p = parents[i]
    if (['AwaitExpression', 'ParenthesizedExpression', 'TSAsExpression', 'TSNonNullExpression', 'ChainExpression'].includes(p.type)) { child = p; continue }
    if (p.type === 'MemberExpression' && p.object === child) {
      if (p.computed) return ['*']
      const name = nameOf(p.property), call = parents[i - 1]
      if (name !== 'then' || call?.type !== 'CallExpression') return [name]
      // import('./x').then(({ a }) => ...) or .then(m => m.a)
      const fn = strip(call.arguments[0]) as Node | undefined, arg = fn?.params?.[0] as Node | undefined
      if (arg?.type === 'ObjectPattern') return keysOf(arg)
      const body = strip(fn?.body)
      const of = body?.type === 'CallExpression' ? strip(body.callee) : body
      return arg && of?.type === 'MemberExpression' && !of.computed && strip(of.object)?.name === arg.name && !(body!.type === 'CallExpression' && uses(body!.arguments, arg.name))
        ? [nameOf(of.property)] : ['*']
    }
    if (p.type === 'VariableDeclarator' && p.init === child) return p.id.type === 'ObjectPattern' ? keysOf(p.id) : ['*']
    if (p.type === 'ExpressionStatement') return []
    return ['*']
  }
  return ['*']
}
const uses = (nodes: unknown, name: string): boolean => JSON.stringify(nodes).includes(`"name":"${name}"`)

export function parseImports(code: string, file = 'x.ts'): Import[] {
  const found: Array<Import & { at: number }> = []
  const add = (n: Node, spec: string | null, names: string[]) => { found.push({ at: n.start, spec, names }) }
  const walk = (n: any, parents: Node[]): void => {
    if (Array.isArray(n)) { for (const c of n) walk(c, parents); return }
    if (!n || typeof n !== 'object' || typeof n.type !== 'string') return
    if (n.type === 'ImportDeclaration') {
      if (n.importKind === 'type') return
      const specs = n.specifiers.filter((s: Node) => s.importKind !== 'type')
      // import { type A } from './a' still loads nothing: tsx drops it
      if (n.specifiers.length && !specs.length) return
      add(n, n.source.value, specs.map((s: Node) => (s.type === 'ImportNamespaceSpecifier' ? '*' : s.type === 'ImportDefaultSpecifier' ? 'default' : nameOf(s.imported))))
      return
    }
    if (n.type === 'ExportAllDeclaration') { if (n.exportKind !== 'type') add(n, n.source.value, ['*']); return }
    if (n.type === 'ExportNamedDeclaration' && n.source) {
      if (n.exportKind === 'type') return
      const specs = n.specifiers.filter((s: Node) => s.exportKind !== 'type')
      if (specs.length || !n.specifiers.length) add(n, n.source.value, specs.map((s: Node) => nameOf(s.local)))
      return
    }
    // typeof import('./x') in a type is a TSImportType: not here
    const required = n.type === 'CallExpression' && n.callee.type === 'Identifier' && n.callee.name === 'require'
    if (n.type === 'ImportExpression' || required) {
      const s = strip(required ? n.arguments[0] : n.source)
      add(n, typeof s?.value === 'string' ? s.value : null, taken(n, parents))
    }
    for (const k of Object.keys(n)) if (k !== 'type' && n[k] && typeof n[k] === 'object') walk(n[k], [...parents, n])
  }
  walk(parseAst(code, { lang: 'ts' }, file), [])
  return found.sort((a, b) => a.at - b.at).map(({ spec, names }) => ({ spec, names }))
}

/** A path matched by one of the patterns: * anything but a slash, ** anything */
export const matches = (file: string, patterns: string[]): boolean => patterns.some(p => file === p || new RegExp(
  `^${p.split('**').map(a => a.split('*').map(b => b.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')).join('.*')}$`).test(file))

let files: string[] | undefined
/** Every TypeScript file of the app, from the root */
export function appFiles(): string[] {
  return files ??= ['server.ts', ...['routes', 'services'].flatMap(d => (fs.readdirSync(path.join(ROOT, d), { recursive: true }) as string[])
    .map(f => `${d}/${f.replace(/\\/g, '/')}`).filter(f => f.endsWith('.ts') && !f.endsWith('.d.ts')))].sort()
}

/** One import: to is a file from the root, "pkg:name", or null for one that is computed */
export interface Edge { from: string; to: string | null; names: string[] }

function resolve(from: string, spec: string): string {
  if (!spec.startsWith('.')) return `pkg:${spec.replace(/^node:/, '').split('/').slice(0, spec.startsWith('@') ? 2 : 1).join('/')}`
  const base = path.posix.join(path.posix.dirname(from), spec)
  // .d.ts last: mcp-core comes with the base image, only its types are here (and are not looked into)
  const hit = [base, `${base}.ts`, `${base}/index.ts`, `${base}.d.ts`].find(f => fs.statSync(path.join(ROOT, f), { throwIfNoEntry: false })?.isFile())
  // Never left out quietly: a module the graph cannot follow would hide what is behind it
  if (!hit) throw new Error(`${from}: cannot find ${spec}`)
  return hit
}

const parsed = new Map<string, Edge[]>()
const edgesOf = (file: string): Edge[] => {
  let e = parsed.get(file)
  if (!e) parsed.set(file, e = parseImports(fs.readFileSync(path.join(ROOT, file), 'utf8'), file).map(i => ({ from: file, to: i.spec === null ? null : resolve(file, i.spec), names: i.names })))
  return e
}

/** Every import reached from the entries (patterns); a file matched by cut is named but not looked into. */
export function importGraph(entries: string[], { cut = [] as string[] } = {}): Edge[] {
  const todo = appFiles().filter(f => matches(f, entries)), seen = new Set(todo), out: Edge[] = []
  for (const file of todo) {
    for (const e of edgesOf(file)) {
      out.push(e)
      if (!e.to || e.to.startsWith('pkg:') || !/\.(ts|mjs|cjs)$/.test(e.to) || e.to.endsWith('.d.ts') || seen.has(e.to) || matches(e.to, cut)) continue
      seen.add(e.to)
      todo.push(e.to)
    }
  }
  return out
}

export const isNodeBuiltin = (pkg: string): boolean => isBuiltin(pkg) || isBuiltin(`node:${pkg}`)
