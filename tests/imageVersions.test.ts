import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// scripts/check-image-versions.sh in a small repository
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x.test', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x.test' }
let dir: string
const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, env, stdio: 'pipe' })
const put = (files: Record<string, string>) => {
  for (const [f, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), text) }
  git('add', '-A'); git('commit', '-q', '--allow-empty', '-m', 'x')
}
const check = () => { const r = spawnSync('bash', ['scripts/check-image-versions.sh'], { cwd: dir, env, encoding: 'utf8' }); return r.status === 0 ? 'ok' : r.stderr }

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-images-'))
  git('init', '-q', '-b', 'main')
  // From before there was a p9m-workspace
  put({ 'images/egress/VERSION': '0.3.1\n', 'images/egress/a': '1', 'images/gvisor/VERSION': '0.1.0\n' }); git('tag', 'v0.27.0')
  put({ 'images/egress/VERSION': '0.3.2\n', 'images/egress/a': '2', 'images/workspace/VERSION': '0.1.0\n',
    'scripts/check-image-versions.sh': fs.readFileSync(path.join(__dirname, '../scripts/check-image-versions.sh'), 'utf8').replace(/\r\n/g, '\n') })
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

describe('check-image-versions.sh', () => {
  it('a new version, or the files a release had under it: fine', () => {
    expect(check()).toBe('ok')
    git('tag', 'v0.28.0')
    put({ 'other': 'x' })
    expect(check()).toBe('ok')
  })
  it('other files under the version of a release: refused, naming both', () => {
    git('tag', 'v0.28.0')
    put({ 'images/egress/a': '3' })
    expect(check()).toMatch(/images\/egress is not as in v0\.28\.0, .*version 0\.3\.2/)
  })
  it('a fix that takes the number a preview took: refused', () => {
    git('tag', 'v0.28.0'); git('checkout', '-q', '-b', 'preview')
    put({ 'images/egress/VERSION': '0.3.3\n', 'images/egress/a': 'feature' }); git('tag', 'v0.29.0-preview')
    git('checkout', '-q', 'main')
    put({ 'images/egress/VERSION': '0.3.3\n', 'images/egress/a': 'fix' })
    expect(check()).toMatch(/not as in v0\.29\.0-preview/)
    put({ 'images/egress/VERSION': '0.3.4\n' })
    expect(check()).toBe('ok')
  })
  it('a checkout without tags compares nothing: refused', () => {
    git('tag', '-d', 'v0.27.0')
    expect(check()).toContain('fetch-depth: 0')
  })
})
