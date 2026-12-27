#!/usr/bin/env node
// A folder of this computer in a sandbox of its own: what the launchers' `p9m sbx .` asks the server for. In the
// p9m-executor container, as the admin:
//   docker compose exec -T p9m-executor node /app/scripts/sbx.mjs find --source S
//     settled | create --source S [--readonly] | wake NAME | sleep NAME | awake NAME | shell NAME
// S is the folder as services/local/run.ts folder gives it. Its answer is on stdout, as KEY=value lines for a program
// to read; an error, in words for the person, on stderr.
import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { execPrefixFromLabel } from './export-compose.mjs'
import { web } from './web-call.mjs'

const SELF = fileURLToPath(import.meta.url)
// shell takes Purgatorium's own code, which is TypeScript: run through tsx, as restore-backups.mjs is
const TSX = path.join(path.dirname(SELF), '..', 'node_modules', '.bin', 'tsx')
const run = promisify(execFile)

const TEMPLATE = 'workspace'
/** Where the template has the folder (needs_mount in templates/workspace/template.yaml), and its terminal too */
const TARGET = '/mnt/workspace'
/** How long shell waits for the sandbox's own Docker to have the terminal's container up: seconds after a wake */
const SHELL_WAIT_MS = 90_000
/** How often something that may take minutes says that it still goes on */
const SAY_MS = 30_000
/** How long another window that makes the same terminal has to start its container */
const OTHER_WAIT_MS = 30_000
/** The longest a create may take: an hour until its containers run (services/compose.ts), half an hour until its end is
 * told (CREATED_WITHIN_MS in services/executor/followUp.ts) */
const CREATE_MAX_MS = 90 * 60_000
const USAGE = `Usage: docker compose exec -T p9m-executor node /app/scripts/sbx.mjs COMMAND
  find --source S                  each of the admin's sandboxes with this folder: NAME=, and
                                   WRITES= with the same name where it may change the files
  settled                          waits until no sandbox is being made, whoever's
  create --source S [--readonly]   a new one: NAME=, URL=
  wake NAME                        starts it, if it sleeps; one that is still being made is waited for
  sleep NAME                       stops it
  awake NAME                       starts its sleep countdown over; NEXT= seconds until this has to be asked again
  shell NAME                       the words after docker that open its terminal, one ARG= a line; makes the
                                   terminal first where the create did not get to it`

const printable = text => String(text).replace(/[\x00-\x1f\x7f-\x9f]/g, '?')
// Docker's words are often several lines, and an answer here is one
const oneLine = err => (err instanceof Error ? err.message : String(err)).trim().replace(/\s*\n\s*/g, '; ').replace(/\.$/, '')

async function ask(method, url, body, good = [200]) {
  const { status, json } = await web(method, url, body)
  if (!good.includes(status)) throw new Error(json.error ?? `Purgatorium answered ${status}: docker compose logs p9m p9m-executor says why`)
  return json
}

// Windows' folders are one in any case; the paths Docker Desktop has them under begin so (services/local/folder.ts)
const key = source => (/^\/run\/desktop\/mnt\/host\//i.test(source) ? source.toLowerCase() : source)

/** Says every while that this work still goes on: a download can take minutes, and one that hangs has no end */
async function saying(what, work, everyMs = SAY_MS) {
  const from = Date.now()
  const timer = setInterval(() => console.error(`sbx: still ${what(Math.round((Date.now() - from) / 1000))}`), everyMs)
  try { return await work } finally { clearInterval(timer) }
}

/** The admin's sandboxes with this folder, each with whether it may change the files: yes unless its mount says it may not */
async function having(source) {
  const own = (await ask('GET', '/sandboxes')).filter(s => s.owner === 'admin' && s.template === TEMPLATE)
  const has = await Promise.all(own.map(async ({ name }) => {
    // Deleted since the list: 404
    const { mounts = [] } = await ask('GET', `/sandboxes/${name}/mounts`, undefined, [200, 404])
    const mount = mounts.find(m => m.target === TARGET && key(m.host) === key(source))
    return mount && { name, writes: mount.readonly !== true }
  }))
  return has.filter(Boolean)
}

const find = async source => (await having(source)).flatMap(s => [`NAME=${s.name}`, ...(s.writes ? [`WRITES=${s.name}`] : [])])

export async function create(source, readonly, sayMs = SAY_MS) {
  const names = async () => (await having(source)).map(s => s.name)
  const before = await names().catch(() => null)
  const making = ask('POST', '/sandboxes', { template: TEMPLATE, mounts: [{ host: source, target: TARGET, readonly }] }, [201])
  const { name } = await saying(s => `making the sandbox, ${s} s so far: its image is being put into it, or it starts`, making, sayMs).catch(async err => {
    // One that fails late (a pull that fails) leaves its sandbox, which find gives from then on and shell completes
    const left = before && (await names().catch(() => [])).find(n => !before.includes(n))
    throw left ? new Error(`${oneLine(err)}. The sandbox ${left} is there all the same: put that right, then run the same command again, which goes on with it`) : err
  })
  // Its page in the console: the sandbox publishes nothing of its own yet
  return [`NAME=${name}`, `URL=${(process.env.PUBLIC_URL ?? '').replace(/\/+$/, '')}/?open=${name}`]
}

/** The sandboxes that are being made, whoever's */
const beingMade = async () => (await ask('GET', '/sandboxes')).filter(s => s.status === 'creating').map(s => s.name)

/** Before the services start with another .env: that makes them anew, and cuts off a create in the middle. limitMs: for
 * each sandbox, from when it was first seen here */
export async function settled({ askMs = 2000, sayMs = SAY_MS, limitMs = CREATE_MAX_MS } = {}) {
  let names = await beingMade()
  const which = list => `${list.join(' ')} ${list.length > 1 ? 'are' : 'is'}`
  if (!names.length) return []
  console.error(`sbx: ${which(names)} still being made: waiting for it`)
  let since = new Map()
  const done = async () => {
    for (; names.length; names = await beingMade()) {
      const now = Date.now()
      since = new Map(names.map(name => [name, since.get(name) ?? now]))
      const late = names.filter(name => now - since.get(name) > limitMs)
      if (late.length) throw new Error(`${which(late)} still being made, for longer than that can take (p9m logs may say why): delete ${late.join(' ')} in the console, or start the services again with p9m stop, then p9m start`)
      await wait(askMs)
    }
  }
  await saying(s => `waiting for ${names.join(' ')} to be made, ${s} s so far`, done(), sayMs)
  return []
}

/** One that another window or program still makes has no terminal yet, and making that here too would fail one of the two */
export async function wake(name, { askMs = 2000 } = {}) {
  const isMade = async () => !(await beingMade()).includes(name)
  if (!await isMade()) {
    console.error(`sbx: ${name} is still being made: waiting for it`)
    const done = async () => { do await wait(askMs); while (!await isMade()) }
    await saying(s => `waiting for ${name} to be made, ${s} s so far`, done())
  }
  await ask('POST', `/sandboxes/${name}/start`)
  return []
}

async function awake(name) {
  const { stops_in } = await ask('POST', `/sandboxes/${name}/keep-awake`)
  // null: it never sleeps, or that is not known just now
  return [`NEXT=${Math.max(20, Math.floor((stops_in ?? 0) / 2))}`]
}

const TERMINAL = { Cmd: ['docker', 'exec', '-it', '-u', 'dev', '-w', TARGET, 'workspace', 'bash', '-l'], Tty: true, AttachStdin: true }
/** For `docker`: a command in the sandbox, which under qemu goes through the command its label names (services/guestExec.ts) */
export function execWords(inGuest, prefix, name, spec) {
  return ['exec', ...(spec.AttachStdin ? ['-i'] : []), ...(spec.Tty ? ['-t'] : []), name, ...inGuest(prefix || null, spec).Cmd]
}

/** Its stack, of which the terminal is a part, brought up again: a create that failed late never did */
async function makeTerminal(name, inBox, stateOf) {
  console.error(`sbx: the terminal of ${name} was not made yet: making it now, which takes a while when its image has to be pulled`)
  const { composeUpInner } = await import('../services/compose.ts')
  const { loadTemplate } = await import('../services/templateLoader.ts')
  const exec = (_name, cmd) => run('docker', inBox(cmd), { maxBuffer: 64 * 1024 * 1024 }).then(r => ({ code: 0, ...r }), err => {
    if (typeof err.code !== 'number') throw err
    return { code: err.code, stdout: err.stdout, stderr: err.stderr }
  })
  const up = composeUpInner(name, loadTemplate(TEMPLATE).inner_project_name ?? 'inner', { exec })
  try { await saying(s => `making the terminal of ${name}, ${s} s so far`, up) } catch (err) {
    // Another window may be making the same one: then it is there, or was made and starts any moment
    for (const until = Date.now() + OTHER_WAIT_MS; await stateOf() === 'created' && Date.now() < until;) await wait(500)
    if (!isThere(await stateOf())) throw new Error(`the terminal of ${name} could not be made: ${oneLine(err)}. Put that right, then run the same command again`)
  }
}

/** state: of the terminal's container. One that was only made did not start yet */
const isThere = state => !!state && state !== 'created'

export async function shell(name, waitMs = SHELL_WAIT_MS) {
  const { inGuest } = await import('../services/guestExec.ts')
  const { stdout } = await run('docker', ['inspect', '-f', '{{index .Config.Labels "p9m.exec"}}', name])
  const prefix = execPrefixFromLabel(stdout)
  const inBox = Cmd => execWords(inGuest, prefix, name, { Cmd })
  const ready = inBox(['docker', 'exec', 'workspace', 'test', '-e', '/run/workspace-ready'])
  // '': there is none. null: its Docker does not answer yet
  const stateOf = () => run('docker', inBox(['docker', 'ps', '-a', '--format', '{{.Names}} {{.State}}']), { timeout: 15_000 })
    .then(r => /^workspace (\w+)/m.exec(r.stdout)?.[1] ?? '', () => null)
  let made = false
  for (let until = Date.now() + waitMs; ; await wait(500)) {
    const why = await run('docker', ready, { timeout: 15_000 }).then(() => null, err => String(err.stderr || err.message).trim())
    if (why === null) break
    if (!made && ['', 'created'].includes(await stateOf())) {
      await makeTerminal(name, inBox, stateOf)
      made = true
      until = Date.now() + waitMs
    }
    if (Date.now() > until) throw new Error(`the terminal of ${name} did not come up in ${waitMs / 1000} s${why ? `: ${why}` : ''}`)
  }
  return execWords(inGuest, prefix, name, TERMINAL).map(word => `ARG=${word}`)
}

/** What was asked for, or null: not one of the ways above */
export function parse([command, ...rest]) {
  if (command === 'find' || command === 'create') {
    const readonly = command === 'create' && rest.at(-1) === '--readonly'
    const [flag, source, ...more] = readonly ? rest.slice(0, -1) : rest
    return flag === '--source' && source?.startsWith('/') && !more.length ? { command, source, readonly } : null
  }
  if (command === 'settled') return rest.length ? null : { command }
  // Never an option for docker, nor another path of the web's: a name as services/scriptSocket.ts takes it
  return ['wake', 'sleep', 'awake', 'shell'].includes(command) && rest.length === 1 && /^[a-z0-9][a-z0-9_-]{0,127}$/.test(rest[0]) ? { command, name: rest[0] } : null
}

const COMMANDS = {
  find: o => find(o.source),
  settled: () => settled(),
  create: o => create(o.source, o.readonly),
  wake: o => wake(o.name),
  sleep: async o => { await ask('POST', `/sandboxes/${o.name}/stop`); return [] },
  awake: o => awake(o.name),
  shell: o => shell(o.name),
}

// Run as a command, not when a test imports it
if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const o = parse(process.argv.slice(2))
  if (!o) {
    console.error(USAGE)
    process.exit(2)
  }
  const failed = err => { console.error(`sbx: ${printable(err instanceof Error ? err.message : err)}`); process.exitCode = 1 }
  if (o.command === 'shell' && !process.env.P9M_UNDER_TSX) {
    const child = spawn(TSX, [SELF, ...process.argv.slice(2)], { stdio: 'inherit', env: { ...process.env, P9M_UNDER_TSX: '1' } })
    child.on('error', err => failed(new Error(`cannot run ${TSX}: ${err.message}`)))
    child.on('exit', code => { process.exitCode = code ?? 1 })
  } else {
    await COMMANDS[o.command](o).then(lines => { for (const line of lines) console.log(printable(line)) }, failed)
  }
}
