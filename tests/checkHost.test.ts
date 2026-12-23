import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** check-host.sh's own reading of .env, run in bash. The rest of the script looks at a real host: tests/old-compose.sh */
const script = fs.readFileSync(path.join(__dirname, '..', 'check-host.sh'), 'utf8').replace(/\r\n/g, '\n')

/** What it says of WEB_USER with this line in .env; '' when nothing */
function said(line: string): string {
  const reads = /^env_get\(\).*\n[^]*?(?=^has\(\))/m.exec(script)![0]
  const check = /^ {2}web_user=[^]*?^ {2}esac\n/m.exec(script)![0]
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-host-'))
  fs.writeFileSync(path.join(dir, '.env'), `A=1\n${line}\n`)
  return execFileSync('bash', ['-c', `set -uo pipefail\nfail() { printf '%s' "$1"; }\n${reads}${check}`], { cwd: dir, encoding: 'utf8' })
}

/** What it says of a docker-compose.yml by the project's containers: service → running, or only made (its one-shots failed) */
function ofServices(services: Record<string, 'running' | 'created'>, webEnv = ''): string {
  const part = /^ {4}# 0\.24\.0: the executor[^]*?^ {4}fi\n/m.exec(script)![0]
  const docker = `docker() { case "$*" in "inspect "*) echo A=b; echo "${webEnv}";; ${Object.entries(services).map(([s, is]) => `*" -${is === 'running' ? '' : 'a'}"*"q "*"service=${s}") echo id;;`).join(' ')} esac; }`
  return execFileSync('bash', ['-c', `set -uo pipefail\ninsecure() { echo "INSECURE $1"; }\nok() { echo "ok $1"; }\n${docker}\n${part}`], { encoding: 'utf8' })
}

describe('check-host.sh: a docker-compose.yml from an older release', () => {
  it('without p9m-login: named, also when nothing of it starts', () => {
    for (const p9m of ['running', 'created'] as const) {
      const out = ofServices({ p9m, 'p9m-executor': p9m })
      expect(out, p9m).toContain('INSECURE docker-compose.yml without p9m-login: ')
      expect(out, p9m).not.toContain('without p9m-executor')
    }
  })
  it('without p9m-executor: named', () => {
    expect(ofServices({ p9m: 'created' })).toContain('INSECURE docker-compose.yml without p9m-executor: ')
  })
  it('a p9m-login container left over from another file does not hide it', () => {
    expect(ofServices({ p9m: 'created', 'p9m-executor': 'created', 'p9m-login': 'created' })).toContain('INSECURE docker-compose.yml without p9m-login: ')
  })
  it("this release's: nothing, also while it is stopped", () => {
    for (const is of ['running', 'created'] as const) expect(ofServices({ p9m: is, 'p9m-executor': is, 'p9m-login': is }, 'P9M_LOGIN_SOCKET=/run/p9m-login/login.sock'), is).not.toContain('INSECURE')
  })
  it('no Purgatorium here: not a word', () => { expect(ofServices({})).toBe('') })
})

describe('check-host.sh: WEB_USER as docker compose reads it', () => {
  it.each(['', 'WEB_USER=', 'WEB_USER=10001:10001', 'WEB_USER=10001:10001 # the web', 'WEB_USER="10001:10001" # the web', "WEB_USER='10001:10001'", 'WEB_USER=  10001:10001  ', 'WEB_USER=10001:10001\r', 'WEB_USER=""'])('%j: nothing to say', line => {
    expect(said(line)).toBe('')
  })
  // The last two are values of their own for compose too, which Purgatorium then refuses
  it.each([['WEB_USER=0:0', '0:0'], ['WEB_USER="0:0" # root', '0:0'], ["WEB_USER='0:0'", '0:0'], ['WEB_USER=0:0 # root', '0:0'], ['WEB_USER=10001:10001#x', '10001:10001#x'], ['WEB_USER="10001:10001 "', '10001:10001 ']])('%j: refused, by its value', (line, value) => {
    expect(said(line)).toContain(`WEB_USER=${value}: Purgatorium 0.26.0 or later does not start with it`)
  })
})

/** What it says of SANDBOX_PREFIX: .env's line, and the sandboxes there, folder → the name given at the create (null: no such file) */
function ofPrefix(line: string, sandboxes: Record<string, string | null>): string {
  const reads = /^env_get\(\).*\n[^]*?(?=^has\(\))/m.exec(script)![0]
  const part = /^ {2}prefix=[^]*?^ {2}fi\n/m.exec(script)![0]
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-host-'))
  fs.writeFileSync(path.join(dir, '.env'), `A=1\n${line}\n`)
  for (const [name, given] of Object.entries(sandboxes)) {
    const d = path.join(dir, 'opt/sandboxes/alice@example.com', name)
    fs.mkdirSync(d, { recursive: true })
    if (!name.endsWith('-half')) fs.writeFileSync(path.join(d, 'docker-compose.yml'), '')
    if (given !== null) fs.writeFileSync(path.join(d, 'instance-name'), given)
  }
  try { return execFileSync('bash', ['-c', `set -uo pipefail\nfail() { echo "FAIL $1 -> $2"; }\n${reads}${part}`], { cwd: dir, encoding: 'utf8' }) } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}

describe('check-host.sh: SANDBOX_PREFIX, as services/otherPrefix.ts', () => {
  it.each([
    ['', {}], ['SANDBOX_PREFIX=team', {}], ['', { 'p9m-a': 'a', 'p9m-old': null }], ['SANDBOX_PREFIX=', { 'p9m-a': 'a' }],
    ['SANDBOX_PREFIX="team" # ours', { 'team-a': 'a\n' }], ['SANDBOX_PREFIX=p9m-team', { 'p9m-team-x': 'x' }], ['', { 'p9m-team-x': 'team-x' }],
    // No compose file: not a sandbox
    ['', { 'team-half': 'half' }],
  ] as [string, Record<string, string | null>][])('%j with %j: nothing to say', (line, sandboxes) => { expect(ofPrefix(line, sandboxes)).toBe('') })
  it.each([
    ['SANDBOX_PREFIX=team', { 'p9m-a': 'a', 'p9m-b': null, 'team-c': 'c' }, 'team', 'p9m-a p9m-b'],
    ['', { 'p9m-a': 'a', 'team-c': 'c' }, 'p9m', 'team-c'],
    ['SANDBOX_PREFIX=p9m', { 'p9m-team-x': 'x' }, 'p9m', 'p9m-team-x'],
  ] as [string, Record<string, string | null>, string, string][])('%j with %j: does not start, and names them', (line, sandboxes, prefix, names) => {
    const out = ofPrefix(line, sandboxes)
    expect(out).toContain(`FAIL SANDBOX_PREFIX is ${prefix}, but these sandboxes were made with another one: ${names}: Purgatorium 0.26.0 or later does not start`)
    expect(out).toContain('in .env')
  })
  it.each(['SANDBOX_PREFIX=Team', 'SANDBOX_PREFIX=-x', 'SANDBOX_PREFIX=a.b'])('%s cannot begin a name', line => { expect(ofPrefix(line, {})).toMatch(/^FAIL SANDBOX_PREFIX=\S+ cannot begin a sandbox's name/) })
})
