import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** scripts/image-deps.mjs, on folders as the Dockerfile has them: the base image's packages, and ours from the lockfile */
let app: string
const pkg = (dir: string, version: string, dependencies: Record<string, string> = {}) => {
  fs.mkdirSync(path.join(app, dir), { recursive: true })
  fs.writeFileSync(path.join(app, dir, 'package.json'), JSON.stringify({ name: dir.split('node_modules/').pop(), version, main: 'index.js', dependencies }))
  fs.writeFileSync(path.join(app, dir, 'index.js'), `module.exports = { is: ${JSON.stringify(version)}, needs: { ${Object.keys(dependencies).map(d => `${JSON.stringify(d)}: require(${JSON.stringify(d)})`).join(', ')} } }`)
}
/** What code in this folder gets for that name */
const got = (from: string, name: string) => JSON.parse(execFileSync(process.execPath, ['-e', `process.stdout.write(JSON.stringify(require(${JSON.stringify(name)})))`], { cwd: path.join(app, from), encoding: 'utf8' }))
const run = () => execFileSync(process.execPath, [path.resolve('scripts/image-deps.mjs'), app], { encoding: 'utf8', stdio: 'pipe' })

beforeEach(() => {
  app = fs.mkdtempSync(path.join(os.tmpdir(), 'image-deps-'))
  fs.mkdirSync(path.join(app, 'services'))
  // The base image: pm2 needs an old croner, and docker (which we have too) a loader
  pkg('node_modules/pm2', '7.0.0', { croner: '4.1.97', '@grpc/loader': '0.7.0' })
  pkg('node_modules/croner', '4.1.97')
  pkg('node_modules/@grpc/loader', '0.7.0', { long: '5' })
  pkg('node_modules/long', '5.0.0')
  // Ours
  fs.mkdirSync(path.join(app, 'p9m'))
  fs.writeFileSync(path.join(app, 'p9m/package.json'), JSON.stringify({ dependencies: { croner: '^11', '@grpc/loader': '^0.8', forge: '^1' } }))
  pkg('p9m/node_modules/croner', '11.1.0')
  pkg('p9m/node_modules/@grpc/loader', '0.8.1', { long: '5' })
  pkg('p9m/node_modules/long', '5.3.2')
  pkg('p9m/node_modules/forge', '1.4.5')
})
afterEach(() => fs.rmSync(app, { recursive: true, force: true }))

describe("the image's packages", () => {
  it("our code gets the lockfile's versions, with what those need from there too", () => {
    run()
    expect(got('services', 'croner').is).toBe('11.1.0')
    expect(got('services', 'forge').is).toBe('1.4.5')
    expect(got('services', '@grpc/loader')).toEqual({ is: '0.8.1', needs: { long: { is: '5.3.2', needs: {} } } })
  })

  it("the base image's programs keep the versions they came with", () => {
    run()
    expect(got('services', 'pm2')).toEqual({ is: '7.0.0', needs: { croner: { is: '4.1.97', needs: {} }, '@grpc/loader': { is: '0.7.0', needs: { long: { is: '5.0.0', needs: {} } } } } })
  })

  it('a package of ours that is not installed stops the build', () => {
    fs.rmSync(path.join(app, 'p9m/node_modules/forge'), { recursive: true })
    expect(run).toThrow(/forge/)
  })
})

describe('the Dockerfile', () => {
  const dockerfile = fs.readFileSync('Dockerfile', 'utf8')
  it('installs from package-lock.json only', () => {
    expect(dockerfile).toMatch(/^COPY package\.json package-lock\.json \.\/p9m\/\r?$/m)
    expect(dockerfile).toMatch(/npm ci --omit=dev --ignore-scripts /)
    expect(dockerfile).not.toMatch(/^[^#]*npm (install|i|add) /m)
  })
  it('names the base image by its digest', () => {
    expect(dockerfile).toMatch(/^FROM ghcr\.io\/csakaszamok\/rododentron:[\d.]+@sha256:[0-9a-f]{64} AS base\r?$/m)
    // Every stage is of that one
    expect([...dockerfile.matchAll(/^FROM (\S+)/gm)].map(m => m[1]).slice(1)).toEqual(['base', 'base'])
  })
  // services/local/setup.ts writes an install from these (/app/assets/release)
  it('carries the files of its own release that a local install is made of, and no other left out file is let in', () => {
    const release = [...dockerfile.matchAll(/^COPY (.+) \.\/assets\/release\/(\S*)\r?$/gm)]
      .flatMap(m => m[1].split(' ').map(from => m[2] ? `${from} as ${m[2]}` : from))
    expect(release.sort()).toEqual(['.env.example as env.example', 'docker-compose.desktop.yml', 'docker-compose.local.yml', 'docker-compose.yml', 'scripts/install-gvisor.sh'])
    const lines = fs.readFileSync('.dockerignore', 'utf8').split(/\r?\n/)
    const back = lines.filter(l => l.startsWith('!'))
    expect(back.sort()).toEqual(['!.env.example', '!docker-compose.desktop.yml', '!docker-compose.local.yml', '!docker-compose.yml'])
    // A later line wins: each comes after what leaves it out
    for (const l of back) expect(lines.indexOf(l), l).toBeGreaterThan(Math.max(lines.indexOf('**/.env.*'), lines.indexOf('docker-compose*.yml')))
  })
  it("the build is sent no secret, and everything the Dockerfile copies", () => {
    const ignored = fs.readFileSync('.dockerignore', 'utf8').split(/\r?\n/).filter(l => l && !l.startsWith('#'))
    expect(ignored).toEqual(expect.arrayContaining(['**/.env', '**/.env.*', 'backup', 'certs', 'data', '.claude', '.codex', '**/.p9m', '.superpowers']))
    const copied = [...dockerfile.matchAll(/^COPY (?!--from)(.+?)\r?$/gm)].flatMap(m => m[1].split(' ').slice(0, -1))
    expect(copied.length).toBeGreaterThan(20)
    // The patterns without a slash or star are names at the top, the others are files that are never copied
    for (const c of copied) {
      expect(fs.existsSync(c), c).toBe(true)
      expect(ignored, c).not.toContain(c.split('/')[0])
      if (c !== '.env.example') expect(c).not.toMatch(/\.md$|\.env|\.p9m/)
    }
  })
})
