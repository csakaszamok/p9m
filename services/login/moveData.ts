// docker-compose.yml's one-shot p9m-login-data: before p9m-login starts, moves the token and SSH key lists from data/
// into data/login, once (data.ts)
// First: with a WEB_USER this release does not know it stops here, before a file is touched
import './requiredOnce'
import path from 'node:path'
import { loginFile } from '../dataPaths'
import { moveLoginData } from './data'
import { keyPath, scriptsSocketPath, socketPath } from './sockets'

const to = path.dirname(loginFile('access-tokens.json'))
const from = path.dirname(to)

try {
  moveLoginData({ from, to, volumes: [socketPath(), scriptsSocketPath(), keyPath()].map(p => path.dirname(p)) })
  process.exit(0)
} catch (err) {
  console.error(`[login] ${err instanceof Error ? err.message : err}`)
  process.exit(1)
}
