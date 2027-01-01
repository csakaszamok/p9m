import crypto from 'node:crypto'
import type { Duplex } from 'node:stream'
import { FRONT, HUP_SHELL, statField, untilWritten } from '../pidFile'
import type { TerminalResume } from '../terminalResume'
import { innerDocker, innerStream } from './docker'
import { Held } from './ledger'
import { keepsSession, keptScript } from './session'
import type { Question } from './wire'

/**
 * A shell in one of a sandbox's containers. What it shows comes in through the gate, as everything of that Docker does
 * (gate.ts); what is typed waits for nobody. It ends with its connection to the executor, whoever cut that.
 */

/** The executor made the id and checked the rest: container, resume and dir go into an address and a script as they are */
export interface ShellArgs { id: string; container: string; cols: number; rows: number; resume?: TerminalResume }

/** This start of the reader, in the name of each pid file: one with another was left by a reader that is gone */
const START = `${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`
/** How long the exit code of one that ended waits to be asked for */
const EXIT_KEPT_MS = 60_000

/** began <pid>: when it did, in the kernel's count: a number is used again, both together are not */
const BEGAN = `${statField('began', 20)}\n${FRONT}`
/** For a pid file $f: ends its shell, if that is still what has the number, and the file goes */
const HUP = `{ read -r p t < "$f"; } 2>/dev/null
case "$p$t" in ''|*[!0-9]*) ;; *) [ "$p" -gt 1 ] && [ -n "$t" ] && [ "$t" = "$(began "$p")" ] && { ${HUP_SHELL}; } ;; esac 2>/dev/null
rm -f "$f"`

/** The shell of a closed terminal ends: Docker does not end an exec's process when its connection goes */
export const hupScript = (pidFile: string): string => `${BEGAN}\n${untilWritten(pidFile)}\nf=${pidFile}; [ -f "$f" ] || exit 0\n${HUP}`

/** The container shell's script, running Claude Code first (the values are checked: nothing to quote) */
export function resumeScript(r: TerminalResume): string {
  return `cd ${r.dir} 2>/dev/null || cd; "$s" -l -c 'claude --resume ${r.resume}'; exec "$s" -l`
}

/**
 * What runs in the container: its user's login shell from /etc/passwd (zsh in a devcontainer), else bash, else sh.
 * The pid file may not be writable (a read-only file system): the shell still opens, it is only not HUPed on close.
 * Before that it ends the shells a reader that was killed left here. `then` runs last (it ends with exec "$s" -l)
 */
export function CONTAINER_SHELL(pidFile: string, then = 'exec "$s" -l'): string {
  const [, all, own] = /^(\/tmp\/\.p9m-term-r)(\w+)-/.exec(pidFile) ?? []
  const left = own ? `for f in ${all}*; do
case "$f" in ${all}${own}-*) continue ;; esac
[ -f "$f" ] || continue
p= t=
${HUP}
done
` : ''
  return `${BEGAN}
{ echo "$$ $(began $$)" > ${pidFile}; } 2>/dev/null
${left}s=$(awk -F: -v u="$(id -u)" '$3==u{print $7; exit}' /etc/passwd 2>/dev/null)
case "$s" in */nologin|*/false) s= ;; esac
[ -n "$s" ] && [ -x "$s" ] || s=$(command -v bash) || s=sh
${then}`
}

interface Shell { name: string; by: string | undefined; resize(cols: number, rows: number): void; hup(): void; /** What is typed waits: its program does not read it */ stuck(): boolean }
const shells = new Map<string, Shell>()
const exits = new Map<string, { name: string; code: Promise<number | null> }>()

/** Which start of the executor opens terminals. Only that says it: restore-backups.mjs asks too, beside the executor */
let asker: string | undefined
/** Another one: what is stuck of the last one's would not tell that it is gone */
function askedBy(by: string | undefined): void {
  if (by === asker) return
  asker = by
  for (const s of [...shells.values()]) if (s.by !== by && s.stuck()) s.hup()
}

/** Opens it on `to`, the executor's connection; ready: called when what comes next on it is the shell's */
export async function openShell(asked: Question, { id, container, cols, rows, resume }: ShellArgs, to: Duplex, ready: () => void): Promise<void> {
  askedBy(asked.by)
  const pidFile = `/tmp/.p9m-term-r${START}-${crypto.randomUUID()}`
  const docker = innerDocker(asked), box = docker.getContainer(container)
  // Not known: a shell of its own, and what is wrong shows at the exec
  const kept = keepsSession(await box.inspect().then(i => (i.Config as { Labels?: unknown } | undefined)?.Labels, () => null))
  const own = resume ? resumeScript(resume) : 'exec "$s" -l'
  const { id: execId } = await box.exec({
    Cmd: ['sh', '-c', CONTAINER_SHELL(pidFile, kept ? `${keptScript(resume)}\n${own}` : own)],
    AttachStdin: true, AttachStdout: true, AttachStderr: true, Tty: true, Env: ['TERM=xterm-256color'],
  })
  if (to.destroyed) return
  const from = await innerStream(asked).getExec(execId).start({ hijack: true, stdin: true, Tty: true }) as unknown as Duplex
  from.on('error', () => {})
  const exec = docker.getExec(execId)
  const size = (c: number, r: number) => exec.resize({ w: c, h: r }).then(() => {}, () => {})

  let over = false
  const run = (script: string) => {
    void box.exec({ Cmd: ['sh', '-c', script] })
      .then(e => e.start({ Detach: true })).then(s => { (s as unknown as Duplex).resume() }).catch(() => {}) // the sandbox stops, or its container is gone
  }
  const hup = () => {
    if (!over) run(hupScript(pidFile))
    over = true
    // Whether the shell obeys or not. One that waits with bytes unread would never say that its other end went
    shells.delete(id)
    from.destroy()
    to.destroy()
  }
  if (to.destroyed) return hup()
  // One at a time, and of those that came meanwhile only the last: a window being drawn larger sends dozens
  let next: [number, number] | null = null, sizing = true
  const resizeAll = async () => { sizing = true; while (next && !over) { const [c, r] = next; next = null; await size(c, r) } sizing = false }
  shells.set(id, { name: asked.name, by: asked.by, hup, stuck: () => to.isPaused(), resize: (c, r) => { next = [c, r]; if (!sizing) void resizeAll() } })

  const codeNow = () => exec.inspect().then(i => !i.Running && Number.isInteger(i.ExitCode) ? i.ExitCode as number : null).catch(() => null)
  const ended = (code: () => Promise<number | null>) => {
    // It ended by itself: its exit code is asked for now, while its keys are here
    if (!over) {
      over = true
      exits.set(id, { name: asked.name, code: code() })
      setTimeout(() => exits.delete(id), EXIT_KEPT_MS).unref()
      run(`rm -f ${pidFile}`)
      shells.delete(id)
    }
    // What was typed and not read is nobody's now, and until it is taken the other end's going is not seen
    to.off('data', typed)
    to.resume()
    to.end()
    from.destroy()
  }
  from.once('end', () => ended(codeNow))
  from.once('close', () => {
    if (from.readableEnded || over) return
    // Docker closes the connection of a shell that ended with input unread, and here that is one that broke
    void codeNow().then(code => { if (code === null) to.destroy(); else ended(() => Promise.resolve(code)) })
  })
  to.once('close', hup)
  // Nothing is lost, and neither side is read for while the other is behind
  const held = new Held(asked, () => { to.destroy() })
  to.once('close', () => held.close())
  const give = (a: Duplex, b: Duplex) => (c: Buffer) => {
    held.count(c.length)
    if (!b.write(c, () => held.count(-c.length))) { a.pause(); b.once('drain', () => a.resume()) }
  }
  const pass = give(to, from)
  // Of an executor that is gone: it was not stuck when the next one came, and is now
  const typed = (c: Buffer) => { pass(c); if (to.isPaused() && asked.by !== asker) hup() }
  from.on('data', give(from, to)).pause()
  to.on('data', typed)
  await size(cols, rows)
  void resizeAll()
  if (to.destroyed) return
  ready()
  from.resume()
}

const own = <T extends { name: string }>(v: T | undefined, name: string): T | undefined => v?.name === name ? v : undefined
export function resizeShell(name: string, id: string, cols: number, rows: number): void { own(shells.get(id), name)?.resize(cols, rows) }
export function killShell(name: string, id: string): void { own(shells.get(id), name)?.hup() }
/** null: none is known */
export async function exitOfShell(name: string, id: string): Promise<number | null> { return await own(exits.get(id), name)?.code ?? null }
