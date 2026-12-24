import type { ChildProcess } from 'node:child_process'

export function saveOutput(proc: ChildProcess, file: string, through?: ChildProcess): Promise<void>
