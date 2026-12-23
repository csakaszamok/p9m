// An import of run.ts, before anything of the executor: without the reader's socket it could ask no sandbox's Docker
import { refuseWithoutInner, REFUSED_HOLD_MS } from './select'

refuseWithoutInner(process.env.P9M_INNER_SOCKET, REFUSED_HOLD_MS)
