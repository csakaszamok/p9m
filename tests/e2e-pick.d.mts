export const OWN: [files: RegExp, script: string][]
export function scriptsIn(text: string): Set<string>
export function pick(files: string[], scripts: Set<string>): string[]
export const MOST_ALONE: number
export function starts(picked: string[]): string[]
