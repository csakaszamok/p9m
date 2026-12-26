import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import {
  baseCheckCommand, baseStreamCommand, BASE_STREAM_SCRIPT, BASE_UNPACK_SCRIPT, baseUnpackCommand, SYSTEM_FOLDERS_SCRIPT, systemFoldersCommand, systemMoveCommand, helperCommand, helperUser, isHelperCommand, isHelperEnv, isHelperTarget, isRepository, resticEnvRefused, SSH_TARGET, emptyScript, newMachineIdScript, DROP_DEVICES, BACKUP_EXCLUDES, RESTIC_COMMANDS, RESTIC_ENV_REFUSED, type HelperCommand,
} from '../../services/helperCommands'
import { HOLD_FILE } from '../../services/hold'
import { LOCK_FILE } from '../../services/lock'
import { SYSTEM_FOLDER } from '../../services/executor/systemBase'
import { SECRETS_IN_DOCKER_DATA, VM_VAR_CACHES } from '../../services/project'

const SNAPSHOT = 'a'.repeat(64)
const HOST = '6f1c1b6e-2f6b-4d8e-9f6a-0c1d2e3f4a5b'
// tests/services/executor/hostFolders.test.ts has the links' command as it is sent
const FIXED = ['disk-free', 'disk-usage', 'mount-options', 'subid', 'kata-version', 'sysbox-version', 'nudge', 'kvm-probe', 'holder'] as const
const restic = (...cmd: string[]) => isHelperCommand('restic', { entrypoint: null, cmd })
const shell = (...cmd: string[]) => isHelperCommand('restic', { entrypoint: ['sh'], cmd })

describe('the helpers with one command', () => {
  it.each(FIXED)('%s: what starts it is what the filter takes', kind => {
    const c = helperCommand(kind)
    expect(isHelperCommand(kind, c)).toBe(true)
    expect(isHelperCommand(kind, { ...c, cmd: [...c.cmd, 'x'] })).toBe(false)
    expect(isHelperCommand(kind, { entrypoint: ['sh'], cmd: ['-c', 'id'] })).toBe(false)
  })
  it('one helper\'s command is not another\'s', () => {
    for (const kind of FIXED) for (const other of FIXED) if (kind !== other) expect(isHelperCommand(kind, helperCommand(other)), `${other} as ${kind}`).toBe(false)
  })
  it('no entrypoint: null and an empty list alike', () => {
    expect(isHelperCommand('nudge', { entrypoint: null, cmd: ['true'] })).toBe(true)
    expect(isHelperCommand('nudge', { entrypoint: [], cmd: ['true'] })).toBe(true)
    expect(isHelperCommand('nudge', { entrypoint: ['true'], cmd: [] })).toBe(false)
  })
  it('a caller that changes what it was given changes nothing for the next', () => {
    helperCommand('disk-free').entrypoint!.push('x')
    helperCommand('nudge').cmd.push('x')
    expect(isHelperCommand('disk-free', helperCommand('disk-free'))).toBe(true)
    expect(isHelperCommand('nudge', helperCommand('nudge'))).toBe(true)
  })
})

it('the kinds that name a user: those that read what is root\'s in an image that is not root by itself', () => {
  const kinds = [...FIXED, 'gvisor-version', 'export', 'export-sparse', 'system-base', 'system-folders', 'system-move', 'base-unpack', 'clone', 'restic']
  expect(kinds.filter(k => helperUser(k) === '0:0').sort()).toEqual(['disk-usage', 'export-sparse', 'kvm-probe', 'system-base'])
  for (const kind of ['probe', '', 'constructor', '__proto__', 'toString']) expect(helperUser(kind), kind).toBe('')
})

it('an unknown helper kind is refused', () => {
  for (const kind of ['probe', '', 'constructor', '__proto__', 'toString']) expect(isHelperCommand(kind, { entrypoint: null, cmd: ['true'] }), kind).toBe(false)
})

describe('export', () => {
  it('a tar of the volume, with what it leaves out', () => {
    for (const excludes of [[], SECRETS_IN_DOCKER_DATA, VM_VAR_CACHES]) expect(isHelperCommand('export', helperCommand('export', excludes))).toBe(true)
  })
  it('nothing else between, before or after', () => {
    const { cmd } = helperCommand('export', ['./a'])
    const at = cmd.indexOf('--exclude=./a')
    for (const word of ['--exclude=/etc', '--exclude=./../x', '--exclude=./a/../b', '--exclude=./', '--exclude', '--to-command=sh', '--checkpoint-action=exec=sh', '-I', './x', '--exclude=./a\n', '--exclude=./a b']) {
      expect(isHelperCommand('export', { entrypoint: null, cmd: cmd.map((w, i) => (i === at ? word : w)) }), word).toBe(false)
    }
    expect(isHelperCommand('export', { entrypoint: null, cmd: [...cmd, '/etc'] })).toBe(false)
    expect(isHelperCommand('export', { entrypoint: null, cmd: cmd.map(w => (w === '/data' ? '/' : w)) })).toBe(false)
    expect(isHelperCommand('export', { entrypoint: ['sh'], cmd })).toBe(false)
  })
  it('export-sparse: the same for a VM\'s disk file, with GNU tar; neither is the other', () => {
    for (const excludes of [[], SECRETS_IN_DOCKER_DATA]) {
      const c = helperCommand('export-sparse', excludes)
      expect(c).toEqual({ entrypoint: ['tar'], cmd: ['--sparse', '-czf', '-', ...excludes.map(e => `--exclude=${e}`), '-C', '/data', '.'] })
      expect(isHelperCommand('export-sparse', c)).toBe(true)
      expect(isHelperCommand('export', c)).toBe(false)
      expect(isHelperCommand('export-sparse', helperCommand('export', excludes))).toBe(false)
    }
    const { entrypoint, cmd } = helperCommand('export-sparse', ['./a'])
    const at = cmd.indexOf('--exclude=./a')
    for (const word of ['--exclude=./../x', '--to-command=sh', '--checkpoint-action=exec=sh', '--use-compress-program=sh', '-I', './x', '--exclude=./a\n']) {
      expect(isHelperCommand('export-sparse', { entrypoint, cmd: cmd.map((w, i) => (i === at ? word : w)) }), word).toBe(false)
    }
    expect(isHelperCommand('export-sparse', { entrypoint, cmd: [...cmd, '/etc'] })).toBe(false)
    expect(isHelperCommand('export-sparse', { entrypoint: null, cmd: ['tar', ...cmd] })).toBe(false)
    expect(isHelperCommand('export-sparse', { entrypoint: ['sh'], cmd })).toBe(false)
  })
})

describe('the folders behind the overlays, in volumes', () => {
  const REF = `ghcr.io/x/foxglove@sha256:${'a'.repeat(64)}`
  it('what starts them is what the filter takes, word by word', () => {
    expect(baseStreamCommand(1, 2, ['etc'])).toEqual({ entrypoint: ['/bin/sh'], cmd: ['-c', BASE_STREAM_SCRIPT, 'sh', '1', '2', 'etc'] })
    const move = systemMoveCommand(['etc', 'usr'])
    expect(isHelperCommand('system-move', move)).toBe(true)
    for (const dirs of [[], ['/etc'], ['..'], ['etc', '-x'], ['Etc']]) expect(isHelperCommand('system-move', systemMoveCommand(dirs)), String(dirs)).toBe(false)
    expect(isHelperCommand('system-move', { ...move, cmd: move.cmd.map((c, i) => (i === 2 ? `${c}; id` : c)) })).toBe(false)
    expect(isHelperCommand('system-move', { ...move, entrypoint: ['bash'] })).toBe(false)
    expect(baseUnpackCommand(1, 2, REF, ['etc', 'usr'])).toEqual({ entrypoint: null, cmd: ['sh', '-c', BASE_UNPACK_SCRIPT, 'sh', '1', '2', REF, 'etc', 'usr'] })
    expect(baseCheckCommand()).toEqual({ entrypoint: null, cmd: ['test', '-f', '/b/complete'] })
    expect(systemFoldersCommand(1, 2, ['etc'])).toEqual({ entrypoint: null, cmd: ['sh', '-c', SYSTEM_FOLDERS_SCRIPT, 'sh', '1', '2', 'etc'] })
    const all = { 'system-base': baseStreamCommand(1, 2, ['etc']), 'base-unpack': baseUnpackCommand(1, 2, REF, ['etc']), 'system-folders': systemFoldersCommand(1, 2, ['etc']) }
    for (const [kind, c] of Object.entries(all)) for (const other of Object.keys(all)) expect(isHelperCommand(other, c), `${kind} as ${other}`).toBe(kind === other)
    for (const [kind, c] of Object.entries(all)) {
      expect(isHelperCommand(kind, { ...c, cmd: c.cmd.map(w => (w.includes('set -eu') ? `${w}; id` : w)) }), kind).toBe(false)
      expect(isHelperCommand(kind, { ...c, cmd: [...c.cmd, '/usr'] }), kind).toBe(false)
      expect(isHelperCommand(kind, { ...c, cmd: [...c.cmd, 'etc'] }), `${kind}: twice`).toBe(false)
      expect(isHelperCommand(kind, { ...c, cmd: c.cmd.filter(w => w !== 'etc') }), kind).toBe(false)
      expect(isHelperCommand(kind, { ...c, cmd: c.cmd.map(w => (w === '1' ? '-1' : w)) }), kind).toBe(false)
    }
    expect(isHelperCommand('base-unpack', { entrypoint: ['sh'], cmd: baseCheckCommand().cmd })).toBe(false)
  })
  it('the name of an image, and no option or shell word', () => {
    for (const ref of [REF, `sha256:${'a'.repeat(64)}`]) expect(isHelperCommand('base-unpack', baseUnpackCommand(1, 2, ref, ['etc']))).toBe(true)
    for (const ref of ['', '-x', 'a b', '$(id)', 'a\nb', 'a'.repeat(301)]) expect(isHelperCommand('base-unpack', baseUnpackCommand(1, 2, ref, ['etc'])), ref).toBe(false)
  })
})

describe('restic', () => {
  const backup = (tags: string[] = ['p9m:backup', 'name:p9m-a', 'owner:a@b.c']) =>
    ['backup', '--json', '--quiet', '--host', HOST, ...tags.flatMap(t => ['--tag', t]), ...BACKUP_EXCLUDES.flatMap(e => ['--exclude', e]), '/data']
  const real: string[][] = [
    ['cat', 'config'], ['init'], ['unlock'], backup(), backup([]), ['snapshots', '--json'], ['snapshots', '--json', '--host', HOST],
    ['ls', '--json', SNAPSHOT, '/data'], ['ls', '--json', SNAPSHOT, '/data/_config/ports.json'], ['dump', SNAPSHOT, '/data/_config/backup-manifest.json'],
    ['restore', SNAPSHOT, '--target', '/', '--include', '/data/sandbox_opt'], ['forget', SNAPSHOT], ['forget', SNAPSHOT, 'b'.repeat(64)],
    ['forget', '--host', HOST, '--tag', 'p9m:backup', '--group-by', 'host', '--keep-last', '7'], ['prune'], ['check', '--read-data-subset=5%'],
    ['stats', '--mode', 'raw-data', '--json'],
  ]

  it('what restic.ts runs passes, and every command listed is one of them', () => {
    for (const cmd of real) expect(restic(...cmd), cmd.join(' ')).toBe(true)
    expect([...new Set(real.map(cmd => cmd[0]))].sort()).toEqual([...RESTIC_COMMANDS].sort())
  })
  it('again after a lock: with its wait, at its place only, and not for init and unlock', () => {
    for (const [command, ...rest] of real) expect(restic(command, '--retry-lock', '2m', ...rest), command).toBe(!['init', 'unlock'].includes(command))
    expect(restic('prune', '--retry-lock', '9h')).toBe(false)
    expect(restic('prune', '--retry-lock')).toBe(false)
    expect(restic('snapshots', '--json', '--retry-lock', '2m')).toBe(false)
    expect(restic('--retry-lock', '2m', 'prune')).toBe(false)
  })
  it('a listed command passes, an option that runs a program does not', () => {
    expect(isHelperCommand('restic', { entrypoint: null, cmd: ['snapshots', '--json'] })).toBe(true)
    for (const cmd of [['mount', '/x'], ['self-update'], ['snapshots', '-o', 'sftp.command=sh'], ['snapshots', '--option=sftp.command=sh'], ['cat', '--password-command', 'sh'], ['restore', 'latest', '--target', '/cache']])
      expect(isHelperCommand('restic', { entrypoint: null, cmd })).toBe(false)
  })
  it('no other option on any command, wherever it stands', () => {
    for (const cmd of real) {
      for (const more of [['-o', 'sftp.command=sh'], ['--option=sftp.command=sh'], ['--password-command', 'sh'], ['--password-command=sh'], ['--cacert', '/x'], ['--files-from', '/x'], ['--repo', '/x'], ['--json=x'], ['--jso']]) {
        for (let at = 0; at <= cmd.length; at++) expect(restic(...cmd.slice(0, at), ...more, ...cmd.slice(at)), `${cmd[0]} ${more[0]} at ${at}`).toBe(false)
      }
    }
  })
  it('no other path, backup or value', () => {
    for (const cmd of [
      [], ['cat', 'masterkey'], ['cat'], ['ls', '--json', 'latest', '/data'], ['ls', '--json', SNAPSHOT, '/'], ['ls', '--json', SNAPSHOT, '/data/_config/../sandbox_opt/x'],
      ['dump', SNAPSHOT, '/data/sandbox_opt/x'], ['dump', SNAPSHOT, '/data/_config/'], ['dump', SNAPSHOT, '/data'],
      ['restore', SNAPSHOT, '--target', '/cache', '--include', '/data/sandbox_opt'], ['restore', SNAPSHOT, '--target', '/', '--include', '/'],
      ['restore', SNAPSHOT, '--target', '/', '--include', '/data/../etc'], ['restore', SNAPSHOT, '--target', '/', '--include', '/data/a/b'],
      ['restore', SNAPSHOT, '--target', '/', '--include', '/data/*'], ['restore', SNAPSHOT, '--target', '/', '--include', '/data/..'],
      ['restore', SNAPSHOT, '--target', '/', '--include', '/root/.ssh'], ['restore', SNAPSHOT, '--target', '/'], ['restore', `${SNAPSHOT}:/data`, '--target', '/', '--include', '/data/x'],
      ['forget'], ['forget', '--host', '', '--tag', 'p9m:backup', '--group-by', 'host', '--keep-last', '7'],
      ['forget', '--host', HOST, '--tag', 'p9m:backup', '--group-by', 'host', '--keep-last', '0'], ['forget', '--host', HOST, '--tag', 'x', '--group-by', 'host', '--keep-last', '7'],
      ['snapshots', '--json', '--host', ''], ['snapshots', '--json', '--host', '-o'], ['prune', 'x'],
      backup(['a,b']), backup().map(w => (w === '/data' ? '/' : w)), [...backup(), '/root/.ssh'], backup().filter(w => w !== '--quiet'),
      // Without its excludes a backup would hold a teleported project's secrets
      ['backup', '--json', '--quiet', '--host', HOST, '/data'], backup().map(w => (w === BACKUP_EXCLUDES[0] ? '/x' : w)),
    ]) expect(restic(...cmd), cmd.join(' ')).toBe(false)
  })
  it('the backup leaves out the files that belong to this server', () => {
    for (const f of ['ssh-host-keys', HOLD_FILE, LOCK_FILE, SYSTEM_FOLDER]) expect(BACKUP_EXCLUDES).toContain(`/data/_config/${f}`)
  })
  it('its scripts, and no other', () => {
    expect(shell('-ec', DROP_DEVICES)).toBe(true)
    // The last as a runtime of the admin's own may name a volume
    for (const s of ['docker_data', 'sandbox_opt', 'system_etc', 'My.data-1']) expect(shell('-ec', emptyScript(s)), s).toBe(true)
    for (const s of ['', '..', '-x', 'a b', 'a;id', 'a/b', '$(id)', 'a\n', '*']) expect(shell('-ec', emptyScript(s)), s).toBe(false)
    expect(shell('-c', DROP_DEVICES)).toBe(false)
    expect(shell('-ec', `${DROP_DEVICES}; id`)).toBe(false)
    expect(shell('-ec', `${emptyScript('sandbox_opt')}; id`)).toBe(false)
    expect(shell('-ec', DROP_DEVICES, 'x')).toBe(false)
    for (const s of ['system_etc', 'system_var', 'sandbox_etc', 'sandbox_var']) expect(shell('-ec', newMachineIdScript(s, `/data/${s}`)!), s).toBe(true)
    expect(newMachineIdScript('docker_data', '/data/docker_data')).toBeNull()
    expect(shell('-ec', newMachineIdScript('system_etc', '/data/system_usr')!)).toBe(false)
    expect(shell('-ec', `${newMachineIdScript('system_etc', '/data/system_etc')}; id`)).toBe(false)
    // docker_data has its own script, which keeps the secrets
    expect(shell('-ec', emptyScript('sandbox_opt').replaceAll('sandbox_opt', 'docker_data'))).toBe(false)
    expect(isHelperCommand('restic', { entrypoint: ['/bin/sh'], cmd: ['-ec', DROP_DEVICES] })).toBe(false)
    expect(isHelperCommand('restic', { entrypoint: ['restic'], cmd: ['snapshots', '--json'] })).toBe(false)
  })
})

describe('the environment', () => {
  const PROXIES = ['HTTP_PROXY', 'HTTPS_PROXY', 'FTP_PROXY', 'NO_PROXY', 'ALL_PROXY'].flatMap(n => [`${n}=http://proxy:3128`, `${n.toLowerCase()}=x`])
  it('none of ours but restic has any: only the proxy the docker CLI adds from its own settings', () => {
    for (const kind of [...FIXED, 'export', 'export-sparse', 'system-base', 'system-folders', 'base-unpack', 'clone']) {
      expect(isHelperEnv(kind, false, []), kind).toBe(true)
      expect(isHelperEnv(kind, false, PROXIES), kind).toBe(true)
      for (const e of ['PATH=/data/bin', 'LD_PRELOAD=/data/x.so', 'AWS_ACCESS_KEY_ID=x', 'X=1', 'PATH', '', 'HTTP_PROXY2=x']) expect(isHelperEnv(kind, false, [...PROXIES, e]), `${kind} ${e}`).toBe(false)
    }
    expect(isHelperEnv('probe', false, ['PATH=/x'])).toBe(false)
  })
  it('nor restic\'s shell, which works on untrusted data', () => {
    expect(isHelperEnv('restic', true, PROXIES)).toBe(true)
    for (const e of ['RESTIC_PASSWORD=x', 'AWS_ACCESS_KEY_ID=x', 'PATH=/data']) expect(isHelperEnv('restic', true, [e]), e).toBe(false)
  })
  it('restic: any provider\'s, none that names a program, or a file that can name one', () => {
    for (const n of ['B2_ACCOUNT_ID', 'AZURE_ACCOUNT_KEY', 'GOOGLE_PROJECT_ID', 'GOOGLE_APPLICATION_CREDENTIALS', 'OS_PASSWORD', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'ST_KEY', 'RESTIC_REST_PASSWORD', 'RESTIC_COMPRESSION']) {
      expect(resticEnvRefused(n), n).toBe(false)
      expect(isHelperEnv('restic', false, [`${n}=a=b`]), n).toBe(true)
    }
    for (const n of ['RESTIC_PASSWORD_COMMAND', 'RESTIC_FROM_PASSWORD_COMMAND', 'RESTIC_REPOSITORY_FILE', 'PATH', 'LD_PRELOAD', 'LD_LIBRARY_PATH', 'HOME', 'ENV', 'BASH_ENV', 'RCLONE_CONFIG', 'RCLONE_X',
      'AWS_SHARED_CREDENTIALS_FILE', 'AWS_CONFIG_FILE', 'GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES', 'SSH_ASKPASS', 'SSH_ASKPASS_REQUIRE', 'SSH_SK_HELPER', 'SSH_PKCS11_HELPER', 'OPENSSL_CONF']) {
      expect(resticEnvRefused(n), n).toBe(true)
      for (const e of [`${n}=x`, n, `${n}=`]) expect(isHelperEnv('restic', false, ['B2_ACCOUNT_ID=x', e]), e).toBe(false)
    }
  })
  it('the names it may not get are the ones the docs give an admin', () => {
    for (const file of ['docs/backups.md', 'docs/upgrading.md']) {
      const text = fs.readFileSync(file, 'utf8')
      for (const n of RESTIC_ENV_REFUSED) expect(text, file).toContain(`\`${n}\``)
    }
  })
  it('its repository: the forms restic.ts sends, and no other', () => {
    for (const r of ['/repo', 's3:https://s3.x.io/b', 'sftp:me@host:/x', 'sftp:host:x', 'sftp://me@host:22//x', 'sftp://me@[2001:db8::7]:22/x', 'rest:https://me:pw@x.io/', 'b2:b:p', 'azure:c:/', 'gs:b:/', 'swift:c:/p']) {
      expect(isRepository(r), r).toBe(true)
      expect(isHelperEnv('restic', false, [`RESTIC_REPOSITORY=${r}`]), r).toBe(true)
    }
    // The last: ssh would take such a host for an option
    for (const r of ['', 'rclone:x:y', 'local:/repo', '/repo2', '/', '/data/x', 'RCLONE:x', ' s3:x', 'x\ns3:y', 'sftp:-oProxyCommand=id:/x', 'sftp:me@-oProxyCommand=id:/x', 'sftp:a/b@-oProxyCommand=id:/x', 'sftp://me@-oProxyCommand=id/x', 'sftp://-oX/x', 'sftp://[-oX=y]/d', 'sftp://me@[-oX=y]:22/d', 'sftp:[-oX=y]:/d']) {
      expect(isRepository(r), r).toBe(false)
      expect(isHelperEnv('restic', false, ['RESTIC_REPOSITORY=/repo', `RESTIC_REPOSITORY=${r}`]), r).toBe(false)
    }
    expect(isHelperEnv('restic', false, ['RESTIC_REPOSITORY'])).toBe(false)
  })
})

describe('where something may be mounted', () => {
  const OK: Record<string, string[]> = {
    'disk-free': ['/d'], 'disk-usage': ['/d/p9m-a_docker_data', `/d/${'a'.repeat(64)}`], 'mount-options': ['/m', '/r'], subid: ['/subuid', '/subgid'], 'system-base': [], 'system-move': ['/s', '/from'], 'system-folders': ['/s'], 'base-unpack': ['/b'], holder: ['/system', '/base'],
    'kata-version': ['/kata-shim'], 'sysbox-version': ['/sysbox-runc'], 'gvisor-version': ['/runsc'], export: ['/data'], 'export-sparse': ['/data'], clone: ['/data'], nudge: [], 'kvm-probe': [],
    restic: ['/cache', '/repo', SSH_TARGET, '/data/docker_data', '/data/system_etc', '/data/My.data-1', '/data/_config'],
  }
  it('each kind its own, and no other\'s', () => {
    const all = [...new Set(Object.values(OK).flat())]
    for (const [kind, own] of Object.entries(OK)) for (const t of all) expect(isHelperTarget(kind, t), `${kind} ${t}`).toBe(own.includes(t))
  })
  it('never over a program, and only in the plain form', () => {
    for (const kind of [...Object.keys(OK), 'probe', 'constructor']) {
      for (const t of ['', '/', '/usr/bin', '/usr/bin/restic', '/bin', '/lib', '/etc', '/root', '/root/.ssh/config', '/data/', '/data//x', '/data/..', '/data/../usr/bin', '/data/a/b', '/data/_config/x', '/data/_x', '/d/', '/d/..', '/d/../bin', '/d/a/b', '/cache/', '/cache/../bin', '/out/x', 'data', '/data\n']) {
        expect(isHelperTarget(kind, t), `${kind} ${JSON.stringify(t)}`).toBe(false)
      }
    }
  })
})

it('a word that is no text is no command', () => {
  for (const cmd of [[1], [null], [['true']], 'true', { 0: 'true', length: 1 }]) expect(isHelperCommand('nudge', { entrypoint: null, cmd } as unknown as HelperCommand)).toBe(false)
  expect(isHelperCommand('kata-version', { entrypoint: '/kata-shim', cmd: ['--version'] } as unknown as HelperCommand)).toBe(false)
})

// The filter runs beside the Docker socket, and loads this module
it('the module loads nothing but Node\'s standard library', () => {
  const text = fs.readFileSync(path.join(__dirname, '..', '..', 'services', 'helperCommands.ts'), 'utf8')
  for (const m of text.matchAll(/from '([^']+)'|import\('([^']+)'\)|require\('([^']+)'\)/g)) expect(m[1] ?? m[2] ?? m[3]).toMatch(/^node:/)
})
