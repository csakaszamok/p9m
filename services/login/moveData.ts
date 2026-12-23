// docker-compose.yml's one-shot p9m-login-data: before p9m-login starts, moves the token and SSH key lists from data/
// into data/login, once. With the word take-lists it is the admin's command after a rollback (data.ts)
// First: with a WEB_USER this release does not know it stops here, before a file is touched
import './requiredOnce'
import path from 'node:path'
import { loginFile } from '../dataPaths'
import { moveLoginData, takeLists } from './data'
import { refuseIfAnswered } from './server'
import { keyPath, scriptsSocketPath, socketPath } from './sockets'

const to = path.dirname(loginFile('access-tokens.json'))
const from = path.dirname(to)

async function run(word: string | undefined): Promise<void> {
  if (word === undefined) {
    moveLoginData({ from, to, volumes: [socketPath(), scriptsSocketPath(), keyPath()].map(p => path.dirname(p)) })
  } else if (word === 'take-lists') {
    // It would write the lists it knows over the ones taken
    for (const at of [socketPath(), scriptsSocketPath()]) await refuseIfAnswered(at).catch((err: Error) => { throw new Error(`nothing taken: ${err.message}: docker compose stop p9m-login, then the same command again`) })
    takeLists({ from, to })
  } else throw new Error(`${JSON.stringify(word)} is not known here: take-lists, or nothing`)
}

run(process.argv[2]).then(() => process.exit(0), err => {
  console.error(`[login] ${err instanceof Error ? err.message : err}`)
  process.exit(1)
})
