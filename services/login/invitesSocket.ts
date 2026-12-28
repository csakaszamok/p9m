import path from 'node:path'
import { keyPath, scriptsSocketPath, socketPath } from './sockets'

/** p9m-invite's socket, which the web never sees. p9m-login has it only where docker-compose.yml says so: one of before 0.29.8 has no volume for it */
export const INVITES_SOCKET = '/run/p9m-login-invites/invites.sock'
export const invitesSocketPath = (env: NodeJS.ProcessEnv = process.env): string | null => env.P9M_LOGIN_INVITES_SOCKET || null

/** p9m-gateway's (forGateway.ts), as p9m-invite's: not the web's, and only where docker-compose.yml says so */
export const FOR_GATEWAY_SOCKET = '/run/p9m-login-gateway/gateway.sock'
export const forGatewaySocketPath = (env: NodeJS.ProcessEnv = process.env): string | null => env.P9M_LOGIN_GATEWAY_SOCKET || null

/** The folders that are p9m-login's to write (moveData.ts) */
export const volumesOf = (env: NodeJS.ProcessEnv = process.env): string[] => [socketPath(env), scriptsSocketPath(env), keyPath(env), invitesSocketPath(env) ?? INVITES_SOCKET, forGatewaySocketPath(env) ?? FOR_GATEWAY_SOCKET].map(p => path.dirname(p))
