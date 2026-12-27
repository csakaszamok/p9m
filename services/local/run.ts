/**
 * The image's part of the local install: one command per call, the install folder mounted at /p9m, no Docker socket.
 *   docker run --rm -v <folder>:/p9m <image> node_modules/.bin/tsx services/local/run.ts <command> ...
 * Text for the user on stderr, KEY=value lines for the launcher on stdout. Exit 0: done, 2: refused, with the
 * reason said, 1: a fault.
 */
import net from 'node:net'
import { parseArgs } from 'node:util'
import { isComparable, mountSource, refusedFolder } from './folder'
import { inventory } from './inventory'
import { allowFolder, dockersFolder, password, rootOf, setPorts, setup, show, type Ports } from './setup'
import { installedVersion, missingMinor, nextVersion, releasedVersions } from './versions'
import { Refused } from './texts'

export interface Io { env: Record<string, string | undefined>; out: (line: string) => void; err: (line: string) => void }

const COMMANDS: Record<string, string[]> = {
  setup: ['engine', 'http', 'https', 'api', 'addresses', 'version', 'digest', 'gvisor'],
  ports: ['http', 'https', 'api'],
  password: [],
  show: [],
  next: ['installed'],
  // docker: DockerRootDir, as docker info says it
  folder: ['os', 'path', 'home', 'p9m', 'docker'],
  root: ['source', 'p9m', 'docker'],
  allow: ['source', 'p9m', 'docker'],
  // As root, the folder read-only: the sandboxes' files are root's
  inventory: [],
}

function options(command: string, args: string[]): Record<string, string> {
  const names = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : null
  if (!names) throw new Refused(`Unknown command "${command}": ${Object.keys(COMMANDS).join(', ')}`)
  // An option with nothing after it has an empty value: PowerShell 5.1 leaves an empty argument out
  const full = args.flatMap((a, i) => a.startsWith('--') && (args[i + 1] ?? '--').startsWith('--') ? [`${a}=`] : [a])
  try {
    return parseArgs({ args: full, options: Object.fromEntries(names.map(n => [n, { type: 'string' as const }])) }).values as Record<string, string>
  } catch (err) { throw new Refused(`${command}: ${(err as Error).message}`) }
}

function valid(name: string, value: string | undefined, ok: (v: string) => boolean): string {
  if (value === undefined || !ok(value)) throw new Refused(`--${name}: ${value === undefined ? 'missing' : `"${value}" is not taken`}`)
  return value
}

const oneOf = <T extends string>(name: string, value: string | undefined, ...all: T[]) => valid(name, value, v => (all as string[]).includes(v)) as T

function ports(o: Record<string, string>): Ports {
  const port = (name: string) => Number(valid(name, o[name], v => /^\d+$/.test(v) && Number(v) >= 1 && Number(v) <= 65535))
  const all = { http: port('http'), https: port('https'), api: port('api') }
  if (new Set(Object.values(all)).size < 3) throw new Refused('--http, --https and --api must be three different ports')
  return all
}

const isAddress = (v: string): boolean => {
  const [address, bits = '32', ...rest] = v.split('/')
  return !rest.length && net.isIPv4(address) && /^\d+$/.test(bits) && Number(bits) <= 32
}

export async function run(argv: string[], io: Io): Promise<number> {
  const dir = io.env.P9M_DIR || '/p9m'
  const print = (values: Record<string, string>) => { for (const [k, v] of Object.entries(values)) io.out(`${k}=${v}`) }
  try {
    const [command = '', ...args] = argv
    const o = options(command, args)
    const docker = () => valid('docker', o.docker, v => /^\/./.test(v))
    if (command === 'setup') {
      const addresses = (o.addresses ?? '').split(',').filter(Boolean)
      for (const a of addresses) valid('addresses', a, isAddress)
      const done = setup(dir, {
        ...ports(o), addresses,
        engine: oneOf('engine', o.engine, 'desktop', 'linux'),
        version: valid('version', o.version, v => /^\d+\.\d+\.\d+$/.test(v)),
        digest: o.digest ? valid('digest', o.digest, v => /^sha256:[0-9a-f]{64}$/.test(v)) : undefined,
        gvisor: o.gvisor === undefined ? undefined : oneOf('gvisor', o.gvisor, 'yes', 'no') === 'yes',
        assets: io.env.P9M_ASSETS_DIR,
        say: io.err,
      })
      print({ URL: done.url, NEW: done.isNew ? 'yes' : 'no' })
    } else if (command === 'ports') print({ URL: setPorts(dir, ports(o)) })
    else if (command === 'password') print({ PASSWORD: password(dir) })
    else if (command === 'show') print(show(dir))
    else if (command === 'folder') {
      const os = oneOf('os', o.os, 'windows', 'macos', 'linux')
      const given = (name: string) => valid(name, o[name], v => v !== '')
      const folder = given('path'), own = docker(), why = refusedFolder(os, folder, { home: given('home'), p9m: given('p9m') }) ?? dockersFolder(mountSource(os, folder), own)
      if (why) throw new Refused(why)
      print({ SOURCE: mountSource(os, folder) })
    } else if (command === 'root' || command === 'allow') {
      const source = valid('source', o.source, v => v !== ''), os = /^[A-Za-z]:/.test(o.p9m ?? '') ? 'windows' : 'linux'
      const p9m = mountSource(os, valid('p9m', o.p9m, v => isComparable(os, v)))
      if (command === 'root') {
        const root = rootOf(dir, source, p9m, docker())
        if (root) print({ ROOT: root })
      } else print({ ADDED: allowFolder(dir, source, p9m, docker(), io.err) ? 'yes' : 'no' })
    } else if (command === 'inventory') {
      const found = inventory(dir, io.err)
      print({ SANDBOXES: String(found.sandboxes), ARCHIVES: String(found.archives), BACKUPS: found.backups ? 'yes' : 'no', PREFIX: found.prefix, ...(found.rootsUnread ? { ROOTS: 'unread' } : {}) })
      for (const [key, names] of [['PROJECT', found.projects], ['UNREADABLE', found.unreadable], ['UNREAD', found.unread], ['VOLUME', found.volumes], ['NETWORK', found.networks], ['CONTAINER', found.containers], ['IMAGE', found.images]] as const) {
        for (const name of names) io.out(`${key}=${name}`)
      }
    }
    else {
      const installed = valid('installed', o.installed, v => installedVersion(v) !== null)
      const released = await releasedVersions(io.env.P9M_RELEASES_URL || undefined)
      const why = missingMinor(installed, released)
      if (why) throw new Refused(why)
      const next = nextVersion(installed, released)
      if (next) print({ NEXT: next })
    }
    return 0
  } catch (err) {
    io.err(err instanceof Error ? err.message : String(err))
    return err instanceof Refused ? 2 : 1
  }
}

// Run by the launcher, not imported by a test
if (/[\\/]local[\\/]run\.ts$/.test(process.argv[1] ?? '')) {
  void run(process.argv.slice(2), { env: process.env, out: line => process.stdout.write(`${line}\n`), err: line => process.stderr.write(`${line}\n`) })
    .then(code => { process.exitCode = code })
}
