// docker-compose.yml's one-shot p9m-executor-data: before p9m-executor starts, copies the executor's five files from
// data/ (read-only at LEGACY_DATA_DIR) into data/executor. The executor itself never mounts data/: it is the web's.
// First: with an old docker-compose.yml it stops here, before a file is touched
import '../login/requiredOnce'
// Then: with data of too old a version, or sandboxes of another SANDBOX_PREFIX, too
import './requiredVersion'
import { moveExecutorData } from './data'

try {
  moveExecutorData()
  process.exit(0)
} catch (err) {
  console.error(`[executor] ${err instanceof Error ? err.message : err}: fix their owner or mode, then docker compose up -d`)
  process.exit(1)
}
