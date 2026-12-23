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
  const docker = `docker() { case "$*" in "inspect "*) echo A=b; printf '${webEnv}\\n';; ${Object.entries(services).map(([s, is]) => `*" -${is === 'running' ? '' : 'a'}"*"q "*"service=${s}") echo id;;`).join(' ')} esac; }`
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
  const LOGIN = 'P9M_LOGIN_SOCKET=/run/p9m-login/login.sock'
  it('with p9m-login and without p9m-inner: named', () => {
    const out = ofServices({ p9m: 'created', 'p9m-executor': 'created', 'p9m-login': 'created' }, LOGIN)
    expect(out).toContain('INSECURE docker-compose.yml without p9m-inner: ')
    expect(out).not.toContain('without p9m-login')
  })
  it("this release's: nothing, also while it is stopped", () => {
    for (const is of ['running', 'created'] as const) expect(ofServices({ p9m: is, 'p9m-executor': is, 'p9m-login': is, 'p9m-inner': is }, `${LOGIN}\nP9M_INNER_CARRY=/run/p9m-inner-carry/carry.sock`), is).not.toContain('INSECURE')
  })
  it('no Purgatorium here: not a word', () => { expect(ofServices({})).toBe('') })
})

describe('check-host.sh: a kernel without CPU quotas', () => {
  const quota = (says: string) => {
    const part = /^ {2}# p9m-inner has "cpus"[^]*?^ {2}fi\n/m.exec(script)![0]
    return execFileSync('bash', ['-c', `set -uo pipefail\nfail() { printf '%s' "$1"; }\ndocker() { ${says}; }\n${part}`], { encoding: 'utf8' })
  }
  it('named, since p9m-inner cannot be made there', () => { expect(quota('echo false')).toContain('CONFIG_CFS_BANDWIDTH') })
  it('one that has them, or a Docker that does not say: nothing', () => { expect([quota('echo true'), quota('return 1')]).toEqual(['', '']) })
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
