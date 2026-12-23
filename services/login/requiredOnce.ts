// The first import of docker-compose.yml's one-shots, before any file is touched. P9M_COMPOSE: the release that file is
// from. An old one does not give it, and compose then starts nothing that waits for them.
import { refuseOldData, refuseWebUser, refuseWithoutLogin } from './select'
import { oldDataRefusal } from '../versionStep'

refuseWithoutLogin(process.env.P9M_COMPOSE, 0)
refuseWebUser(process.env.WEB_USER, 0)
refuseOldData(oldDataRefusal(), 0)
