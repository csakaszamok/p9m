import { writeFileDurable, type ListFile } from '../atomicWrite'
import { loginFile } from '../dataPaths'

/** Where the login service keeps its lists: only it reads and writes them. */

export const tokensFile = (env: NodeJS.ProcessEnv = process.env): ListFile => ({ file: env.ACCESS_TOKENS_FILE ?? loginFile('access-tokens.json', env), write: writeFileDurable })

export const keysFile = (env: NodeJS.ProcessEnv = process.env): ListFile => ({ file: env.SSH_KEYS_FILE ?? loginFile('ssh-keys.json', env), write: writeFileDurable })
