import crypto from 'node:crypto'
import type { Duplex } from 'node:stream'
import type Dockerode from 'dockerode'
import type { ShellHandle } from './executor/types'
import { inGuest } from './guestExec'
import { untilWritten } from './pidFile'

/** Ends the shell whose number is in the file, with all of its group. dash takes a group only after -s HUP -- */
export const hupOf = (pidFile: string): string => `${untilWritten(pidFile)}; p=$(cat ${pidFile} 2>/dev/null) && { { kill -s HUP -- -$p || kill -HUP -$p; kill -HUP $p; } 2>/dev/null; true; }; rm -f ${pidFile}`

/** A shell with a TTY in a container of the host's Docker (one in a sandbox's own: inner/shell.ts), run by `sh -c script(pidFile)`. */
export async function ttyShell(container: Dockerode.Container, cols: number, rows: number, script: (pidFile: string) => string, opts: { Env: string[]; WorkingDir?: string }, prefix: string | null = null): Promise<ShellHandle> {
  // The shell notes its pid (exec keeps it): Docker does not end an exec's process when its connection
  // goes, so closing the terminal HUPs that process group with a second exec
  const pidFile = `/tmp/.p9m-term-${crypto.randomUUID()}`
  const exec = await container.exec(inGuest(prefix, {
    Cmd: ['sh', '-c', script(pidFile)],
    AttachStdin: true, AttachStdout: true, AttachStderr: true, Tty: true,
    ...opts,
  }))
  const stream = await exec.start({ hijack: true, stdin: true, Tty: true }) as unknown as Duplex
  await exec.resize({ h: rows, w: cols }).catch(() => {})
  return {
    stream,
    resize: (c: number, r: number) => exec.resize({ h: r, w: c }).then(() => {}, () => {}),
    exitCode: async () => (await exec.inspect()).ExitCode ?? null,
    kill: async () => {
      const k = await container.exec(inGuest(prefix, { Cmd: ['sh', '-c', hupOf(pidFile)] }))
      await k.start({ Detach: true })
    },
  }
}
