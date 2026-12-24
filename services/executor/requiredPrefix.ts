// The second import of run.ts: with sandboxes of another SANDBOX_PREFIX the executor does not start
import { refuseOtherPrefix } from './prefix'
import { REFUSED_HOLD_MS } from './select'

refuseOtherPrefix(REFUSED_HOLD_MS)
