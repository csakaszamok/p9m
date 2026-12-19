/**
 * The gateway's image (images/egress), pushed by release.yml when its VERSION is new. No imports: the Docker filter
 * reads it, and it uses only Node's standard library.
 */
export const EGRESS_IMAGE = 'ghcr.io/csakaszamok/p9m-egress:0.3.0'

/**
 * The commands Purgatorium runs in a gateway, word for word; the Docker filter lets nothing else run in it
 * (gatewayCommand). DROPPED_READ: what its rules dropped (images/egress/entry.sh, the set dropped), read by
 * services/egress/dropped.ts.
 */
export const DROPPED_READ = ['nft', '-j', 'list', 'set', 'inet', 'egress', 'dropped']

/** The addresses ping may go to (entry.sh, the set ping_ok), filled by services/egress/ping.ts */
const PING_SET = ['inet', 'egress', 'ping_ok']
export const PING_FLUSH = ['nft', 'flush', 'set', ...PING_SET]
/** The longest time an address is given in the set: a day */
export const PING_TIMEOUT_MAX_S = 86400

const OCTET = '(25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)'
/** One IPv4 address, dotted decimal, no leading zeros */
const IPV4 = new RegExp(`^${OCTET}(\\.${OCTET}){3}$`)
const TIMEOUT = /^[1-9]\d{0,4}s$/

const validTimeout = (s: number) => Number.isInteger(s) && s >= 1 && s <= PING_TIMEOUT_MAX_S
const element = (ip: string, timeoutS?: number): string[] => {
  if (typeof ip !== 'string' || !IPV4.test(ip)) throw new Error(`Not an IPv4 address: ${String(ip).slice(0, 50)}`)
  if (timeoutS !== undefined && !validTimeout(timeoutS)) throw new Error(`Not a timeout from 1 to ${PING_TIMEOUT_MAX_S} seconds: ${timeoutS}`)
  return ['{', ip, ...(timeoutS === undefined ? [] : ['timeout', `${timeoutS}s`]), '}']
}

/** Ping may go to ip: for timeoutS seconds, or until it is deleted (or the gateway starts again). */
export const pingAdd = (ip: string, timeoutS?: number): string[] => ['nft', 'add', 'element', ...PING_SET, ...element(ip, timeoutS)]
export const pingDelete = (ip: string): string[] => ['nft', 'delete', 'element', ...PING_SET, ...element(ip)]

const same = (words: unknown[], cmd: string[]) => words.length === cmd.length && words.every((w, i) => w === cmd[i])

/**
 * Whether words is one of the commands above: DROPPED_READ, PING_FLUSH, or pingAdd / pingDelete of one address (and
 * one timeout), each word checked on its own. Anything else is no command of Purgatorium's.
 */
export function gatewayCommand(words: unknown): boolean {
  if (!Array.isArray(words) || words.some(w => typeof w !== 'string')) return false
  if (same(words, DROPPED_READ) || same(words, PING_FLUSH)) return true
  const ip = words[7]
  if (typeof ip !== 'string' || !IPV4.test(ip)) return false
  if (same(words, pingDelete(ip)) || same(words, pingAdd(ip))) return true
  const t = words[9]
  return typeof t === 'string' && TIMEOUT.test(t) && validTimeout(Number(t.slice(0, -1))) && same(words, pingAdd(ip, Number(t.slice(0, -1))))
}
