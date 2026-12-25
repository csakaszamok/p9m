/** SANDBOX_POOL: how many sandboxes are kept ready for new ones that ask for nothing of their own, 0 (off) to 3. */
export function poolSetting(env: NodeJS.ProcessEnv = process.env): { size: number; warning: string | null } {
  const raw = (env.SANDBOX_POOL ?? '').trim()
  if (/^[0-3]?$/.test(raw)) return { size: Number(raw), warning: null }
  return { size: 0, warning: `WARNING: SANDBOX_POOL: "${raw}" is not 0, 1, 2 or 3: no sandbox is kept ready.` }
}
