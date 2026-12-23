import { vi } from 'vitest'
import { createCarry, type Carry } from '../../services/inner/carry'
import { setDial } from '../../services/inner/docker'
import { startReaderServer, type ReaderOptions } from '../../services/inner/server'
import type { Asked } from '../../services/inner/wire'
import type { CertBundle } from '../../services/tls'
import { testSocket } from './testSocket'

/** The reader in this process: its two sockets, and the executor told where it is */
export async function startTestReader(o: Partial<ReaderOptions> = {}): Promise<{ carry: Carry; ops: string; web: string; close(): Promise<void> }> {
  const carry = o.carry ?? createCarry(), ops = o.ops ?? testSocket(), web = o.web ?? testSocket()
  setDial(carry.dial)
  const server = await startReaderServer({ ...o, ops, web, carry })
  vi.stubEnv('P9M_INNER_SOCKET', ops)
  return { carry, ops, web, close: () => server.close() }
}

/** What the executor sends with a question */
export const askedOf = (name: string, keys: CertBundle, owner = 'ann@x.test'): Asked => ({ name, owner, keys: { ca: keys.caCert, cert: keys.clientCert, key: keys.clientKey } })
