import path from 'path'

/** The executor's own folder: what only it writes (data/executor; EXECUTOR_DATA_DIR). Both sides read the path. */
export function executorDataDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.EXECUTOR_DATA_DIR ?? '/app/data/executor'
}

/** A file of the executor's folder */
export const executorFile = (...parts: string[]): string => path.join(executorDataDir(), ...parts)

/** A file of the login service's own folder: what only it reads and writes (data/login; LOGIN_DATA_DIR) */
export const loginFile = (name: string, env: NodeJS.ProcessEnv = process.env): string => path.join(env.LOGIN_DATA_DIR || '/app/data/login', name)
