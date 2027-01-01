#!/usr/bin/env node
// Copies a sandbox: its apps, their data and its files, to a new sandbox on this server or on another one.
// In the p9m-executor container, as the admin (docs: copy-sandbox.md):
//   docker compose exec p9m-executor node /app/scripts/clone-sandbox.mjs pack <sandbox> [--no-consent --reason "..."]
//   docker compose exec p9m-executor node /app/scripts/clone-sandbox.mjs unpack <copy> [--owner <e-mail>]
// A new sandbox is made for the copy and only its volumes are replaced, so its name (Purgatorium gives it), addresses,
// certificates, keys and paths are its own, for this server.
import { spawn, execFile } from 'node:child_process'
import { saveOutput } from './save-output.mjs'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import yaml from 'js-yaml'
import { web } from './web-call.mjs'

const COPIES = process.env.P9M_COPIES_DIR ?? '/app/data/executor/copies'
const SANDBOXES = process.env.SANDBOXES_DIR ?? '/opt/sandboxes'
const RUNTIMES = process.env.P9M_RUNTIMES_DIR ?? '/app/runtimes'
// GNU tar: the overlay layers of a sandbox's Docker keep "opaque directory" marks in trusted.* attributes, which only
// it (and CAP_SYS_ADMIN) can carry; without them an image's deleted files can come back
const TAR_IMAGE = 'debian:13-slim'
const TAR_FLAGS = ['--xattrs', "--xattrs-include=*", '--numeric-owner']
// p9m.helper=clone: docker-filter lets a helper of this kind, on this image, have SYS_ADMIN, and only with this seccomp
// profile, which takes mount and namespaces from it (services/dockerFilter/p9mRules.ts; SYS_ADMIN_PROFILE in
// services/helperCommands.ts, which this script cannot load)
// No log: Docker would write the whole copy into it. No --init: it sets the terminal's process group, which that profile
// refuses. So a tar whose copy could not be written goes on to its end, unseen; it only reads
const TAR_RUN = ['run', '--rm', '--log-driver', 'none', '--label', 'p9m.helper=clone', '-i', '--network', 'none', '--cap-add', 'SYS_ADMIN',
  '--security-opt', 'seccomp=/app/seccomp/sys-admin-helpers.json']
/**
 * A project teleported into the sandbox keeps its secrets here (in docker_data): never copied, as they are never
 * archived. In the inner Docker's volumes folder, or beside a qemu sandbox's Docker image file: both, whatever the runtime
 */
export const SECRETS_IN_DOCKER_DATA = ['./claude_secrets', './volumes/claude_secrets']
/** A VM's apt cache, /var/tmp and journal (sandbox_var): rebuilt or not needed, often large */
const VM_VAR_CACHES = ['./cache/apt/*', './tmp/*', './log/journal/*']

/** A copy with whole system folders (sandbox_etc, ...) for a runtime whose system folders are overlays (${system_base}) */
export function oldSystemFolders(suffixes, runtimeFile) {
  return suffixes.some(s => /^sandbox_(etc|usr|var|opt)$/.test(s)) && fs.existsSync(runtimeFile) && fs.readFileSync(runtimeFile, 'utf8').includes('${system_base}')
}

/** In bytes: its disk limit, a label the admin set; null: it has the server's */
function diskLimitIn(text) {
  const [, n, unit] = /^(\d+)([mg])$/.exec(yaml.load(text)?.services?.sandbox?.labels?.['p9m.disk_limit'] ?? '') ?? []
  return n ? Number(n) * (unit === 'g' ? 1024 ** 3 : 1024 ** 2) : null
}

/** The disk limit its copy gets, in bytes: the admin's, or as much as its data needs when that is more. null: the server's own. disk: of GET /sandboxes/{name} */
export function diskForCopy(text, disk) {
  const needs = (disk?.used ?? 0) + 1024 ** 3
  return disk && needs > disk.limit ? needs + 1024 ** 3 : diskLimitIn(text)
}

/** noRoom in services/backup/restic.ts, for tar's words */
export const noRoom = said => /disk quota exceeded/i.test(said) ? "it does not fit into the sandbox's disk limit. Delete the sandbox, and unpack the copy again with a higher one: --disk 50g"
  : /no space left on device/i.test(said) ? "it does not fit: the sandbox's disk limit is too low for it (--disk 50g gives it a higher one), or the server's disk is full. Delete the sandbox before you unpack the copy again" : null

/** What a copy leaves out of a volume, by its suffix (as services/project.ts volumeExcludes) */
export function volumeExcludes(suffix) {
  if (suffix === 'docker_data') return SECRETS_IN_DOCKER_DATA
  if (suffix === 'sandbox_var' || suffix === 'system_var') return VM_VAR_CACHES
  return []
}

const run = promisify(execFile)
const die = (message, code = 1) => { console.error(`clone-sandbox: ${message}`); process.exit(code) }
// No control character from a server's answer reaches the terminal
const printable = text => String(text).replace(/[\x00-\x1f\x7f-\x9f]/g, '?')

const failed = err => die(printable(err instanceof Error ? err.message : String(err)))

const api = (method, url, body) => web(method, url, body)

/**
 * Reports what this script did to the audit log, through the web (POST /audit/events on its socket for the admin scripts, web-call.mjs): the script
 * never writes the log itself. A failure is said on stderr and never stops or holds up the work for long.
 */
export async function postAuditEvent(event, timeoutMs = 5000) {
  try {
    const { status, json } = await web('POST', '/audit/events', event, { timeoutMs })
    if (status >= 300) throw new Error(typeof json.error === 'string' ? `${status}: ${json.error}` : String(status))
  } catch (err) {
    console.error(`audit: not recorded (${printable(err instanceof Error ? err.message : String(err))})`)
  }
}

/** Runs work; when it throws (a full disk, a tar that fails) the event is reported as failed with why, and the error goes on. */
export async function reportFailure(event, work) {
  try {
    return await work()
  } catch (err) {
    const why = printable(err instanceof Error ? err.message : String(err)).slice(0, 300)
    await postAuditEvent({ ...event, outcome: 'failed', detail: { ...event.detail, why } })
    throw err
  }
}

async function apiOk(method, url, body) {
  const { status, json } = await api(method, url, body)
  if (status >= 300) die(`${method} ${url}: ${json.error ?? status}`)
  return json
}

const imageIn = text => /^\s*image:\s*["']?(\S*foxglove\S*?)["']?\s*$/m.exec(text)?.[1] ?? null
const sandbox = name => `/sandboxes/${encodeURIComponent(name)}`

/** A sandbox's volumes. Not the one behind a VM's system folders (services/executor/systemBase.ts): their overlays have the same, whole */
export const volumeList = name => ['volume', 'ls', '--format', '{{.Name}} {{.Label "p9m.system"}}', '--filter', `label=com.docker.compose.project=${name}`]
export const volumesIn = stdout => stdout.split('\n').map(v => v.trim()).filter(v => v && !v.includes(' '))

/** The overlays its file names that Docker does not have (a VM just moved to 0.26, in deep sleep): the copy would lack its system folders */
export const missingOverlays = (name, text, volumes) => Object.entries(yaml.load(text)?.volumes ?? {})
  .filter(([, v]) => v?.driver_opts?.type === 'overlay').map(([key]) => `${name}_${key}`).filter(v => !volumes.includes(v))

/** Throws, not die: a sandbox stopped for the copy is started again */
async function volumesToCopy(name) {
  const volumes = volumesIn((await run('docker', volumeList(name))).stdout)
  if (!volumes.length) throw new Error(`${name} has no volumes`)
  const text = sourceFile(name, 'docker-compose.yml')
  if (!text) throw new Error(`${name}: its docker-compose.yml cannot be read`)
  const missing = missingOverlays(name, text, volumes)
  if (missing.length) throw new Error(`${name} has no volume ${missing.join(', ')}, so its system folders would not be in the copy. Start it once, then run this again`)
  return volumes
}

/** When the sandbox container last started ('' when it has none): it must not change while its volumes are read or written. */
async function startedAt(name) {
  return run('docker', ['inspect', '-f', '{{.State.StartedAt}}', name]).then(r => r.stdout.trim()).catch(() => '')
}

async function isStopped(name) {
  const running = await run('docker', ['inspect', '-f', '{{.State.Running}}', name]).then(r => r.stdout.trim()).catch(() => 'false')
  return running !== 'true'
}

/** docker's arguments for a tar of a volume; --sparse: the qemu runtime's disk image is a file of holes, as large as the limit */
export function packArgs(volume, exclude) {
  return [...TAR_RUN, '-v', `${volume}:/data:ro`, TAR_IMAGE, 'tar', ...TAR_FLAGS, '--sparse', '-czf', '-', ...exclude.map(e => `--exclude=${e}`), '-C', '/data', '.']
}

async function packVolume(volume, file, exclude) {
  const hash = createHash('sha256')
  const proc = spawn('docker', packArgs(volume, exclude), { stdio: ['ignore', 'pipe', 'pipe'] })
  proc.stdout.on('data', d => hash.update(d))
  try { await saveOutput(proc, file) } catch (err) { throw new Error(`volume ${volume}: ${err.message}`) }
  return hash.digest('hex')
}

/** newMachineIdScript in services/helperCommands.ts, which says why; docker-filter lets this one run only as it is there */
function newMachineId(suffix) {
  if (/^(system|sandbox)_etc$/.test(suffix)) return '; f=/data/machine-id; [ -L $f ] || [ ! -f $f ] || [ ! -s $f ] || tr -d - < /proc/sys/kernel/random/uuid > $f'
  if (/^(system|sandbox)_var$/.test(suffix)) return '; f=/data/lib/dbus/machine-id; [ -L $f ] || [ ! -f $f ] || { o=$(stat -c %u:%g $f); ln -sf /etc/machine-id $f; chown -h $o $f; }'
  return ''
}

/**
 * The script that loads a copied volume: the copy is the source sandbox's, so untrusted. After the extract, character
 * and block devices are dropped except 0:0, the overlay whiteout a Docker's data needs (a real device would reach the
 * host's disks wherever the volume is opened as host root, as under Kata). A failed extract still fails the script.
 * A VM's /etc and /var: the copy also gets a machine-id of its own.
 */
export function unpackScript(suffix) {
  return `set -e; find /data -mindepth 1 -delete; tar ${TAR_FLAGS.map(f => `'${f}'`).join(' ')} -xzf - -C /data; ` +
    `find /data \\( -type b -o -type c \\) -exec sh -c 'for f; do [ "$(stat -c %t:%T "$f")" = 0:0 ] || rm -f "$f"; done' _ {} +${newMachineId(suffix)}`
}

function unpackVolume(volume, suffix, file) {
  return new Promise((resolve, reject) => {
    const proc = spawn('docker', [...TAR_RUN, '-v', `${volume}:/data`, TAR_IMAGE, 'sh', '-c', unpackScript(suffix)], { stdio: ['pipe', 'ignore', 'pipe'] })
    let stderr = ''
    proc.stderr.on('data', d => { stderr += d })
    // Its end closes what tar reads: a file that cannot be read fails the tar. A tar that ended first says why itself
    fs.createReadStream(file).on('error', err => { stderr += err.message; proc.stdin.destroy() }).pipe(proc.stdin)
    proc.stdin.on('error', () => {})
    proc.on('error', reject)
    proc.on('close', code => code === 0 ? resolve() : reject(new Error(`volume ${volume}: ${noRoom(stderr) ?? stderr.trim()}`)))
  })
}

function sha256(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    fs.createReadStream(file).on('data', d => hash.update(d)).on('error', reject).on('end', () => resolve(hash.digest('hex')))
  })
}

/** A sandbox's directory, under its owner's; null when there is none */
function dirOf(name) {
  for (const owner of fs.readdirSync(SANDBOXES)) {
    const dir = path.join(SANDBOXES, owner, name)
    if (fs.existsSync(path.join(dir, 'docker-compose.yml'))) return dir
  }
  return null
}

/** A file of a sandbox's directory, as text; '' when there is none */
function sourceFile(name, file) {
  const dir = dirOf(name)
  return dir && fs.existsSync(path.join(dir, file)) ? fs.readFileSync(path.join(dir, file), 'utf8') : ''
}

const sourceImage = name => imageIn(sourceFile(name, 'docker-compose.yml'))

/**
 * A sandbox's outgoing rules (egress.json) as its copy gets them: services/egress/state.ts's forCopy, which this script
 * cannot load. Without what an admin gave (their entries, private open), behind its gateway; null when there are none
 * or they cannot be read (the copy keeps those of a new sandbox). Its entries are not checked one by one (the server's
 * check is TypeScript, which this script cannot load): the server reads the file with its own check at every connection,
 * and one it cannot read closes the copy, never opens it. Envoy's file follows at the copy's first start (envoyBeforeStart).
 * owner: whether the copy's owner may use monitor mode, and the admin's mode for new sandboxes (copyOwner); null at the
 * pack (egressForPack), where the copy's owner is not known yet: the mode stays as it is, and the unpack applies the rule.
 */
export function egressForCopy(text, owner) {
  let s
  try { s = JSON.parse(text) } catch { return null }
  if (!s || typeof s !== 'object' || (s.mode !== 'block' && s.mode !== 'monitor') || typeof s.baseList !== 'boolean' || !Array.isArray(s.entries)) return null
  const mode = s.mode === 'monitor' && owner && !owner.mayMonitor ? owner.newMode : s.mode
  return { mode, baseList: s.baseList, gateway: true, entries: s.entries.filter(e => e?.role !== 'admin') }
}

/** The rules the pack puts in the copy's manifest: the mode as it is (the unpack knows the new owner, and decides there) */
export const egressForPack = text => egressForCopy(text, null)

/** services/allowlist.ts isAdminOwner */
function isAdmin(owner, env) {
  const admins = new Set((env.OIDC_ADMIN_EMAILS ?? '').split(',').map(v => v.trim().toLowerCase()).filter(Boolean))
  return owner === 'admin' || admins.has(String(owner).trim().toLowerCase())
}

/**
 * What the copy's owner may have (services/allowlist.ts isAdminOwner, services/egress/settings.ts): the admin (the local
 * one, or OIDC_ADMIN_EMAILS) may use monitor mode, an owner only when the admin's settings say so. settings: the web's
 * answer to GET /egress/settings (with no file there, the defaults: owners may, block for new sandboxes); null when it
 * could not be had, or with a problem (a damaged file): an owner gets no monitor mode and new sandboxes block, as the
 * server does with no settings it can trust.
 */
export function copyOwner(owner, env = process.env, settings = null) {
  const trusted = settings && !settings.problem ? settings : null
  const newMode = trusted?.new_mode === 'monitor' ? 'monitor' : 'block'
  return { mayMonitor: isAdmin(owner, env) || trusted?.owners_may_monitor === true, newMode }
}

/** What the source's template generated (extras.json), as extrasOf in services/extras.ts, which this script cannot load */
export function extrasIn(text) {
  let v
  try { v = JSON.parse(text ?? 'null') } catch { return null }
  return v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every(x => typeof x === 'string') ? v : null
}

/** As extrasForNew there: the passwords as they are, the sandbox's own addresses as the new one's. from, to: raw names */
export function extrasForCopy(extras, from, to, env = process.env) {
  const scheme = (env.PUBLIC_URL ?? '').startsWith('https://') ? 'https' : 'http'
  const domain = (env.APPS_DOMAIN?.trim() || env.HOST_DOMAIN?.trim() || 'lvh.me').toLowerCase()
  return Object.fromEntries(Object.entries(extras).map(([key, value]) => {
    const [all, label] = /^https?:\/\/([a-z0-9_-]+)\.[a-z0-9.-]+(?::\d+)?(?=[/?#]|$)/i.exec(value) ?? []
    if (!all || (label !== from && !label.startsWith(`${from}-`))) return [key, value]
    return [key, `${scheme}://${to}${label.slice(from.length)}.${domain}${value.slice(all.length)}`]
  }))
}

/**
 * What the copy's panel shows of it, and what is said instead. Not to another user than the source's owner: the data
 * they get may hold only a password's hash, and the password itself still opens the source. An admin sees the source's
 * anyway. to: the new sandbox, its raw name and owner
 */
export function extrasToShow(manifest, to, env = process.env) {
  const extras = manifest.extras === undefined ? null : extrasIn(JSON.stringify(manifest.extras))
  if (!extras) return { extras: null, note: "The copy does not hold the passwords the source's template generated, if it did: the panel shows none, and the source's are still the ones in the data" }
  if (!Object.keys(extras).length) return { extras: null, note: null }
  if (to.owner !== manifest.owner && !isAdmin(to.owner, env)) {
    return { extras: null, note: `The passwords the source's template generated are not shown to its new owner: they are ${manifest.owner}'s, and still open ${manifest.source}. They are the ones in the data too: change them in the apps, or have them handed over` }
  }
  return { extras: extrasForCopy(extras, String(manifest.instance), to.raw, env), note: null }
}

/** The web's egress settings, or null when they could not be had */
async function egressSettings() {
  const { status, json } = await api('GET', '/egress/settings').catch(() => ({ status: 0, json: null }))
  return status === 200 ? json : null
}

/** Why a copy cannot be loaded here (its image is not this server's: a qemu sandbox's copy is refused where it differs), or null */
export function imageProblem(copyImage, serverImage) {
  return copyImage && serverImage && copyImage !== serverImage
    ? `the copy is of image ${copyImage}, this server makes ${serverImage}: bring both servers to the same Purgatorium version` : null
}

/** Why a sandbox cannot be copied now, or null. A copy stops it, and a locked one would stay asleep after that */
export function lockProblem(info) {
  return info.locked && info.status === 'running' ? `${info.name} is locked: the stop for the copy would leave it asleep. Unlock it first (or copy it once it sleeps)` : null
}

/** A VM sandbox's declared ports in a copy's manifest (its apps), to PUT on the new one; null when there are none */
export function portsOfCopy(manifest) {
  return Array.isArray(manifest.ports) && manifest.ports.length ? manifest.ports : null
}

/** What is said of the host folders of the source, which a copy does not get: as mountsLeft in services/backup/restore.ts, which this script cannot load. null: none are known */
export function mountsLeft(mounts) {
  const had = (Array.isArray(mounts) ? mounts : []).filter(m => typeof m?.host === 'string' && typeof m.target === 'string')
  return had.length ? `Its host mounts were not made, since this server's folders may differ (Mounts in its panel): ${had.map(m => `${m.host} at ${m.target}${m.readonly ? ' (read-only)' : ''}`).join(', ')}` : null
}

/** Why a copy cannot be made with what `docker info` says of Docker's security (SecurityOptions, as JSON), or null */
export function seccompProblem(text) {
  let options
  try { options = JSON.parse(text) } catch { /* it did not say */ }
  if (options !== null && !Array.isArray(options)) return 'Docker did not say whether it has seccomp'
  return (options ?? []).some(o => /^name=seccomp(,|$)/.test(String(o))) ? null
    : "This host's Docker has no seccomp: a copy would run with rights Purgatorium does not give it (docs: Security)"
}

/** Before a sandbox is stopped or made: without seccomp Docker refuses the tar's container */
async function needSeccomp() {
  const text = await run('docker', ['info', '--format', '{{json .SecurityOptions}}'], { timeout: 30_000, killSignal: 'SIGKILL' }).then(r => r.stdout).catch(() => '')
  const problem = seccompProblem(text)
  if (problem) die(problem)
}

/** Starts the source again. Never throws: what the copy did, its error too, is said after this */
export async function startAgain(name, call = api) {
  console.log(`Starting ${name} again...`)
  const { status, json } = await call('POST', `${sandbox(name)}/start`).catch(err => ({ status: 599, json: { error: printable(err instanceof Error ? err.message : String(err)) } }))
  if (status >= 300) console.error(`clone-sandbox: ${name} did not start again: ${json.error ?? status}`)
}

/** A file of a sandbox's directory that the web reads, as the group it runs with (services/webUser.ts) */
function writeForWeb(dir, name, text) {
  const file = path.join(dir, name), tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, text, { mode: 0o640 })
  // Refused on a file system without owners
  try { fs.chownSync(tmp, fs.statSync(tmp).uid, 10001) } catch { /* the web runs as root there, or sees every file */ }
  fs.renameSync(tmp, file)
}

async function pack(name, opts) {
  await needSeccomp()
  const info = await apiOk('GET', sandbox(name))
  const locked = lockProblem(info) // before the owner's permission is used up
  if (locked) die(locked)
  // A VM sandbox's apps are its declared ports, kept in its folder, not in its volumes
  const ports = info.app_source === 'declared' ? (await apiOk('GET', `${sandbox(name)}/ports`)).ports : null
  const { mounts } = await apiOk('GET', `${sandbox(name)}/mounts`)
  const egress = egressForPack(sourceFile(name, 'egress.json'))
  const extras = extrasIn(sourceFile(name, 'extras.json')), instance = sourceFile(name, 'instance-name').trim()
  await volumesToCopy(name) // before the owner's permission is used up

  const claim = await api('POST', `${sandbox(name)}/copy-claim`, opts.noConsent ? { no_consent: true, reason: opts.reason } : {})
  if (claim.json.error === 'consent_required') {
    console.error(`The owner (${info.owner}) has to allow this first. Send them this link:\n\n  ${claim.json.url}\n\nThen run this again.`)
    process.exit(3)
  }
  if (claim.status >= 300) die(claim.json.error ?? `copy-claim: ${claim.status}`)

  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const id = `${name}-${stamp}`
  const dir = path.join(COPIES, id)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })

  const wasRunning = info.status === 'running'
  if (wasRunning) { console.log(`Stopping ${name} for the copy...`); await apiOk('POST', `${sandbox(name)}/stop`) }
  if (!await isStopped(name)) die(`${name} is still running`)
  let volumes = []
  try {
    // Once more, now that it stands still: it may have been moved, or made anew, since
    volumes = await volumesToCopy(name)
    const before = await startedAt(name)
    const files = []
    await reportFailure({ action: 'sandbox.copy.pack', target: { kind: 'sandbox', name, owner: info.owner }, detail: { copy: id } }, async () => {
      for (const volume of volumes) {
        if (!volume.startsWith(`${name}_`)) die(`unexpected volume: ${volume}`)
        const suffix = volume.slice(name.length + 1)
        const file = `${suffix}.tar.gz`
        console.log(`Saving ${suffix}...`)
        const digest = await packVolume(volume, path.join(dir, file), volumeExcludes(suffix))
        files.push({ suffix, file, sha256: digest, size: fs.statSync(path.join(dir, file)).size })
      }
    })
    // A visit to its address wakes it: what was saved may then be half written
    if (!await isStopped(name) || await startedAt(name) !== before) {
      fs.rmSync(dir, { recursive: true, force: true })
      await postAuditEvent({ action: 'sandbox.copy.pack', outcome: 'failed', target: { kind: 'sandbox', name, owner: info.owner }, detail: { why: 'woken during the copy' } })
      die(`${name} was woken during the copy (a visit to its address does that), so the copy was thrown away. Run this again.`)
    }
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
      format: 1, source: name, owner: info.owner, ...(info.title ? { title: info.title } : {}), runtime: info.runtime, template: info.template, image: sourceImage(name),
      limits: info.limits ?? null, disk: diskForCopy(sourceFile(name, 'docker-compose.yml'), info.disk), idle_timeout: info.idle_timeout ?? null, deep_sleep_after: info.deep_sleep_after ?? null,
      copied_at: new Date().toISOString(), via: claim.json.via, secrets_excluded: true, files, ...(mounts?.length ? { mounts } : {}), ...(ports ? { ports } : {}), ...(egress ? { egress } : {}), instance, ...(extras ? { extras } : {}),
    }, null, 2), { mode: 0o600 })
  } finally {
    if (wasRunning) await startAgain(name)
  }
  await postAuditEvent({ action: 'sandbox.copy.pack', outcome: 'ok', target: { kind: 'sandbox', name, owner: info.owner }, detail: { copy: id, via: String(claim.json.via ?? ''), volumes: volumes.length } })
  console.log(`\nCopy made: ${id}\nOn the host: data/executor/copies/${id} (it holds the sandbox's data and passwords: keep it safe, delete it when done)`)
}

async function unpack(id, opts) {
  if (!/^[a-z0-9][a-z0-9_.:-]*$/i.test(id)) die(`not a copy's name: ${id}`)
  const dir = path.join(COPIES, id)
  const manifestFile = path.join(dir, 'manifest.json')
  if (!fs.existsSync(manifestFile)) die(`no copy at ${dir}`)
  let manifest
  // Not its own error, which quotes the text: passwords are in it
  try { manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')) } catch { die('manifest.json is damaged: copy it over again') }
  if (manifest.format !== 1) die(`unknown copy format: ${manifest.format}`)
  for (const f of manifest.files) {
    if (path.basename(f.file) !== f.file || !/^[a-z0-9_-]+$/i.test(f.suffix)) die(`bad file in the copy: ${f.file}`)
    console.log(`Checking ${f.file}...`)
    if (await sha256(path.join(dir, f.file)) !== f.sha256) die(`${f.file} is damaged: copy it over again`)
  }
  await needSeccomp()

  // A Docker's data is not portable between the images of a runtime
  const runtimeFile = path.join(RUNTIMES, `${path.basename(manifest.runtime)}.yaml`)
  const image = fs.existsSync(runtimeFile) ? imageIn(fs.readFileSync(runtimeFile, 'utf8')) : null
  const problem = imageProblem(manifest.image, image)
  if (problem) die(problem)
  // A VM sandbox made before its system folders were overlays (whole volumes sandbox_etc, ...): a new one has overlays
  // (system_etc, ...), which such a copy cannot be loaded into. Its backups can: restore one as a new sandbox
  if (oldSystemFolders(manifest.files.map(f => f.suffix), runtimeFile)) die(`${manifest.source} keeps its system folders as whole volumes, and a new ${manifest.runtime} sandbox as overlays: copy it from one of its backups instead (Restore as a new sandbox)`)

  const m = manifest.limits?.memory
  const created = await apiOk('POST', '/sandboxes', {
    owner: opts.owner ?? manifest.owner, runtime: manifest.runtime, template: manifest.template, create_inner_stack: false,
    ...(manifest.title ? { title: manifest.title } : {}),
    ...(manifest.limits ? { cpus: manifest.limits.cpus, memory: `${Math.round(m / 1048576)}m` } : {}),
    ...(opts.disk || manifest.disk ? { disk: opts.disk ?? `${Math.ceil(manifest.disk / 1048576)}m` } : {}),
    ...(manifest.idle_timeout ? { idle_timeout: manifest.idle_timeout } : {}),
    ...(manifest.deep_sleep_after ? { deep_sleep_after: manifest.deep_sleep_after } : {}),
  })
  const target = created.name
  console.log(`Made ${target}. Stopping it to load the copy...`)
  await apiOk('POST', `${sandbox(target)}/stop`)
  if (!await isStopped(target)) die(`${target} is still running`)
  // Its owner as Purgatorium wrote it, not as --owner was typed
  const { owner } = await apiOk('GET', sandbox(target))
  const before = await startedAt(target)
  await reportFailure({ action: 'sandbox.copy.unpack', target: { kind: 'sandbox', name: target }, detail: { copy: id, source: String(manifest.source) } }, async () => {
    for (const f of manifest.files) {
      console.log(`Loading ${f.suffix}...`)
      await unpackVolume(`${target}_${f.suffix}`, f.suffix, path.join(dir, f.file))
    }
  })
  if (!await isStopped(target) || await startedAt(target) !== before) {
    await postAuditEvent({ action: 'sandbox.copy.unpack', outcome: 'failed', target: { kind: 'sandbox', name: target }, detail: { copy: id, source: String(manifest.source), why: 'woken while the copy was loaded' } })
    die(`${target} was woken while the copy was loaded: delete it and run this again`)
  }
  const ports = portsOfCopy(manifest)
  if (ports) {
    // Saved while it is stopped: the machine's tunnel takes them in when it starts
    const { status, json } = await api('PUT', `${sandbox(target)}/ports`, { ports })
    if (status >= 300) console.error(`clone-sandbox: the declared ports of ${manifest.source} were not set on ${target}: ${json.error ?? status}. Set them in its App ports tab.`)
    else console.log(`Its declared ports: ${ports.map(p => `${p.name} (${p.port})`).join(', ')}`)
  }
  // Its outgoing rules, without what the admin gave (forCopy at the pack); read by Purgatorium at each connection.
  // The copy is left stopped: Envoy's file for the mode is written from them when it starts (envoyBeforeStart)
  const egress = manifest.egress ? egressForCopy(JSON.stringify(manifest.egress), copyOwner(opts.owner ?? manifest.owner ?? 'admin', process.env, await egressSettings())) : null
  const targetDir = dirOf(target)
  if (egress && targetDir) {
    writeForWeb(targetDir, 'egress.json', JSON.stringify(egress, null, 2))
    console.log(`Its outgoing rules: ${egress.mode}, ${egress.entries.length} allowed entr${egress.entries.length === 1 ? 'y' : 'ies'} (an admin's are not copied)`)
  }
  const show = extrasToShow(manifest, { raw: sourceFile(target, 'instance-name').trim(), owner })
  if (show.extras && targetDir) writeForWeb(targetDir, 'extras.json', JSON.stringify(show.extras))
  if (show.note) console.log(printable(show.note))
  const left = mountsLeft(manifest.mounts)
  if (left) console.log(printable(left))
  await postAuditEvent({ action: 'sandbox.copy.unpack', outcome: 'ok', target: { kind: 'sandbox', name: target }, detail: { copy: id, source: String(manifest.source) } })
  console.log(`\n${target} holds the copy and is stopped. Before it runs, check its apps' settings: they are the source's, and may point at its database or send mail.\nIt starts with the Start button, or when someone opens one of its addresses.`)
}

function parse(argv) {
  const opts = { noConsent: false, reason: '', owner: undefined, disk: undefined }, args = []
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--no-consent') opts.noConsent = true
    else if (argv[i] === '--reason') opts.reason = argv[++i] ?? ''
    else if (argv[i] === '--owner') opts.owner = argv[++i]
    else if (argv[i] === '--disk') opts.disk = argv[++i]
    else if (argv[i].startsWith('--')) die(`unknown option: ${argv[i]}`)
    else args.push(argv[i])
  }
  return { args, opts }
}

const usage = 'usage: clone-sandbox pack <sandbox> [--no-consent --reason "..."] | unpack <copy> [--owner <e-mail>] [--disk 50g]'

// Run as a command, not when a test imports it
if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const { args: [command, ...rest], opts } = parse(process.argv.slice(2))
  if (command === 'pack' && rest.length === 1) {
    if (opts.noConsent && !opts.reason.trim()) die('--no-consent needs --reason "..."')
    await pack(rest[0], opts).catch(failed)
  } else if (command === 'unpack' && rest.length === 1) {
    await unpack(rest[0], opts).catch(failed)
  } else die(usage, 2)
}
