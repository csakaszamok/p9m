import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { allowedRuntimes, DEFAULT_ALLOWED_RUNTIMES } from '../services/allowedRuntimes'
import { MIN_GVISOR } from '../services/gvisorVersion'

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

/** What it says of the Docker and Compose versions; '' for one that does not answer */
function ofDocker(engine: string, api: string, compose = '2.39.1'): string {
  const part = /^ {2}docker_ok=true\n([^]*?)^fi\n/m.exec(script)![1]
  const ge = /^version_ge\(\).*\n/m.exec(script)![0]
  const say = ['ok', 'warn', 'fail'].map(f => `${f}() { echo "${f} $1"; }`).join('\n')
  const dk = `dk() { case "$*" in *Server.Version*) echo '${engine}';; *Server.APIVersion*) echo '${api}';; "compose version"*) ${compose ? `echo '${compose}'` : 'return 1'};; esac; }`
  return execFileSync('bash', ['-c', `set -uo pipefail\n${say}\n${ge}${dk}\n${part}`], { encoding: 'utf8' })
}

/** What it says of the host's reverse path filtering (net.ipv4.conf.default.rp_filter) with this engine */
function ofFiltering(engine: string, rpFilter: string, inherit = '0'): string {
  const part = /^if \[\[ "\$\{engine:-\}" =~ [^]*?^fi\n/m.exec(script)![0]
  return execFileSync('bash', ['-c', `set -uo pipefail\nwarn() { echo "warn $1"; }\ncat() { echo '${rpFilter}'; }\nengine='${engine}' inherit='${inherit}'\n${part}`], { encoding: 'utf8' })
}

describe('check-host.sh: frps and socat keep a loose reverse path filtering on some engines', () => {
  it.each(['26.0.1', '26.0.2', '26.1.4-ce', 'v26.1.0'])('Docker Engine %s: a warning where the host is loose, and only there', engine => {
    expect(ofFiltering(engine, '2')).toMatch(/^warn Docker Engine .*rp_filter=2/)
    for (const other of ['0', '1', '']) expect(ofFiltering(engine, other), other).toBe('')
    // New namespaces have the kernel's defaults, not the host's
    expect(ofFiltering(engine, '2', '2')).toBe('')
  })
  it.each(['26.0.0', '27.0.1', '28.5.1', '29.1.0', 'dev', ''])('Docker Engine %j: nothing', engine => {
    expect(ofFiltering(engine, '2')).toBe('')
  })
})

describe('check-host.sh: Docker 26 and Compose 2.26', () => {
  it.each([['25.0.5', '1.44'], ['24.0.7', '1.43'], ['dev', '1.44'], ['25.0.5', '']])('Docker Engine %j, API %j: fails', (engine, api) => {
    expect(ofDocker(engine, api)).toMatch(/^fail Docker Engine/m)
  })
  it.each([['26.0.2', '1.45'], ['26.0.10', '1.45'], ['26.1.0', '1.45'], ['26.1.4-ce', '1.45'], ['27.0.0-rc.1', '1.46'], ['29.1.0', '1.52'], ['26.1', '1.45'], ['25.0.13', '1.45'], ['dev', '1.46'], ['', '1.48'], ['0.0.0-20251201', '1.52'], ['26.0', '1.46'], ['26.1.4-ce', '']])('Docker Engine %j, API %j: fine', (engine, api) => {
    expect(ofDocker(engine, api)).toMatch(/^ok Docker Engine[^]*^ok Docker Compose/m)
  })
  it.each(['26.0.0', '26.0.1', 'v26.0.1', '26.0.0-ce'])('Docker Engine %s: fails, an open docker exec can hang there', engine => {
    for (const api of ['1.45', '']) expect(ofDocker(engine, api)).toMatch(/^fail Docker Engine .*needs Docker Engine 26\.0\.2 .*a docker exec open in it hangs/m)
  })
  it.each([['dev', '1.45'], ['', '1.45'], ['0.0.0-20251201', '1.45'], ['26.0', '1.45'], ['26', '1.45'], ['v26.0-ce', '1.45'], ['26.0', '']])('Docker Engine %j, API %j: may be 26.0.0 or 26.0.1, a warning', (engine, api) => {
    expect(ofDocker(engine, api)).toMatch(/^warn Docker Engine .*26\.0\.0 and 26\.0\.1 are not supported.*does not say which it is/m)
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

describe('the image: its docker CLI', () => {
  const step = /^RUN (v=\$\(docker --version\)[^]*?[^\\])\n/m.exec(fs.readFileSync(path.join(__dirname, '..', 'Dockerfile'), 'utf8').replace(/\r\n/g, '\n'))?.[1] ?? ''
  const builds = (says: string) => { try { execFileSync('sh', ['-c', `docker() { ${says}; }\n${step.replace(/\\\n/g, '')}`], { stdio: 'pipe' }); return true } catch { return false } }
  it.each([['echo Docker version 26.0.0, build 2ae903e', true], ['echo Docker version 28.3.3, build 980b856', true], ['echo Docker version 25.0.5, build 5dc9bcc', false], ['echo', false], ['return 1', false]])('%s: it knows volume-subpath, and the build goes on: %s', (says, goesOn) => {
    expect(step).not.toBe('')
    expect(builds(says)).toBe(goesOn)
  })
})

describe('check-host.sh: a kernel with IPv6 switched off whole (ipv6.disable=1)', () => {
  const says = (folders: string[]) => {
    const part = /^# With ipv6\.disable=1[^]*?^fi\n/m.exec(script)![0]
    const net = fs.mkdtempSync(path.join(os.tmpdir(), 'check-host-net-'))
    for (const f of folders) fs.mkdirSync(path.join(net, f))
    try { return execFileSync('bash', ['-c', `set -uo pipefail\nwarn() { echo "warn $1 / $2"; }\n${part.replaceAll('/proc/sys/net', net)}`], { encoding: 'utf8' }) } finally { fs.rmSync(net, { recursive: true, force: true }) }
  }
  it('named, with the setting that does the same', () => { expect(says(['ipv4'])).toMatch(/^warn .*\(ipv6\.disable=1, or its module is not loaded\).*net\.ipv6\.conf\.all\.disable_ipv6=1.*modprobe ipv6/) })
  it('a kernel that has it, on or off: not a word', () => { expect(says(['ipv4', 'ipv6'])).toBe('') })
})

describe('check-host.sh: a kernel without CPU quotas', () => {
  const quota = (says: string) => {
    const part = /^ {2}# p9m-inner has "cpus"[^]*?^ {2}fi\n/m.exec(script)![0]
    return execFileSync('bash', ['-c', `set -uo pipefail\nfail() { printf '%s' "$1"; }\ndocker() { ${says}; }\n${part}`], { encoding: 'utf8' })
  }
  it('named, since p9m-inner cannot be made there', () => { expect(quota('echo false')).toContain('CONFIG_CFS_BANDWIDTH') })
  it('one that has them, or a Docker that does not say: nothing', () => { expect([quota('echo true'), quota('return 1')]).toEqual(['', '']) })
})

/** What it says of the data in a folder with these files; `release`: its own version */
function ofData(release: string, files: Record<string, string | null>, before = '', user?: string): string {
  const part = /^# The version the data in[^]*?(?=^section )/m.exec(script)![0].replace(/releases\/download\/v[^/]+\//, `releases/download/v${release}/`)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-host-'))
  for (const [f, text] of Object.entries(files)) {
    if (text === null) { fs.mkdirSync(path.join(dir, f), { recursive: true }); continue }
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), text)
  }
  const run = (script: string) => {
    if (!user) return execFileSync('bash', ['-c', script], { cwd: dir, encoding: 'utf8' })
    fs.chmodSync(dir, 0o755); fs.chmodSync(path.join(dir, 'data/executor'), 0o700)
    return execFileSync('runuser', ['-u', user, '--', 'bash', '-c', script], { cwd: dir, encoding: 'utf8' })
  }
  try { return run(`set -uo pipefail\nfail() { echo "FAIL $1 $2"; }\nok() { echo "ok $1"; }\nwarn() { echo "WARN $1 $2"; }\nsection() { :; }\n${/^version_ge\(\).*$/m.exec(script)![0]}\ndocker_ok=false\n${before}\n${part}`) } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}

describe('check-host.sh: one minor version at a time, as services/versionStep.ts', () => {
  const ran = { 'data/registry-auth.crt': 'x' }
  const from25 = { ...ran, 'data/executor/copies': null, 'data/executor/exports': null }
  const record = (version: string) => ({ ...from25, 'data/executor/version.json': JSON.stringify({ version }) })
  it('a new install, or a folder without data: not a word', () => {
    expect([ofData('0.26.0', {}), ofData('0.26.0', { 'data/executor': null })]).toEqual(['', ''])
  })
  it('data from before 0.25: refused, naming 0.25', () => {
    for (const files of [ran, { ...ran, 'data/executor/copies': null }]) expect(ofData('0.26.0', files)).toMatch(/^FAIL data\/ is from a Purgatorium before 0\.25\.0.*newest 0\.25 .*releases\?q=0\.25/)
    expect(ofData('0.26.0', ran)).toContain('through each minor version')
  })
  it('data/executor where the container has it, when it is not here', () => {
    const at = fs.mkdtempSync(path.join(os.tmpdir(), 'check-host-ex-'))
    fs.writeFileSync(path.join(at, 'version.json'), '{"version":"0.26.1"}')
    const docker = `docker_ok=true; docker() { case "$1" in ps) echo id;; inspect) echo "${at.replaceAll('\\', '/')}";; esac; }`
    expect(ofData('0.27.0', ran, docker)).toBe('')
    expect(ofData('0.29.0', ran, docker)).toContain('newest 0.27 ')
  })
  const elsewhere = `docker_ok=true; docker() { case "$1" in ps) echo id;; inspect) echo /run/desktop/mnt/host/c/p9m/data/executor;; esac; }`
  it('the container names a folder that is not on this machine (Docker Desktop, a remote Docker): the one here counts', () => {
    expect(ofData('0.26.0', from25, elsewhere)).toBe('')
    expect(ofData('0.29.0', record('0.26.1'), elsewhere)).toContain('newest 0.27 ')
    expect(ofData('0.26.0', { ...ran, 'data/executor/audit': null }, elsewhere)).toContain('FAIL data/ is from a Purgatorium before 0.25.0')
  })
  it('neither is to be seen, or data/executor is a link to nowhere: not checked, never a failure', () => {
    const unknown = /^WARN data\/executor cannot be read: not checked/
    expect(ofData('0.26.0', ran, elsewhere)).toMatch(unknown)
    for (const docker of ['', elsewhere]) expect(ofData('0.26.0', ran, `${docker}\nmkdir -p data; ln -s /nowhere/at-all data/executor`)).toMatch(unknown)
  })
  it.runIf(process.getuid?.() === 0)('files that cannot be read: says that it could not check, and how', () => {
    expect(ofData('0.26.0', from25, '', 'nobody')).toMatch(/^WARN .*sudo bash check-host\.sh/)
  })
  it.each([['0.26.0', from25, ''], ['0.27.0', from25, '0.26'], ['0.27.0', record('0.26.1'), ''], ['0.28.0', record('0.26.1'), '0.27'],
    // The odd ones from 0.29 on are previews, which may be passed over
    ['0.30.0', record('0.28.0'), ''], ['0.29.0-preview', record('0.28.1'), ''], ['0.30.0', record('0.29.2-preview'), ''], ['1.2.0', record('1.0.0'), ''],
    ['0.32.0', record('0.28.0'), '0.30'], ['0.31.0-preview', record('0.29.2-preview'), '0.30'], ['0.29.0-preview', record('0.27.0'), '0.28'],
    ['1.0.0', record('0.30.0'), ''], ['1.1.0', record('0.30.0'), '1.0'], ['0.28.0', record('dev'), '']] as const)(
    "%s's, data %j: names %j", (release, files, first) => {
      const out = ofData(release, files as Record<string, string | null>)
      if (first) expect(out).toContain(`newest ${first} `)
      else expect(out).not.toContain('FAIL')
    })
  it.each([['0.26.0', '0.28.0'], ['0.26.3', '0.26.4'], ['0.26.9', '0.26.10'], ['0.30.0', '1.0.0'], ['0.28.4', '0.29.0-preview'], ['0.29.0-preview', '0.29.1-preview']])("%s's on data of %s: refused, there is no way back", (release, was) => {
    expect(ofData(release, record(was))).toMatch(new RegExp(`^FAIL data/ is from Purgatorium ${was}: ${release} does not start with it, .*no way back`))
  })
  it.each([['0.26.4', '0.26.4'], ['0.26.4', '0.26.3'], ['0.26.0', '0.26.0-rc.1'], ['0.29.1-preview', '0.29.0-preview'], ['0.29.1-preview', '0.29.1-preview']])("%s's on data of %s: not a word", (release, was) => { expect(ofData(release, record(was))).toBe('') })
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

/** What it says of the runtime files, name → text; more: other files of the install folder */
function ofRuntimes(files: Record<string, string>): string {
  const part = /^ {2}while read -r dir; do\n[^]*?^ {2}done < <.*\n/m.exec(script)![0]
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-host-'))
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
    fs.writeFileSync(path.join(dir, rel), text)
  }
  try { return execFileSync('bash', ['-c', `set -uo pipefail\nwarn() { echo "WARN $1 -> $2"; }\n${part}`], { cwd: dir, encoding: 'utf8' }) } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}

describe('check-host.sh: a runtime file from before 0.26, as services/runtimeLoader.ts', () => {
  const OLD = 'x:\n  - "${sandbox_dir}/inner:/inner:ro"\n'
  it('is named with what to do, one of the user\'s own and a shipped one', () => {
    const out = ofRuntimes({ 'runtimes/mine.yaml': OLD, 'runtimes/sysbox.yaml': OLD, 'runtimes/older.yaml': '- "${host_users_dir}/${name}/inner:/inner"\n' })
    expect(out).toMatch(/^WARN runtimes\/mine\.yaml has \$\{sandbox_dir\}.* 0\.26\.0 .*-> .*docs\/upgrading\.md, A runtime of your own$/m)
    expect(out).toMatch(/^WARN runtimes\/older\.yaml has \$\{host_users_dir\}/m)
    expect(out).toMatch(/^WARN runtimes\/sysbox\.yaml .*-> .*from its image/m)
    expect(out.trim().split('\n')).toHaveLength(3)
  })
  it('also in another folder that a compose file mounts in place of the shipped ones, once', () => {
    const compose = 'services:\n  p9m:\n    volumes: ["./my/rt:/app/runtimes:ro"]\n  p9m-executor:\n    volumes:\n      - ./my/rt/:/app/runtimes:ro\n'
    expect(ofRuntimes({ 'docker-compose.override.yml': compose, 'my/rt/mine.yaml': OLD }).match(/WARN my\/rt\/mine\.yaml/g)).toHaveLength(1)
  })
  it('nothing to say: none there, the new form, a comment, the files this release ships', () => {
    const shipped = Object.fromEntries(fs.readdirSync('runtimes').map(f => [`runtimes/${f}`, fs.readFileSync(`runtimes/${f}`, 'utf8')]))
    for (const files of [{}, { 'runtimes/a.yaml': 'subpath: "${sandbox_path}/inner"\n  # ${sandbox_dir} until 0.25\n' }, shipped]) expect(ofRuntimes(files)).toBe('')
  })
})

/** What it says of the mounted host folders. make: the host, in $D, the compose file's mounts are of $D too */
function ofHostFolders(make: string, hosts: string[], roots = '$D/root', disks: string[] = [], env2 = ''): string {
  const part = /^ {2}# HOST_MOUNT_ROOTS as 0\.26 takes it[^]*?(?=^ {2}# As services\/otherPrefix)/m.exec(script)![0]
  const env = /^env_get\(\).*\n[^]*?(?=^has\(\))/m.exec(script)![0]
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'check-host-')))
  const inDir = (s: string) => s.replace(/\$D/g, dir)
  fs.mkdirSync(path.join(dir, 'p9m/opt/sandboxes/admin/p9m-a'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'p9m/.env'), inDir(`HOST_MOUNT_ROOTS=${roots}\n${env2}`))
  const label = JSON.stringify(hosts.map((h, i) => ({ host: inDir(h), target: `/mnt/${i}`, readonly: true })))
  fs.writeFileSync(path.join(dir, 'p9m/opt/sandboxes/admin/p9m-a/docker-compose.yml'), `services:\n  sandbox:\n    labels:\n      p9m.mounts: '${label.replace(/'/g, "''")}'\n`)
  fs.writeFileSync(path.join(dir, 'mountinfo'), disks.map(d => `1 1 8:1 / ${inDir(d).replace(/\\/g, '\\134').replace(/ /g, '\\040')} rw - ext4 /dev/x rw\n`).join(''))
  try { return execFileSync('bash', ['-c', `set -euo pipefail\nwarn() { echo "WARN $1 -> $2"; }\n${env}\ndocker_ok=false\nP9M_MOUNTINFO=${dir}/mountinfo\nD=${dir}\nmkdir -p "$D/root/real/sub" "$D/out/x"\n${make}\n${part}`], { cwd: path.join(dir, 'p9m'), encoding: 'utf8' }).split(dir).join('$D') } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}

describe('check-host.sh: a mounted host folder behind a link that leads out of its root', () => {
  it.each([
    ['the folder is a link out', 'ln -s "$D/out" "$D/root/l"', '$D/root/l'],
    ['a link on the way', 'ln -s ../out "$D/root/l"', '$D/root/l/x'],
    ['an absolute link, though it stays inside', 'ln -s "$D/root/real" "$D/root/l"', '$D/root/l/sub'],
    ['a link to a link out', 'ln -s ../out "$D/root/b"; ln -s b/x "$D/root/l"', '$D/root/l'],
    ['a link to itself', 'ln -s l "$D/root/l"', '$D/root/l'],
    ['spaces and other letters', 'ln -s "$D/out" "$D/root/közös mappa"', '$D/root/közös mappa'],
    ['an apostrophe, which YAML doubles', `ln -s "$D/out" "$D/root/john's"`, "$D/root/john's"],
  ])('%s: warned of, with the sandbox and the folder', (_is, make, host) => {
    const out = ofHostFolders(make, [host])
    expect(out).toContain(`WARN p9m-a mounts the host folder ${host}`)
    expect(out.trim().split('\n')).toHaveLength(1)
  })
  it.each([
    ['no link', ':', ['$D/root/real', '$D/root', '$D/root/gone']],
    ['a relative link that stays inside', 'ln -s real "$D/root/l"; ln -s ../real/sub "$D/root/real/up"', ['$D/root/l/sub', '$D/root/real/up']],
    ['the root itself is a link, or behind one', 'mv "$D/root" "$D/there"; ln -s there "$D/root"', ['$D/root', '$D/root/real']],
    ['no root holds it', 'ln -s "$D/out" "$D/l"', ['$D/l']],
  ])('%s: nothing', (_is, make, hosts) => { expect(ofHostFolders(make, hosts)).toBe('') })
  it('of several roots the widest that is taken counts, with spaces and quotes around them', () => {
    const make = 'mkdir "$D/root/sub2"; ln -s ../real "$D/root/sub2/l"'
    expect(ofHostFolders(make, ['$D/root/sub2/l'])).toBe('')
    expect(ofHostFolders(make, ['$D/root/sub2/l'], '"$D/root/sub2/"')).toContain('WARN')
    for (const roots of ['"$D/root, $D/root/sub2/"', '"$D/root/sub2/, $D/root"']) expect(ofHostFolders(make, ['$D/root/sub2/l'], roots), roots).toBe('')
    // $D holds the install folder: the narrower one counts
    expect(ofHostFolders(make, ['$D/root/sub2/l'], '$D,$D/root/sub2')).toContain('p9m-a mounts the host folder')
  })
  it('no roots, no host folders: nothing', () => { expect(ofHostFolders(':', [], '')).toBe('') })
})

describe('check-host.sh: what 0.26 does not take of HOST_MOUNT_ROOTS, and disks it would leave out', () => {
  it('/, and a root that holds this folder or is in it: named, with the folders mounted from it', () => {
    expect(ofHostFolders(':', [], '/')).toMatch(/^WARN HOST_MOUNT_ROOTS has \/ .*name the folders themselves/)
    const out = ofHostFolders(':', ['$D/root/real'], '$D')
    expect(out).toMatch(/WARN HOST_MOUNT_ROOTS \$D .*-> .*\$D\/root\/real/)
    expect(ofHostFolders(':', [], '$D/p9m/opt')).toContain('WARN HOST_MOUNT_ROOTS $D/p9m/opt')
    // A narrower one beside it has the folder
    expect(ofHostFolders(':', ['$D/root/real'], '$D,$D/root')).toMatch(/^WARN HOST_MOUNT_ROOTS \$D .*example \/srv\/shared\n$/)
  })
  it("a local BACKUP_REPOSITORY, and a folder an override file mounts from elsewhere, are Purgatorium's own too", () => {
    for (const repo of ['$D/root/bk', 'local:$D/root/bk', '"$D/root/bk"']) expect(ofHostFolders(':', [], '$D/root', [], `BACKUP_REPOSITORY=${repo}\n`)).toContain('WARN HOST_MOUNT_ROOTS $D/root holds $D/root/bk')
    expect(ofHostFolders(':', [], '$D/root', [], 'BACKUP_REPOSITORY=s3:https://example.com/root\n')).toBe('')
    for (const mount of ['- $D/root/real:/opt/archive', '- "$D/root/real:/opt/archive:rw"', '- ../root/real:/app/data']) {
      expect(ofHostFolders(`printf '%s\\n' '      ${mount}' | sed "s|[$]D|$D|" > docker-compose.override.yml`, [], '$D/root')).toContain('WARN HOST_MOUNT_ROOTS $D/root holds $D/root/real')
    }
  })
  it('a disk mounted below a mounted folder: named; not one at the folder itself, and not below a root mounted whole', () => {
    expect(ofHostFolders(':', ['$D/root/real'], '$D/root', ['$D/root/real/my disk'])).toMatch(/WARN p9m-a mounts the host folder \$D\/root\/real, .*\$D\/root\/real\/my disk.* -> name \$D\/root\/real in HOST_MOUNT_ROOTS instead of \$D\/root/)
    expect(ofHostFolders(':', ['$D/root/real'], '$D/root', ['$D/root/real', '$D/root/real2/d'])).toBe('')
    expect(ofHostFolders(':', ['$D/root'], '$D/root', ['$D/root/real/d'])).toBe('')
    // A digit after a space in a name
    expect(ofHostFolders('mkdir -p "$D/root/Data 2"', ['$D/root/Data 2'], '$D/root', ['$D/root/Data 2/d'])).toContain('$D/root/Data 2/d')
    expect(ofHostFolders('ln -s real "$D/root/l"', ['$D/root/l'], '$D/root', ['$D/root/real/d'])).toContain('WARN')
  })
  it("a disk mounted in opt/sandboxes: named", () => {
    expect(ofHostFolders(':', [], '', ['$D/p9m/opt/sandboxes/admin'])).toContain('WARN a disk is mounted at $D/p9m/opt/sandboxes/admin')
    expect(ofHostFolders(':', [], '', ['$D/p9m/opt/sandboxes', '$D/p9m/opt/sandboxes/admin/p9m-a/system/usr'])).toBe('')
  })
})

/** What it says of SANDBOX_PREFIX: .env's line, and the sandboxes there, folder → the name given at the create (null: no such file) */
function ofPrefix(line: string, sandboxes: Record<string, string | null>, more: Record<string, string> = {}): string {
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
  for (const [rel, text] of Object.entries(more)) {
    const f = path.join(dir, 'opt/sandboxes', rel)
    fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text)
  }
  try { return execFileSync('bash', ['-c', `set -uo pipefail\nfail() { echo "FAIL $1 -> $2"; }\nwarn() { echo "WARN $1 -> $2"; }\n${reads}${part}`], { cwd: dir, encoding: 'utf8' }) } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}

describe('check-host.sh: SANDBOX_PREFIX, as services/otherPrefix.ts', () => {
  it.each([
    ['', {}], ['SANDBOX_PREFIX=team', {}], ['', { 'p9m-a': 'a', 'p9m-old': null }], ['SANDBOX_PREFIX=', { 'p9m-a': 'a' }],
    ['SANDBOX_PREFIX="team" # ours', { 'team-a': 'a\n' }], ['SANDBOX_PREFIX=p9m-team', { 'p9m-team-x': 'x' }], ['', { 'p9m-team-x': 'team-x' }],
    // A folder copied by hand
    ['', { 'p9m-shop': 'shop', 'p9m-shop-old': 'shop\n' }],
    // No compose file: not a sandbox
    ['', { 'team-half': 'half' }],
  ] as [string, Record<string, string | null>][])('%j with %j: nothing to say', (line, sandboxes) => { expect(ofPrefix(line, sandboxes)).toBe('') })
  it.each([
    ['SANDBOX_PREFIX=team', { 'p9m-a': 'a', 'p9m-b': null, 'team-c': 'c' }, 'team', 'p9m-a p9m-b'],
    ['', { 'p9m-a': 'a', 'team-c': 'c' }, 'p9m', 'team-c'],
    ['SANDBOX_PREFIX=p9m', { 'p9m-team-x': 'x' }, 'p9m', 'p9m-team-x'],
    ['SANDBOX_PREFIX=box', { 'p9m-shop': 'shop', 'p9m-shop-old': 'shop' }, 'box', 'p9m-shop'],
  ] as [string, Record<string, string | null>, string, string][])('%j with %j: does not start, and names them', (line, sandboxes, prefix, names) => {
    const out = ofPrefix(line, sandboxes)
    expect(out).toContain(`FAIL SANDBOX_PREFIX is ${prefix}, but these sandboxes were made with another one: ${names}: Purgatorium 0.26.0 or later does not start`)
    expect(out).toContain('in .env')
    expect(out).toContain('a folder copied by hand is no sandbox: move it out of opt/sandboxes')
  })
  describe('a folder copied by hand, as services/executor/copiedFolders.ts', () => {
    const gated = (ip: string) => `services:\n  egress:\n    networks:\n      default:\n        ipv4_address: 10.213.0.3\n      egress-net:\n        ipv4_address: ${ip}\nnetworks:\n  egress-net:\n    external: true\n`
    const at = 'alice@example.com', id = (x: string) => `{\n  "backupId": "${x}",\n  "enabled": true\n}`
    const two = { 'p9m-shop': 'shop', 'p9m-shop-old': 'shop\n' }
    it('the same gateway address, or without one the same backups: a warning, no failure', () => {
      const out = ofPrefix('', two, { [`${at}/p9m-shop/docker-compose.yml`]: gated('10.214.1.0'), [`${at}/p9m-shop-old/docker-compose.yml`]: gated('10.214.1.0') })
      expect(out).toMatch(/^WARN opt\/sandboxes\/alice@example\.com\/p9m-shop-old is a copy of opt\/sandboxes\/alice@example\.com\/p9m-shop.*outgoing traffic.*short app names.* -> move opt\/sandboxes\/alice@example\.com\/p9m-shop-old out of opt\/sandboxes[^\n]*\n$/)
      const kept = ofPrefix('', two, { [`${at}/p9m-shop/backup.json`]: id('aa'), [`${at}/p9m-shop-old/backup.json`]: id('aa') })
      expect(kept).toMatch(/^WARN .*short app names/)
      expect(kept).not.toContain('traffic')
    })
    it('no false alarm: a clone or a restore, one name with two owners', () => {
      expect(ofPrefix('', { 'p9m-shop': 'shop', 'p9m-shop-back': 'shop-back' }, {
        [`${at}/p9m-shop/docker-compose.yml`]: gated('10.214.1.0'), [`${at}/p9m-shop/backup.json`]: id('aa'),
        [`${at}/p9m-shop-back/docker-compose.yml`]: gated('10.214.1.1'), [`${at}/p9m-shop-back/backup.json`]: id('aa'),
        'bob/p9m-shop/docker-compose.yml': gated('10.214.1.2'), 'bob/p9m-shop/instance-name': 'shop',
      })).toBe('')
    })
  })
  it.each(['SANDBOX_PREFIX=Team', 'SANDBOX_PREFIX=-x', 'SANDBOX_PREFIX=a.b'])('%s cannot begin a name', line => { expect(ofPrefix(line, {})).toMatch(/^FAIL SANDBOX_PREFIX=\S+ cannot begin a sandbox's name/) })
})

const GVISOR_FLAGS = '["--net-raw","--allow-packet-socket-write","--allow-suid","--overlay2=none"]'
/** What it says of gVisor. entry: Docker's runtime list entry (null: none); says: what `runsc --version` prints */
function ofGvisor(o: { env?: string; entry?: string | null; says?: string; starts?: boolean; threads?: number; desktop?: boolean; locked?: boolean; list?: string; path?: string } = {}): string {
  const reads = /^env_get\(\).*\n[^]*?(?=^has\(\))/m.exec(script)![0]
  const ge = /^version_ge\(\).*\n/m.exec(script)![0]
  const wanted = /^allowed_raw=[^]*?(?=^section "System")/m.exec(script)![0]
  const all = /^ {2}# ALLOWED_RUNTIMES=all allows [^]*?(?=^ {2}# The privileged dind)/m.exec(script)![0]
  const part = /^ {2}if \$gvisor_wanted; then\n[^]*?^ {2}fi\n/m.exec(script)![0]
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-host-'))
  fs.writeFileSync(path.join(dir, '.env'), `${o.env ?? 'ALLOWED_RUNTIMES=gvisor'}\n`)
  fs.writeFileSync(path.join(dir, 'runsc'), `#!/bin/sh\necho '${o.says ?? 'runsc version release-20261224.0'}'\necho 'spec: 1.2.0'\n`, { mode: 0o755 })
  const entry = o.entry === undefined ? `{"path":"${dir}/runsc","runtimeArgs":${GVISOR_FLAGS}}` : o.entry
  const list = `{"runc":{"path":"runc"}${entry === null ? '' : `,"gvisor":${entry}`}}`
  const stubs = [
    ...['ok', 'warn', 'fail'].map(f => `${f}() { echo "${f} $1 -> \${2:-}"; }`),
    'section() { echo "== $1"; }',
    'hint() { echo "hint $1"; }',
    'gvisor_programs() { echo "programs ${LIST[1]:-none} $1"; }',
    `seen=' ' partial=0 LIST=()`, `gvisor_list() { ${o.list ?? 'LIST=(runsc "$1")'}; }`, o.path ?? '', `locked() { ${o.locked ? 'return 1' : 'return 0'}; }`,
    `docker() { case "$*" in *OperatingSystem*) echo '${o.desktop ? 'Docker Desktop' : 'Ubuntu 24.04'}';; *"json .Runtimes"*) echo '${list}';; run*) ${o.starts === false ? 'echo boom; return 1' : 'true'};; esac; }`,
    'timeout() { shift; "$@"; }',
    `cat() { case "$1" in /proc/sys/kernel/threads-max) echo ${o.threads ?? 4000000};; *) command cat "$@";; esac; }`,
    `runtimes='runc ${entry === null ? '' : 'gvisor '}'`,
  ]
  try { return execFileSync('bash', ['-s'], { input: `set -uo pipefail\n${reads}${ge}${stubs.join('\n')}\n${wanted}${all}${part}`, cwd: dir, encoding: 'utf8' }) } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}

describe('check-host.sh: gVisor', () => {
  // A runsc in this shell's PATH, which is not what Docker starts
  const inPath = `printf '#!/bin/sh\\necho runsc version release-20200101.0\\n' > other; mkdir -p bin; mv other bin/runsc; chmod +x bin/runsc; PATH="$PWD/bin:$PATH"`
  it("a program Docker names without a path and that cannot be found: nothing of this shell's PATH is run", () => {
    const out = ofGvisor({ entry: `{"path":"runsc","runtimeArgs":${GVISOR_FLAGS}}`, list: 'LIST=()', path: inPath })
    expect(out).toContain('warn could not tell the gVisor version')
    expect(out).not.toContain('20200101')
  })
  it('a name that was found: the program found is run, not the one in PATH', () => {
    const out = ofGvisor({ entry: `{"path":"runsc","runtimeArgs":${GVISOR_FLAGS}}`, list: 'LIST=(runsc "$PWD/runsc")', path: inPath })
    expect(out).toContain('ok gVisor release-20261224.0')
  })
  it('registered with its flags, new enough, and a container starts: nothing to mend', () => {
    const out = ofGvisor()
    expect(out).toContain('== gVisor')
    expect(out).toContain('ok gVisor is registered with Docker with its flags')
    expect(out).toContain('ok gVisor release-20261224.0')
    expect(out).toMatch(/^programs .*\/runsc 20261224\.0$/m)
    expect(out).toContain('ok a gVisor test container started')
    expect(out).not.toMatch(/^(warn|fail)/m)
  })
  it.each([
    ['ALLOWED_RUNTIMES=sysbox,gvisor', true], ['DEFAULT_RUNTIME=gvisor', true], ['ALLOWED_RUNTIMES=all', true],
    ['', true], ['ALLOWED_RUNTIMES=sysbox,kata', false],
  ])('%j with gvisor in Docker: checked: %s', (env, checked) => {
    expect(ofGvisor({ env }).includes('== gVisor')).toBe(checked)
  })
  it('all, and Docker without it: not checked', () => { expect(ofGvisor({ env: 'ALLOWED_RUNTIMES=all', entry: null })).toBe('') })
  it('DEFAULT_RUNTIME=gvisor that ALLOWED_RUNTIMES leaves out: warned, and what is allowed stays in the advice', () => {
    expect(ofGvisor({ env: 'ALLOWED_RUNTIMES=sysbox,sysbox-vm\nDEFAULT_RUNTIME=gvisor' })).toMatch(/^warn DEFAULT_RUNTIME=gvisor, but ALLOWED_RUNTIMES=sysbox,sysbox-vm does not allow gvisor.* -> .*ALLOWED_RUNTIMES=sysbox,sysbox-vm,gvisor\b/m)
  })
  it.each(['', 'ALLOWED_RUNTIMES=', 'ALLOWED_RUNTIMES=dind', 'ALLOWED_RUNTIMES=all'])('DEFAULT_RUNTIME=gvisor with %j, which allows it: not warned', line => {
    expect(allowedRuntimes({ ALLOWED_RUNTIMES: line.split('=')[1] }) ?? ['gvisor']).toContain('gvisor')
    const out = ofGvisor({ env: `${line}\nDEFAULT_RUNTIME=gvisor` })
    expect(out).toContain('ok a gVisor test container started')
    expect(out).not.toMatch(/^warn/m)
  })
  it('allowed and not registered: fails, naming the script', () => {
    expect(ofGvisor({ entry: null })).toMatch(/^fail gVisor is not registered with Docker.*install-gvisor\.sh/m)
  })
  it.each([
    ['{"path":"/x/runsc"}'],
    ['{"path":"/x/runsc","runtimeArgs":["--net-raw"]}'],
    [`{"path":"/x/runsc","runtimeArgs":${JSON.stringify([...JSON.parse(GVISOR_FLAGS), '--debug'])}}`],
  ])('an entry of another kind, %s: fails', entry => {
    expect(ofGvisor({ entry })).toMatch(/^fail Docker's runtime gvisor does not have the flags.*install-gvisor\.sh/m)
  })
  it.each([['release-20261223.0', 'fail'], ['release-20250101.5', 'fail'], ['release-20261224.1', 'ok'], ['release-20270101.0', 'ok']])('%s: %s', (says, is) => {
    expect(ofGvisor({ says: `runsc version ${says}` })).toMatch(new RegExp(`^${is} gVisor ${says.replace('.', '\\.')}`, 'm'))
  })
  it('a runsc that does not say its version: a warning', () => {
    expect(ofGvisor({ says: 'nothing' })).toMatch(/^warn could not tell the gVisor version/m)
  })
  it('a test container that does not start: fails, with what Docker said', () => {
    expect(ofGvisor({ starts: false })).toMatch(/^fail gVisor is registered, but a test container did not start -> boom/m)
  })
  it.each([
    ['', 200 * 16384 - 1, true], ['', 200 * 16384, false],
    ['SANDBOX_MAX_TOTAL=10', 163839, true], ['SANDBOX_MAX_TOTAL=10', 163840, false],
    ['SANDBOX_MAX_TOTAL=x', 163840, true],
  ])('%j with kernel.threads-max %i: warned: %s', (line, threads, warned) => {
    expect(/^warn kernel\.threads-max/m.test(ofGvisor({ env: `ALLOWED_RUNTIMES=gvisor\n${line}`, threads }))).toBe(warned)
  })
  it('the warning gives the value to set', () => {
    expect(ofGvisor({ threads: 1000 })).toContain('sysctl -w kernel.threads-max=3276800')
    expect(ofGvisor({ env: 'ALLOWED_RUNTIMES=gvisor\nSANDBOX_MAX_TOTAL=10', threads: 1000 })).toContain('sysctl -w kernel.threads-max=163840')
  })
  it('SANDBOX_MAX_TOTAL=0, no limit: said, whatever the table holds', () => {
    expect(ofGvisor({ env: 'ALLOWED_RUNTIMES=gvisor\nSANDBOX_MAX_TOTAL=0' })).toMatch(/^warn SANDBOX_MAX_TOTAL=0 \(no limit\).*kernel\.threads-max is 4000000.*16384/m)
  })
  describe('on Docker Desktop', () => {
    const inItsVm = `{"path":"/var/lib/docker/volumes/p9m_gvisor/_data/20261224.0/runsc","runtimeArgs":${GVISOR_FLAGS}}`
    it('runsc is in its VM: no warning that its version cannot be read', () => {
      const out = ofGvisor({ desktop: true, entry: inItsVm })
      expect(out).toContain("hint gVisor's programs are in Docker Desktop's VM")
      expect(out).not.toMatch(/^programs/m)
      expect(out).toContain('ok gVisor is registered with Docker with its flags')
      expect(out).toContain('ok a gVisor test container started')
      expect(out).not.toMatch(/^(warn|fail)/m)
    })
    it.each([[null], ['{"path":"/x/runsc"}']])('entry %s: names docker-compose.desktop.yml, not the install script', entry => {
      const out = ofGvisor({ desktop: true, entry })
      expect(out).toMatch(/^fail .* -> .*docker-compose\.desktop\.yml/m)
      expect(out).not.toContain('install-gvisor')
    })
  })
  it('the version it asks for is the one Purgatorium asks for', () => {
    expect(script).toContain(`version_ge "$gvisor_version" ${MIN_GVISOR.join('.')};`)
  })
})

/**
 * What it says of the folders sandboxes write to. hardened: those on a mount with nosuid,nodev; mounts: mount points of
 * their own, with their options; os null: Docker does not answer; closed: a folder that cannot be entered. The install is
 * $D/p9m, with opt/sandboxes and opt/archive; beside it srv/a, srv/b, "srv/my data" and "srv/Data 2"
 */
function ofWritable(o: { env?: string; roots?: string; os?: string | null; hardened?: string[]; mounts?: [string, string][]; closed?: string; dataRoot?: string }): string[] {
  const reads = /^env_get\(\).*\n[^]*?(?=^has\(\))/m.exec(script)![0]
  const hardened = /^mount_hardened\(\) \{\n[^]*?^\}\n/m.exec(script)![0]
  const wanted = /^allowed_raw=[^]*?(?=^section "System")/m.exec(script)![0]
  const part = /^# Where sandboxes may write[^]*?^fi\n/m.exec(script)![0]
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'check-host-')))
  for (const d of ['p9m/opt/sandboxes', 'p9m/opt/archive', 'srv/a', 'srv/b', 'srv/my data', 'srv/Data 2']) fs.mkdirSync(path.join(dir, d), { recursive: true })
  const stubs = [
    ...['ok', 'warn', 'fail'].map(f => `${f}() { echo "${f} $1 -> \${2:-}"; }`),
    'section() { :; }',
    o.os === null ? 'docker_ok=false' : `docker_ok=true; dk() { case "$*" in *DockerRootDir*) echo "${o.dataRoot ?? ''}";; *) echo '${o.os ?? 'Ubuntu 24.04'}';; esac; }`,
    // Docker's data root behind a link
    ...(o.dataRoot ? ['ln -s "$D/srv/a" "$D/docker-link"'] : []),
    `findmnt() { case " ${(o.hardened ?? []).map(d => `$D/${d}`).join(' ')} " in *" \${!#} "*) echo rw,nosuid,nodev;; *) echo rw,relatime;; esac; }`,
    ...(o.closed ? [`cd() { case "$1" in */${o.closed}) return 1;; esac; builtin cd "$@"; }`] : []),
  ]
  // As /proc/self/mountinfo has them, a space as \040
  const mounts = (o.mounts ?? []).map(([at, options]) => `printf '1 1 8:1 / %s${at.replace(/ /g, '\\134040')} ${options} - ext4 /dev/x rw\\n' "$D/" >> mountinfo`)
  try {
    const run = [
      'set -uo pipefail', `${reads}${hardened}D=$(cd .. && pwd -P)`, 'echo "$D"',
      `printf '%s\\n' "${o.env ?? ''}" "HOST_MOUNT_ROOTS=${(o.roots ?? '$D/srv/a,$D/srv/b').replace(/["\\]/g, '\\$&')}" > .env`,
      ': > mountinfo', ...mounts, 'P9M_MOUNTINFO=mountinfo', ...stubs, `${wanted}${part}`,
    ].join('\n')
    const [at, ...lines] = execFileSync('bash', ['-c', run], { cwd: path.join(dir, 'p9m'), encoding: 'utf8' }).split('\n').filter(Boolean)
    return lines.map(l => l.split(at).join('$D')) // the folder as the shell names it
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}
const ofRoots = (o: Parameters<typeof ofWritable>[0]) => ofWritable(o).filter(l => !l.includes('/p9m/opt/'))

describe('check-host.sh: the folders sandboxes write to', () => {
  it.each(['', 'ALLOWED_RUNTIMES=sysbox', 'ALLOWED_RUNTIMES=gvisor', 'ALLOWED_RUNTIMES=my-runtime'])('%j, not nosuid,nodev: a warning for opt/sandboxes and each folder of HOST_MOUNT_ROOTS, with the fstab line', env => {
    const lines = ofWritable({ env })
    expect(lines).toHaveLength(3)
    expect(lines[0]).toMatch(/^warn \$D\/p9m\/opt\/sandboxes is not mounted nosuid,nodev: .* -> a self-bind in \/etc\/fstab: \$D\/p9m\/opt\/sandboxes \$D\/p9m\/opt\/sandboxes none bind,nosuid,nodev,nofail,x-systemd\.before=docker\.service 0 0$/)
    for (const [i, root] of ['a', 'b'].entries()) {
      expect(lines[i + 1]).toBe(`warn HOST_MOUNT_ROOTS $D/srv/${root} is not mounted nosuid,nodev: new ones of its folders are taken read-only only, those sandboxes have now stay writable -> for read-write, a self-bind in /etc/fstab: $D/srv/${root} $D/srv/${root} none bind,nosuid,nodev,nofail,x-systemd.before=docker.service 0 0`)
    }
  })
  it('those that are: not a warning', () => {
    const lines = ofWritable({ hardened: ['p9m/opt/sandboxes', 'srv/a'] })
    expect(lines.filter(l => l.startsWith('warn'))).toEqual([expect.stringMatching(/srv\/b/)])
    expect(lines.filter(l => l.startsWith('ok'))).toHaveLength(2)
  })
  it.each([
    ['in double quotes', '"$D/srv/a,$D/srv/b"'], ['in single quotes', "'$D/srv/a, $D/srv/b'"], ['with a comment', '$D/srv/a,$D/srv/b # shared'],
  ])('entries %s are looked at', (_is, roots) => {
    expect(ofRoots({ roots }).map(l => /HOST_MOUNT_ROOTS (\S+)/.exec(l)?.[1])).toEqual(['$D/srv/a', '$D/srv/b'])
  })
  it('a space in an entry: looked at, and written \\040 in the fstab line', () => {
    expect(ofRoots({ roots: ' $D/srv/my data ' })).toEqual([expect.stringMatching(/^warn HOST_MOUNT_ROOTS \$D\/srv\/my data is not .* \$D\/srv\/my\\040data \$D\/srv\/my\\040data none bind,/)])
  })
  it('an entry that is no folder: said', () => {
    expect(ofRoots({ roots: '$D/gone' })).toEqual([expect.stringMatching(/^warn HOST_MOUNT_ROOTS \$D\/gone is no folder here: not checked/)])
  })
  it('a disk below a folder that lacks the options: named, though the folder has them; one that has them is not', () => {
    const mounts: [string, string][] = [['srv/a/my disk', 'rw,relatime'], ['srv/a/fine', 'rw,nosuid,nodev'], ['srv/a/half', 'rw,nosuid'], ['srv/a2', 'rw']]
    const lines = ofRoots({ roots: '$D/srv/a', hardened: ['srv/a'], mounts })
    expect(lines).toEqual(['half', 'my disk'].map(disk => expect.stringMatching(new RegExp(`^warn HOST_MOUNT_ROOTS \\$D/srv/a: \\$D/srv/a/${disk}, mounted below it, is not nosuid,nodev: .* -> add nosuid,nodev to the disk's own line in /etc/fstab, then: mount -o remount \\$D/srv/a/${disk.replace(' ', '\\\\ ')}$`))))
  })
  it('a plain folder with disks below: the self-bind keeps them (rbind)', () => {
    const lines = ofRoots({ roots: '$D/srv/a', mounts: [['srv/a/disk', 'rw,nosuid,nodev']] })
    expect(lines).toEqual([expect.stringContaining('$D/srv/a $D/srv/a none rbind,nosuid,nodev,nofail,x-systemd.before=docker.service 0 0')])
  })
  it('a folder that is a mount of its own: the options go on its line', () => {
    const lines = ofRoots({ roots: '$D/srv/a', mounts: [['srv/a', 'rw,relatime']] })
    expect(lines).toEqual([expect.stringMatching(/-> for read-write, add nosuid,nodev to its line in \/etc\/fstab, then: mount -o remount \$D\/srv\/a$/)])
  })
  it('an entry that cannot be entered: said, no mount advice from it, the next one looked at', () => {
    const lines = ofRoots({ closed: 'srv/a', mounts: [['srv/b/disk', 'rw']] })
    expect(lines[0]).toBe('warn HOST_MOUNT_ROOTS $D/srv/a cannot be read: not checked -> run this script as root')
    expect(lines.slice(1)).toEqual([expect.stringMatching(/^warn HOST_MOUNT_ROOTS \$D\/srv\/b is not /), expect.stringMatching(/^warn HOST_MOUNT_ROOTS \$D\/srv\/b: /)])
  })
  it.each([['/ (the whole host)', '/'], ['a folder that holds Purgatorium', '$D'], ['a folder in its own', '$D/p9m/opt']])('%s is not taken: said, and no mount advice', (_what, roots) => {
    const lines = ofRoots({ roots, mounts: [['srv/a', 'rw']] })
    expect(lines).toEqual([`warn HOST_MOUNT_ROOTS ${roots} is not taken by Purgatorium (/, or a folder that is, holds or is in its own or Docker's): not checked -> name the folders themselves there, for example /srv/shared`])
  })
  it("Docker's data root behind a link: the folder it leads to is Docker's too", () => {
    const lines = ofRoots({ roots: '$D/srv/a', dataRoot: '$D/docker-link' })
    expect(lines).toEqual([expect.stringMatching(/^warn HOST_MOUNT_ROOTS \$D\/srv\/a is not taken by Purgatorium/)])
  })
  it('a digit after a space: the folder and the disk below it are read as they are named', () => {
    const lines = ofRoots({ roots: '$D/srv/Data 2', hardened: ['srv/Data 2'], mounts: [['srv/Data 2', 'rw,nosuid,nodev'], ['srv/Data 2/d', 'rw']] })
    expect(lines).toEqual([expect.stringMatching(/^warn HOST_MOUNT_ROOTS \$D\/srv\/Data 2: \$D\/srv\/Data 2\/d, mounted below it, /)])
  })
  it('Kata wanted: opt/archive too', () => {
    const lines = ofWritable({ env: 'ALLOWED_RUNTIMES=kata' })
    expect(lines).toHaveLength(4)
    expect(lines.filter(l => l.includes('/opt/archive '))).toHaveLength(1)
  })
  it('on Docker Desktop: nothing', () => { expect(ofWritable({ os: 'Docker Desktop' })).toEqual([]) })
  it('where Docker does not answer: looked at', () => { expect(ofWritable({ os: null })).toHaveLength(3) })
})

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
const fn = (names: string[]) => names.map(f => new RegExp(`^${f}\\(\\) (\\{.*\\}\\n|\\(.*\\)\\n|\\{.*\\n[^]*?^\\}\\n)`, 'm').exec(script)![0]).join('')
const functions = () => fn(['others_write', 'path_steps', 'writable', 'folder_fix', 'locked', 'released_version', 'programs'])
const SAYS = ['ok', 'warn', 'fail', 'hint'].map(f => `${f}() { echo "${f} $1 -> \${2:-}"; }`).join('\n')

/**
 * What it says of a runtime's programs. files: name → what is in it (null: not there). The released ones are "one" and
 * "two", version 1.0. stats: path → "owner group mode" where it is not root's 755. make: links and the like, in $D.
 * acl: what getfacl says of one of them (without it there is no getfacl)
 */
function ofPrograms(files: Record<string, string | null>, o: { version?: string; arch?: string; stats?: Record<string, string>; make?: string; names?: Record<string, string>; acl?: Record<string, string>; partial?: boolean; before?: string } = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-host-'))
  for (const [name, text] of Object.entries(files)) if (text !== null) fs.writeFileSync(path.join(dir, name), text)
  const released = ['one', 'two'].map(n => `rt 1.0 x86_64 ${n} ${sha256(n)}`).join('\n')
  const stats = Object.entries(o.stats ?? {}).map(([p, is]) => `"$D${p}") echo '${is}';;`).join(' ')
  const acls = Object.entries(o.acl ?? {}).map(([p, is]) => `"$D${p}") printf '${is}\\n';;`).join(' ')
  const run = [
    'set -uo pipefail', SAYS, `RELEASED='\n${released}\n'`, `uname() { echo ${o.arch ?? 'x86_64'}; }`, 'D=$(pwd -P)', `seen=' ' partial=${o.partial ? 1 : 0}`,
    `has() { [ "$1" = getfacl ] && ${o.acl ? 'true' : 'false'}; }`, `getfacl() { case "\${!#}" in ${acls} *) printf 'user::rwx\\ngroup::r-x\\nother::r-x\\n';; esac; }`,
    `stat() { case "\${!#}" in ${stats} *) echo '0 0 755';; esac; }`, functions(), o.make ?? '', o.before ?? '',
    `programs rt Runtime '${o.version ?? '1.0'}' 'put it back' ${Object.keys(files).map(n => `${n} "$D/${o.names?.[n] ?? n}"`).join(' ')}`, 'echo "at $D"',
  ].join('\n')
  try {
    const lines = execFileSync('bash', ['-s'], { input: run, cwd: dir, encoding: 'utf8' }).trim().split('\n')
    const at = lines.pop()!.slice(3)
    return lines.join('\n').split(at).join('$D')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}

describe('check-host.sh: the installed programs and the released ones', () => {
  it('all as released: one line', () => {
    expect(ofPrograms({ one: 'one', two: 'two' })).toBe('ok the Runtime programs are the released ones (1.0): $D/one $D/two -> ')
  })
  it('not all of them could be told: no such line', () => {
    expect(ofPrograms({ one: 'one', two: 'two' }, { partial: true })).toBe('')
  })
  it('the same version, another sum: fails, with what to do, a build of a distribution too', () => {
    const out = ofPrograms({ one: 'one', two: 'changed' })
    expect(out).toMatch(/^fail \$D\/two is not the released one \(Runtime 1\.0\) -> put it back.*distribution/m)
    expect(out).not.toMatch(/^(warn|ok)/m)
  })
  it('another version: said, never a failure', () => {
    expect(ofPrograms({ one: 'newer', two: 'newer' }, { version: '1.1' })).toMatch(/^hint Runtime 1\.1: its programs were not compared, the sums here are of 1\.0 -> $/)
  })
  it('another version by its own word, while others beside it are the released ones: a warning that names the rest', () => {
    const out = ofPrograms({ one: 'wrapper', two: 'two' }, { version: '1.1' })
    expect(out).toMatch(/^warn Runtime says it is 1\.1, but some of its programs are the released 1\.0 ones and these are not: \$D\/one -> /)
    expect(out).not.toMatch(/^(ok|fail|hint)/m)
  })
  it('a version that cannot be told, another sum: a warning', () => {
    expect(ofPrograms({ one: 'changed' }, { version: '' })).toMatch(/^warn \$D\/one was not compared: the version of Runtime cannot be told -> /)
  })
  it('a file that is not there, and one that cannot be read: each said; with another version not a word', () => {
    expect(ofPrograms({ one: 'one', two: null })).toMatch(/^warn \$D\/two is not there: not compared with the released Runtime 1\.0 -> /m)
    expect(ofPrograms({ one: 'one' }, { before: 'sha256sum() { return 1; }' })).toMatch(/^warn \$D\/one cannot be read: not compared with the released Runtime 1\.0 -> run this script as root$/m)
    expect(ofPrograms({ one: 'newer', two: null }, { version: '1.1' })).not.toMatch(/^warn/m)
  })
  it.each([
    ['one of them, the others released', { one: 'one', two: null }, '', /\$D\/two/],
    ['one of them, the others not', { one: 'newer', two: null }, '', /\$D\/two/],
    ['all of them', { one: 'one', two: 'two' }, 'sha256sum() { return 1; }', /\$D\/one \$D\/two/],
  ] as [string, Record<string, string | null>, string, RegExp][])('another version, not read: %s: said not compared, naming them, and no "released" line', (_is, files, before, named) => {
    const out = ofPrograms(files, { version: '1.1', before })
    expect(out).toMatch(/^hint Runtime 1\.1: its programs were not compared, the sums here are of 1\.0/)
    expect(out).toMatch(named)
    expect(out).not.toMatch(/^(ok|warn|fail)/m)
  })
  it('no sums for this architecture: said', () => {
    expect(ofPrograms({ one: 'one' }, { arch: 'riscv64' })).toMatch(/^hint Runtime: its programs were not compared, there are no sums for riscv64 -> $/)
  })
  it.each([
    ['the file is writable by all', { '/one': '0 0 757' }, '$D/one', 'chmod go-w'],
    ['the file is writable by a group', { '/one': '0 100 775' }, '$D/one', 'chmod go-w'],
    ["the file is another user's", { '/one': '1000 0 755' }, '$D/one', 'chown root:root'],
    ['a folder above it is writable by all', { '': '0 0 777' }, '$D', 'move the program to a folder only root can write'],
  ] as [string, Record<string, string>, string, string][])('%s: fails, though the sum is right', (_is, stats, named, advice) => {
    const out = ofPrograms({ one: 'one' }, { stats })
    expect(out).toContain(`fail ${named} is writable by others than root: `)
    expect(out).toContain(advice)
    expect(out).not.toMatch(/^ok/m)
  })
  it.each([
    ['/opt/kata', '1001', 'chown -R root:root /opt/kata'],
    ['/opt/kata/bin', '1001', 'chown -R root:root /opt/kata'],
    // install-kata.sh of 0.26 and before unpacked into /
    ['/opt', '1001', 'chown root:root /opt (this folder only, not what is in it)'],
    ['/', '1001', 'chown root:root / (this folder only, not what is in it)'],
    ['/home/bob', '1001', 'move the program to a folder only root can write'],
    ['/opt/katana', '1001', 'move the program to a folder only root can write'],
    ['/opt/kata', '0', 'move the program to a folder only root can write'],
  ])('the folder %s of user %s: %s', (folder, owner, fix) => {
    expect(execFileSync('bash', ['-s'], { input: `set -uo pipefail\nstat() { echo ${owner}; }\n${fn(['folder_fix'])}\nfolder_fix ${folder}`, encoding: 'utf8' }).trim()).toBe(fix)
  })
  it("a folder of another user's: fails", () => {
    expect(ofPrograms({ one: 'one' }, { stats: { '': '1001 0 755' } })).toMatch(/^fail \$D is writable by others than root: .* -> move the program to a folder only root can write$/m)
  })
  it("root's own group may write: nothing", () => {
    expect(ofPrograms({ one: 'one' }, { stats: { '/one': '0 0 775' } })).not.toMatch(/^fail/m)
  })
  it('a link in the middle of a chain, in a folder others can write: fails, naming that folder', () => {
    const make = 'mkdir a w r; mv one r/shim; ln -s ../r/shim w/m; ln -s ../w/m a/shim'
    const out = ofPrograms({ one: 'one' }, { make, names: { one: 'a/shim' }, stats: { '/w': '0 0 777' } })
    expect(out).toContain('fail $D/w is writable by others than root: ')
    expect(out).not.toMatch(/^ok/m)
    expect(ofPrograms({ one: 'one' }, { make, names: { one: 'a/shim' } })).toMatch(/^ok the Runtime programs/)
  })
  it('links that lead round: not compared, no "released" line', () => {
    const out = ofPrograms({ one: null }, { make: 'ln -s one one', version: '1.0' })
    expect(out).toMatch(/^warn /m)
    expect(out).not.toMatch(/^ok/m)
  })
  it.each([
    ['an ACL lets another user write', 'user::rwx\\nuser:bob:rwx\\ngroup::r-x\\nmask::rwx\\nother::r-x', true],
    ['an ACL lets another group write', 'user::rwx\\ngroup:dev:rw-\\nother::r-x', true],
    ['the mask takes it away', 'user::rwx\\nuser:bob:rwx\\t#effective:r-x\\nother::r-x', false],
    ['an ACL that only reads, and root by name', 'user::rwx\\nuser:root:rwx\\nuser:bob:r-x\\nother::r-x', false],
  ])('%s: %s', (_is, acl, fails) => {
    const out = ofPrograms({ one: 'one' }, { acl: { '/one': acl } })
    expect(out).toMatch(fails ? /^fail \$D\/one is writable by others than root/m : /^ok /)
  })
})

/** What a list of a runtime's programs comes to: runtime|version and what=path, or what is said instead */
function ofPaths(call: string, stubs: string, files: Record<string, string> = {}): string[] {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-host-'))
  for (const [name, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }); fs.writeFileSync(path.join(dir, name), text) }
  const table = /^RELEASED='\n[^']*^'\n/m.exec(script)![0]
  const run = [
    'set -uo pipefail', SAYS, table, 'uname() { echo x86_64; }', `seen=' ' partial=0 LIST=() sysbox_runc=''`,
    fn(['released_version', 'system_path', 'toml_get', 'gvisor_list', 'sysbox_list', 'kata_list', 'kata_overrides', 'kata_registered']),
    'programs() { echo "$1|$3"; shift 4; while [ $# -gt 1 ]; do echo "$1=$2"; shift 2; done; }', 'readlink() { echo "${!#}"; }', 'ps() { :; }', stubs,
    call, 'echo "partial=$partial"',
  ].join('\n')
  try { return execFileSync('bash', ['-s'], { input: run, cwd: dir, encoding: 'utf8' }).trim().split('\n') } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}
const SHOW = `set -- "\${LIST[@]}"; while [ $# -gt 1 ]; do echo "$1=$2"; shift 2; done`

describe('check-host.sh: the programs it compares, from what Docker has registered', () => {
  it('gVisor: runsc and what it runs from beside it', () => {
    const out = ofPaths(`gvisor_list /srv/gv/runsc; ${SHOW}`, '')
    expect(out).toContain('runsc=/srv/gv/runsc')
    expect(out).toContain('gvisor-bin/gvisor_sentry=/srv/gv/gvisor-bin/gvisor_sentry')
    expect(out).toHaveLength(9)
    expect(out.at(-1)).toBe('partial=0')
  })
  it('gVisor: Docker names no program: said, nothing guessed', () => {
    const out = ofPaths(`gvisor_list ''; ${SHOW}`, '')
    expect(out).toEqual([expect.stringMatching(/^warn cannot tell which program Docker starts for gvisor: not compared/), 'partial=1'])
  })
  const docker = (runc: string) => `docker() { echo '{"runc":{"path":"runc"},"sysbox-runc":{${runc}}}'; }\nhas() { true; }`
  it("sysbox: sysbox-runc as Docker has it, the two services' programs as systemd starts them", () => {
    const stubs = `${docker('"path":"/opt/sb/sysbox-runc"')}\nsystemctl() { echo "{ path=/opt/other/\${!#} ; argv[]=x ; }"; }`
    expect(ofPaths(`sysbox_list; ${SHOW}`, stubs)).toEqual(['sysbox-runc=/opt/sb/sysbox-runc', 'sysbox-mgr=/opt/other/sysbox-mgr', 'sysbox-fs=/opt/other/sysbox-fs', 'partial=0'])
  })
  it('sysbox: what cannot be told is said, not guessed', () => {
    const out = ofPaths(`sysbox_list; ${SHOW}`, `${docker('"runtimeType":"x"')}\nsystemctl() { [ "\${!#}" != sysbox-mgr ] || echo '{ path=/usr/bin/sysbox-mgr ; }'; }`)
    expect(out.join('\n')).toMatch(/^warn .*sysbox-runc.*not compared/m)
    expect(out.join('\n')).toMatch(/^warn .*sysbox-fs.*not compared/m)
    expect(out.filter(l => /^sysbox-/.test(l))).toEqual(['sysbox-mgr=/usr/bin/sysbox-mgr'])
    expect(out.at(-1)).toBe('partial=1')
  })

  const config = (name = 'clh', more = '') => [`[hypervisor.other]`, 'path = "/decoy"', 'kernel = "/decoy"', `[hypervisor.${name}] # the one`,
    `path = "/k/bin/${name === 'qemu' ? 'qemu-system-x86_64' : 'cloud-hypervisor'}"`, 'kernel = "/k/vmlinux.container" # comment', 'image = "/k/kata-containers.img"',
    'virtio_fs_daemon = "/k/libexec/virtiofsd"', '[agent.kata]', 'path = "/elsewhere"', '[runtime]', `hypervisor_name = "${name}"`, more].join('\n')
  const kata = (text: string) => ofPaths(`kata_list /k/shim cfg.toml; ${SHOW}`, '', { 'cfg.toml': text })
  it('Kata: the shim, and what the section of its hypervisor names', () => {
    expect(kata(config())).toEqual(['shim=/k/shim', 'cloud-hypervisor=/k/bin/cloud-hypervisor', 'virtiofsd=/k/libexec/virtiofsd', 'kernel=/k/vmlinux.container', 'image=/k/kata-containers.img', 'partial=0'])
    expect(kata(config('qemu'))).toContain('qemu=/k/bin/qemu-system-x86_64')
  })
  it.each([
    ['single quotes', config().replace('kernel = "/k/vmlinux.container" # comment', "kernel = '/k/other'"), 'kernel'],
    ['a key that is not there', config().replace('image = "/k/kata-containers.img"', ''), 'image'],
    ['a relative path', config().replace('"/k/libexec/virtiofsd"', '"virtiofsd"'), 'virtio_fs_daemon'],
    ['the monitor only in another section', config().replace('path = "/k/bin/cloud-hypervisor"', ''), 'path'],
  ])('Kata, %s: warned of, and not all is told', (_is, text, key) => {
    const out = kata(text)
    expect(out.filter(l => l.startsWith('warn'))).toEqual([expect.stringContaining(`cannot read ${key} of [hypervisor.clh]`)])
    expect(out.join('\n')).not.toContain('/decoy')
    expect(out.at(-1)).toBe('partial=1')
  })
  it('Kata: a config that cannot be read for sure (a string over lines, no hypervisor_name): the shim only', () => {
    for (const text of [config('clh', "x = '''"), config().replace('hypervisor_name = "clh"', '')]) {
      const out = kata(text)
      expect(out.filter(l => !l.startsWith('warn'))).toEqual(['shim=/k/shim', 'partial=1'])
    }
  })
  it('Kata: another monitor than clh or qemu: not compared, no failure', () => {
    const out = kata(config('dragonball'))
    expect(out.join('\n')).toMatch(/^hint .*dragonball.*not compared/m)
    expect(out.join('\n')).not.toMatch(/^(fail|warn)/m)
    expect(out.at(-1)).toBe('partial=1')
  })
  it.each(['10-base', '.hidden', '20-override.bak'])('Kata: any entry in config.d counts, as Kata reads every file there: %s', name => {
    expect(ofPaths('kata_overrides d/cfg.toml', '', { 'd/cfg.toml': '', [`d/config.d/${name}`]: '' })).toEqual(['d/config.d', 'partial=0'])
  })
  it('Kata: a config.d that cannot be read: told apart, and warned of where it matters', () => {
    const files = { 'd/cfg.toml': '', 'd/config.d/10-base': '' }
    expect(ofPaths('kata_overrides d/cfg.toml; echo "rc=$?"', 'ls() { return 2; }', files)).toEqual(['rc=2', 'partial=0'])
    const block = /^ {6}if \$kata_ok && \[ -n "\$kata_shim" \]; then\n[^]*?^ {6}fi\n/m.exec(script)![0]
    const run = ['set -uo pipefail', SAYS, `kata_ok=true kata_shim=/s kata_shadow='' kata_real=/c/cfg.toml kata_cfg=/c/cfg.toml kata_version=4.3.1 kata_safe=true LIST=()`,
      'kata_overrides() { return 2; }', 'kata_list() { echo listed; }', 'locked() { :; }', 'kata_programs() { echo compared; }', block].join('\n')
    const out = execFileSync('bash', ['-s'], { input: run, encoding: 'utf8' })
    expect(out).toMatch(/^warn \/c\/config\.d cannot be read: Kata's programs are not compared/)
    expect(out).not.toMatch(/listed|compared$/m)
  })
  // 2
  it.each([
    ['usr/share/defaults/kata-containers/runtime-rs/configuration.toml', 'remove the package'],
    ['etc/kata-containers/runtime-rs/configuration.toml', 'remove it'],
  ])('Kata: /%s is read instead of the installed config', (file, advice) => {
    const loop = /^ {4}for f in \/etc\/kata-containers[^]*?^ {4}done\n/m.exec(script)![0].replace(/(?<=[ ])\/(etc|usr\/share)\//g, '"$D"/$1/')
    const out = ofPaths(`D=$PWD kata_shadow=''\n${loop}\necho "\${kata_shadow#$PWD/}"`, '', { [file]: '' })
    expect(out[0]).toMatch(new RegExp(`^fail .*${file} shadows the hardened Kata config -> .*${advice}`))
    expect(out[1]).toBe(file)
  })
  it('Kata: a drop-in beside the config, which changes it', () => {
    expect(ofPaths('kata_overrides d/cfg.toml', '', { 'd/cfg.toml': '' })).toEqual(['partial=0'])
    expect(ofPaths('kata_overrides d/cfg.toml', '', { 'd/cfg.toml': '', 'd/config.d/x.toml': '' })).toEqual(['d/config.d', 'partial=0'])
  })

  const hasJq = (() => { try { execFileSync('bash', ['-c', 'command -v jq']); return true } catch { return false } })()
  const registered = (json: string, stubs = 'has() { true; }') => ofPaths('P9M_DAEMON_JSON=daemon.json P9M_SYSTEM_PATH="$PWD/sbin:$PWD/bin" kata_registered; echo "${kata_shim#$PWD/}|$kata_why"', stubs, { 'daemon.json': json, 'bin/containerd-shim-kata-v2': '' })[0]
  const entry = (kata: string) => `{"runtimes":{"kata":${kata}}}`
  it.runIf(hasJq).each([
    ['options before runtimeType', entry('{"options":{"a":{"b":1}},"runtimeType":"/opt/kata/shim"}'), '/opt/kata/shim|'],
    ['two kata keys: the last, as Docker reads it', '{"runtimes":{"kata":{"runtimeType":"/first"},"kata":{"runtimeType":"/last"}}}', '/last|'],
    ['the name containerd finds by itself', entry('{"runtimeType":"io.containerd.kata.v2"}'), 'bin/containerd-shim-kata-v2|'],
  ])('the shim, %s', (_is, json, is) => { expect(registered(json)).toBe(is) })
  it.runIf(hasJq).each([
    ['another type name', entry('{"runtimeType":"io.containerd.kata-clh.v2"}')],
    ['a config of its own', entry('{"runtimeType":"/opt/kata/shim","options":{"ConfigPath":"/etc/other.toml"}}')],
    ['a key that is not known', entry('{"RuntimeType":"/other","runtimeType":"/opt/kata/shim"}')],
    ['a path instead', entry('{"path":"/usr/bin/kata-runtime"}')],
    ['no entry in the file', '{}'],
    ['a second "Runtimes"', '{"runtimes":{"kata":{"runtimeType":"/a"}},"Runtimes":{}}'],
    ['not JSON', '{'],
  ])('the shim, %s: cannot be told, and why', (_is, json) => { expect(registered(json)).toMatch(/^\|.+/) })
  it('the shim without jq, or with another config file of dockerd: cannot be told', () => {
    expect(registered(entry('{"runtimeType":"/s"}'), 'has() { false; }')).toMatch(/^\|jq is not installed/)
    expect(registered(entry('{"runtimeType":"/s"}'), "has() { true; }\nps() { echo '/usr/bin/dockerd --config-file /etc/other.json'; }")).toMatch(/^\|.*--config-file/)
  })
})

/** The sysbox or the Kata section, with programs that others can write to (locked) or not: what runs, what is said */
function ofSection(part: RegExp, locked: boolean, stubs: string[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-host-'))
  const run = [
    'set -uo pipefail', SAYS, 'section() { :; }', fn(['version_ge']), `seen=' ' partial=0 LIST=()`, `locked() { ${locked ? 'return 1' : 'return 0'}; }`,
    'D=$(pwd)', 'timeout() { shift; "$@"; }', 'has() { false; }', `docker() { echo "ran docker $1" >> "$D/ran"; }`,
    `printf '#!/bin/sh\\necho ran "$0" >> "%s/ran"\\necho "version: 0.7.2"\\necho 4.3.1\\n' "$D" > prog; chmod +x prog`,
    ...stubs, part.exec(script)![0], 'cat "$D/ran" 2>/dev/null || true',
  ].join('\n')
  try { return execFileSync('bash', ['-s'], { input: run, cwd: dir, encoding: 'utf8' }) } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}

/** The runtimes of this .env as check-host.sh takes them, and what it says of kata as the default, or of a missing sysbox */
function ofAllowed(env: string, part: RegExp, runtimes = 'runc'): string {
  const reads = /^env_get\(\).*\n[^]*?(?=^has\(\))/m.exec(script)![0]
  const wanted = /^allowed_raw=[^]*?(?=^section "System")/m.exec(script)![0]
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-host-'))
  fs.writeFileSync(path.join(dir, '.env'), `${env}\n`)
  const run = ['set -uo pipefail', SAYS, 'systemctl() { :; }', `runtimes='${runtimes} '`, reads, wanted, part.exec(script)![0]].join('\n')
  try { return execFileSync('bash', ['-s'], { input: run, cwd: dir, encoding: 'utf8' }) } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}

describe('check-host.sh: an empty ALLOWED_RUNTIMES is the default list of services/allowedRuntimes.ts', () => {
  const list = `${DEFAULT_ALLOWED_RUNTIMES.slice(0, -1).join(', ')} and ${DEFAULT_ALLOWED_RUNTIMES.at(-1)}`
  const kata = /^ {4}if \[ "\$default_runtime" = kata \][^]*?^ {4}fi\n/m
  it('kata as the default: warned with that list, which stays in the advice', () => {
    const out = ofAllowed('DEFAULT_RUNTIME=kata', kata)
    expect(out).toContain(`warn DEFAULT_RUNTIME=kata, but ALLOWED_RUNTIMES=(empty: ${list}) does not allow kata`)
    expect(out).toContain(`ALLOWED_RUNTIMES=${DEFAULT_ALLOWED_RUNTIMES.join(',')},kata`)
  })
  it('a list of its own without kata: added to it', () => {
    expect(ofAllowed('ALLOWED_RUNTIMES=sysbox\nDEFAULT_RUNTIME=kata', kata)).toContain('ALLOWED_RUNTIMES=sysbox,kata')
    expect(ofAllowed('ALLOWED_RUNTIMES=kata\nDEFAULT_RUNTIME=kata', kata)).toBe('')
  })
})

/** Its "Sandbox runtime" part up to Kata's: gVisor and sysbox, of a host whose Docker has these runtimes */
function ofHost(env: string, registered: string, desktop = false): string {
  const reads = /^env_get\(\).*\n[^]*?(?=^has\(\))/m.exec(script)![0]
  const ge = /^version_ge\(\).*\n/m.exec(script)![0]
  const wanted = /^allowed_raw=[^]*?(?=^section "System")/m.exec(script)![0]
  const part = /^ {2}runtimes=\$\(docker info [^]*?(?=^ {2}if \$kata_wanted; then\n)/m.exec(script)![0]
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-host-'))
  fs.writeFileSync(path.join(dir, '.env'), `${env}\n`)
  const run = ['set -uo pipefail', SAYS, 'has() { false; }', 'timeout() { shift; "$@"; }', `seen=' ' partial=0 LIST=() sysbox_runc=''`,
    `docker() { case "$*" in *OperatingSystem*) echo '${desktop ? 'Docker Desktop' : 'Ubuntu 24.04'}';; *Runtimes*) echo '${registered} ';; esac; }`,
    'sysbox_list() { LIST=(); sysbox_runc=stub_runc; }', "stub_runc() { echo 'version: 0.7.2'; }", 'sysbox_programs() { :; }', reads, ge, wanted, part, 'echo "gvisor_wanted=$gvisor_wanted"'].join('\n')
  try { return execFileSync('bash', ['-s'], { input: run, cwd: dir, encoding: 'utf8' }) } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}

describe('check-host.sh: gVisor is the default wherever Docker has it, sysbox is optional', { timeout: 60_000 }, () => {
  const marked = (out: string, what: 'fail' | 'warn') => out.split('\n').filter(l => l.startsWith(`${what} `))
  it('neither: fails, and names install-gvisor.sh first', () => {
    for (const env of ['', 'ALLOWED_RUNTIMES=all', 'DEFAULT_RUNTIME=gvisor']) {
      const [fail, ...more] = marked(ofHost(env, 'runc'), 'fail')
      expect(more, env).toEqual([])
      expect(fail, env).toMatch(/^fail neither gVisor nor sysbox is installed/)
      expect(fail.indexOf('install-gvisor.sh'), env).toBeGreaterThan(0)
      expect(fail.indexOf('install-gvisor.sh'), env).toBeLessThan(fail.indexOf('nestybox'))
    }
  })
  it('neither, on Docker Desktop: the compose file of p9m-gvisor, not the script', () => {
    const out = ofHost('', 'runc', true)
    expect(out).toMatch(/^fail neither gVisor nor sysbox.*docker-compose\.desktop\.yml/m)
    // qemu works there without either
    expect(out).toContain('(unless they are made with another runtime this host has)')
    expect(out).not.toContain('install-gvisor')
  })
  it('neither, ALLOWED_RUNTIMES=all and Kata registered: gVisor is named all the same, and what else runs is said', () => {
    expect(ofHost('ALLOWED_RUNTIMES=all', 'runc kata')).toMatch(/^fail neither gVisor nor sysbox.*unless they are made with another runtime.*install-gvisor\.sh/m)
  })
  it('DEFAULT_RUNTIME=sysbox with neither: sysbox is what to install, gVisor would not help', () => {
    const [fail, ...more] = marked(ofHost('DEFAULT_RUNTIME=sysbox', 'runc'), 'fail')
    expect(more).toEqual([])
    expect(fail).toMatch(/^fail sysbox is not installed.*install sysbox/)
    expect(fail).not.toContain('gVisor is the default')
  })
  it('only sysbox: a warning that names the script; none with a DEFAULT_RUNTIME of your own', () => {
    const out = ofHost('', 'runc sysbox-runc')
    expect(marked(out, 'fail')).toEqual([])
    expect(marked(out, 'warn')).toEqual([expect.stringMatching(/gVisor.*is not installed.*run on sysbox.*install-gvisor\.sh/)])
    expect(marked(ofHost('DEFAULT_RUNTIME=sysbox', 'runc sysbox-runc'), 'warn')).toEqual([])
  })
  it('only sysbox, and a list without gvisor: the word to add', () => {
    expect(marked(ofHost('ALLOWED_RUNTIMES=sysbox', 'runc sysbox-runc gvisor'), 'warn')).toEqual([expect.stringContaining('ALLOWED_RUNTIMES=sysbox,gvisor')])
  })
  it('only gVisor: passes, and its checks run', () => {
    for (const env of ['', 'ALLOWED_RUNTIMES=all', 'ALLOWED_RUNTIMES=gvisor', 'DEFAULT_RUNTIME=gvisor']) {
      const out = ofHost(env, 'runc gvisor')
      expect([...marked(out, 'fail'), ...marked(out, 'warn')], env).toEqual([])
      expect(out, env).toContain('gvisor_wanted=true')
    }
  })
  it('both: passes, and both are checked', () => {
    const out = ofHost('', 'runc sysbox-runc gvisor')
    expect([...marked(out, 'fail'), ...marked(out, 'warn')]).toEqual([])
    expect(out).toContain('gvisor_wanted=true')
  })
  it('a list that names sysbox where there is none: still fails', () => {
    expect(ofHost('ALLOWED_RUNTIMES=sysbox', 'runc gvisor')).toMatch(/^fail sysbox is not installed: new sandboxes cannot be created \(only sysbox is allowed\)/m)
    for (const env of ['ALLOWED_RUNTIMES=sysbox,gvisor', 'DEFAULT_RUNTIME=sysbox']) expect(ofHost(env, 'runc gvisor'), env).toMatch(/^fail sysbox is not installed, but /m)
  })
})

describe('check-host.sh: nothing that others than root can write to is run', () => {
  const sysbox = (locked: boolean) => ofSection(/^ {2}if \[\[ " \$runtimes " != \*" sysbox-runc "\* \]\]; then\n[^]*?^ {2}fi\n/m, locked,
    ["runtimes='runc sysbox-runc'", 'sysbox_allowed=true kata_wanted=false gvisor_wanted=false', 'sysbox_list() { sysbox_runc="$D/prog"; LIST=(sysbox-runc "$D/prog"); }', 'sysbox_programs() { echo "compared $1"; }'])
  it('sysbox: neither sysbox-runc nor a test container', () => {
    expect(sysbox(false)).toMatch(/ran .*prog[^]*ran docker run/)
    const out = sysbox(true)
    expect(out).not.toMatch(/^ran /m)
    expect(out).toMatch(/^warn sysbox was not run/m)
    expect(out).toMatch(/^compared $/m)
  })
  it("sysbox: without the path Docker starts, nothing of this shell's PATH is run, and the version is said not to be known", () => {
    const out = ofSection(/^ {2}if \[\[ " \$runtimes " != \*" sysbox-runc "\* \]\]; then\n[^]*?^ {2}fi\n/m, false,
      ["runtimes='runc sysbox-runc'", 'sysbox_allowed=true kata_wanted=false gvisor_wanted=false', `sysbox_list() { sysbox_runc=''; LIST=(); }`, 'sysbox_programs() { echo "compared $1"; }',
        'sysbox-runc() { echo "ran sysbox-runc" >> "$D/ran"; echo "version: 0.7.2"; }'])
    expect(out).not.toContain('ran sysbox-runc')
    expect(out).toMatch(/^warn the sysbox version is not known/m)
    expect(out).toMatch(/^compared $/m)
  })
  const kata = (locked: boolean) => ofSection(/^ {2}if \$kata_wanted; then\n[^]*?^ {2}fi\n/m, locked,
    ["runtimes='runc kata'", "kata_wanted=true kata_allowed=true sysbox_allowed=false default_runtime=''", 'kata_registered() { kata_shim="$D/prog" kata_why=; }',
      'kata_list() { LIST=(shim "$1"); }', 'kata_overrides() { :; }', 'kata_programs() { echo compared; }', 'mount_hardened() { true; }', 'pgrep() { :; }'])
  it('Kata: neither the shim nor a test container', () => {
    expect(kata(false)).toMatch(/ran .*prog[^]*ran docker run/)
    const out = kata(true)
    expect(out).not.toMatch(/^ran .*(prog|docker run)/m)
    expect(out).toMatch(/^warn Kata was not run/m)
  })
  it('gVisor: neither runsc nor a test container', () => {
    const out = ofGvisor({ locked: true })
    expect(out).toContain('warn gVisor was not run')
    expect(out).not.toContain('gVisor release-')
    expect(out).not.toContain('test container started')
  })
})

/** The Ports section with these lines in .env, these ports taken */
function ofPorts(env: string, busy: string[] = []): string {
  const reads = /^env_get\(\).*\n[^]*?(?=^has\(\))/m.exec(script)![0]
  const part = /^http_port=[^]*?^for port in [^]*?^done\n/m.exec(script)![0]
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-host-'))
  fs.writeFileSync(path.join(dir, '.env'), env)
  return execFileSync('bash', ['-c', `set -uo pipefail\nok() { echo "ok $1"; }\nfail() { echo "fail $1 | $2"; }\nhas() { true; }\ndocker_ok=false\nss() { case " ${busy.map(p => `:${p}`).join(' ')} " in *" \${2##* } "*) echo taken;; esac; }\n${reads}${part}`], { cwd: dir, encoding: 'utf8' })
}

/**
 * What it says of project quotas. disks: a folder's file system, as findmnt has it (the others are on the first one);
 * proc: /proc/fs/ext4/<device>/options; kernels: those installed, module: those with quota_v2; hidden: the disk mounted at
 * Docker's volumes folder, which this user cannot see
 */
function ofQuotas(o: { disks: Record<string, string>; proc?: Record<string, string>; step?: boolean; kernels?: string[]; module?: string[]; desktop?: boolean; hidden?: string; dockerRoot?: string }): string {
  const part = /^ {2}# A hard disk limit per sandbox needs[^]*?^ {2}fi\n(?=fi\n)/m.exec(script)![0]
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'check-host-')))
  for (const d of ['p9m/opt/sandboxes', o.hidden ? 'docker' : 'docker/volumes', 'boot', 'etc/scripts/local-premount', ...Object.keys(o.proc ?? {}).map(d => `proc/${d}`)]) fs.mkdirSync(path.join(dir, d), { recursive: true })
  for (const [d, options] of Object.entries(o.proc ?? {})) fs.writeFileSync(path.join(dir, 'proc', d, 'options'), options)
  for (const k of o.kernels ?? ['6.8.0-9-generic', '6.8.0-10-generic']) fs.writeFileSync(path.join(dir, 'boot', `vmlinuz-${k}`), '')
  if (o.step) fs.writeFileSync(path.join(dir, 'etc/scripts/local-premount/p9m-disk-quota'), '')
  const run = [
    'set -uo pipefail', ...['ok', 'warn', 'fail', 'hint'].map(f => `${f}() { echo "${f} $1 -> \${2:-}"; }`), 'has() { :; }',
    `dk() { echo '${o.desktop ? 'Docker Desktop' : 'Ubuntu 24.04.5 LTS'}'; }`,
    `findmnt() { case "$*" in *'--mountpoint '*/docker/volumes) echo '${o.hidden ?? ''}'; ${o.hidden ? 'return' : 'return 1'};; *--mountpoint*) return 1;; esac; case "\${!#}" in ${Object.entries(o.disks).map(([d, is]) => `${d}) echo '${is}';;`).join(' ')} esac; }`,
    `modinfo() { case ' ${(o.module ?? ['6.8.0-10-generic']).join(' ')} ' in *" $2 "*) ;; *) return 1;; esac; }`,
    'cd ..; P9M_PROC_EXT4=$PWD/proc P9M_BOOT=$PWD/boot P9M_INITRAMFS=$PWD/etc root=$PWD/docker; cd p9m',
    `env_bare() { [ "$1" != DOCKER_ROOT ] || echo ${o.dockerRoot ?? '"$root"'}; }`, part,
  ].join('\n')
  try { return execFileSync('bash', ['-c', run], { cwd: path.join(dir, 'p9m'), encoding: 'utf8' }) } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}

describe('check-host.sh: project quotas, for a hard disk limit per sandbox', () => {
  const ext4 = { '*': '/dev/sda1 ext4 rw,relatime' }
  it('ext4 that has them: said once, by what the kernel says of the disk', () => {
    expect(ofQuotas({ disks: ext4, proc: { sda1: 'rw\nprjquota\nerrors=remount-ro\n' } })).toBe('ok project quotas are on, for a hard disk limit per sandbox: /dev/sda1 -> \n')
  })
  it('on, but the newest kernel, not the one that sorts last, has no quota module: a warning before the restart', () => {
    const out = ofQuotas({ disks: ext4, proc: { sda1: 'prjquota\n' }, module: ['6.8.0-9-generic'] })
    expect(out).toMatch(/^warn the kernel 6\.8\.0-10-generic, which starts next, has no quota module: .* -> before you restart, run enable-disk-quota\.sh again/m)
  })
  it('without them: what to run, and that the limit only warns', () => {
    expect(ofQuotas({ disks: ext4, proc: { sda1: 'rw\nusrquota\n' } })).toMatch(/^hint no project quotas on \/dev\/sda1 \(ext4\): .* SANDBOX_DISK only warns -> .*enable-disk-quota\.sh.*restart the server\n$/)
  })
  it('prepared, and not restarted yet', () => {
    expect(ofQuotas({ disks: ext4, step: true })).toMatch(/^hint project quotas are prepared on \/dev\/sda1 \(ext4\), but not on yet -> restart the server/)
  })
  it('one of two disks without them: only that one is named', () => {
    const out = ofQuotas({ disks: { '*/sandboxes': '/dev/sda1 ext4 rw', '*': '/dev/sdb1 xfs rw,prjquota' }, proc: { sda1: 'rw\n' } })
    expect(out).toMatch(/^hint no project quotas on \/dev\/sda1 \(ext4\):/)
    expect(out).not.toMatch(/sdb1|^ok/m)
  })
  it('a disk of its own for the volumes, in a folder closed to this user: looked at all the same', () => {
    const out = ofQuotas({ disks: ext4, proc: { sda1: 'prjquota\n', sdc1: 'rw\n' }, hidden: '/dev/sdc1 ext4 rw' })
    expect(out).toMatch(/^hint no project quotas on \/dev\/sdc1 \(ext4\):/)
  })
  it("Docker's data in another folder than Purgatorium looks in: what to write into .env", () => {
    for (const dockerRoot of ['/srv/elsewhere', "''"]) {
      const out = ofQuotas({ disks: ext4, proc: { sda1: 'prjquota\n' }, dockerRoot })
      expect(out).toMatch(/^warn Docker keeps its data in \/.*\/docker, .* no sandbox gets a hard disk limit -> in \.env: DOCKER_ROOT=\/.*\/docker, then docker compose up -d$/m)
    }
  })
  it('XFS by its mount option', () => {
    expect(ofQuotas({ disks: { '*': '/dev/sdb1 xfs rw,noquota' } })).toMatch(/^hint no project quotas on \/dev\/sdb1 \(xfs\)/)
    expect(ofQuotas({ disks: { '*': '/dev/sdb1 xfs rw,prjquota' } })).toMatch(/^ok /)
  })
  it('another file system cannot have them; on Docker Desktop nothing is said', () => {
    expect(ofQuotas({ disks: { '*': '/dev/sda1 btrfs rw' } })).toMatch(/^hint no hard disk limit per sandbox can be had here.* \/dev\/sda1 \(btrfs\) is neither ext4 nor XFS/)
    expect(ofQuotas({ disks: ext4, desktop: true })).toBe('')
  })
})

describe('check-host.sh: the ports Purgatorium takes', () => {
  it('80, 443 and 8081 without a word in .env', () => {
    expect(ofPorts('A=1\nHTTP_PORT=\n')).toBe('ok port 80 is free\nok port 443 is free\nok port 8081 is free\n')
    expect(ofPorts('A=1\n', ['80'])).toMatch(/^fail port 80 is in use \| Purgatorium's Traefik needs 80 and 443, its API 8081: /)
  })
  it('those of .env: a taken 80 is no trouble then', () => {
    const env = 'HTTP_PORT=8080\nHTTPS_PORT="8443" # ours\nP9M_API_PORT=8181\n'
    expect(ofPorts(env, ['80'])).toBe('ok port 8080 is free\nok port 8443 is free\nok port 8181 is free\n')
    expect(ofPorts(env, ['8443'])).toMatch(/^fail port 8443 is in use \| Purgatorium's Traefik needs 8080 and 8443, its API 8181: /m)
  })
  // They go into docker's filter, a sed script and a pattern further on
  it.each(['0', '65536', '100000', '80 81', '8080/tcp', '127.0.0.1:8080', '80|.*', 'x'])('%s is no port: said, with the name of the setting, and not used', bad => {
    const said = (name: string, usual: number) => `fail ${name} in .env is not a port: ${bad} | a number from 1 to 65535, or empty for ${usual}`
    expect(ofPorts(`HTTP_PORT=${bad}\nHTTPS_PORT=${bad}\nP9M_API_PORT=${bad}\n`).trimEnd().split('\n')).toEqual([
      said('HTTP_PORT', 80), said('HTTPS_PORT', 443), said('P9M_API_PORT', 8081), 'ok port 80 is free', 'ok port 443 is free', 'ok port 8081 is free'])
  })
})
