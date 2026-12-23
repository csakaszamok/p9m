import crypto from 'node:crypto'
import type { Duplex } from 'node:stream'
import type { TerminalResume } from '../terminalResume'
import { innerDocker, innerStream } from './docker'
import { Held } from './ledger'
import type { Asked } from './wire'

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

/** When a process began, in the kernel's count: a number is used again, both together are not */
const beganAt = (pid: string) => `$(sed 's/.*) //' /proc/${pid}/stat 2>/dev/null | cut -d' ' -f20)`
/** For a pid file $f: ends its shell, if that is still what has the number, and the file goes. dash takes a group only after -s HUP -- */
const HUP = `{ read -r p t < "$f"; } 2>/dev/null
case "$p$t" in ''|*[!0-9]*) ;; *) [ "$p" -gt 1 ] && [ -n "$t" ] && [ "$t" = "${beganAt('$p')}" ] && { kill -s HUP -- "-$p" || kill -HUP "-$p"; kill -HUP "$p"; } ;; esac 2>/dev/null
rm -f "$f"`

/** The shell of a closed terminal ends: Docker does not end an exec's process when its connection goes */
export const hupScript = (pidFile: string): string => `f=${pidFile}; [ -f "$f" ] || exit 0\n${HUP}`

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
  return `{ echo "$$ ${beganAt('$$')}" > ${pidFile}; } 2>/dev/null
${left}s=$(awk -F: -v u="$(id -u)" '$3==u{print $7; exit}' /etc/passwd 2>/dev/null)
case "$s" in */nologin|*/false) s= ;; esac
[ -n "$s" ] && [ -x "$s" ] || s=$(command -v bash) || s=sh
${then}`
}

interface Shell { name: string; resize(cols: number, rows: number): void; hup(): void }
const shells = new Map<string, Shell>()
const exits = new Map<string, { name: string; code: Promise<number | null> }>()

/** Opens it on `to`, the executor's connection; ready: called when what comes next on it is the shell's */
export async function openShell(asked: Asked, { id, container, cols, rows, resume }: ShellArgs, to: Duplex, ready: () => void): Promise<void> {
  const pidFile = `/tmp/.p9m-term-r${START}-${crypto.randomUUID()}`
  const docker = innerDocker(asked), box = docker.getContainer(container)
  const { id: execId } = await box.exec({
    Cmd: ['sh', '-c', CONTAINER_SHELL(pidFile, resume && resumeScript(resume))],
    AttachStdin: true, AttachStdout: true, AttachStderr: true, Tty: true, Env: ['TERM=xterm-256color'],
  })
  if (to.destroyed) return
  const from = await innerStream(asked).getExec(execId).start({ hijack: true, stdin: true, Tty: true }) as unknown as Duplex
  from.on('error', () => {})
  const exec = docker.getExec(execId)
  const size = (c: number, r: number) => exec.resize({ w: c, h: r }).then(() => {}, () => {})

  let over = false
  const hup = () => {
    if (over) return
    over = true
    void box.exec({ Cmd: ['sh', '-c', hupScript(pidFile)] })
      .then(e => e.start({ Detach: true })).then(s => { (s as unknown as Duplex).resume() }).catch(() => {}) // the sandbox stops, or its container is gone
  }
  if (to.destroyed) { hup(); from.destroy(); return }
  // One at a time, and of those that came meanwhile only the last: a window being drawn larger sends dozens
  let next: [number, number] | null = null, sizing = true
  const resizeAll = async () => { sizing = true; while (next && !over) { const [c, r] = next; next = null; await size(c, r) } sizing = false }
  shells.set(id, { name: asked.name, hup, resize: (c, r) => { next = [c, r]; if (!sizing) void resizeAll() } })

  from.once('end', () => {
    // It ended by itself: its exit code is asked for now, while its keys are here
    if (!over) {
      over = true
      const code = exec.inspect().then(i => !i.Running && Number.isInteger(i.ExitCode) ? i.ExitCode as number : null).catch(() => null)
      exits.set(id, { name: asked.name, code })
      setTimeout(() => exits.delete(id), EXIT_KEPT_MS).unref()
    }
    to.end()
  })
  from.once('close', () => { if (!from.readableEnded) to.destroy() })
  to.once('close', () => { shells.delete(id); hup(); from.destroy() })
  // Nothing is lost, and neither side is read for while the other is behind
  const held = new Held(asked, () => { to.destroy() })
  to.once('close', () => held.close())
  const give = (a: Duplex, b: Duplex) => a.on('data', (c: Buffer) => {
    held.count(c.length)
    if (!b.write(c, () => held.count(-c.length))) { a.pause(); b.once('drain', () => a.resume()) }
  })
  give(from, to).pause()
  give(to, from)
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
