/** The label a runtime puts on its sandbox container when execs must go through a command (the QEMU runtime's guest). */
export const EXEC_LABEL = 'p9m.exec'

export type ExecSpec = { Cmd: string[]; Env?: string[]; WorkingDir?: string; Tty?: boolean; AttachStdin?: boolean }

/**
 * The exec spec as it must be sent to the container: with a prefix (the label's command), the command runs through it,
 * which takes the env, the working directory and the TTY/stdin flags as its own arguments. Without one, as given.
 */
export function inGuest<T extends ExecSpec>(prefix: string | null, spec: T): ExecSpec {
  if (!prefix) return spec
  const { Cmd, Env, WorkingDir, ...rest } = spec
  return {
    ...rest,
    Cmd: [
      prefix,
      ...(spec.Tty ? ['-t'] : []),
      ...(spec.AttachStdin ? ['-i'] : []),
      ...(WorkingDir ? ['-w', WorkingDir] : []),
      ...(Env ?? []).flatMap(e => ['-e', e]),
      '--',
      ...Cmd,
    ],
  }
}
