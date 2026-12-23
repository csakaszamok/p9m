// The second import of p9m-executor-data, before any file is touched: data of a version this one may not follow stops the
// start here, and so do sandboxes of another SANDBOX_PREFIX (the executor, which looks again, starts after the lists moved). Only this one-shot judges: it has data/executor wherever the admin keeps it (a link, a mount of their own),
// and the others that touch data/ wait for it
import { refuseOldData } from '../login/select'
import { judgeData, recordVersion } from '../versionStep'
import { refuseOtherPrefix } from './prefix'

const { refusal, fresh } = judgeData()
refuseOldData(refusal, 0)
refuseOtherPrefix(0)
// A new install: known from its first moment. If this start fails half way, a later version must not take it for 0.25's
if (fresh) {
  try { recordVersion() } catch (err) { console.warn(`[executor] WARNING: data/executor/version.json could not be written: ${err instanceof Error ? err.message : err}`) }
}
