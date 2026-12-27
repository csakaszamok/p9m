/**
 * The files of a local install, in the folder the launcher mounts: a server's .env and compose files, with the ports
 * on this computer only (docker-compose.local.yml). Run again after a run cut off, or with a newer release, it
 * finishes the install and keeps what is there.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { writeFileAtomic, writeFileDurable } from '../atomicWrite'
import { capacity, vmOverhead } from '../capacity'
import { resourceDefaults } from '../resources'
import { diskDefault } from '../diskUsage'
import { hostPath, ownFolderProblem, ownFoldersOf, rootRefusal, rootsBeside, wayIn } from '../dockerFilter/ownFolders'
import { hostMountRoots } from '../hostMounts'
import { readEnv, writeEnv } from './envFile'
import { isSource } from './folder'
import { newerThan, stepOver } from '../versionStep'
import { installedVersion } from './versions'
import { Refused, text } from './texts'

export interface Ports { http: number; https: number; api: number }
export interface SetupOptions extends Ports {
  engine: 'desktop' | 'linux'
  /** The computer's own addresses, which only an admin lets a sandbox reach */
  addresses: string[]
  version: string
  digest?: string
  /** The user's answer; a new install needs it, without it one that is there stays as it is */
  gvisor?: boolean
  /** The release's files (the image has them in assets/release) */
  assets?: string
  /** What Docker has to give; read where it is not said */
  host?: { cpus: number; memory: number; disk: number | null }
  say?: (line: string) => void
  /** Tests: after each file written */
  wrote?: (file: string) => void
}

const ASSETS = '/app/assets/release'
const DESKTOP = 'docker-compose.desktop.yml', LOCAL = 'docker-compose.local.yml'
const FILES = ['docker-compose.yml', DESKTOP, LOCAL, 'install-gvisor.sh']
const FOLDERS = ['data', 'data/executor', 'opt/sandboxes', 'opt/archive', 'certs', 'dynamic']
/** What may be in a folder that has no .env yet: the launcher's own, what a system puts there, a write cut off */
const BEFORE_ENV = /^(bin|\.DS_Store|desktop\.ini|Thumbs\.db|\.env\.\d+\.tmp)$/
/** Secrets made at random: the key, its bytes, the values of env.example that are none */
const SECRETS: [string, number, string[]][] = [
  ['ADMIN_TOKEN', 32, ['change-me-to-a-strong-secret', 'abc123']],
  ['SESSION_SECRET', 32, ['change-me-to-a-long-random-string']],
  ['ADMIN_PASSWORD', 12, ['change-me']],
]
const UI = 'http://p9m.lvh.me'
const random = (bytes: number): string => crypto.randomBytes(bytes).toString('hex')

/** The names in COMPOSE_FILE, and what stands between them */
function composeFiles(env: Map<string, string>): { files: string[]; separator: string } {
  const all = env.get('COMPOSE_FILE') ?? ''
  const separator = env.get('COMPOSE_PATH_SEPARATOR') || (all.includes(';') ? ';' : ':')
  return { files: all.split(separator), separator }
}

/** .env's text; null: none. One that the local install did not make is refused: without its overlay it listens to all */
function installedEnv(dir: string): string | null {
  let content: string
  try { content = fs.readFileSync(path.join(dir, '.env'), 'utf8') } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
  if (!composeFiles(readEnv(content)).files.includes(LOCAL)) throw new Refused(text.foreignEnv)
  return content
}

export function ownEnv(dir: string): string {
  const content = installedEnv(dir)
  if (content === null) throw new Refused(text.noInstall)
  return content
}

/** Whole or not at all, also when the power goes; it holds the secrets, so it is its owner's only */
const writeDotEnv = (dir: string, content: string): void => writeFileDurable(path.join(dir, '.env'), content, 0o600)

/** PUBLIC_URL with the port of its scheme: its name, and a certificate set up since, stay */
function withPort(url: string | undefined, ports: Ports): string {
  const u = URL.parse(url || UI)
  // A $ is a variable nobody worked out: a URL takes it as part of a name
  if (!u || !/^https?:$/.test(u.protocol) || url?.includes('$')) throw new Refused(text.notAnAddress('PUBLIC_URL', url!))
  u.port = String(u.protocol === 'https:' ? ports.https : ports.http)
  return u.href.replace(/\/$/, '')
}

const portSettings = (p: Ports) => ({ HTTP_PORT: String(p.http), HTTPS_PORT: String(p.https), P9M_API_PORT: String(p.api) })

/** One minor version at a time, never back, as Purgatorium itself takes its data */
function checkStep(installed: string, version: string): void {
  if (!installedVersion(installed)) throw new Refused(text.unreadableVersion(installed, version))
  const from = installed.split('@')[0]
  if (newerThan(from, version)) throw new Refused(text.older(from, version))
  if (stepOver(from, version)) throw new Refused(text.skips(from, version))
}

/** What a local install has in .env that is not as the example has it */
const localValues = (ports: Ports): Record<string, string> => ({
  ...portSettings(ports),
  ADMIN_LOGIN: 'on', USER_HOST: 'off', HOST_ADDRESS: '127.0.0.1', HOST_DOMAIN: 'lvh.me',
  PUBLIC_URL: withPort(UI, ports),
  // The sandboxes ask for their registry token inside Docker, where the port is 80
  REGISTRY_TOKEN_URL: UI,
})

/** What docker compose takes without a port in .env: what an install that lacks one runs on */
function portsOf(env: Map<string, string>): Ports {
  const port = (key: string, byDefault: number) => Number(env.get(key) || byDefault)
  return { http: port('HTTP_PORT', 80), https: port('HTTPS_PORT', 443), api: port('P9M_API_PORT', 8081) }
}

/** The names in COMPOSE_FILE after the answer about gVisor; null: as they are */
function withGvisor(files: string[], o: SetupOptions): string[] | null {
  if (o.gvisor === false && files.includes(DESKTOP)) return files.filter(f => f !== DESKTOP)
  if (o.gvisor && o.engine === 'desktop' && !files.includes(DESKTOP)) return files.flatMap(f => f === LOCAL ? [DESKTOP, f] : [f])
  return null
}

/** The new .env's text, from the one there (null: none) and the release's example */
function makeEnv(current: string | null, example: string, o: SetupOptions): string {
  let content = current ?? example
  const added: string[] = []
  if (current !== null) {
    // What the example got since this .env was made, as the example has it
    const have = readEnv(current)
    for (const line of example.split('\n')) {
      const key = [...readEnv(line).keys()][0]
      if (key === undefined || have.has(key)) continue
      content += `${content.endsWith('\n') ? '' : '\n'}${line.replace(/\r$/, '')}\n`
      added.push(key)
    }
  }
  const have = readEnv(content)
  const set: Record<string, string> = { P9M_VERSION: o.digest ? `${o.version}@${o.digest}` : o.version }
  for (const [key, bytes, placeholders] of SECRETS) {
    if (['', ...placeholders].includes(have.get(key) ?? '')) set[key] = random(bytes)
  }
  if (current === null) {
    const files = ['docker-compose.yml', ...(o.engine === 'desktop' && o.gvisor ? [DESKTOP] : []), LOCAL]
    Object.assign(set, localValues(o), { COMPOSE_PATH_SEPARATOR: ':', COMPOSE_FILE: files.join(':') })
  } else {
    // A key that was missing: the local value, not the example's
    if (added.length) {
      const local = localValues(portsOf(readEnv(current)))
      for (const key of added) if (Object.hasOwn(local, key)) set[key] = local[key]
    }
    const { files, separator } = composeFiles(have)
    const changed = withGvisor(files, o)
    if (changed) {
      set.COMPOSE_FILE = changed.join(separator)
      o.say?.(o.gvisor ? text.gvisorOn : text.gvisorOff)
    }
  }
  // As setup.sh: one of the user's own stays
  if (!have.get('HOST_ADDRESSES')) set.HOST_ADDRESSES = o.addresses.join(',')
  if (['', '200'].includes(have.get('SANDBOX_MAX_TOTAL') ?? '')) {
    const env = Object.fromEntries(['SANDBOX_CPUS', 'SANDBOX_MEMORY', 'SANDBOX_DISK', 'DEFAULT_RUNTIME'].map(k => [k, have.get(k)]))
    const disk = fs.statfsSync('/') // the container's own files are where Docker keeps its data
    const host = o.host ?? { cpus: os.availableParallelism(), memory: os.totalmem(), disk: disk.bavail * disk.bsize }
    const per = { ...resourceDefaults(env).limits, disk: diskDefault(env).bytes }
    const total = capacity(host, per, vmOverhead(env.DEFAULT_RUNTIME ?? '')).suggested
    set.SANDBOX_MAX_TOTAL = String(total)
    o.say?.(text.total(total))
  }
  return writeEnv(content, set)
}

export function setup(dir: string, o: SetupOptions): { url: string; isNew: boolean } {
  const assets = o.assets ?? ASSETS
  const current = installedEnv(dir)
  if (current === null) {
    const foreign = fs.readdirSync(dir).filter(name => !BEFORE_ENV.test(name))
    if (foreign.length) throw new Refused(text.foreignFiles(foreign))
    if (o.gvisor === undefined) throw new Refused(text.gvisorNeeded)
  } else checkStep(readEnv(current).get('P9M_VERSION') ?? '', o.version)
  const env = makeEnv(current, fs.readFileSync(path.join(assets, 'env.example'), 'utf8'), o)
  // All that is read, or can be refused, comes before the first write: a refusal leaves the folder as it was
  const url = readEnv(env).get('PUBLIC_URL') ?? ''
  if (url.includes('$')) throw new Refused(text.notAnAddress('PUBLIC_URL', url))
  const release = FILES.map(file => [file, fs.readFileSync(path.join(assets, file))] as const)

  const writeSettings = () => { writeDotEnv(dir, env); o.wrote?.('.env') }
  // A new install: .env first, it says whose the folder is, and a run cut off keeps its secrets. An update: .env last,
  // so it names the new version only once the new files are there
  if (current === null) writeSettings()
  for (const folder of FOLDERS) {
    const at = path.join(dir, folder)
    // One that is there is left as it is: after a start it may be another user's
    if (!fs.existsSync(at)) fs.mkdirSync(at, { recursive: true })
  }
  for (const [file, content] of release) {
    const mode = file.endsWith('.sh') ? 0o755 : undefined
    writeFileAtomic(path.join(dir, file), content, { mode })
    o.wrote?.(file)
  }
  if (current !== null) writeSettings()
  return { url, isNew: current === null }
}

/** A new admin password; nothing else changes */
export function password(dir: string): string {
  const content = ownEnv(dir), fresh = random(12)
  writeDotEnv(dir, writeEnv(content, { ADMIN_PASSWORD: fresh }))
  return fresh
}

/** Other ports; answers the address with them */
export function setPorts(dir: string, ports: Ports): string {
  const content = ownEnv(dir)
  const url = withPort(readEnv(content).get('PUBLIC_URL'), ports)
  writeDotEnv(dir, writeEnv(content, { ...portSettings(ports), PUBLIC_URL: url }))
  return url
}

/** What the launcher prints and looks at */
export function show(dir: string): Record<'URL' | 'USER' | 'PASSWORD' | 'VERSION' | 'HTTP_PORT' | 'HTTPS_PORT' | 'P9M_API_PORT', string> {
  const env = readEnv(ownEnv(dir))
  const get = (key: string, byDefault = '') => env.get(key) || byDefault
  return {
    URL: get('PUBLIC_URL', UI), USER: get('ADMIN_USER', 'admin'), PASSWORD: get('ADMIN_PASSWORD'), VERSION: get('P9M_VERSION').split('@')[0],
    HTTP_PORT: get('HTTP_PORT', '80'), HTTPS_PORT: get('HTTPS_PORT', '443'), P9M_API_PORT: get('P9M_API_PORT', '8081'),
  }
}

/** The folders of Docker that no sandbox gets. docker: its own one (DockerRootDir), which may be anywhere */
const dockersFolders = (docker: string) => ownFoldersOf([], null, null, docker)

/** Why this folder (as mountSource names it) does not go into a sandbox where it is, holds or is in one of Docker's; else null */
export function dockersFolder(source: string, docker: string): string | null {
  const problem = ownFolderProblem(source, dockersFolders(docker))
  return problem && text.dockers(problem)
}

/** What .env allows, compared as the server does. Refused: a folder that the server takes in no case */
function allowed(dir: string, source: string, p9m: string, docker: string) {
  if (!isSource(source)) throw new Refused(text.badSource(source))
  const content = ownEnv(dir), had = (readEnv(content).get('HOST_MOUNT_ROOTS') ?? '').trim()
  // The server asks Docker for the folders that no sandbox gets; from here these can be told
  const own = dockersFolders(docker)
  own.push({ path: hostPath(p9m)!, what: "Purgatorium's own folder" })
  const problem = ownFolderProblem(source, own)
  if (problem) throw new Refused(text.notTaken(problem))
  const { roots, refused } = rootsBeside(hostMountRoots({ HOST_MOUNT_ROOTS: had }), own)
  return { content, had, refused, root: roots.find(r => wayIn(source, r) !== null) ?? null }
}

/** The folder of HOST_MOUNT_ROOTS that a sandbox gets this one from: itself or a wider one. Null: it is not allowed yet */
export const rootOf = (dir: string, source: string, p9m: string, docker: string): string | null => allowed(dir, source, p9m, docker).root

/**
 * Exactly this folder (as mountSource names it) into HOST_MOUNT_ROOTS, in place of the narrower ones it holds; the others
 * stay as they are written. False: it is there already, or a wider one of the admin's holds it, compared as the server does.
 * A wider one that the server does not take holds nothing, which is said. p9m: the install folder, as the host has it. docker: Docker's.
 */
export function allowFolder(dir: string, source: string, p9m: string, docker: string, say?: (line: string) => void): boolean {
  const { content, had, refused, root } = allowed(dir, source, p9m, docker)
  if (root !== null) return false
  for (const r of refused) if (wayIn(source, r.root) !== null) say?.(rootRefusal(r))
  const inside = (entry: string) => hostMountRoots({ HOST_MOUNT_ROOTS: entry }).some(r => wayIn(r, source) !== null)
  const entries = had.split(','), narrower = entries.filter(inside).map(e => e.trim())
  const others = narrower.length ? entries.filter(e => !inside(e)).join(',').trim() : had
  writeDotEnv(dir, writeEnv(content, { HOST_MOUNT_ROOTS: others ? `${others.replace(/,$/, '')},${source}` : source }))
  if (narrower.length) say?.(text.narrower(narrower, source))
  return true
}
