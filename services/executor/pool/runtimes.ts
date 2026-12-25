/**
 * The runtimes the pool is made for. A name comes in here once tests/pool.sh was green with it; until then such a
 * server has no pool, whatever SANDBOX_POOL says.
 */
export const POOL_RUNTIMES: readonly string[] = ['sysbox', 'sysbox-vm', 'kata', 'qemu', 'gvisor']
