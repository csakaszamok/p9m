/**
 * The gateway's image (images/egress), pushed by release.yml when its VERSION is new. No imports: the Docker filter
 * reads it, and it uses only Node's standard library.
 */
export const EGRESS_IMAGE = 'ghcr.io/csakaszamok/p9m-egress:0.3.1'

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
  return [ip, ...(timeoutS === undefined ? [] : ['timeout', `${timeoutS}s`])]
}

/** The most addresses one command adds or deletes */
export const PING_BATCH = 16

/** { a [timeout Ns] , b ... }: 1 to PING_BATCH different addresses */
function elements(list: Array<{ ip: string; timeoutS?: number }>): string[] {
  if (!Array.isArray(list) || list.length < 1 || list.length > PING_BATCH) throw new Error(`From 1 to ${PING_BATCH} addresses at once`)
  if (new Set(list.map(e => e.ip)).size !== list.length) throw new Error('An address twice')
  return ['{', ...list.flatMap((e, i) => [...(i ? [','] : []), ...element(e.ip, e.timeoutS)]), '}']
}

/** Ping may go to each address: for its timeoutS seconds, or until it is deleted (or the gateway starts again). */
export const pingAddAll = (list: Array<{ ip: string; timeoutS?: number }>): string[] => ['nft', 'add', 'element', ...PING_SET, ...elements(list)]
export const pingDeleteAll = (ips: string[]): string[] => ['nft', 'delete', 'element', ...PING_SET, ...elements(ips.map(ip => ({ ip })))]
/** The set emptied and filled in one command: nft does both as one step, so an address in both is never missing from it */
export const pingReplace = (list: Array<{ ip: string; timeoutS?: number }>): string[] => [...PING_FLUSH, ';', ...pingAddAll(list).slice(1)]
export const pingAdd = (ip: string, timeoutS?: number): string[] => pingAddAll([{ ip, timeoutS }])
export const pingDelete = (ip: string): string[] => pingDeleteAll([ip])

const same = (words: unknown[], cmd: string[]) => words.length === cmd.length && words.every((w, i) => w === cmd[i])

/**
 * Whether words is one of the commands above: DROPPED_READ, PING_FLUSH, or pingAddAll / pingReplace / pingDeleteAll of
 * 1 to PING_BATCH different addresses (each with one plain timeout, but in a delete), each word checked on its own and
 * the command built again from what was read. Anything else is no command of Purgatorium's.
 */
export function gatewayCommand(words: unknown): boolean {
  if (!Array.isArray(words) || words.some(w => typeof w !== 'string')) return false
  if (same(words, DROPPED_READ) || same(words, PING_FLUSH)) return true
  // pingReplace: the flush, a ';', and an add (only an add), checked as one
  const replace = words[PING_FLUSH.length] === ';' && same(words.slice(0, PING_FLUSH.length), PING_FLUSH)
  const w: string[] = replace ? ['nft', ...words.slice(PING_FLUSH.length + 1)] : words
  const add = w[1] === 'add'
  if (replace && !add) return false
  if (w.length < 9 || w[6] !== '{' || w[w.length - 1] !== '}') return false
  const list: Array<{ ip: string; timeoutS?: number }> = []
  for (let i = 7; i < w.length - 1;) {
    if (list.length && w[i++] !== ',') return false
    const ip = w[i++]
    if (typeof ip !== 'string' || !IPV4.test(ip)) return false
    let timeoutS: number | undefined
    if (add && w[i] === 'timeout') {
      const t = w[i + 1]
      if (typeof t !== 'string' || !TIMEOUT.test(t) || !validTimeout(Number(t.slice(0, -1)))) return false
      timeoutS = Number(t.slice(0, -1))
      i += 2
    }
    list.push({ ip, ...(timeoutS === undefined ? {} : { timeoutS }) })
  }
  try {
    return same(w, add ? pingAddAll(list) : pingDeleteAll(list.map(e => e.ip)))
  } catch {
    return false
  }
}
