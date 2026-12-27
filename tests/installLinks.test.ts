import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// Install commands download the files of one given release, never of whatever is newest at that moment
const root = path.join(__dirname, '..')
const FILES = ['README.md', 'docs/install.md', 'docs/upgrading.md', 'docs/windows-vm.md', 'setup.sh', 'check-host.sh', 'scripts/windows-vm/cloud-init.yaml']
const version = (JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { version: string }).version
const CHECKED = [...FILES, 'docker-compose.yml', 'package.json', 'package-lock.json', 'server.json', 'plugins/p9m/.claude-plugin/plugin.json', 'scripts/check-release-version.sh', 'tests/compose/oidc-provider.yml']

// The line for a computer of one's own, whole: what is copied is run at once
const LINE = `irm https://github.com/csakaszamok/p9m/releases/download/v${version}/install.ps1 | iex`

describe('the install links', () => {
  it.each(['README.md', 'docs/install.md'])("%s has the install line of a computer of one's own", file => {
    expect(fs.readFileSync(path.join(root, file), 'utf8').split(/\r?\n/)).toContain(LINE)
  })

  // Only Windows' launcher is a file of the release
  it.each([...FILES, 'docs/verify.md', 'docs/local-folder.md'])("%s sends nobody to Linux' launcher", file => {
    expect(fs.readFileSync(path.join(root, file), 'utf8')).not.toMatch(/(?<![\w-])install\.sh/)
  })

  it.each(FILES)("%s: this version's files, not the latest", file => {
    const text = fs.readFileSync(path.join(root, file), 'utf8')
    expect(text).not.toContain('releases/latest/download')
    const named = [...text.matchAll(/csakaszamok\/p9m\/releases\/download\/v([^/]+)\//g)].map(m => m[1])
    expect(named.length).toBeGreaterThan(0)
    expect(new Set(named)).toEqual(new Set([version]))
  })

  it('the release check refuses a link to another version, or to the latest, and a lockfile of another version', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-links-'))
    const check = () => { try { execFileSync('bash', ['scripts/check-release-version.sh', `v${version}`], { cwd: dir, stdio: 'pipe' }); return 'ok' } catch (e) { return String((e as { stderr: Buffer }).stderr) } }
    try {
      for (const f of CHECKED) {
        fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true })
        fs.writeFileSync(path.join(dir, f), fs.readFileSync(path.join(root, f), 'utf8').replace(/\r\n/g, '\n'))
      }
      expect(check()).toBe('ok')
      const install = path.join(dir, 'docs/install.md'), good = fs.readFileSync(install, 'utf8')
      for (const bad of ['releases/latest/download/', 'releases/download/v0.1.0/']) {
        fs.writeFileSync(install, good.replace(`releases/download/v${version}/`, bad))
        expect(check(), bad).toContain('docs/install.md')
      }
      fs.writeFileSync(install, good)
      for (const page of ['README.md', 'docs/install.md']) {
        const file = path.join(dir, page), text = fs.readFileSync(file, 'utf8')
        fs.writeFileSync(file, text.replaceAll(LINE, LINE.split(' | ')[0]))
        const said = check()
        expect(said).toContain(page)
        expect(said, page).toContain(LINE)
        fs.writeFileSync(file, text)
      }
      // The sign-in test's provider runs from the release's image too: with an older version there CI finds no image
      const provider = path.join(dir, 'tests/compose/oidc-provider.yml'), image = fs.readFileSync(provider, 'utf8')
      fs.writeFileSync(provider, image.replace(version, '0.1.0'))
      expect(check()).toContain('oidc-provider.yml')
      fs.writeFileSync(provider, image)
      // The lockfile names it twice: at its top, and in the entry of the package itself
      const lock = path.join(dir, 'package-lock.json'), text = fs.readFileSync(lock, 'utf8')
      const [first, second] = [...text.matchAll(/"version": "([^"]+)"/g)]
      expect([first[1], second[1]]).toEqual([version, version])
      for (const m of [first, second]) {
        fs.writeFileSync(lock, `${text.slice(0, m.index)}"version": "0.1.0"${text.slice(m.index + m[0].length)}`)
        expect(check(), String(m.index)).toContain('package-lock.json')
      }
      fs.writeFileSync(lock, text)
      expect(check()).toBe('ok')
    } finally { fs.rmSync(dir, { recursive: true, force: true }) }
  }, 30_000)
})
