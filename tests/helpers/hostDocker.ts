import type { Docker } from '../../services/executor/systemBase'

const HEX = 'd'.repeat(64), REPO = 'ghcr.io/csakaszamok/foxglove'
const SUBIDS = 'root:100000:65536\nsysbox:165536:65536\n---\nsysbox:165536:65536\n'

export interface Vol { Name: string; Labels: Record<string, string>; Options: Record<string, string> | null; Mountpoint: string; CreatedAt: string }
/** state: none, it runs */
export interface Box { Image: string; Mounts: { Name: string }[]; labels: string[]; state?: 'running' | 'exited' | 'created'; started?: number }
export const failure = (stderr: string, code = 1, stdout = '') => Object.assign(new Error(`Command failed\n${stderr}`), { code, stderr, stdout })
export const all = (args: string[], flag: string) => args.flatMap((a, i) => (args[i - 1] === flag ? [a] : []))
export const sourceOf = (mount: string) => /src=([^,]+)/.exec(mount)![1]

/** A Docker with volumes and containers. over: another answer, or a failure */
export function hostDocker(over: (args: string[]) => string | undefined = () => undefined) {
  const calls: string[][] = [], volumes = new Map<string, Vol>(), boxes = new Map<string, Box>(), whole = new Set<string>()
  const d = { calls, volumes, boxes, whole, root: '/var/lib/docker', image: 'sha256:today', digest: HEX, made: 0,
    /** The calls that change something */
    did: () => calls.filter(c => !['image', 'ps', 'container'].includes(c[0]) && !(c[0] === 'volume' && ['ls', 'inspect'].includes(c[1])) && !c.includes('p9m.helper=subid')),
    volume(Name: string, Labels: Record<string, string> = {}, Options: Vol['Options'] = null, ageHours = 0) {
      volumes.set(Name, { Name, Labels, Options, Mountpoint: '', CreatedAt: new Date(Date.now() - ageHours * 3_600_000 + d.made++ * 1000).toISOString() })
    } }
  const at = (v: Vol) => ({ ...v, Mountpoint: `${d.root}/volumes/${v.Name}/_data` })
  const answer = (args: string[]): string => {
    calls.push(args)
    const said = over(args)
    if (said !== undefined) return said
    const [what, verb] = args, last = args.at(-1)!
    if (what === 'image') return `["${REPO}@sha256:${args.at(-1)!.includes('@') ? args.at(-1)!.slice(-64) : d.digest}"] sha256:${'f'.repeat(64)}`
    if (what === 'volume' && verb === 'inspect') {
      const names = args.slice(2), there = names.filter(n => volumes.has(n)), out = JSON.stringify(there.map(n => at(volumes.get(n)!)))
      if (there.length < names.length) throw failure('Error response from daemon: get x: no such volume', 1, out)
      return out
    }
    if (what === 'volume' && verb === 'ls') {
      const want = all(args, '--filter').map(f => f.replace(/^label=/, '').split('='))
      return [...volumes.values()].filter(v => want.every(([k, x]) => k in v.Labels && (x === undefined || v.Labels[k] === x))).map(v => (args.includes('--format') ? `${v.Name} ${v.Labels['p9m.system'] ?? ''}` : v.Name)).join('\n')
    }
    if (what === 'volume' && verb === 'create') {
      const pairs = (flag: string) => Object.fromEntries(all(args, flag).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]))
      if (!volumes.has(last)) d.volume(last, pairs('--label'), all(args, '--opt').length ? pairs('--opt') : null)
      return last
    }
    if (what === 'volume' && verb === 'rm') {
      if ([...boxes.values()].some(b => b.Mounts.some(m => m.Name === last))) throw failure(`remove ${last}: volume is in use`)
      volumes.delete(last); whole.delete(last)
      return last
    }
    if (what === 'container') {
      if (last === 'self') return `${d.image}\n`
      if (!boxes.has(last)) throw failure(`Error response from daemon: No such container: ${last}`)
      return JSON.stringify(boxes.get(last))
    }
    if (what === 'create') { boxes.set(all(args, '--name')[0], { Image: last, Mounts: all(args, '--mount').map(m => ({ Name: sourceOf(m) })), labels: all(args, '--label') }); return 'id' }
    if (what === 'ps') {
      const want = all(args, '--filter')
      return [...boxes].filter(([, b]) => (args[1].includes('a') || (b.state ?? 'running') === 'running') && want.every(f => (f.startsWith('volume=') ? b.Mounts.some(m => m.Name === f.slice(7)) : b.labels.includes(f.replace(/^label=/, ''))))).map(([n]) => n).join('\n')
    }
    if (what === 'rm') {
      const force = verb === '-f'
      for (const n of args.slice(force ? 2 : 1)) {
        if (!force && boxes.get(n)?.state === 'running') throw failure(`cannot remove container "${n}": container is running: stop the container before removing or force remove`)
        if (!boxes.delete(n)) throw failure(`No such container: ${n}`)
      }
      return ''
    }
    if (args.includes('p9m.helper=subid')) return SUBIDS
    if (args.includes('p9m.helper=base-unpack') && !whole.has(sourceOf(all(args, '--mount')[0]))) throw failure('', 1)
    return ''
  }
  const run: Docker = async args => ({ stdout: answer(args) })
  run.pipe = async (from, to) => { answer(from); calls.push(to); whole.add(sourceOf(all(to, '--mount')[0])) }
  return Object.assign(d, { run })
}
