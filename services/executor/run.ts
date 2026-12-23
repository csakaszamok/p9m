// First: without p9m-login in docker-compose.yml it stops here
import '../login/requiredExecutor'
// Then: with sandboxes of another SANDBOX_PREFIX too
import './requiredPrefix'
// And without p9m-inner
import './requiredInner'
import { runAsProcess } from './main'

// The p9m-executor container's command: the executor as PID 1
runAsProcess()
