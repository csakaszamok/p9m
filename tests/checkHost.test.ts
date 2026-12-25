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

describe('the image: its docker CLI', () => {
  const step = /^RUN (v=\$\(docker --version\)[^]*?[^\\])\n/m.exec(fs.readFileSync(path.join(__dirname, '..', 'Dockerfile'), 'utf8').replace(/\r\n/g, '\n'))?.[1] ?? ''
  const builds = (says: string) => { try { execFileSync('sh', ['-c', `docker() { ${says}; }\n${step.replace(/\\\n/g, '')}`], { stdio: 'pipe' }); return true } catch { return false } }
  it.each([['echo Docker version 26.0.0, build 2ae903e', true], ['echo Docker version 28.3.3, build 980b856', true], ['echo Docker version 25.0.5, build 5dc9bcc', false], ['echo', false], ['return 1', false]])('%s: it knows volume-subpath, and the build goes on: %s', (says, goesOn) => {
    expect(step).not.toBe('')
    expect(builds(says)).toBe(goesOn)
  })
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
  it.each([['0.26.0', from25, ''], ['0.27.0', from25, '0.26'], ['0.27.0', record('0.26.1'), ''], ['0.28.0', record('0.26.1'), '0.27'], ['1.0.0', record('0.30.0'), ''], ['1.1.0', record('0.30.0'), '1.0'], ['0.28.0', record('dev'), '']] as const)(
    "%s's, data %j: names %j", (release, files, first) => {
      const out = ofData(release, files as Record<string, string | null>)
      if (first) expect(out).toContain(`newest ${first} `)
      else expect(out).not.toContain('FAIL')
    })
  it.each([['0.26.0', '0.28.0'], ['0.26.3', '0.26.4'], ['0.26.9', '0.26.10'], ['0.30.0', '1.0.0']])("%s's on data of %s: refused, there is no way back", (release, was) => {
    expect(ofData(release, record(was))).toMatch(new RegExp(`^FAIL data/ is from Purgatorium ${was}: ${release} does not start with it, .*no way back`))
  })
  it.each([['0.26.4', '0.26.4'], ['0.26.4', '0.26.3'], ['0.26.0', '0.26.0-rc.1']])("%s's on data of %s: not a word", (release, was) => { expect(ofData(release, record(was))).toBe('') })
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
  it('of several roots the longest counts, with spaces and quotes around them', () => {
    const make = 'mkdir "$D/root/sub2"; ln -s ../real "$D/root/sub2/l"'
    expect(ofHostFolders(make, ['$D/root/sub2/l'])).toBe('')
    expect(ofHostFolders(make, ['$D/root/sub2/l'], '"$D/root, $D/root/sub2/"')).toContain('WARN')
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
    expect(ofHostFolders(':', ['$D/root/real'], '$D/root', ['$D/root/real/my disk'])).toMatch(/WARN p9m-a mounts the host folder \$D\/root\/real, .*\$D\/root\/real\/my disk.* -> .*\$D\/root\/real.*HOST_MOUNT_ROOTS/)
    expect(ofHostFolders(':', ['$D/root/real'], '$D/root', ['$D/root/real', '$D/root/real2/d'])).toBe('')
    expect(ofHostFolders(':', ['$D/root'], '$D/root', ['$D/root/real/d'])).toBe('')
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
