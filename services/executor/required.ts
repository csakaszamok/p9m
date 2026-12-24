// server.ts's first import: with an old docker-compose.yml (no p9m-executor) the web stops here, before any other module
// is run and anything in data/ is read or written, so that going back needs nothing (select.ts)
import { refuseOldCompose } from './select'

refuseOldCompose()
