import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// scripts/release-state.sh with a gh and a git that say what GitHub would
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-release-'))
const script = path.join(__dirname, '../scripts/release-state.sh')

beforeAll(() => {
  fs.writeFileSync(path.join(dir, 'gh'), '#!/bin/sh\n[ -z "$GH_FAILS" ] || { echo "$GH_FAILS" >&2; exit 1; }\necho "$GH_DRAFT"\n', { mode: 0o755 })
  fs.writeFileSync(path.join(dir, 'git'), '#!/bin/sh\nfor t in $TAGS; do printf "0123\\trefs/tags/%s\\n" "$t"; done\n', { mode: 0o755 })
})
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))

const NONE = { GH_FAILS: 'release not found' }
const TAGS = 'v0.9.0 v0.10.0 v0.10.1 v0.10.2-rc1 v0.2.10 v0.2.9 v0.20.0 v0.28.0 v0.28.1 v0.29.0-preview v0.29.1-preview v0.29.7'
function state(args: string[], env: Record<string, string>) {
  const r = spawnSync('bash', [script, ...args], { encoding: 'utf8', env: { ...process.env, DRY_RUN: '', TAGS, PATH: `${dir}:${process.env.PATH}`, ...env } })
  return r.status === 0 ? Object.fromEntries(r.stdout.trim().split('\n').map(l => l.split('='))) : r.stderr
}

describe('release-state.sh', () => {
  it.each([
    // The newest final one: the previews after it do not count, nor a tag without its suffix (v0.29.7)
    ['v0.28.1', '0.28.1 0.28 latest', 'true'],
    ['v0.28.0', '0.28.0', 'false'],
    ['v0.20.0', '0.20.0 0.20', 'false'],
    // A preview, the newest of its series too, has its own version alone
    ['v0.29.1-preview', '0.29.1-preview', 'false'],
    ['v0.10.1', '0.10.1 0.10', 'false'],
    // Run again after a newer one of its series came out: neither 0.10 nor latest goes back
    ['v0.10.0', '0.10.0', 'false'],
    ['v0.2.10', '0.2.10 0.2', 'false'],
  ])('%s gets the tags %s', (tag, tags, latest) => {
    expect(state([tag], NONE)).toEqual({ released: 'false', is_latest: latest, image_tags: tags })
  })

  it('stops for a release that is out; a draft is not', () => {
    expect(state(['v0.20.0'], { GH_DRAFT: 'false' })).toMatchObject({ released: 'true' })
    expect(state(['v0.20.0', '--unreleased'], { GH_DRAFT: 'false' })).toContain('v0.20.0 is out already')
    expect(state(['v0.20.0', '--unreleased'], { GH_DRAFT: 'true' })).toMatchObject({ released: 'false' })
  })

  it('stops when GitHub does not answer, or has no such tag', () => {
    expect(state(['v0.20.0'], { GH_FAILS: 'HTTP 502' })).toContain('HTTP 502')
    expect(state(['v0.30.0'], NONE)).toContain('no tag v0.30.0')
    expect(state(['main'], NONE)).toContain('not a release')
    // An odd one is always a preview, an even one never
    for (const tag of ['v0.29.0', 'v0.28.1-preview']) expect(state([tag], NONE), tag).toContain('so its tag is')
  })

  it('a dry run asks nobody and moves no other tag', () => {
    expect(state(['v0.30.0', '--unreleased'], { DRY_RUN: 'true', GH_FAILS: 'asked' })).toEqual({ released: 'false', is_latest: 'false', image_tags: '0.30.0' })
  })
})
