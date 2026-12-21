import path from 'path'

/** The executor's own folder: what only it writes (stage 1 moves its files here, Task 18). */
export function executorDataDir(): string {
  return process.env.EXECUTOR_DATA_DIR ?? '/app/data/executor'
}

/** A file of the executor's folder */
export const executorFile = (...parts: string[]): string => path.join(executorDataDir(), ...parts)
