import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// scripts/check-release-branch.sh in a clone of a small repository
const script = path.join(__dirname, '../scripts/check-release-branch.sh')
const top = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-branch-'))
const origin = path.join(top, 'origin'), clone = path.join(top, 'clone')
// None of the machine's own git settings
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x.test', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x.test' }
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: 'pipe' }).trim()
const at: Record<string, string> = {}
const commit = (name: string) => { git(origin, 'commit', '-q', '--allow-empty', '-m', name); at[name] = git(origin, 'rev-parse', 'HEAD') }
function check(name: string, tag: string, cwd = clone) {
  git(cwd, 'checkout', '-q', '--detach', at[name])
  const r = spawnSync('bash', [script, tag], { cwd, env, encoding: 'utf8' })
  return r.status === 0 ? 'ok' : r.stderr
}

beforeAll(() => {
  fs.mkdirSync(origin)
  git(origin, 'init', '-q', '-b', 'main')
  commit('first'); commit('main')
  for (const [branch, from] of [['release/0.25', 'first'], ['release/0.26', 'main'], ['release/0.2', 'first'], ['release/0.29', 'main'], ['feat/x', 'main'], ['away', 'main']]) {
    git(origin, 'checkout', '-q', '-b', branch, at[from])
    commit(branch)
  }
  // On no branch, only under a tag
  git(origin, 'tag', 'v0.26.9'); git(origin, 'checkout', '-q', 'main'); git(origin, 'branch', '-q', '-D', 'away')
  git(top, 'clone', '-q', origin, 'clone')
})
afterAll(() => fs.rmSync(top, { recursive: true, force: true }))

describe('check-release-branch.sh', () => {
  it.each([
    ['main', 'v0.26.0'], ['first', 'v0.26.0'], ['release/0.26', 'v0.26.1'], ['release/0.25', 'v0.25.2'], ['release/0.29', 'v0.29.0-preview'],
    // A series with no branch of its own yet
    ['main', 'v0.27.0'],
  ])('a commit of %s as %s: accepted', (name, tag) => { expect(check(name, tag)).toBe('ok') })

  it.each([
    ['feat/x', 'v0.26.1'], ['release/0.25', 'v0.26.1'], ['release/0.26', 'v0.25.2'], ['release/0.25', 'v0.2.5'], ['away', 'v0.26.9'], ['release/0.26', 'v0.27.0'],
  ])('a commit of %s as %s: refused, and says where it has to be', (name, tag) => {
    const said = check(name, tag)
    expect(said).toContain(`${tag}: its commit ${at[name]} is neither on main nor on release/${tag.split('.').slice(0, 2).join('.').slice(1)}`)
  })

  it.each(['v0.26', 'v0.26.0-rc.1', '0.26.0', 'main', ''])('%j is no release tag: refused', tag => { expect(check('main', tag)).toContain('vX.Y.Z') })
  it.each([['v0.29.0', 'v0.29.0-preview'], ['v0.30.0-preview', 'v0.30.0'], ['v1.1.0', 'v1.1.0-preview']])('%s: refused, it has to be %s', (tag, right) => {
    expect(check('main', tag)).toMatch(new RegExp(`its tag is ${right.replaceAll('.', '\\.')}\\n`))
  })

  it('the branch as it is now, not as it was at the clone', () => {
    git(origin, 'checkout', '-q', 'release/0.26'); commit('later')
    git(clone, 'fetch', '-q', 'origin', at.later)
    expect(check('later', 'v0.26.2')).toBe('ok')
    // Gone since: what the clone still remembers does not count
    git(origin, 'checkout', '-q', 'main'); git(origin, 'branch', '-q', '-D', 'release/0.2')
    expect(check('release/0.2', 'v0.2.5')).toContain('neither on main nor on release/0.2')
  })

  it('without the whole history, or without an answer from the repository, nothing is accepted', () => {
    git(top, 'clone', '-q', '--depth', '1', `file://${origin}`, 'shallow')
    expect(check('main', 'v0.26.0', path.join(top, 'shallow'))).toContain('fetch-depth: 0')
    git(clone, 'remote', 'set-url', 'origin', path.join(top, 'nowhere'))
    expect(check('main', 'v0.26.0')).not.toBe('ok')
  })
})
