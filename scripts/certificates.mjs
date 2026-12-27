#!/usr/bin/env node
// The way back in when the console asks for a client certificate and the admin has none that works: turns the switch off,
// so that the password (or the provider) is enough again. The certificates stay as they are.
// In the p9m-executor container, as the admin:
//   docker compose exec p9m-executor node /app/scripts/certificates.mjs off
import { web } from './web-call.mjs'

try {
  // On is the console's alone: only a browser can show that its certificate works
  if (process.argv.length !== 3 || process.argv[2] !== 'off') throw new Error('usage: certificates.mjs off')
  const { status, json } = await web('PUT', '/certificates/required', { required: false })
  if (status !== 200) throw new Error(json.error ?? `Purgatorium answered ${status}: docker compose logs p9m p9m-login says why`)
  console.log('The server no longer asks for a certificate. Turn it on again on its mTLS certificates page.')
} catch (err) {
  console.error(`certificates: ${err instanceof Error ? err.message : err}`)
  process.exitCode = 1
}
