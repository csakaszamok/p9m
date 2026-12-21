import type { Principal } from './principal'

/** The caller as their owner, without a token's limits: for counting what the owner has (quota). */
export function ownerView(p: Principal): Principal {
  const { creator: _creator, sandbox: _sandbox, ...rest } = p
  return rest
}
