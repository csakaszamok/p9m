// server.ts's second import, after the executor's: with an old docker-compose.yml (no p9m-login, or no p9m-gateway) the web stops here,
// before anything in data/ is read or written (select.ts)
import { REFUSED_HOLD_MS } from '../executor/select'
import { refuseToken, refuseWebUser, refuseWithoutGateway, refuseWithoutLogin } from './select'

refuseWithoutLogin(process.env.P9M_LOGIN_SOCKET, REFUSED_HOLD_MS)
refuseWithoutGateway(process.env.P9M_GATEWAY_SOCKET, REFUSED_HOLD_MS)
refuseWebUser(process.env.WEB_USER, REFUSED_HOLD_MS)
refuseToken(process.env.TOKEN, REFUSED_HOLD_MS)
