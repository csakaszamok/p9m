// docker-compose.yml's one-shot p9m-login-data: before p9m-login starts, moves the token and SSH key lists from data/
// into data/login, once (data.ts)
// First: with a WEB_USER this release does not know it stops here, before a file is touched
import './requiredOnce'
import path from 'node:path'
import { loginFile } from '../dataPaths'
import { moveLoginData } from './data'
import { volumesOf } from './invitesSocket'

const to = path.dirname(loginFile('access-tokens.json'))
const from = path.dirname(to)

try {
  moveLoginData({ from, to, volumes: volumesOf() })
  process.exit(0)
} catch (err) {
  console.error(`[login] ${err instanceof Error ? err.message : err}`)
  process.exit(1)
}
