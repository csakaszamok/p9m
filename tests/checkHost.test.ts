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

/** What it says of the Docker and Compose versions; '' for one that does not answer */
function ofDocker(engine: string, api: string, compose = '2.39.1'): string {
  const part = /^ {2}docker_ok=true\n([^]*?)^fi\n/m.exec(script)![1]
  const ge = /^version_ge\(\).*\n/m.exec(script)![0]
  const say = ['ok', 'warn', 'fail'].map(f => `${f}() { echo "${f} $1"; }`).join('\n')
  const dk = `dk() { case "$*" in *Server.Version*) echo '${engine}';; *Server.APIVersion*) echo '${api}';; "compose version"*) ${compose ? `echo '${compose}'` : 'return 1'};; esac; }`
  return execFileSync('bash', ['-c', `set -uo pipefail\n${say}\n${ge}${dk}\n${part}`], { encoding: 'utf8' })
}

describe('check-host.sh: Docker 26 and Compose 2.26', () => {
  it.each([['25.0.5', '1.44'], ['24.0.7', '1.43'], ['dev', '1.44'], ['25.0.5', '']])('Docker Engine %j, API %j: fails', (engine, api) => {
    expect(ofDocker(engine, api)).toMatch(/^fail Docker Engine/m)
  })
  it.each([['26.0.2', '1.45'], ['26.1.4-ce', '1.45'], ['27.0.0-rc.1', '1.46'], ['29.1.0', '1.52'], ['dev', '1.45'], ['', '1.48'], ['0.0.0-20251201', '1.52'], ['26.1.4-ce', '']])('Docker Engine %j, API %j: fine', (engine, api) => {
    expect(ofDocker(engine, api)).toMatch(/^ok Docker Engine[^]*^ok Docker Compose/m)
  })
  it.each(['26.0.0', '26.0.1', '26.0.0-ce'])('Docker Engine %s: a warning, an open docker exec can hang there', engine => {
    expect(ofDocker(engine, '1.45')).toMatch(/^warn Docker Engine/m)
  })
  it.each([['dev', ''], ['', ''], ['0.0.0-dev', '']])('Docker Engine %j, API %j: cannot be told, a warning', (engine, api) => {
    expect(ofDocker(engine, api)).toMatch(/^warn Docker Engine/m)
  })
  it.each([['2.25.0', 'fail'], ['v2.17.3', 'fail'], ['2.26.0', 'ok'], ['v2.29.1-desktop.1', 'ok'], ['5.8.1', 'ok'], ['dev', 'warn']])('Compose %s: %s', (compose, is) => {
    expect(ofDocker('29.1.0', '1.52', compose)).toMatch(new RegExp(`^${is} Docker Compose`, 'm'))
  })
  it('no compose plugin: fails', () => { expect(ofDocker('29.1.0', '1.52', '')).toMatch(/^fail the docker compose plugin/m) })
})

describe('the image: its Compose', () => {
  const step = /^RUN (v=\$\(docker compose version --short\)[^]*?[^\\])\n/m.exec(fs.readFileSync(path.join(__dirname, '..', 'Dockerfile'), 'utf8').replace(/\r\n/g, '\n'))?.[1] ?? ''
  const builds = (says: string) => { try { execFileSync('sh', ['-c', `docker() { ${says}; }\n${step.replace(/\\\n/g, '')}`], { stdio: 'pipe' }); return true } catch { return false } }
  it.each([['echo 2.26.0', true], ['echo v2.26.0', true], ['echo 5.8.1', true], ['echo 2.25.0', false], ['echo 2.9.0', false], ['echo', false], ['return 1', false]])('%s: the build goes on: %s', (says, goesOn) => {
    expect(step).not.toBe('')
    expect(builds(says)).toBe(goesOn)
  })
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
