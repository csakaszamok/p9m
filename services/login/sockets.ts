/** Where the login service listens, and its public key: each in a volume of its own. */

export const socketPath = (env: NodeJS.ProcessEnv = process.env): string => env.P9M_LOGIN_SOCKET || '/run/p9m-login/login.sock'
export const scriptsSocketPath = (env: NodeJS.ProcessEnv = process.env): string => env.P9M_LOGIN_SCRIPTS_SOCKET || '/run/p9m-login-scripts/scripts.sock'
export const keyPath = (env: NodeJS.ProcessEnv = process.env): string => env.P9M_LOGIN_KEY_OUT || '/run/p9m-login-key/public.pem'
