/** Where the login service listens, and its public key: each in a volume of its own. */
import path from 'node:path'

export const socketPath = (env: NodeJS.ProcessEnv = process.env): string => env.P9M_LOGIN_SOCKET || '/run/p9m-login/login.sock'
export const scriptsSocketPath = (env: NodeJS.ProcessEnv = process.env): string => env.P9M_LOGIN_SCRIPTS_SOCKET || '/run/p9m-login-scripts/scripts.sock'
/** p9m-invite's. p9m-login has it only where docker-compose.yml says so: one of before 0.29.8 has no volume for it */
export const INVITES_SOCKET = '/run/p9m-login-invites/invites.sock'
export const invitesSocketPath = (env: NodeJS.ProcessEnv = process.env): string | null => env.P9M_LOGIN_INVITES_SOCKET || null
/** The folders that are p9m-login's to write (moveData.ts) */
export const volumesOf = (env: NodeJS.ProcessEnv = process.env): string[] => [socketPath(env), scriptsSocketPath(env), keyPath(env), invitesSocketPath(env) ?? INVITES_SOCKET].map(p => path.dirname(p))
export const keyPath = (env: NodeJS.ProcessEnv = process.env): string => env.P9M_LOGIN_KEY_OUT || '/run/p9m-login-key/public.pem'
