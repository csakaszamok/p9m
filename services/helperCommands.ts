/**
 * The commands of Purgatorium's short-lived helper containers (label p9m.helper=<kind>). The code that starts a helper
 * takes its command from here, and docker-filter lets a helper run nothing else (isHelperCommand), nor lets its
 * environment (isHelperEnv) or a mount (isHelperTarget) put another program in its place: it may run as root (helperUser)
 * with folders of the host. Only Node's standard library here: the filter loads this beside the Docker socket.
 */

export type HelperKind = 'disk-free' | 'disk-usage' | 'mount-options' | 'subid' | 'system-base' | 'kata-version'
  | 'sysbox-version' | 'export' | 'export-sparse' | 'nudge' | 'kvm-probe' | 'restic' | 'clone' | 'system-folders' | 'system-move' | 'base-unpack' | 'holder' | 'gvisor-version'
/** entrypoint null: the image's own */
export interface HelperCommand { entrypoint: string[] | null; cmd: string[] }

// ---- The kinds with one command

/** Allocated blocks, not file sizes: the qemu runtime's inner Docker disk is one sparse file as large as the limit, mostly
 * holes. One line per volume (`<KiB>\t/d/<volume>`) */
export const DU_COMMAND = 'nice -n 19 du -sk /d/*'

const FIXED: ReadonlyMap<string, HelperCommand> = new Map(Object.entries({
  'disk-free': { entrypoint: ['sh', '-c', 'df -Pk /d | tail -1'], cmd: [] },
  'disk-usage': { entrypoint: ['sh', '-c', DU_COMMAND], cmd: [] },
  'mount-options': { entrypoint: null, cmd: ['cat', '/proc/self/mountinfo'] },
  subid: { entrypoint: null, cmd: ['sh', '-c', 'cat /subuid; echo ---; cat /subgid'] },
  'kata-version': { entrypoint: ['/kata-shim'], cmd: ['--version'] },
  'sysbox-version': { entrypoint: ['/sysbox-runc'], cmd: ['--version'] },
  'gvisor-version': { entrypoint: ['/runsc'], cmd: ['--version'] },
  nudge: { entrypoint: null, cmd: ['true'] },
  'kvm-probe': { entrypoint: ['test', '-w', '/dev/kvm'], cmd: [] },
  // Made and never started (dockerFilter/systemVolumes.ts)
  holder: { entrypoint: ['true'], cmd: [] },
}))

// ---- system-base

/**
 * The script a helper of the image itself runs as root (with runc, not sysbox): its folders as a stream, every owner
 * moved up by the shift. GNU tar's owner and group maps do the shift, so modes (setuid) and attributes (file
 * capabilities) are set after the owner, as tar always does. Docker's own files in /etc (hosts, hostname, resolv.conf)
 * stay out: empty, as in the image; Docker mounts its own over them in the sandbox. Nothing of the image's writes
 * anywhere: base-unpack makes the base of it. Its last file says that nothing was cut off: GNU tar takes an archive that
 * ends between two files for a whole one.
 */
export const BASE_STREAM_SCRIPT = [
  'set -eu',
  'uid=$1; gid=$2; shift 2',
  'cd /',
  'map() { sort -un | while read -r n; do echo "+$n +$((n + $1))"; done; }',
  'find "$@" -xdev -printf "%U\\n" | map "$uid" > /tmp/uid-map',
  'find "$@" -xdev -printf "%G\\n" | map "$gid" > /tmp/gid-map',
  ': > /tmp/complete',
  'tar --create --file=- --numeric-owner --owner-map=/tmp/uid-map --group-map=/tmp/gid-map --xattrs --xattrs-include="*" --one-file-system --anchored --exclude=etc/hosts --exclude=etc/hostname --exclude=etc/resolv.conf "$@" --directory=/tmp complete',
].join('\n')

/**
 * Makes a base in its volume, /b, of that stream. The stream is not trusted, and what becomes a folder of the volume is
 * the lower folder of overlays, whose path Docker follows on the host: a link there would lead into the host. So
 * nothing is unpacked in place: only a real folder is moved to where an overlay looks, also when this is killed half
 * way or runs twice, and one that is there is never written again. No device: the host's disks could be behind one.
 */
export const BASE_UNPACK_SCRIPT = [
  'set -eu',
  'uid=$1; gid=$2; ref=$3; shift 3',
  'no() { echo "$1" >&2; exit 1; }',
  'new_base() { [ ! -e /b/complete ] || no "this base is made already"; }',
  'new_base',
  'new=$(mktemp -d /b/.new-XXXXXX)',
  'tar --extract --file=- --directory="$new" --numeric-owner --same-owner --preserve-permissions --xattrs --xattrs-include="*"',
  '[ -f "$new/complete" ] && [ ! -L "$new/complete" ] || no "the copy of the image was cut short"',
  // tar takes the ../ off a name that begins so, and goes on
  '[ "$(ls -A "$new" | wc -l)" -eq $(($# + 1)) ] || no "the copy of the image holds something else"',
  'for d; do [ -d "$new/$d" ] && [ ! -L "$new/$d" ] || no "/$d of the image is not a folder"; done',
  'find "$new" -xdev \\( -type b -o -type c \\) -exec rm -f {} +',
  'if [ -d "$new/etc" ]; then for f in hosts hostname resolv.conf; do rm -rf "$new/etc/$f"; : > "$new/etc/$f"; chown "$uid:$gid" "$new/etc/$f"; chmod 644 "$new/etc/$f"; done; fi',
  // The stream took a while: another one may have made it since
  'new_base',
  'for d; do [ ! -e "/b/$d" ] && [ ! -L "/b/$d" ] || no "/$d of this base is there already"; done',
  'for d; do mv -T "$new/$d" "/b/$d"; done',
  'rm -rf "$new"',
  'printf "%s\\n" "$ref" > /b/image',
  ': > /b/complete',
  'chmod 555 /b',
].join('\n')
/** Whether a base is whole: also for one that is in use, since its volume is mounted read-only for it */
const BASE_CHECK = ['test', '-f', '/b/complete']

/**
 * A sandbox's upper and work folders in its volume, /s: the upper the first id of Sysbox's range, that is root in the
 * machine; the work folder the kernel's own. Those that are there stay as they are: a machine may have changed the
 * owner or mode of its /etc.
 */
export const SYSTEM_FOLDERS_SCRIPT = [
  'set -eu',
  'uid=$1; gid=$2; shift 2',
  'cd /s',
  'for d; do',
  '  [ -d "$d" ] || mkdir -m 700 "$d"',
  '  if [ ! -d "$d/upper" ]; then rm -rf "$d/.upper"; mkdir -m 755 "$d/.upper"; chown "$uid:$gid" "$d/.upper"; mv "$d/.upper" "$d/upper"; fi',
  '  [ -d "$d/work" ] || mkdir -m 700 "$d/work"',
  'done',
].join('\n')

/**
 * A tar stream with each file's attributes in one order: a file system gives them in the order they were set, or its
 * own. Of the headers only the size is read, also that of a file of 8 GB or more. What tar writes behind the end is
 * read too: with nobody left to read it, a busy host's tar dies of it without a word (141).
 */
const SORT_ATTRIBUTES = [
  'binmode STDIN; binmode STDOUT; my ($end, $size) = (0, undef);',
  'sub take { my ($n, $b) = (shift, ""); while (length($b) < $n) { read(STDIN, $b, $n - length($b), length($b)) or die "cut short\\n" } $b }',
  'while (!$end) {',
  '  my $h = take(512); print $h;',
  '  if ($h !~ /[^\\0]/) { $end = 1; last }',
  '  my $type = substr($h, 156, 1); (my $field = substr($h, 124, 12)) =~ s/[\\0 ].*//s;',
  '  my $n = $type eq "x" || !defined $size ? oct($field || 0) : $size; my $pad = (512 - $n % 512) % 512;',
  '  if ($type eq "x") {',
  '    my ($data, @records) = (take($n + $pad)); $data = substr($data, 0, $n); $size = undef;',
  '    while ($data =~ /\\G(\\d+) /gc) { my $r = substr($data, $-[0], $1); pos($data) = $-[0] + $1; push @records, $r; $size = $1 if $r =~ /^\\d+ size=(\\d+)\\n/ }',
  '    print sort(@records), "\\0" x $pad;',
  '  } else {',
  '    $size = undef;',
  '    for (my $left = $n + $pad; $left > 0;) { my $part = $left < 65536 ? $left : 65536; print take($part); $left -= $part }',
  '  }',
  '}',
  '1 while read(STDIN, my $rest, 65536);',
].join('\n')

/**
 * The changes a sandbox made before 0.26 has in its own directory (/from, its folder `system`), into its volume, /s: a
 * copy that is compared before an overlay's folder is made of it. Compared is every entry's type, mode, owner, device,
 * content, links and attributes, by the stream tar makes of each side; not the times, nor how many links a whiteout has,
 * since the kernel keeps one more in the work folder. tar leaves sockets out on both sides: their services make them.
 * complete is written last. /from is only read. bash, for its pipefail.
 */
export const SYSTEM_MOVE_SCRIPT = [
  'set -euo pipefail',
  'no() { echo "$1" >&2; exit 1; }',
  '[ -z "$(ls -A /s)" ] || no "the volume is not empty"',
  'mkdir -m 700 /s/.new',
  `sum() { tar --create --file=- --directory="$1" --sort=name --format=posix --pax-option=exthdr.name=%d/%f,delete=atime,delete=ctime --mtime=@0 --numeric-owner --xattrs --xattrs-include="*" --acls upper | perl -e '${SORT_ATTRIBUTES}' | sha256sum; }`,
  'for d; do',
  '  [ -d "/from/$d/upper" ] && [ ! -L "/from/$d" ] && [ ! -L "/from/$d/upper" ] || no "/$d has no folder of changes"',
  '  [ -z "$(find "/from/$d/upper" \\( -type b -o -type c \\) -exec stat -c %t:%T {} + | grep -vx 0:0 | head -n 1)" ] || no "/$d holds a device"',
  '  mkdir -m 700 "/s/.new/$d"',
  '  tar --create --file=- --directory="/from/$d" --sparse --format=posix --numeric-owner --xattrs --xattrs-include="*" --acls upper | tar --extract --file=- --directory="/s/.new/$d" --numeric-owner --same-owner --preserve-permissions --xattrs --xattrs-include="*" --acls',
  '  before=$(sum "/from/$d"); after=$(sum "/s/.new/$d")',
  '  [ "$before" = "$after" ] || no "the copy of /$d is not the same"',
  '  mkdir -m 700 "/s/.new/$d/work"',
  'done',
  // Docker follows a link on the way of an overlay's folder, and /from may have changed since it was looked at
  'for d; do for f in "$d" "$d/upper" "$d/work"; do [ -d "/s/.new/$f" ] && [ ! -L "/s/.new/$f" ] || no "the copy of /$f is not a folder"; done; done',
  'for d; do mv -T "/s/.new/$d" "/s/$d"; done',
  'rmdir /s/.new',
  'sync -f /s',
  ': > /s/complete',
  'sync -f /s',
].join('\n')

const inShell = (script: string, args: string[]): string[] => ['sh', '-c', script, 'sh', ...args]
export const baseStreamCommand = (uid: number, gid: number, dirs: string[]): HelperCommand => {
  const [entrypoint, ...cmd] = inShell(BASE_STREAM_SCRIPT, [String(uid), String(gid), ...dirs])
  return { entrypoint: [`/bin/${entrypoint}`], cmd }
}
/** ref: the image it is of, for the base's file `image` */
export const baseUnpackCommand = (uid: number, gid: number, ref: string, dirs: string[]): HelperCommand =>
  ({ entrypoint: null, cmd: inShell(BASE_UNPACK_SCRIPT, [String(uid), String(gid), ref, ...dirs]) })
export const baseCheckCommand = (): HelperCommand => ({ entrypoint: null, cmd: [...BASE_CHECK] })
export const systemMoveCommand = (dirs: string[]): HelperCommand => ({ entrypoint: null, cmd: ['bash', '-c', SYSTEM_MOVE_SCRIPT, 'bash', ...dirs] })
export const systemFoldersCommand = (uid: number, gid: number, dirs: string[]): HelperCommand =>
  ({ entrypoint: null, cmd: inShell(SYSTEM_FOLDERS_SCRIPT, [String(uid), String(gid), ...dirs]) })

// ---- restic

/** As in clone-sandbox.mjs: of the devices, untrusted, only 0:0 stay (the overlay whiteouts a Docker's data needs). */
export const DROP_DEVICES = `find /data \\( -type b -o -type c \\) -exec sh -c 'for f; do [ "$(stat -c %t:%T "$f")" = 0:0 ] || rm -f "$f"; done' _ {} +`

/** The volumes that hold a sysbox-vm machine's /etc and /var: overlays, or whole ones from before 0.23.7 */
const MACHINE_VOLUMES = ['system_etc', 'system_var', 'sandbox_etc', 'sandbox_var']
/**
 * For a machine copied to a new one, while both live on: a machine-id of its own in the copy's /etc, at `dir`. Written
 * into the file there, which keeps its owner and mode. An overlay's upper folder without one has its image's, which
 * foxglove replaces at the start; an empty one systemd fills in. D-Bus's own copy in /var becomes a link to it, as
 * Debian has it. The files are the sandbox's: a link is left alone. Null: another volume.
 */
export function newMachineIdScript(suffix: string, dir: string): string | null {
  if (!MACHINE_VOLUMES.includes(suffix)) return null
  if (suffix.endsWith('_etc')) return `f=${dir}/machine-id; [ -L $f ] || [ ! -f $f ] || [ ! -s $f ] || tr -d - < /proc/sys/kernel/random/uuid > $f`
  return `f=${dir}/lib/dbus/machine-id; [ -L $f ] || [ ! -f $f ] || { o=$(stat -c %u:%g $f); ln -sf /etc/machine-id $f; chown -h $o $f; }`
}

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
/**
 * Environment names restic's container may not get (LD_*: all that begin so): they name a program or a library to run, or
 * a file that can name one. Any other passes, since storage.env may hold any provider's
 */
export const RESTIC_ENV_REFUSED = ['RESTIC_PASSWORD_COMMAND', 'RESTIC_FROM_PASSWORD_COMMAND', 'RESTIC_REPOSITORY_FILE', 'PATH', 'LD_*', 'HOME',
  'ENV', 'BASH_ENV', 'RCLONE_*', 'AWS_SHARED_CREDENTIALS_FILE', 'AWS_CONFIG_FILE', 'GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES',
  'SSH_ASKPASS*', 'SSH_SK_HELPER', 'SSH_PKCS11_HELPER', 'OPENSSL_*'] as const
/** The storages over the network a repository may be on. Not rclone: it runs a program */
export const REMOTE = /^(s3|sftp|rest|b2|azure|gs|swift):/
/** Where the repository's folder is in restic's container, when it is one of the host */
export const REPOSITORY_FOLDER = '/repo'
/** Where restic's container has backup/ssh. An ssh config there may name programs: nothing else goes there */
export const SSH_TARGET = '/root/.ssh'
/** Another command may hold the repository for a moment (forget, prune) */
export const RESTIC_WAIT = ['--retry-lock', '2m']
// A VM sandbox's apt cache, /var/tmp and journal (its sandbox_var volume): rebuilt or not needed, often large. Their
// contents only: the folders stay (journald keeps a journal only in a /var/log/journal that is there)
const VM_CACHES = ['sandbox_var', 'system_var'].flatMap(v => [`/data/${v}/cache/apt/*`, `/data/${v}/tmp/*`, `/data/${v}/log/journal/*`])
/**
 * What a backup leaves out: a teleported project's secrets (never backed up, emptied or loaded), a VM's caches, and of
 * the sandbox's directory what is this server's (HOLD_FILE in services/hold.ts, LOCK_FILE in lock.ts) or is backed up as
 * its volumes (SYSTEM_FOLDER in executor/systemBase.ts)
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

/** GNU tar, which reads only the written parts of a file with holes. BusyBox tar cannot, nor unpack what this makes */
const SPARSE_TAR = ['--sparse', '-czf', '-']

/** How a helper is started. The kinds with arguments: export and export-sparse (excludes) */
export function helperCommand(kind: Exclude<HelperKind, 'restic' | 'clone' | 'system-base' | 'system-folders' | 'system-move' | 'base-unpack'>, args: string[] = []): HelperCommand {
  const volume = [...args.map(e => `--exclude=${e}`), '-C', '/data', '.']
  if (kind === 'export') return { entrypoint: null, cmd: ['tar', 'czf', '-', ...volume] }
  if (kind === 'export-sparse') return { entrypoint: ['tar'], cmd: [...SPARSE_TAR, ...volume] }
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
/** Each volume alone at /data */
const CLONE_UNPACKS = [CLONE_UNPACK, ...MACHINE_VOLUMES.map(s => `${CLONE_UNPACK}; ${newMachineIdScript(s, '/data')}`)]

const areIds = (...ids: (string | undefined)[]) => ids.every(id => id !== undefined && /^\d{1,10}$/.test(id))
/** Each once: the second would find the first in its place */
const areDirs = (dirs: string[]) => dirs.length > 0 && dirs.every(d => /^[a-z]{1,16}$/.test(d)) && new Set(dirs).size === dirs.length
const isImageRef = (ref: string | undefined) => ref !== undefined && ref.length <= 300 && /^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/.test(ref)

const isSystemBase = ([c, script, sh, uid, gid, ...dirs]: string[]) =>
  c === '-c' && script === BASE_STREAM_SCRIPT && sh === 'sh' && areIds(uid, gid) && areDirs(dirs)
/** `sh -c <script> sh <uid> <gid> …`: what follows, or null */
const afterIds = (cmd: string[], script: string) => (same(cmd.slice(0, 4), inShell(script, [])) && areIds(cmd[4], cmd[5]) ? cmd.slice(6) : null)
const isSystemMove = (cmd: string[]) => same(cmd, systemMoveCommand(cmd.slice(4)).cmd) && areDirs(cmd.slice(4))
const isSystemFolders = (cmd: string[]) => areDirs(afterIds(cmd, SYSTEM_FOLDERS_SCRIPT) ?? [])
function isBaseUnpack(cmd: string[]): boolean {
  const [ref, ...dirs] = afterIds(cmd, BASE_UNPACK_SCRIPT) ?? []
  return same(cmd, BASE_CHECK) || (isImageRef(ref) && areDirs(dirs))
}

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
  if (suffix !== undefined) return VOLUME_SUFFIX.test(suffix) && script === emptyScript(suffix)
  return MACHINE_VOLUMES.some(s => script === newMachineIdScript(s, `/data/${s}`))
}

const isWords = (v: unknown): v is string[] => Array.isArray(v) && v.every(w => typeof w === 'string')

/** Whether these are a command of that kind. Unknown kind: false */
export function isHelperCommand(kind: string, c: HelperCommand): boolean {
  const entrypoint = c.entrypoint ?? [], { cmd } = c
  if (!isWords(entrypoint) || !isWords(cmd)) return false
  switch (kind) {
    case 'export': return !entrypoint.length && isTar(cmd, ['tar', 'czf', '-'])
    case 'export-sparse': return same(entrypoint, ['tar']) && isTar(cmd, SPARSE_TAR)
    case 'clone': return !entrypoint.length && (isTar(cmd, CLONE_PACK) || CLONE_UNPACKS.some(script => same(cmd, ['sh', '-c', script])))
    case 'system-base': return same(entrypoint, ['/bin/sh']) && isSystemBase(cmd)
    case 'system-folders': return !entrypoint.length && isSystemFolders(cmd)
    case 'system-move': return !entrypoint.length && isSystemMove(cmd)
    case 'base-unpack': return !entrypoint.length && isBaseUnpack(cmd)
    case 'mount-options': return !entrypoint.length && (same(cmd, FIXED.get(kind)!.cmd) || isLinks(cmd))
    case 'restic': return entrypoint.length ? same(entrypoint, ['sh']) && cmd.length === 2 && cmd[0] === '-ec' && isResticScript(cmd[1]) : isRestic(cmd)
    default: {
      const fixed = FIXED.get(kind)
      return fixed !== undefined && same(entrypoint, fixed.entrypoint ?? []) && same(cmd, fixed.cmd)
    }
  }
}

/** What is a link on the way to a folder below /r: a line per word, where the link leads, empty for none. Reads only */
const LINKS_SCRIPT = 'cd /r && for p; do if [ -L "$p" ]; then readlink "$p"; else echo; fi; done'
/** ways: a, a/b, a/b/c */
export const linksCommand = (ways: string[]): string[] => ['sh', '-c', LINKS_SCRIPT, 'sh', ...ways]
const isLinks = (cmd: string[]) => cmd.length > 4 && same(cmd, linksCommand(cmd.slice(4))) && cmd.slice(4).every(w => !w.startsWith('/') && !w.split('/').includes('..'))

// ---- What else could choose the program

/** What the docker CLI adds to a container on its own, from the proxies of its config.json. Ours are given nothing else */
const PROXY_ENV = ['HTTP_PROXY', 'HTTPS_PROXY', 'FTP_PROXY', 'NO_PROXY', 'ALL_PROXY'].flatMap(n => [n, n.toLowerCase()])

/** Whether docker-filter refuses this name in restic's environment */
export const resticEnvRefused = (name: string): boolean =>
  RESTIC_ENV_REFUSED.some(r => (r.endsWith('*') ? name.startsWith(r.slice(0, -1)) : name === r))

/** Whether this is a RESTIC_REPOSITORY restic.ts sends */
export function isRepository(value: string): boolean {
  if (value === REPOSITORY_FOLDER) return true
  if (!REMOTE.test(value)) return false
  if (!value.startsWith('sftp:')) return true
  // ssh takes a host that begins with - for an option, which can name a program. sftp://user@host/… (the
  // host may be in [ ], which restic takes off) or sftp:user@host:…
  const place = value.slice('sftp:'.length)
  const host = (place.startsWith('//') ? place.slice(2).split('/')[0] : place.split(':')[0]).split('@').pop()!
  return !/^\[*-/.test(host)
}

/** Whether a helper of that kind may have this environment (NAME=value). shell: restic's image with sh as its entrypoint */
export function isHelperEnv(kind: string, shell: boolean, env: string[]): boolean {
  return env.every(e => {
    const at = e.indexOf('='), name = at < 0 ? e : e.slice(0, at)
    if (kind !== 'restic' || shell) return PROXY_ENV.includes(name)
    return !resticEnvRefused(name) && (name !== 'RESTIC_REPOSITORY' || isRepository(at < 0 ? '' : e.slice(at + 1)))
  })
}

/**
 * The seccomp profile of a helper with SYS_ADMIN (restic's backup and restore, the tar of a copy): Docker's default
 * without mount and namespaces (scripts/seccomp-profile.mjs). A file of the image: the executor's docker CLI reads it
 * and sends what is in it, docker-filter compares that with its own copy. scripts/clone-sandbox.mjs has the path too.
 */
export const SYS_ADMIN_PROFILE = '/app/seccomp/sys-admin-helpers.json'

/**
 * The user a kind of helper has to name, and docker-filter takes no other. Purgatorium's own image is not root by itself,
 * and a sandbox's image may not be: these read what root owns, in a volume, in an image or in /dev. '' (any other kind):
 * it names none and is who its image says, root in the small images, nobody in Purgatorium's own
 */
const ROOT_KINDS: readonly string[] = ['disk-usage', 'export-sparse', 'kvm-probe', 'system-base'] satisfies HelperKind[]
export const helperUser = (kind: string): '0:0' | '' => ROOT_KINDS.includes(kind) ? '0:0' : ''

/** Where a version helper has the host's runtime, which is its program: only an installed runtime goes there */
export const RUNTIME_TARGETS = ['/kata-shim', '/sysbox-runc', '/runsc'] as const

/** Where a kind's container has something mounted: whole paths */
const TARGETS: ReadonlyMap<string, (t: string) => boolean> = new Map(Object.entries({
  'disk-free': t => t === '/d',
  'disk-usage': t => t.startsWith('/d/') && VOLUME_SUFFIX.test(t.slice('/d/'.length)),
  'mount-options': t => t === '/m' || t === '/r', // the folder, and the root that holds it
  subid: t => t === '/subuid' || t === '/subgid',
  'system-folders': t => t === '/s',
  'system-move': t => t === '/s' || t === '/from',
  'base-unpack': t => t === '/b',
  holder: t => t === '/system' || t === '/base',
  'kata-version': t => t === RUNTIME_TARGETS[0],
  'sysbox-version': t => t === RUNTIME_TARGETS[1],
  'gvisor-version': t => t === RUNTIME_TARGETS[2],
  export: t => t === '/data',
  'export-sparse': t => t === '/data',
  clone: t => t === '/data',
  restic: t => ['/cache', REPOSITORY_FOLDER, SSH_TARGET, '/data/_config'].includes(t) || isVolumePath(t),
} satisfies Record<string, (t: string) => boolean>))

/** Whether a helper of that kind may have something mounted there. A kind without a list: nowhere */
export const isHelperTarget = (kind: string, target: string): boolean => TARGETS.get(kind)?.(target) ?? false
