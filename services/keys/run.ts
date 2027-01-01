import { runAsProcess } from './main'

// The p9m-keys container's command
runAsProcess().catch(err => { console.error(`[keys] ${err instanceof Error ? err.message : err}`); process.exit(1) })
