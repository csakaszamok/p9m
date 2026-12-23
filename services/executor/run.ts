// First: without p9m-login in docker-compose.yml it stops here
import '../login/requiredExecutor'
import { runAsProcess } from './main'

// The p9m-executor container's command: the executor as PID 1
runAsProcess()
