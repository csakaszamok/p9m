// docker-compose.yml's one-shot p9m-engine: whether Docker is new enough, before the upgrade moves a file in data/ or a
// sandbox. It has docker-filter's socket and nothing else
import { requireEngine } from './engine'

/** compose starts nothing more once a one-shot has failed: Traefik and Sablier, starting beside this, get the time to */
const REFUSED_WAIT_MS = 10_000

/** In all: `docker compose up -d` waits for this */
const ASK_MS = 120_000

requireEngine(undefined, { forMs: ASK_MS }).then(() => process.exit(0), err => {
  console.error(`FATAL: ${err instanceof Error ? err.message : err}`)
  setTimeout(() => process.exit(1), REFUSED_WAIT_MS)
})
