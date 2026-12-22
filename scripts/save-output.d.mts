import type { ChildProcess } from 'node:child_process'
import type { Readable } from 'node:stream'

export function saveOutput(proc: ChildProcess, file: string, source?: Readable): Promise<void>
