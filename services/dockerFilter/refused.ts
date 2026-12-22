/** What the filter's rules share: a refusal, a container's labels, and reading what came as JSON. */

/** A refusal: the rule that said no and the field (or call) it was about. Never holds a value. */
export class Refused extends Error {
  constructor(public readonly rule: string, public readonly field: string) { super(`refused: ${field} (rule: ${rule})`) }
}

export type Labels = Record<string, string>
export const PROJECT = 'com.docker.compose.project'
export const SERVICE = 'com.docker.compose.service'

export type Obj = Record<string, unknown>
export const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
export const isEmpty = (v: unknown): boolean =>
  v === null || v === undefined || v === '' || v === 0 || v === false || (Array.isArray(v) && v.length === 0) || (isObj(v) && Object.keys(v).length === 0)
