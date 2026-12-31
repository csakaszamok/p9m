/** METRICS_TOKEN: GET /metrics answers whoever sends it, and nobody else. Without one there is no such address. */
const MIN_LENGTH = 32
const written = (env: NodeJS.ProcessEnv) => (env.METRICS_TOKEN ?? '').trim()

/** null: off. A short one could be guessed, and one with a space in it can never arrive */
export function metricsToken(env: NodeJS.ProcessEnv = process.env): string | null {
  const token = written(env)
  return token.length >= MIN_LENGTH && !/\s/.test(token) ? token : null
}

/** METRICS_SANDBOXES: a series for each running sandbox too, by its name */
export const sandboxesNamed = (env: NodeJS.ProcessEnv = process.env): boolean => (env.METRICS_SANDBOXES ?? '').trim().toLowerCase() === 'true'

export function metricsWarnings(env: NodeJS.ProcessEnv = process.env): string[] {
  return written(env) && !metricsToken(env) ? [`WARNING: METRICS_TOKEN has to be at least ${MIN_LENGTH} characters without spaces (openssl rand -hex 32): until then GET /metrics is off.`] : []
}
