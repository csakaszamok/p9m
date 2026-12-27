#!/usr/bin/env node
// Ends every session of Purgatorium, the Hub and the apps, as after a new admin password; access tokens keep working.
// In the p9m-executor container, as the admin:
//   docker compose exec p9m-executor node /app/scripts/sign-out-all.mjs
import { web } from './web-call.mjs'

try {
  const { status, json } = await web('POST', '/users/sign-out-all')
  if (status !== 200) throw new Error(json.error ?? `Purgatorium answered ${status}: docker compose logs p9m p9m-executor says why`)
  console.log('Everyone is signed out of Purgatorium, the Hub and the apps.')
} catch (err) {
  console.error(`sign-out-all: ${err instanceof Error ? err.message : err}`)
  process.exitCode = 1
}
