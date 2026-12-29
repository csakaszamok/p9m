const K = 1024
const UNITS = { k: K, m: K * K, g: K * K * K }

/** `512m`, `4g`, `1.5G`, `65536k` → bytes. By itself: docker-filter reads a disk limit with it */
export function parseMemory(v: unknown): number | null {
  if (typeof v !== 'string') return null
  const m = /^(\d+(?:\.\d+)?)([kmg])$/i.exec(v.trim())
  if (!m) return null
  const n = Number(m[1]) * UNITS[m[2].toLowerCase() as 'k' | 'm' | 'g']
  return n > 0 ? Math.round(n) : null
}
