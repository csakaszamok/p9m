// While the image is built (Dockerfile): node image-deps.mjs /app
// /app/node_modules is the base image's: its programs (pm2, tsx) and the MCP SDK. `npm ci` there would delete it, so
// Purgatorium's packages are installed from its own package-lock.json in /app/p9m. This makes our code get those: each
// dependency of p9m/package.json becomes a link in /app/node_modules, and Node looks for what that one needs beside
// the folder the link leads to, so all of it is the lockfile's. A base package that used the version a link takes the
// place of gets a copy of its own first (pm2 needs an older croner).
import fs from 'node:fs'
import path from 'node:path'

const app = path.resolve(process.argv[2] ?? '/app')
const top = path.join(app, 'node_modules'), ours = path.join(app, 'p9m', 'node_modules')
const read = dir => JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
const names = Object.keys(read(path.join(app, 'p9m')).dependencies)

for (const n of names) if (!fs.existsSync(path.join(ours, n, 'package.json'))) throw new Error(`${n} is not installed in ${ours}`)

/** Every package folder under a node_modules, those inside another package too */
function packages(modules) {
  if (!fs.existsSync(modules)) return []
  return fs.readdirSync(modules, { withFileTypes: true }).filter(e => e.isDirectory() && !e.name.startsWith('.')).flatMap(e => {
    const dir = path.join(modules, e.name)
    if (e.name.startsWith('@')) return packages(dir)
    return [...(fs.existsSync(path.join(dir, 'package.json')) ? [dir] : []), ...packages(path.join(dir, 'node_modules'))]
  })
}

/** The folder Node finds for a name asked for in this one */
function found(dir, name) {
  for (let d = dir; ; d = path.dirname(d)) {
    const at = path.join(d, 'node_modules', name)
    if (path.basename(d) !== 'node_modules' && fs.existsSync(at)) return at
    if (d === app) return null
  }
}

const replaced = new Set(names.map(n => path.join(top, n)))
// Again until nothing is copied: a copy may need another package that is replaced
for (let copied = true; copied;) {
  copied = false
  for (const dir of packages(top)) {
    if (replaced.has(dir)) continue
    const p = read(dir)
    for (const n of Object.keys({ ...p.dependencies, ...p.optionalDependencies, ...p.peerDependencies })) {
      const at = found(dir, n)
      if (!at || !replaced.has(at)) continue
      fs.cpSync(at, path.join(dir, 'node_modules', n), { recursive: true })
      console.log(`${path.relative(top, dir)} keeps ${n} ${read(at).version}`)
      copied = true
    }
  }
}

for (const n of names) {
  const link = path.join(top, n)
  fs.rmSync(link, { recursive: true, force: true })
  fs.mkdirSync(path.dirname(link), { recursive: true })
  fs.symlinkSync(path.relative(path.dirname(link), path.join(ours, n)), link)
  console.log(`${n} ${read(link).version}`)
}
