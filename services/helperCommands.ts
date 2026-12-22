/**
 * The commands of Purgatorium's short-lived helper containers (label p9m.helper=<kind>). The code that starts a helper
 * takes its command from here, and docker-filter lets a helper run nothing else (isHelperCommand): it runs as root with
 * folders of the host. Only Node's standard library here: the filter loads this beside the Docker socket.
 */

export type HelperKind = 'disk-free' | 'disk-usage' | 'mount-options' | 'subid' | 'system-base' | 'kata-version'
  | 'sysbox-version' | 'export' | 'nudge' | 'kvm-probe' | 'restic' | 'clone'
/** entrypoint null: the image's own */
export interface HelperCommand { entrypoint: string[] | null; cmd: string[] }

// ---- The kinds with one command

/** Allocated blocks, not file sizes: the qemu runtime's inner Docker disk is one sparse file as large as the limit, mostly
 * holes. One line per volume (`<KiB>\t/d/<volume>`) */
export const DU_COMMAND = 'nice -n 19 du -sk /d/*'

const FIXED: ReadonlyMap<string, HelperCommand> = new Map(Object.entries({
  'disk-free': { entrypoint: ['sh', '-c', 'df -Pk /d | tail -1'], cmd: [] },
  'disk-usage': { entrypoint: ['sh', '-c', DU_COMMAND], cmd: [] },
  'mount-options': { entrypoint: null, cmd: ['awk', '$2 == "/m" { o = $4 } END { print o }', '/proc/self/mounts'] },
  subid: { entrypoint: null, cmd: ['sh', '-c', 'cat /subuid; echo ---; cat /subgid'] },
  'kata-version': { entrypoint: ['/kata-shim'], cmd: ['--version'] },
  'sysbox-version': { entrypoint: ['/sysbox-runc'], cmd: ['--version'] },
  nudge: { entrypoint: null, cmd: ['true'] },
  'kvm-probe': { entrypoint: ['test', '-w', '/dev/kvm'], cmd: [] },
}))

// ---- system-base

/**
 * The script a helper of the image itself runs as root (with runc, not sysbox): its folders into /bases/<tmp>, every
 * owner moved up by the shift. GNU tar's owner and group maps do the shift, so modes (setuid) and attributes (file
 * capabilities) are set after the owner, as tar always does. Docker's own files in /etc (hosts, hostname, resolv.conf)
 * stay out: empty, as in the image; Docker mounts its own over them in the sandbox.
 */
export const EXTRACT_SCRIPT = [
  'set -eu',
  'out=/out; uid=$1; gid=$2; shift 2',
  'cd /',
  'map() { sort -un | while read -r n; do echo "+$n +$((n + $1))"; done; }',
  'find "$@" -xdev -printf "%U\\n" | map "$uid" > /tmp/uid-map',
  'find "$@" -xdev -printf "%G\\n" | map "$gid" > /tmp/gid-map',
  'tar --create --file=- --numeric-owner --owner-map=/tmp/uid-map --group-map=/tmp/gid-map --xattrs --xattrs-include="*" --one-file-system --anchored --exclude=etc/hosts --exclude=etc/hostname --exclude=etc/resolv.conf "$@" | tar --extract --file=- --directory="$out" --numeric-owner --same-owner --preserve-permissions --xattrs --xattrs-include="*"',
  'if [ -d "$out/etc" ]; then for f in hosts hostname resolv.conf; do : > "$out/etc/$f"; chown "$uid:$gid" "$out/etc/$f"; chmod 644 "$out/etc/$f"; done; fi',
].join('\n')

// ---- restic

/** As in clone-sandbox.mjs: of the devices, untrusted, only 0:0 stay (the overlay whiteouts a Docker's data needs). */
export const DROP_DEVICES = `find /data \\( -type b -o -type c \\) -exec sh -c 'for f; do [ "$(stat -c %t:%T "$f")" = 0:0 ] || rm -f "$f"; done' _ {} +`

/** Empties the volume at /data/<suffix>. No link in it is followed: find and rm do not. */
export function emptyScript(suffix: string): string {
  const all = (dir: string, but = '') => `find ${dir} -mindepth 1 -maxdepth 1 ${but}-exec rm -rf {} +`
  const dir = `/data/${suffix}`
  if (suffix !== 'docker_data') return all(dir)
  const volumes = `${dir}/volumes`
  return `[ -d ${volumes} ] && [ ! -L ${volumes} ] || rm -f ${volumes}; ${all(dir, '! -name volumes ')}; ` +
    `[ ! -d ${volumes} ] || ${all(volumes, '! -name claude_secrets ')}`
}

export const RESTIC_COMMANDS = ['cat', 'init', 'backup', 'snapshots', 'restore', 'ls', 'dump', 'forget', 'prune', 'check', 'unlock', 'stats'] as const
/** Environment names restic's container may not get: they name a program to run */
export const RESTIC_ENV_REFUSED = ['RESTIC_PASSWORD_COMMAND', 'RESTIC_FROM_PASSWORD_COMMAND'] as const
/** Another command may hold the repository for a moment (forget, prune) */
export const RESTIC_WAIT = ['--retry-lock', '2m']
// A VM sandbox's apt cache, /var/tmp and journal (its sandbox_var volume): rebuilt or not needed, often large. Their
// contents only: the folders stay (journald keeps a journal only in a /var/log/journal that is there)
const VM_CACHES = ['sandbox_var', 'system_var'].flatMap(v => [`/data/${v}/cache/apt/*`, `/data/${v}/tmp/*`, `/data/${v}/log/journal/*`])
/**
 * What a backup leaves out: a teleported project's secrets (never backed up, emptied or loaded), a VM's caches, and of
 * the sandbox's directory what is this server's (services/hold.ts, lock.ts) or is backed up as its volumes (system)
 */
export const BACKUP_EXCLUDES = ['/data/docker_data/volumes/claude_secrets', ...VM_CACHES,
  '/data/_config/ssh-host-keys', '/data/_config/hold.json', '/data/_config/lock.json', '/data/_config/system']

// The shapes of restic's values: never an option, a pattern, `latest`, or the empty --host that means everyone's
export const SNAPSHOT_ID = /^[0-9a-f]{64}$/
export const BACKUP_ID = /^[A-Za-z0-9][A-Za-z0-9-]*$/
export const VOLUME_SUFFIX = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/
/** restic splits a tag at a comma: an owner's could become one of ours */
export const BACKUP_TAG = /^[^,]+$/

// ---- Starting one

/** How a helper is started. The kinds with arguments: export (excludes), system-base (uid, gid, dirs) */
export function helperCommand(kind: Exclude<HelperKind, 'restic' | 'clone'>, args: string[] = []): HelperCommand {
  if (kind === 'export') return { entrypoint: null, cmd: ['tar', 'czf', '-', ...args.map(e => `--exclude=${e}`), '-C', '/data', '.'] }
  if (kind === 'system-base') return { entrypoint: ['/bin/sh'], cmd: ['-c', EXTRACT_SCRIPT, 'sh', ...args] }
  const { entrypoint, cmd } = FIXED.get(kind)!
  return { entrypoint: entrypoint && [...entrypoint], cmd: [...cmd] }
}

// ---- Checking one: whole words, each at its place

const same = (words: string[], other: readonly string[]) => words.length === other.length && words.every((w, i) => w === other[i])

/** `before`, any number of --exclude=./<path> with no "..", then `-C /data .` */
function isTar(words: string[], before: string[]): boolean {
  const after = ['-C', '/data', '.']
  const between = words.slice(before.length, -after.length)
  return same(words, [...before, ...between, ...after]) && between.every(w => /^--exclude=\.(\/[A-Za-z0-9_.*-]+)+$/.test(w) && !w.split('/').includes('..'))
}

// scripts/clone-sandbox.mjs, which plain node runs, has its own; tests/services/cloneSandbox.test.ts holds it to these
const CLONE_TAR = ['--xattrs', '--xattrs-include=*', '--numeric-owner']
const CLONE_PACK = ['tar', ...CLONE_TAR, '--sparse', '-czf', '-']
const CLONE_UNPACK = `set -e; find /data -mindepth 1 -delete; tar ${CLONE_TAR.map(f => `'${f}'`).join(' ')} -xzf - -C /data; ${DROP_DEVICES}`

const isSystemBase = ([c, script, sh, uid, gid, ...dirs]: string[]) =>
  c === '-c' && script === EXTRACT_SCRIPT && sh === 'sh' && [uid, gid].every(id => id !== undefined && /^\d{1,10}$/.test(id)) &&
  dirs.length > 0 && dirs.every(d => /^[a-z]{1,16}$/.test(d))

const isVolumePath = (p: string) => p.startsWith('/data/') && VOLUME_SUFFIX.test(p.slice('/data/'.length))
/** A file of the sandbox's directory */
const isConfigPath = (p: string) => /^\/data\/_config\/[^/]/.test(p) && !p.split('/').includes('..')

function isBackup(words: string[]): boolean {
  const before = ['--json', '--quiet', '--host']
  const after = [...BACKUP_EXCLUDES.flatMap(e => ['--exclude', e]), '/data']
  const tags = words.slice(before.length + 1, -after.length)
  return same(words, [...before, words[before.length], ...tags, ...after]) && BACKUP_ID.test(words[before.length]) &&
    tags.length % 2 === 0 && tags.every((w, i) => (i % 2 ? BACKUP_TAG.test(w) : w === '--tag'))
}

/** What services/backup/restic.ts runs: the words after the command, without RESTIC_WAIT */
const RESTIC: Record<typeof RESTIC_COMMANDS[number], (words: string[]) => boolean> = {
  cat: w => same(w, ['config']),
  init: w => !w.length,
  unlock: w => !w.length,
  prune: w => !w.length,
  backup: isBackup,
  snapshots: w => same(w, ['--json']) || (w.length === 3 && w[0] === '--json' && w[1] === '--host' && BACKUP_ID.test(w[2])),
  restore: w => w.length === 5 && SNAPSHOT_ID.test(w[0]) && same(w.slice(1, 4), ['--target', '/', '--include']) && isVolumePath(w[4]),
  ls: w => w.length === 3 && w[0] === '--json' && SNAPSHOT_ID.test(w[1]) && (w[2] === '/data' || isConfigPath(w[2])),
  dump: w => w.length === 2 && SNAPSHOT_ID.test(w[0]) && isConfigPath(w[1]),
  forget: w => (w.length > 0 && w.every(id => SNAPSHOT_ID.test(id))) ||
    (w.length === 8 && w[0] === '--host' && BACKUP_ID.test(w[1]) && same(w.slice(2, 7), ['--tag', 'p9m:backup', '--group-by', 'host', '--keep-last']) && /^[1-9]\d*$/.test(w[7])),
  check: w => same(w, ['--read-data-subset=5%']),
  stats: w => same(w, ['--mode', 'raw-data', '--json']),
}

function isRestic([command, ...words]: string[]): boolean {
  const name = RESTIC_COMMANDS.find(c => c === command)
  if (!name) return false
  // restic.ts waits for a lock with any but these two
  const waits = name !== 'init' && name !== 'unlock' && same(words.slice(0, RESTIC_WAIT.length), RESTIC_WAIT)
  return RESTIC[name](waits ? words.slice(RESTIC_WAIT.length) : words)
}

function isResticScript(script: string): boolean {
  if (script === DROP_DEVICES || script === emptyScript('docker_data')) return true
  const suffix = /^find \/data\/(\S+) /.exec(script)?.[1]
  return suffix !== undefined && VOLUME_SUFFIX.test(suffix) && script === emptyScript(suffix)
}

const isWords = (v: unknown): v is string[] => Array.isArray(v) && v.every(w => typeof w === 'string')

/** Whether these are a command of that kind. Unknown kind: false */
export function isHelperCommand(kind: string, c: HelperCommand): boolean {
  const entrypoint = c.entrypoint ?? [], { cmd } = c
  if (!isWords(entrypoint) || !isWords(cmd)) return false
  switch (kind) {
    case 'export': return !entrypoint.length && isTar(cmd, ['tar', 'czf', '-'])
    case 'clone': return !entrypoint.length && (isTar(cmd, CLONE_PACK) || same(cmd, ['sh', '-c', CLONE_UNPACK]))
    case 'system-base': return same(entrypoint, ['/bin/sh']) && isSystemBase(cmd)
    case 'restic': return entrypoint.length ? same(entrypoint, ['sh']) && cmd.length === 2 && cmd[0] === '-ec' && isResticScript(cmd[1]) : isRestic(cmd)
    default: {
      const fixed = FIXED.get(kind)
      return fixed !== undefined && same(entrypoint, fixed.entrypoint ?? []) && same(cmd, fixed.cmd)
    }
  }
}
