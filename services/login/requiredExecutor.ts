// The first import of services/executor/run.ts: without p9m-login's key the executor could check nobody's proof
import { REFUSED_HOLD_MS } from '../executor/select'
import { refuseWithoutLogin } from './select'

refuseWithoutLogin(process.env.P9M_LOGIN_KEY, REFUSED_HOLD_MS)
