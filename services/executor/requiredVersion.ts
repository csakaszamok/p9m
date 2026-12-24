// The second import of p9m-executor-data, before any file is touched: data of a version this one may not follow stops the
// start here, and so do sandboxes of another SANDBOX_PREFIX (the executor, which looks again, starts after the lists moved). Only this one-shot judges: it has data/executor wherever the admin keeps it (a link, a mount of their own),
// and the others that touch data/ wait for it
import { refuseOldData } from '../login/select'
import { judgeData, markNewInstall } from '../versionStep'
import { refuseOtherPrefix } from './prefix'

const { refusal, fresh } = judgeData()
refuseOldData(refusal, 0)
refuseOtherPrefix(0)
// A new install is known from its first moment; its version is written by the executor, once Docker was found good
try { markNewInstall(fresh) } catch (err) { console.warn(`[executor] WARNING: data/executor/new-install could not be written or removed: ${err instanceof Error ? err.message : err}`) }
