// The first import of docker-compose.yml's one-shots, before any file is touched. P9M_COMPOSE: the release that file is
// from. An old one does not give it, and compose then starts nothing that waits for them.
import { ONCE_HOLD_MS, refuseWebUser, refuseWithoutLogin } from './select'

refuseWithoutLogin(process.env.P9M_COMPOSE, ONCE_HOLD_MS)
refuseWebUser(process.env.WEB_USER, ONCE_HOLD_MS)
