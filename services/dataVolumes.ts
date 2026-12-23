/** Where a compose volume entry mounts: `source:target[:mode]`, or the long syntax's target (a host mount). */
export function volumeTarget(v: unknown): string | undefined {
  if (typeof v === 'string') return v.split(':')[1]
  const t = (v as { target?: unknown } | null)?.target
  return typeof t === 'string' ? t : undefined
}

/**
 * `du` binds: every volume of a sandbox under /d (disk usage). An overlay (a sysbox-vm system folder) by its upper
 * folder (`uppers`: volume → host path): the sandbox's own changes, not the base the sandboxes of its image share. Only of
 * a sandbox made before 0.26: the others' are subpaths of a volume, which a bind cannot name (diskSampler.ts).
 */
export function measureBinds(volumes: string[], uppers: Map<string, string> = new Map()): string[] {
  return volumes.map(v => `${uppers.get(v) ?? v}:/d/${v}:ro`)
}
